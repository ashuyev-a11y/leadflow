import { answersText } from "../normalize.js";

// Bitrix24 via an inbound REST webhook (scope: crm). crm.lead.add.

export function bitrix24(cfg, { fetchImpl = fetch } = {}) {
  const base = cfg.webhook_url.endsWith("/") ? cfg.webhook_url : cfg.webhook_url + "/";
  return {
    name: "Bitrix24",
    async createDeal(lead, { title, note }) {
      const fields = {
        TITLE: title,
        NAME: lead.name ?? undefined,
        SOURCE_ID: cfg.source_id,
        COMMENTS: [note, answersText(lead)].filter(Boolean).join("\n\n"),
        UTM_CAMPAIGN: lead.campaign ?? undefined,
        UTM_CONTENT: lead.ad ?? undefined,
        ...(cfg.assigned_by_id && { ASSIGNED_BY_ID: cfg.assigned_by_id }),
        ...(lead.phone && { PHONE: [{ VALUE: lead.phone, VALUE_TYPE: "WORK" }] }),
        ...(lead.email && { EMAIL: [{ VALUE: lead.email, VALUE_TYPE: "WORK" }] }),
      };
      const res = await fetchImpl(`${base}crm.lead.add.json`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fields, params: { REGISTER_SONET_EVENT: "Y" } }),
        signal: AbortSignal.timeout(30000),
      });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || body.error) throw new Error(`Bitrix24: ${body.error_description ?? body.error ?? res.status}`);
      const portal = new URL(base).origin;
      return { id: String(body.result), url: `${portal}/crm/lead/details/${body.result}/` };
    },
  };
}
