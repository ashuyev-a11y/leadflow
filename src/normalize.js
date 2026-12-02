// Turns raw answers (Meta field_data, website form fields) into one lead shape.

const NAME_KEYS = ["full_name", "name", "fio", "имя", "фио"];
const PHONE_KEYS = ["phone_number", "phone", "tel", "telephone", "телефон", "whatsapp"];
const EMAIL_KEYS = ["email", "e-mail", "mail", "почта"];

const pick = (answers, keys) => {
  for (const [k, v] of Object.entries(answers)) {
    if (keys.includes(k.toLowerCase()) && v) return String(v).trim();
  }
  return null;
};

export function normalizePhone(raw) {
  if (!raw) return null;
  const digits = String(raw).replace(/[^\d+]/g, "");
  if (!digits.replace("+", "")) return null;
  // Kazakhstan/Russia local formats: 8XXXXXXXXXX -> +7XXXXXXXXXX
  if (/^8\d{10}$/.test(digits)) return "+7" + digits.slice(1);
  if (/^7\d{10}$/.test(digits)) return "+" + digits;
  return digits.startsWith("+") ? digits : "+" + digits;
}

/** Meta field_data: [{name, values: [...]}] -> {name: "value, value"} */
export function fieldDataToAnswers(fieldData = []) {
  return Object.fromEntries(fieldData.map((f) => [f.name, (f.values ?? []).join(", ")]));
}

export function buildLead({ source, externalId, receivedAt, answers, campaign, ad, adset, form, extra = {} }) {
  const first = pick(answers, ["first_name"]);
  const last = pick(answers, ["last_name"]);
  const name = pick(answers, NAME_KEYS) || [first, last].filter(Boolean).join(" ") || null;
  return {
    source,
    externalId: String(externalId),
    receivedAt: receivedAt ?? Math.floor(Date.now() / 1000),
    name,
    phone: normalizePhone(pick(answers, PHONE_KEYS)),
    email: pick(answers, EMAIL_KEYS)?.toLowerCase() ?? null,
    campaign: campaign ?? null,
    adset: adset ?? null,
    ad: ad ?? null,
    form: form ?? null,
    answers,
    ...extra,
  };
}

/** Human-readable answers block, without the contact fields already shown separately. */
export function answersText(lead) {
  const skip = new Set([...NAME_KEYS, ...PHONE_KEYS, ...EMAIL_KEYS, "first_name", "last_name"]);
  return Object.entries(lead.answers ?? {})
    .filter(([k, v]) => v && !skip.has(k.toLowerCase()))
    .map(([k, v]) => `${k.replace(/_/g, " ")}: ${v}`)
    .join("\n");
}
