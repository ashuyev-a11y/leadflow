import { z } from "zod";
import { structured } from "../ai/claude.js";
import { esc } from "../notify/telegram.js";

const Advice = z.object({
  headline: z.string(),
  actions: z.array(z.object({ action: z.string(), why: z.string() })),
  campaigns: z.array(z.object({ name: z.string(), verdict: z.enum(["scale", "keep", "fix", "stop"]), note: z.string() })),
});

const n = (v, d = 0) => (v == null ? "—" : Number(v).toFixed(d));

export function funnelTable(f) {
  return f.rows
    .map((r) => `${r.name}: расход ${n(r.spend, 2)} ${r.currency ?? ""}, показы ${r.impressions}, клики ${r.clicks}, лиды ${r.leads} (Meta: ${r.meta_leads}), квалифицированные ${r.qualified}, продажи ${r.won}, отказы ${r.lost}, выручка ${n(r.revenue)}, CPL ${n(r.cpl, 2)}, цена продажи ${n(r.cps, 2)}, ROAS ${n(r.roas, 2)}`)
    .join("\n");
}

/** Recommendations based on the whole funnel, not just clicks and CPL. */
export async function funnelAdvice(f, cfg) {
  return structured({
    model: cfg.digest.model,
    effort: "high",
    maxTokens: 12000,
    system: `Ты — аналитик рекламы компании «${cfg.client.name}». ${cfg.client.business}
Перед тобой воронка за ${f.days} дней по кампаниям: от расхода до продаж в CRM. Главная метрика — цена продажи и ROAS, а не цена лида:
дешёвые лиды, которые не покупают, хуже дорогих, которые покупают.
- headline: главный вывод одной фразой.
- actions: 3–5 конкретных действий на неделю (что масштабировать, что отключить, где проблема — в рекламе или в обработке лидов отделом продаж), с коротким «почему» на цифрах.
- campaigns: вердикт по каждой кампании с расходом: scale (увеличить), keep (оставить), fix (исправить), stop (остановить) и пояснение.
Если продаж ещё мало для выводов (сделки не успели закрыться), скажи это и опирайся на долю квалифицированных лидов.
Пиши по-русски, коротко, только по цифрам из таблицы.`,
    user: funnelTable(f) || "Нет данных за период.",
    schema: Advice,
  });
}

const VERDICT = { scale: "🚀 масштабировать", keep: "✅ оставить", fix: "🛠 исправить", stop: "⛔ остановить" };

export function adviceText(f, advice, cfg) {
  const t = f.total;
  const cur = t.currency ?? cfg.client.currency;
  const fmt = (v, d = 0) => (v == null ? "—" : Number(v).toLocaleString("ru-RU", { maximumFractionDigits: d }));
  return [
    `🧭 <b>Воронка рекламы за ${f.days} дн.</b> · ${esc(cfg.client.name)}`,
    `Расход ${fmt(t.spend)} ${esc(cur)} → лидов ${t.leads} → квал. ${t.qualified} → продаж ${t.won}`,
    `CPL ${fmt(t.cpl)} · цена продажи ${fmt(t.cps)} · ROAS ${fmt(t.roas, 2)}`,
    "",
    `💡 <b>${esc(advice.headline)}</b>`,
    ...advice.actions.map((a) => `— ${esc(a.action)} <i>(${esc(a.why)})</i>`),
    "",
    ...advice.campaigns.map((c) => `${VERDICT[c.verdict]} · ${esc(c.name)}: ${esc(c.note)}`),
  ].join("\n");
}
