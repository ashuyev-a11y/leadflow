import { leadAlert, esc } from "./notify/telegram.js";
import { qualifyLead } from "./ai/qualify.js";

/**
 * One lead end to end: store (dedupe) → AI score → CRM deal → Telegram alert.
 * A failure in CRM marks the lead 'failed' to be retried; Telegram still gets the alert,
 * so a manager never misses a lead because the CRM was down.
 * CRM retries back off from minutes to a day; when they run out the team gets a final alert.
 */
const BACKOFF_SEC = [300, 900, 3600, 3 * 3600, 6 * 3600, 12 * 3600, 24 * 3600];
const plainError = (m) => String(m ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim().slice(0, 200);

export function makePipeline({ cfg, db, crm, tg, qualify = qualifyLead, log = console, backoffSec = BACKOFF_SEC, clock = () => Math.floor(Date.now() / 1000) }) {
  const maxAttempts = backoffSec.length + 1;
  const inFlight = new Map(); // lead row id → promise; a lead is never delivered twice in parallel

  function deliver(id, lead) {
    if (inFlight.has(id)) return inFlight.get(id);
    const p = deliverOnce(id, lead).finally(() => inFlight.delete(id));
    inFlight.set(id, p);
    return p;
  }

  async function deliverOnce(id, lead) {
    const before = db.get(id);
    let score = before.score ?? null; // a retry reuses the first assessment instead of paying for a new one
    let summary = before.summary ?? null;
    let nextStep = null;
    if (cfg.qualification.enabled && score == null) {
      try {
        const q = await qualify(lead, cfg);
        score = q.score;
        summary = q.summary;
        nextStep = q.next_step;
        if (q.is_spam) summary = `Похоже на спам. ${summary}`;
        db.update(id, { score, summary });
      } catch (e) {
        log.warn?.(`[${cfg.slug}] AI-оценка не удалась: ${e.message}`);
      }
    }

    const title = [lead.name || lead.phone || "Заявка", lead.campaign && `· ${lead.campaign}`].filter(Boolean).join(" ");
    const note = [
      `Источник: ${lead.source}`,
      lead.campaign && `Кампания: ${lead.campaign}`,
      lead.adset && `Группа: ${lead.adset}`,
      lead.ad && `Объявление: ${lead.ad}`,
      score != null && `Оценка AI: ${score}/10`,
      summary && `Резюме: ${summary}`,
      nextStep && `Следующий шаг: ${nextStep}`,
    ].filter(Boolean).join("\n");

    let crmResult = null;
    let crmError = null;
    if (crm) {
      try {
        crmResult = await crm.createDeal(lead, { title, note });
        if (crmResult?.warning) log.warn?.(`[${cfg.slug}] CRM: ${crmResult.warning}`);
      } catch (e) {
        crmError = plainError(e.message);
      }
    }

    const row = db.get(id);
    const firstAttempt = row.attempts === 0;
    const attempts = row.attempts + 1;
    const gaveUp = Boolean(crmError) && attempts >= maxAttempts;
    db.update(id, {
      crm_id: crmResult?.id ?? null,
      status: crmError ? "failed" : "delivered",
      error: crmError,
      attempts,
      next_at: crmError && !gaveUp ? clock() + backoffSec[attempts - 1] : 0,
    });

    // Alert once: on the first attempt, or when a retry finally reaches the CRM.
    if (tg && (firstAttempt || !crmError || gaveUp)) {
      let html = leadAlert(lead, { crmLink: crmResult?.url, score, summary, clientName: null });
      if (gaveUp) html = `🛑 <b>Заявка так и не попала в CRM</b> — попытки закончились, внесите её вручную\n${html}\nОшибка: ${esc(crmError)}`;
      else if (crmError) html += `\n⚠️ В CRM не попала, повторю попытку: ${esc(crmError)}`;
      else if (!firstAttempt) html = `✅ Заявка доставлена в CRM после повтора\n` + html;
      try {
        await tg.send(html);
      } catch (e) {
        // kept and re-sent by the retry job: a lead must not vanish because Telegram hiccuped
        db.update(id, { alert_pending: html, alert_attempts: 1 });
        log.error?.(`[${cfg.slug}] Telegram: ${e.message}`);
      }
    }
    return { id, crm: crmResult, error: crmError, score };
  }

  return {
    /** Returns null for duplicates. */
    async handle(lead) {
      const id = db.insertLead(lead);
      if (!id) return null;
      return deliver(id, lead);
    },
    async retryFailed() {
      const out = [];
      // Also picks up leads that were stored but never finished (the process was restarted mid-delivery).
      for (const row of db.retryable(clock(), maxAttempts)) {
        if (inFlight.has(row.id)) continue;
        out.push(await deliver(row.id, JSON.parse(row.payload)));
      }
      if (tg) {
        for (const row of db.pendingAlerts()) {
          try {
            await tg.send(row.alert_pending);
            db.update(row.id, { alert_pending: null });
          } catch (e) {
            db.update(row.id, { alert_attempts: row.alert_attempts + 1 });
            log.error?.(`[${cfg.slug}] Telegram (повтор): ${e.message}`);
            break; // Telegram is still down; try again on the next run
          }
        }
      }
      return out;
    },
    /** Resolves when nothing is being delivered (used on shutdown). */
    async idle() {
      while (inFlight.size) await Promise.allSettled([...inFlight.values()]);
    },
  };
}
