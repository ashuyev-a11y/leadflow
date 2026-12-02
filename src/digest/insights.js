import { z } from "zod";
import { graphClient } from "../sources/meta.js";
import { structured } from "../ai/claude.js";
import { esc } from "../notify/telegram.js";

// Daily ads digest: yesterday's spend / leads / CPL per campaign from the Marketing API,
// plus optional AI advice. Needs a token with ads_read for the ad accounts.

const LEAD_ACTIONS = ["lead", "onsite_conversion.lead_grouped", "offsite_conversion.fb_pixel_lead", "leadgen_grouped"];

export function leadsFromActions(actions = []) {
  // Meta reports the same leads under several action types; take the largest, don't sum.
  const vals = actions.filter((a) => LEAD_ACTIONS.includes(a.action_type)).map((a) => Number(a.value) || 0);
  return vals.length ? Math.max(...vals) : 0;
}

export async function fetchCampaignStats({ graph, accountIds, datePreset = "yesterday" }) {
  const rows = [];
  for (const raw of accountIds) {
    const acc = raw.startsWith("act_") ? raw : `act_${raw}`;
    const data = await graph.list(`${acc}/insights`, {
      level: "campaign",
      date_preset: datePreset,
      fields: "campaign_name,spend,impressions,clicks,ctr,cpc,actions,account_currency",
    });
    for (const r of data) {
      const spend = Number(r.spend) || 0;
      const leads = leadsFromActions(r.actions);
      rows.push({
        account: acc,
        campaign: r.campaign_name,
        spend,
        impressions: Number(r.impressions) || 0,
        clicks: Number(r.clicks) || 0,
        ctr: Number(r.ctr) || 0,
        leads,
        cpl: leads ? spend / leads : null,
        currency: r.account_currency,
      });
    }
  }
  return rows.sort((a, b) => b.spend - a.spend);
}

const Advice = z.object({ headline: z.string(), tips: z.array(z.string()) });

export async function adviceFor(rows, cfg) {
  const table = rows
    .map((r) => `${r.campaign}: расход ${r.spend.toFixed(2)} ${r.currency}, лидов ${r.leads}, CPL ${r.cpl ? r.cpl.toFixed(2) : "—"}, CTR ${r.ctr.toFixed(2)}%`)
    .join("\n");
  return structured({
    model: cfg.digest.model,
    effort: "medium",
    system: `Ты — аналитик таргетированной рекламы. Компания: «${cfg.client.name}». ${cfg.client.business}
Дай краткий разбор вчерашнего дня по кампаниям: headline — один главный вывод; tips — 2–4 конкретных действия
(что отключить, куда перенести бюджет, что протестировать). Опирайся только на цифры из таблицы, не выдумывай.
Если данных мало для выводов — так и скажи. Пиши по-русски, коротко.`,
    user: table || "Нет данных за период.",
    schema: Advice,
  });
}

export function digestText(rows, advice, cfg, dateLabel) {
  const total = rows.reduce((a, r) => ({ spend: a.spend + r.spend, leads: a.leads + r.leads }), { spend: 0, leads: 0 });
  const cur = rows[0]?.currency ?? cfg.client.currency;
  const fmt = (n) => n.toLocaleString("ru-RU", { maximumFractionDigits: 2 });
  const lines = [
    `📊 <b>Реклама за ${esc(dateLabel)}</b> · ${esc(cfg.client.name)}`,
    `Расход: <b>${fmt(total.spend)} ${esc(cur)}</b> · Лидов: <b>${total.leads}</b> · CPL: <b>${total.leads ? fmt(total.spend / total.leads) + " " + esc(cur) : "—"}</b>`,
    "",
    ...rows.slice(0, 10).map((r) => `• ${esc(r.campaign)}: ${fmt(r.spend)} → ${r.leads} лид. ${r.cpl ? `(CPL ${fmt(r.cpl)})` : ""}`),
  ];
  if (!rows.length) lines.push("Активных кампаний с расходом не было.");
  if (advice) {
    lines.push("", `💡 <b>${esc(advice.headline)}</b>`, ...advice.tips.map((t) => `— ${esc(t)}`));
  }
  return lines.join("\n");
}

export async function runDigest({ cfg, tg, graph, log = console, now = new Date() }) {
  graph ??= graphClient({ version: cfg.meta_api_version, token: cfg.digest.access_token });
  const rows = await fetchCampaignStats({ graph, accountIds: cfg.digest.ad_account_ids });
  let advice = null;
  if (cfg.digest.advice && rows.length) {
    try {
      advice = await adviceFor(rows, cfg);
    } catch (e) {
      log.warn?.(`[${cfg.slug}] советы AI не получены: ${e.message}`);
    }
  }
  const y = new Date(now.getTime() - 86400000).toLocaleDateString("ru-RU", { timeZone: cfg.client.timezone });
  const text = digestText(rows, advice, cfg, y);
  if (tg) await tg.send(text);
  return { rows, advice, text };
}
