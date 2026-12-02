import { answersText } from "../normalize.js";

// amoCRM / Kommo API v4 with a long-lived token of a private integration.
// Creates lead + contact in one call (/leads/complex), then adds a note with answers.

export function amoCrm(cfg, { fetchImpl = fetch } = {}) {
  const base = cfg.base_url.replace(/\/$/, "");
  async function call(method, pathname, body) {
    const res = await fetchImpl(`${base}${pathname}`, {
      method,
      headers: { Authorization: `Bearer ${cfg.access_token}`, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`amoCRM ${method} ${pathname}: HTTP ${res.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : {};
  }

  return {
    name: "amoCRM",
    async createDeal(lead, { title, note }) {
      const customFields = [];
      if (lead.phone) customFields.push({ field_code: "PHONE", values: [{ value: lead.phone, enum_code: "WORK" }] });
      if (lead.email) customFields.push({ field_code: "EMAIL", values: [{ value: lead.email, enum_code: "WORK" }] });
      // An existing contact with the same phone is reused, so a returning customer does not become a duplicate.
      let contactId = null;
      const digits = String(lead.phone ?? "").replace(/\D/g, "");
      if (digits.length >= 10) {
        try {
          const found = await call("GET", `/api/v4/contacts?query=${digits.slice(-10)}&limit=5`);
          const match = (found._embedded?.contacts ?? []).find((c) => (c.custom_fields_values ?? []).some((f) => f.field_code === "PHONE" && (f.values ?? []).some((v) => String(v.value).replace(/\D/g, "").endsWith(digits.slice(-10)))));
          contactId = match?.id ?? null;
        } catch {
          // search is a nicety: if it fails the deal is still created with a new contact
        }
      }
      const deal = {
        name: title,
        ...(cfg.pipeline_id && { pipeline_id: cfg.pipeline_id }),
        ...(cfg.status_id && { status_id: cfg.status_id }),
        ...(cfg.responsible_user_id && { responsible_user_id: cfg.responsible_user_id }),
        _embedded: {
          contacts: [contactId ? { id: contactId } : { first_name: lead.name || lead.phone || "Без имени", custom_fields_values: customFields }],
          tags: [...cfg.tags, lead.source].filter(Boolean).map((name) => ({ name })),
        },
      };
      const [created] = await call("POST", "/api/v4/leads/complex", [deal]);
      if (!created?.id) throw new Error("amoCRM: в ответе нет id сделки");
      const text = [note, answersText(lead)].filter(Boolean).join("\n\n");
      // The deal exists from here on: a failed note is reported, not thrown, so a retry cannot create a second deal.
      let warning;
      if (text) {
        for (let attempt = 0; ; attempt++) {
          try {
            await call("POST", `/api/v4/leads/${created.id}/notes`, [{ note_type: "common", params: { text } }]);
            break;
          } catch (e) {
            if (attempt >= 1) {
              warning = `сделка ${created.id} создана, но примечание не записалось: ${e.message.slice(0, 120)}`;
              break;
            }
            await new Promise((r) => setTimeout(r, cfg.retry_delay_ms ?? 1500));
          }
        }
      }
      return { id: String(created.id), url: `${base}/leads/detail/${created.id}`, ...(warning && { warning }) };
    },
  };
}
