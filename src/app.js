import cron from "node-cron";
import { openDb } from "./db.js";
import { makeCrm } from "./crm/index.js";
import { telegram, esc } from "./notify/telegram.js";
import { makePipeline } from "./pipeline.js";
import { graphClient, pollLeads } from "./sources/meta.js";
import { makeServer } from "./server.js";
import { runDigest } from "./digest/insights.js";
import { syncAdStats, syncCrmOutcomes, crmOutcomes } from "./analytics/sync.js";
import { funnel } from "./analytics/report.js";
import { funnelAdvice, adviceText } from "./analytics/advice.js";
import { renderDashboard } from "./analytics/dashboard.js";

/** Builds everything for one client config. `deps` lets tests inject fakes. */
export function createApp(cfg, deps = {}) {
  const log = deps.log ?? console;
  const db = deps.db ?? openDb(cfg.db_path);
  const crm = deps.crm !== undefined ? deps.crm : makeCrm(cfg.crm, deps);
  const tg = deps.tg !== undefined ? deps.tg : cfg.telegram ? telegram(cfg.telegram, deps) : null;
  const pipeline = makePipeline({ cfg, db, crm, tg, qualify: deps.qualify, log, ...(deps.backoffSec && { backoffSec: deps.backoffSec }) });
  const metaSrc = cfg.sources.find((s) => s.type === "meta");
  const graph = deps.graph ?? (metaSrc ? graphClient({ version: cfg.meta_api_version, token: metaSrc.page_access_token, fetchImpl: deps.fetchImpl }) : null);

  async function pollMeta() {
    if (!metaSrc) return { found: 0, new: 0 };
    const key = "meta.last_poll";
    const now = Math.floor((deps.clock?.() ?? new Date()).getTime() / 1000);
    // After a rate-limit answer Meta is left alone for a while: hammering it only prolongs the block.
    if (now < Number(db.getState("meta.pause_until", 0))) return { found: 0, new: 0, paused: true };
    const last = Number(db.getState(key, now - metaSrc.lookback_minutes * 60));
    const since = Math.min(last, now - 120) - 60; // small overlap; duplicates are dropped by the DB
    const errors = [];
    let leads = [];
    try {
      leads = await pollLeads({ graph, cfg: metaSrc, sinceSec: since, errors });
    } catch (e) {
      errors.push(e);
    }
    let fresh = 0;
    for (const lead of leads) if (await pipeline.handle(lead)) fresh++;
    // The cursor moves only after a clean poll, so leads of a failed form are picked up later.
    if (!errors.length) {
      db.setState(key, now);
      db.setState("meta.fail_since", 0);
    } else {
      if (errors.some((e) => [4, 17, 32, 613, 80004].includes(e.code))) db.setState("meta.pause_until", now + 15 * 60);
      await metaTrouble(errors, now);
    }
    return { found: leads.length, new: fresh, errors: errors.map((e) => e.message) };
  }

  /** Tells the team once (then every 6 h) that leads have stopped coming: expired token, lost permission, etc. */
  async function metaTrouble(errors, now) {
    const since = Number(db.getState("meta.fail_since", 0)) || now;
    db.setState("meta.fail_since", since);
    const authBroken = errors.some((e) => e.code === 190 || e.code === 10 || e.code === 200);
    if (!authBroken && now - since < 15 * 60) return; // short outages and rate limits fix themselves
    if (now - Number(db.getState("meta.alert_at", 0)) < 6 * 3600) return;
    db.setState("meta.alert_at", now);
    log.error?.(`[${cfg.slug}] опрос Meta: ${errors.map((e) => e.message).join("; ")}`);
    if (!tg) return;
    const why = authBroken ? "токен Meta истёк или потерял права — выпустите новый" : "Meta не отвечает дольше 15 минут";
    await tg.send(`🛑 <b>Заявки из Meta не забираются</b>: ${why}.\n${esc(errors[0].message.slice(0, 200))}`).catch((e) => log.error?.(`[${cfg.slug}] Telegram: ${e.message}`));
  }

  // --- Ads Analyst ---
  const adsGraph = deps.adsGraph ?? (cfg.analytics.enabled ? graphClient({ version: cfg.meta_api_version, token: cfg.digest.access_token, fetchImpl: deps.fetchImpl }) : null);
  const outcomes = deps.outcomes !== undefined ? deps.outcomes : crmOutcomes(cfg.crm, deps);
  const clock = deps.clock ?? (() => new Date());
  const analytics = {
    syncAds: (now = clock()) => syncAdStats({ db, graph: adsGraph, accountIds: cfg.digest.ad_account_ids, days: Math.max(cfg.analytics.days, 90), now }),
    syncCrm: () => syncCrmOutcomes({ db, outcomes }),
    funnel: (opts = {}) => funnel(db, { days: cfg.analytics.days, timeZone: cfg.client.timezone, now: clock(), revenueCurrency: cfg.analytics.revenue_currency, currencyRate: cfg.analytics.currency_rate, ...opts }),
    advice() {
      const raw = db.getState("analytics.advice");
      return raw ? JSON.parse(raw) : null;
    },
    /** Weekly: refresh data, ask Claude for funnel-based actions, store for the dashboard, send to Telegram. */
    async weekly({ send = true } = {}) {
      await analytics.syncAds().catch((e) => log.warn?.(`[${cfg.slug}] статистика Meta: ${e.message}`));
      await analytics.syncCrm().catch((e) => log.warn?.(`[${cfg.slug}] статусы CRM: ${e.message}`));
      const f = analytics.funnel({ days: cfg.analytics.days, level: "campaign" });
      const advice = await (deps.funnelAdvice ?? funnelAdvice)(f, cfg);
      db.setState("analytics.advice", JSON.stringify(advice));
      const text = adviceText(f, advice, cfg);
      if (send && tg) await tg.send(text);
      return { f, advice, text };
    },
    dashboard: ({ days, level }) => renderDashboard({ f: analytics.funnel({ days, level }), advice: analytics.advice(), cfg, token: cfg.analytics.dashboard_token }),
  };

  const tasks = [];
  function startSchedules() {
    const tz = cfg.client.timezone;
    let polling = false;
    if (metaSrc) {
      tasks.push(cron.schedule(metaSrc.poll_cron, async () => {
        if (polling) return;
        polling = true;
        try {
          const r = await pollMeta();
          if (r.new) log.log(`[${cfg.slug}] Meta: новых заявок ${r.new}`);
        } catch (e) {
          log.error(`[${cfg.slug}] опрос Meta: ${e.message}`);
        } finally {
          polling = false;
        }
      }, { timezone: tz }));
    }
    let retrying = false;
    const retry = async () => {
      if (retrying) return;
      retrying = true;
      try {
        await pipeline.retryFailed();
      } catch (e) {
        log.error(`[${cfg.slug}] повтор: ${e.message}`);
      } finally {
        retrying = false;
      }
    };
    tasks.push(cron.schedule("*/5 * * * *", retry, { timezone: tz }));
    const boot = setTimeout(retry, 5000); // leads interrupted by the previous shutdown
    boot.unref();
    tasks.push({ stop: () => clearTimeout(boot) });
    if (cfg.analytics.enabled) {
      const safe = (name, fn) => () => fn().catch((e) => log.error(`[${cfg.slug}] ${name}: ${e.message}`));
      tasks.push(cron.schedule(cfg.analytics.ads_sync_cron, safe("статистика Meta", () => analytics.syncAds()), { timezone: tz }));
      tasks.push(cron.schedule(cfg.analytics.crm_sync_cron, safe("статусы CRM", () => analytics.syncCrm()), { timezone: tz }));
      tasks.push(cron.schedule(cfg.analytics.weekly_cron, safe("недельный анализ", () => analytics.weekly()), { timezone: tz }));
    }
    if (cfg.digest.enabled) {
      tasks.push(cron.schedule(cfg.digest.cron, () => runDigest({ cfg, tg, log }).catch((e) => log.error(`[${cfg.slug}] сводка: ${e.message}`)), { timezone: tz }));
    }
  }

  const server = makeServer({ cfg, pipeline, graph, dashboard: analytics.dashboard, log });
  return {
    db, pipeline, pollMeta, server, analytics,
    start() {
      startSchedules();
      return new Promise((resolve) => server.listen(cfg.server.port, cfg.server.host, resolve));
    },
    async stop() {
      tasks.forEach((t) => t.stop());
      await new Promise((r) => server.close(r));
      await Promise.race([pipeline.idle(), new Promise((r) => setTimeout(r, 20000).unref())]); // let in-flight leads finish
      db.close();
    },
  };
}
