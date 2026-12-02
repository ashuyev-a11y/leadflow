import { test } from "node:test";
import assert from "node:assert/strict";

import { ConfigSchema } from "../src/config.js";
import { openDb } from "../src/db.js";
import { buildLead } from "../src/normalize.js";
import { leadFromMeta } from "../src/sources/meta.js";
import { leadFromForm } from "../src/sources/form.js";
import { syncAdStats, crmOutcomes, syncCrmOutcomes } from "../src/analytics/sync.js";
import { funnel } from "../src/analytics/report.js";
import { renderDashboard } from "../src/analytics/dashboard.js";
import { adviceText } from "../src/analytics/advice.js";
import { createApp } from "../src/app.js";

const quiet = { log() {}, warn() {}, error() {} };
const TOKEN = "d".repeat(24);

function cfg(extra = {}) {
  return {
    ...ConfigSchema.parse({
      client: { name: "Acme <Shop>", currency: "USD", timezone: "UTC" },
      sources: [{ type: "form", token: "f".repeat(20) }],
      digest: { ad_account_ids: ["111"], access_token: "ads" },
      analytics: { enabled: true, dashboard_token: TOKEN, days: 30 },
      ...extra,
    }),
    slug: "acme",
    db_path: ":memory:",
  };
}

const NOW = new Date("2026-12-07T12:00:00Z");
const day = (n) => new Date(NOW.getTime() - n * 86400000).toISOString().slice(0, 10);
const sec = (n) => Math.floor((NOW.getTime() - n * 86400000) / 1000);

/** Two campaigns: A — cheap leads that don't buy; B — pricier leads that buy. */
function seed(db) {
  const ins = db.raw.prepare(`INSERT INTO ad_stats (date, account, campaign_id, campaign, ad_id, ad, spend, impressions, clicks, meta_leads, currency)
    VALUES (?, 'act_111', ?, ?, ?, ?, ?, ?, ?, ?, 'USD')`);
  for (let d = 1; d <= 5; d++) {
    ins.run(day(d), "cA", "A: Дешёвые лиды", "adA", "Видео A", 20, 2000, 40, 4);
    ins.run(day(d), "cB", "B: Кейсы", "adB", "Карусель B", 30, 1500, 30, 2);
  }
  ins.run(day(60), "cB", "B: Кейсы", "adB", "Карусель B", 999, 1, 1, 0); // outside 30 days
  const add = (i, adId, campaignId, score, status, price = 0, ago = 2) => {
    const id = db.insertLead({ ...buildLead({ source: "meta", externalId: `L${i}`, answers: {}, campaign: campaignId === "cA" ? "A: Дешёвые лиды" : "B: Кейсы", ad: "x", receivedAt: sec(ago) }), adId, campaignId });
    db.update(id, { score, crm_id: String(1000 + i), status: "delivered", ...(status && { crm_status: status, crm_won: status === "won" ? 1 : 0, crm_price: price }) });
  };
  for (let i = 0; i < 20; i++) add(i, "adA", "cA", 4, i < 2 ? "lost" : null);
  for (let i = 20; i < 30; i++) add(i, "adB", "cB", 8, i < 23 ? "won" : null, 500);
  db.insertLead(buildLead({ source: "form", externalId: "site1", answers: {}, campaign: "spring", receivedAt: sec(1) })); // no ids
  db.insertLead(buildLead({ source: "test", externalId: "t", answers: {}, receivedAt: sec(1) })); // excluded
}

test("lead ad ids are captured from Meta leads and site form params", () => {
  const m = leadFromMeta({ id: "1", field_data: [], ad_id: "adA", campaign_id: "cA", campaign_name: "A" });
  assert.equal(m.adId, "adA");
  assert.equal(m.campaignId, "cA");
  const f = leadFromForm({ name: "X", ad_id: "adB", campaign_id: "cB" });
  assert.equal(f.adId, "adB");
  assert.ok(!("ad_id" in f.answers));
  const db = openDb(":memory:");
  const id = db.insertLead(m);
  assert.equal(db.get(id).ad_id, "adA");
});

test("funnel: spend from Meta, leads/qualified/sales/revenue from our data; CPL vs cost per sale", () => {
  const db = openDb(":memory:");
  seed(db);
  const f = funnel(db, { days: 30, level: "campaign", now: NOW, timeZone: "UTC" });
  const A = f.rows.find((r) => r.key === "cA");
  const B = f.rows.find((r) => r.key === "cB");
  assert.equal(A.spend, 100);
  assert.equal(A.leads, 20);
  assert.equal(A.cpl, 5);
  assert.equal(A.won, 0);
  assert.equal(A.cps, null);
  assert.equal(A.lost, 2);
  assert.equal(B.spend, 150, "row older than 30 days excluded");
  assert.equal(B.cpl, 15);
  assert.equal(B.qualified, 10);
  assert.equal(B.won, 3);
  assert.equal(B.revenue, 1500);
  assert.equal(B.cps, 50);
  assert.equal(B.roas, 10);
  assert.ok(f.rows.some((r) => r.key === "name:spring" && r.leads === 1), "site lead without ids grouped by campaign name");
  assert.equal(f.total.leads, 31, "test leads excluded");
  assert.equal(f.total.spend, 250);
  assert.equal(f.daily.length, 5);

  const byAd = funnel(db, { days: 30, level: "ad", now: NOW });
  assert.equal(byAd.rows.find((r) => r.key === "adB").name, "Карусель B");
});

test("sync: Meta per-ad daily stats upserted; amoCRM statuses mapped (142 won, 143 lost)", async () => {
  const db = openDb(":memory:");
  let params;
  const graph = { async list(p, q) { params = q; return [
    { date_start: day(1), campaign_id: "c1", campaign_name: "C1", ad_id: "a1", ad_name: "Ad1", spend: "12.5", impressions: "100", clicks: "5", actions: [{ action_type: "lead", value: "2" }, { action_type: "onsite_conversion.lead_grouped", value: "2" }], account_currency: "USD" },
  ]; } };
  assert.equal(await syncAdStats({ db, graph, accountIds: ["111"], days: 7, now: NOW }), 1);
  assert.equal(params.level, "ad");
  assert.equal(params.time_increment, "1");
  assert.deepEqual(params.time_range, { since: day(6), until: day(0) });
  await syncAdStats({ db, graph, accountIds: ["act_111"], days: 7, now: NOW });
  const row = db.raw.prepare("SELECT * FROM ad_stats").all();
  assert.equal(row.length, 1, "re-sync updates, doesn't duplicate");
  assert.equal(row[0].meta_leads, 2);

  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ _embedded: { leads: [
      { id: 1001, status_id: 142, price: 700 }, { id: 1002, status_id: 143, price: 0 }, { id: 1003, status_id: 555, price: 100 },
    ] } }) };
  };
  const outcomes = crmOutcomes({ type: "amocrm", base_url: "https://a.amocrm.ru", access_token: "T" }, { fetchImpl });
  for (const [i, crm] of [[1, "1001"], [2, "1002"], [3, "1003"]]) {
    const id = db.insertLead(buildLead({ source: "meta", externalId: `x${i}`, answers: {}, receivedAt: Math.floor(NOW / 1000) - 3600 }));
    db.update(id, { crm_id: crm });
  }
  assert.equal(await syncCrmOutcomes({ db, outcomes, now: NOW.getTime() }), 3);
  assert.match(decodeURIComponent(urls[0]), /filter\[id\]\[\]=1001&filter\[id\]\[\]=1002/);
  const st = db.raw.prepare("SELECT crm_id, crm_status, crm_won, crm_price FROM leads ORDER BY crm_id").all();
  assert.deepEqual(st.map((s) => [s.crm_status, s.crm_won, s.crm_price]), [["won", 1, 700], ["lost", 0, 0], ["open", 0, 100]]);
  assert.equal(await syncCrmOutcomes({ db, outcomes, now: NOW.getTime() }), 1, "only open deals are re-checked within a week");
});

test("dashboard: renders tiles, table, verdict badges, escapes HTML; advice text", () => {
  const db = openDb(":memory:");
  seed(db);
  const c = cfg();
  const f = funnel(db, { days: 30, now: NOW });
  const advice = { headline: "B продаёт, A — нет", actions: [{ action: "Перенести бюджет из A в B", why: "ROAS 10 против 0" }], campaigns: [{ name: "A: Дешёвые лиды", verdict: "stop", note: "0 продаж" }, { name: "B: Кейсы", verdict: "scale", note: "ROAS 10" }] };
  const html = renderDashboard({ f, advice, cfg: c, token: TOKEN, generatedAt: NOW });
  assert.match(html, /Acme &lt;Shop&gt;/);
  assert.match(html, /<div class="tl">Продажи<\/div><div class="tv">3<\/div>/);
  assert.match(html, /Остановить/);
  assert.match(html, /Масштабировать/);
  assert.match(html, /Перенести бюджет из A в B/);
  assert.match(html, /<svg viewBox/);
  assert.match(html, /prefers-color-scheme:dark/);
  const t = adviceText(f, advice, c);
  assert.match(t, /Расход 250 USD → лидов 31 → квал\. 10 → продаж 3/);
  assert.match(t, /⛔ остановить · A: Дешёвые лиды/);
});

test("app: dashboard route behind token; weekly analysis stored and sent", async () => {
  const sent = [];
  const db = openDb(":memory:");
  seed(db);
  const app = createApp({ ...cfg(), server: { port: 0, host: "127.0.0.1" } }, {
    db, crm: null, log: quiet, tg: { send: async (t) => sent.push(t) },
    adsGraph: { async list() { return []; } }, outcomes: null,
    funnelAdvice: async (f) => ({ headline: `Кампаний: ${f.rows.length}`, actions: [], campaigns: [] }),
    clock: () => NOW,
  });
  const r = await app.analytics.weekly();
  assert.match(r.text, /Кампаний: 3/);
  assert.equal(app.analytics.advice().headline, "Кампаний: 3");
  assert.equal(sent.length, 1);

  await new Promise((res) => app.server.listen(0, "127.0.0.1", res));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  try {
    const ok = await fetch(`${base}/dashboard/${TOKEN}?days=7&level=ad`);
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get("x-robots-tag"), "noindex");
    const html = await ok.text();
    assert.match(html, /Объявление/);
    assert.match(html, /Кампаний: 3/);
    assert.equal((await fetch(`${base}/dashboard/${"x".repeat(24)}`)).status, 404);
  } finally {
    await new Promise((res) => app.server.close(res));
  }
});

test("config: analytics requires a long token and ad account access", async () => {
  const fs = await import("node:fs");
  const os = await import("node:os");
  const path = await import("node:path");
  const { loadConfig } = await import("../src/config.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lfa-"));
  const file = path.join(dir, "x.yaml");
  const base = `client:\n  name: A\nsources:\n  - type: form\n    token: "${"f".repeat(20)}"\n`;
  fs.writeFileSync(file, base + "analytics:\n  enabled: true\n  dashboard_token: short\n");
  assert.throws(() => loadConfig(file), /dashboard_token/);
  fs.writeFileSync(file, base + `analytics:\n  enabled: true\n  dashboard_token: "${"d".repeat(20)}"\n`);
  assert.throws(() => loadConfig(file), /digest\.access_token/);
  fs.writeFileSync(file, base + `analytics:\n  enabled: true\n  dashboard_token: "${"d".repeat(20)}"\ndigest:\n  access_token: t\n  ad_account_ids: ["1"]\n`);
  assert.equal(loadConfig(file).analytics.enabled, true);
});

test("funnel accuracy: whole-day period in the client's timezone, name-only leads join their campaign, ROAS only in one currency", async () => {
  const { periodBounds } = await import("../src/analytics/report.js");
  const p = periodBounds(7, new Date("2026-12-07T12:00:00Z"), "Asia/Almaty"); // UTC+5
  assert.deepEqual([p.fromDay, p.toDay], ["2026-12-01", "2026-12-07"], "7 calendar days, not 8");
  assert.equal(p.fromSec, Date.parse("2026-11-30T19:00:00Z") / 1000, "leads are counted from local midnight of the first day");

  const db = openDb(":memory:");
  seed(db);
  db.insertLead(buildLead({ source: "form", externalId: "site2", answers: {}, campaign: "B: Кейсы", receivedAt: sec(1) })); // utm name only
  const f = funnel(db, { days: 30, level: "campaign", now: NOW, timeZone: "UTC" });
  assert.equal(f.rows.find((r) => r.key === "cB").leads, 11, "site lead joined the campaign with spend");
  assert.ok(!f.rows.some((r) => r.key === "name:B: Кейсы"));

  const kzt = funnel(db, { days: 30, now: NOW, revenueCurrency: "KZT" });
  assert.equal(kzt.rows.find((r) => r.key === "cB").roas, null, "USD spend vs KZT revenue without a rate → no ROAS");
  const rated = funnel(db, { days: 30, now: NOW, revenueCurrency: "KZT", currencyRate: 500 });
  assert.equal(rated.rows.find((r) => r.key === "cB").roas, 1500 / (150 * 500));

  db.raw.prepare("INSERT INTO ad_stats (date, account, campaign_id, campaign, ad_id, ad, spend, currency) VALUES (?, 'act_2', 'cE', 'E', 'adE', 'E', 10, 'EUR')").run(day(1));
  const mixed = funnel(db, { days: 30, now: NOW });
  assert.equal(mixed.mixedCurrencies, true);
  assert.equal(mixed.total.spend, null, "different currencies are not added up");
});

test("Bitrix24 outcomes: a converted lead is a sale only when its deal is won; errors are not swallowed", async () => {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const method = String(url).split("/").pop().replace(".json", "");
    calls.push(method);
    const body = JSON.parse(opts.body);
    if (method === "crm.lead.list") return { ok: true, json: async () => ({ result: [{ ID: "1", STATUS_SEMANTIC_ID: "S" }, { ID: "2", STATUS_SEMANTIC_ID: "S" }, { ID: "3", STATUS_SEMANTIC_ID: "F" }, { ID: "4", STATUS_SEMANTIC_ID: "P" }] }) };
    assert.deepEqual(body.filter.LEAD_ID, ["1", "2"]);
    return { ok: true, json: async () => ({ result: [{ ID: "10", LEAD_ID: "1", STAGE_SEMANTIC_ID: "S", OPPORTUNITY: "700" }, { ID: "11", LEAD_ID: "2", STAGE_SEMANTIC_ID: "P", OPPORTUNITY: "900" }] }) };
  };
  const out = await crmOutcomes({ type: "bitrix24", webhook_url: "https://b.bitrix24.kz/rest/1/x" }, { fetchImpl })(["1", "2", "3", "4"]);
  assert.deepEqual(out, { 1: { status: "won", price: 700 }, 2: { status: "open", price: 0 }, 3: { status: "lost", price: 0 }, 4: { status: "open", price: 0 } });
  const broken = crmOutcomes({ type: "bitrix24", webhook_url: "https://b.bitrix24.kz/rest/1/x" }, { fetchImpl: async () => ({ ok: true, json: async () => ({ error: "QUERY_LIMIT_EXCEEDED" }) }) });
  await assert.rejects(broken(["1"]), /QUERY_LIMIT_EXCEEDED/);
});
