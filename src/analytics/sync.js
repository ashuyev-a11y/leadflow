import { leadsFromActions } from "../digest/insights.js";

// Ads Analyst data sync:
//  1) daily per-ad stats from the Meta Marketing API into ad_stats;
//  2) the fate of each delivered lead in the CRM (won / lost / in progress, deal amount).

const day = (d) => d.toISOString().slice(0, 10);

export async function syncAdStats({ db, graph, accountIds, days = 30, now = new Date() }) {
  const until = day(now);
  const since = day(new Date(now.getTime() - (days - 1) * 86400000));
  const upsert = db.raw.prepare(`INSERT INTO ad_stats (date, account, campaign_id, campaign, adset_id, adset, ad_id, ad, spend, impressions, clicks, meta_leads, currency)
    VALUES (@date, @account, @campaign_id, @campaign, @adset_id, @adset, @ad_id, @ad, @spend, @impressions, @clicks, @meta_leads, @currency)
    ON CONFLICT(date, ad_id) DO UPDATE SET spend = excluded.spend, impressions = excluded.impressions, clicks = excluded.clicks,
      meta_leads = excluded.meta_leads, campaign = excluded.campaign, adset = excluded.adset, ad = excluded.ad`);
  let rows = 0;
  for (const raw of accountIds) {
    const account = raw.startsWith("act_") ? raw : `act_${raw}`;
    const data = await graph.list(`${account}/insights`, {
      level: "ad",
      time_increment: "1",
      limit: "500",
      time_range: { since, until },
      fields: "date_start,campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,spend,impressions,clicks,actions,account_currency",
    }, 20000);
    const tx = db.raw.transaction((list) => {
      for (const r of list) {
        upsert.run({
          date: r.date_start, account, campaign_id: r.campaign_id ?? null, campaign: r.campaign_name ?? null,
          adset_id: r.adset_id ?? null, adset: r.adset_name ?? null, ad_id: r.ad_id, ad: r.ad_name ?? null,
          spend: Number(r.spend) || 0, impressions: Number(r.impressions) || 0, clicks: Number(r.clicks) || 0,
          meta_leads: leadsFromActions(r.actions), currency: r.account_currency ?? null,
        });
      }
    });
    tx(data);
    rows += data.length;
  }
  return rows;
}

// amoCRM system statuses: 142 = успешно реализовано, 143 = закрыто и не реализовано.
const AMO_WON = 142;
const AMO_LOST = 143;

export function crmOutcomes(crmCfg, { fetchImpl = fetch } = {}) {
  if (crmCfg?.type === "amocrm") {
    const base = crmCfg.base_url.replace(/\/$/, "");
    return async (ids) => {
      const out = {};
      for (let i = 0; i < ids.length; i += 200) {
        const url = new URL(`${base}/api/v4/leads`);
        for (const id of ids.slice(i, i + 200)) url.searchParams.append("filter[id][]", id);
        url.searchParams.set("limit", "250");
        const res = await fetchImpl(url, { headers: { Authorization: `Bearer ${crmCfg.access_token}` }, signal: AbortSignal.timeout(30000) });
        if (res.status === 204) continue;
        if (!res.ok) throw new Error(`amoCRM: HTTP ${res.status}`);
        const data = await res.json();
        for (const l of data._embedded?.leads ?? []) {
          out[String(l.id)] = {
            status: l.status_id === AMO_WON ? "won" : l.status_id === AMO_LOST ? "lost" : "open",
            price: Number(l.price) || 0,
          };
        }
      }
      return out;
    };
  }
  if (crmCfg?.type === "bitrix24") {
    const base = crmCfg.webhook_url.endsWith("/") ? crmCfg.webhook_url : crmCfg.webhook_url + "/";
    return async (ids) => {
      const out = {};
      // A converted lead is not a sale yet: the sale and its amount live on the deal created from it.
      const call = async (method, params) => {
        const res = await fetchImpl(`${base}${method}.json`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(params), signal: AbortSignal.timeout(30000) });
        const data = await res.json().catch(() => ({}));
        if (data.error) throw new Error(`Bitrix24 ${method}: ${data.error_description ?? data.error}`);
        if (!res.ok) throw new Error(`Bitrix24 ${method}: HTTP ${res.status}`);
        return data.result ?? [];
      };
      const sem = { S: "won", F: "lost" };
      for (let i = 0; i < ids.length; i += 50) {
        const part = ids.slice(i, i + 50);
        const leads = await call("crm.lead.list", { filter: { ID: part }, select: ["ID", "STATUS_SEMANTIC_ID", "OPPORTUNITY"] });
        for (const l of leads) out[String(l.ID)] = { status: sem[l.STATUS_SEMANTIC_ID] === "lost" ? "lost" : "open", price: 0 };
        const converted = leads.filter((l) => l.STATUS_SEMANTIC_ID === "S").map((l) => l.ID);
        if (converted.length) {
          const deals = await call("crm.deal.list", { filter: { LEAD_ID: converted }, select: ["ID", "LEAD_ID", "STAGE_SEMANTIC_ID", "OPPORTUNITY"] });
          for (const d of deals) {
            const cur = out[String(d.LEAD_ID)];
            const status = sem[d.STAGE_SEMANTIC_ID] ?? "open";
            if (!cur || status === "won" || cur.status !== "won") out[String(d.LEAD_ID)] = { status, price: status === "won" ? (cur?.status === "won" ? cur.price : 0) + (Number(d.OPPORTUNITY) || 0) : 0 };
          }
        }
        if (i + 50 < ids.length) await new Promise((r) => setTimeout(r, 600)); // Bitrix24 allows about 2 requests per second
      }
      return out;
    };
  }
  return null;
}

/** Refreshes CRM status for open leads (and recently closed ones, which can still change). */
export async function syncCrmOutcomes({ db, outcomes, maxAgeDays = 120, now = Date.now() }) {
  if (!outcomes) return 0;
  const nowSec = Math.floor(now / 1000);
  const rows = db.raw
    .prepare(`SELECT id, crm_id FROM leads WHERE crm_id IS NOT NULL AND received_at >= ?
      AND (crm_status IS NULL OR crm_status = 'open' OR crm_checked_at < ?)`)
    .all(nowSec - maxAgeDays * 86400, nowSec - 7 * 86400);
  if (!rows.length) return 0;
  const result = await outcomes(rows.map((r) => r.crm_id));
  const upd = db.raw.prepare("UPDATE leads SET crm_status = ?, crm_won = ?, crm_price = ?, crm_checked_at = ? WHERE id = ?");
  let n = 0;
  for (const r of rows) {
    const o = result[String(r.crm_id)];
    if (!o) continue;
    upd.run(o.status, o.status === "won" ? 1 : 0, o.price, nowSec, r.id);
    n++;
  }
  return n;
}
