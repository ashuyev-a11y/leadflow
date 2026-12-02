import { z } from "zod";
import { structured } from "./claude.js";
import { answersText } from "../normalize.js";

const Schema = z.object({
  score: z.number(),
  summary: z.string(),
  next_step: z.string(),
  is_spam: z.boolean(),
});

const LANG = { ru: "русском", en: "английском", kk: "казахском" };

/** Scores a lead 0–10 from form answers and the client's own criteria. */
export async function qualifyLead(lead, cfg) {
  const system = `Ты помогаешь отделу продаж компании «${cfg.client.name}» разбирать входящие заявки.
О бизнесе: ${cfg.client.business || "(описание не задано)"}
Кто хороший лид: ${cfg.qualification.criteria || "(критерии не заданы — оценивай по полноте и конкретности ответов)"}

Оцени заявку:
- score 0–10: насколько вероятно, что это целевой клиент, готовый к разговору;
- summary: 1–2 предложения для менеджера — кто это и что ему нужно, только по данным заявки;
- next_step: одно конкретное действие для менеджера;
- is_spam: true для тестовых, мусорных и явно ошибочных заявок.
Не выдумывай того, чего нет в заявке. Пиши на ${LANG[cfg.client.language] ?? "русском"} языке.`;
  const user = [
    `Имя: ${lead.name ?? "-"}`,
    `Телефон указан: ${lead.phone ? "да" : "нет"}; email указан: ${lead.email ? "да" : "нет"}`,
    `Кампания / объявление: ${[lead.campaign, lead.ad].filter(Boolean).join(" → ") || "-"}`,
    `Ответы формы:\n${answersText(lead) || "-"}`,
  ].join("\n");
  const r = await structured({ model: cfg.qualification.model, system, user, schema: Schema, effort: "low" });
  return { ...r, score: Math.max(0, Math.min(10, Math.round(Number(r.score) || 0))) };
}
