import crypto from "node:crypto";
import { buildLead, fieldDataToAnswers } from "../normalize.js";

// Official Meta Graph API for Lead Ads. Needs a Page access token with the
// leads_retrieval and pages_manage_ads / pages_read_engagement permissions.

const LEAD_FIELDS =
  "id,created_time,field_data,ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,form_id,platform,is_organic";

export function graphClient({ version, token, fetchImpl = fetch }) {
  const base = `https://graph.facebook.com/${version}`;
  async function get(pathname, params = {}) {
    const url = new URL(`${base}/${pathname.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, typeof v === "string" ? v : JSON.stringify(v));
    url.searchParams.set("access_token", token);
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(30000) });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.error) {
      const e = body.error ?? {};
      const err = new Error(`Meta API: ${e.message ?? res.status} (code ${e.code ?? "?"})`);
      err.code = e.code;
      throw err;
    }
    return body;
  }
  /** Follows paging.next until done or `limit` items collected. */
  async function list(pathname, params = {}, limit = 500) {
    const out = [];
    let page = await get(pathname, params);
    for (;;) {
      out.push(...(page.data ?? []));
      const next = page.paging?.next;
      if (!next || out.length >= limit) break;
      const res = await fetchImpl(next, { signal: AbortSignal.timeout(30000) });
      page = await res.json();
      if (page.error) throw Object.assign(new Error(`Meta API: ${page.error.message} (code ${page.error.code ?? "?"})`), { code: page.error.code });
    }
    return out;
  }
  return { get, list };
}

export function leadFromMeta(raw, sourceName = "meta") {
  return buildLead({
    source: sourceName,
    externalId: raw.id,
    receivedAt: raw.created_time ? Math.floor(Date.parse(raw.created_time) / 1000) : undefined,
    answers: fieldDataToAnswers(raw.field_data),
    campaign: raw.campaign_name,
    adset: raw.adset_name,
    ad: raw.ad_name,
    form: raw.form_id,
    extra: { platform: raw.platform ?? null, organic: Boolean(raw.is_organic), adId: raw.ad_id ?? null, campaignId: raw.campaign_id ?? null },
  });
}

/** Polls forms for leads created after `sinceSec`. */
export async function pollLeads({ graph, cfg, sinceSec, errors = [] }) {
  let formIds = cfg.form_ids;
  if (!formIds.length) {
    if (!cfg.page_id) throw new Error("meta: укажите form_ids или page_id в конфиге");
    const forms = await graph.list(`${cfg.page_id}/leadgen_forms`, { fields: "id,name,status" });
    formIds = forms.filter((f) => !["ARCHIVED", "DELETED", "DRAFT"].includes(f.status)).map((f) => f.id);
  }
  const leads = [];
  for (const formId of formIds) {
    let rows;
    try {
      rows = await graph.list(`${formId}/leads`, {
        fields: LEAD_FIELDS,
        filtering: [{ field: "time_created", operator: "GREATER_THAN", value: sinceSec }],
      });
    } catch (e) {
      errors.push(Object.assign(e, { formId })); // one broken form must not hide the leads of the others
      continue;
    }
    leads.push(...rows.map((r) => leadFromMeta({ form_id: formId, ...r }, cfg.name)));
  }
  return leads;
}

export async function fetchLead({ graph, leadgenId, sourceName }) {
  return leadFromMeta(await graph.get(leadgenId, { fields: LEAD_FIELDS }), sourceName);
}

/** X-Hub-Signature-256 check for webhook POSTs. */
export function verifySignature(rawBody, header, appSecret) {
  if (!header?.startsWith("sha256=") || !appSecret) return false;
  const expected = crypto.createHmac("sha256", appSecret).update(rawBody).digest("hex");
  const got = header.slice(7);
  return got.length === expected.length && crypto.timingSafeEqual(Buffer.from(got), Buffer.from(expected));
}

/** leadgen_ids from a webhook payload (object: "page", field: "leadgen"). */
export function leadgenIdsFromWebhook(body) {
  const ids = [];
  for (const entry of body?.entry ?? []) {
    for (const change of entry.changes ?? []) {
      if (change.field === "leadgen" && change.value?.leadgen_id) ids.push(String(change.value.leadgen_id));
    }
  }
  return ids;
}
