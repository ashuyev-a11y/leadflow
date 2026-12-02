import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { loadConfig, ConfigSchema } from "../src/config.js";
import { openDb } from "../src/db.js";
import { normalizePhone, buildLead, fieldDataToAnswers, answersText } from "../src/normalize.js";
import { graphClient, pollLeads, verifySignature, leadgenIdsFromWebhook } from "../src/sources/meta.js";
import { leadFromForm } from "../src/sources/form.js";
import { amoCrm } from "../src/crm/amocrm.js";
import { bitrix24 } from "../src/crm/bitrix24.js";
import { webhookCrm } from "../src/crm/webhook.js";
import { makePipeline } from "../src/pipeline.js";
import { leadsFromActions, fetchCampaignStats, digestText } from "../src/digest/insights.js";
import { setClaude } from "../src/ai/claude.js";
import { qualifyLead } from "../src/ai/qualify.js";
import { createApp } from "../src/app.js";

const quiet = { log() {}, warn() {}, error() {} };

function baseCfg(extra = {}) {
  return {
    ...ConfigSchema.parse({
      client: { name: "Test Co", business: "Строительство домов" },
      sources: [{ type: "form", token: "t".repeat(20) }],
      ...extra,
    }),
    slug: "test",
    db_path: ":memory:",
  };
}

/** Fake fetch: routes by URL substring, records calls. */
function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    const u = String(url);
    calls.push({ url: u, opts, body: opts.body ? JSON.parse(opts.body) : null });
    const route = routes.find(([m]) => u.includes(m));
    if (!route) throw new Error(`unexpected fetch ${u}`);
    const [status, body] = typeof route[1] === "function" ? route[1](u, opts) : route[1];
    return { ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body) };
  };
  fn.calls = calls;
  return fn;
}

test("config: YAML + ${ENV} expansion + defaults + validation errors", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lf-"));
  const file = path.join(dir, "acme.yaml");
  process.env.TEST_TG = "123:abc";
  fs.writeFileSync(file, `client:\n  name: Acme\nsources:\n  - type: form\n    token: "${"x".repeat(20)}"\ntelegram:\n  bot_token: "\${TEST_TG}"\n  chat_ids: ["1"]\n`);
  const cfg = loadConfig(file);
  assert.equal(cfg.slug, "acme");
  assert.equal(cfg.telegram.bot_token, "123:abc");
  assert.equal(cfg.client.timezone, "Asia/Almaty");
  assert.equal(cfg.qualification.enabled, false);
  fs.writeFileSync(file, "client:\n  name: Acme\nsources: []\n");
  assert.throws(() => loadConfig(file), /sources/);
});

test("normalize: phones, Meta field_data, names", () => {
  assert.equal(normalizePhone("8 (701) 123-45-67"), "+77011234567");
  assert.equal(normalizePhone("77011234567"), "+77011234567");
  assert.equal(normalizePhone("+1 415 555 0100"), "+14155550100");
  assert.equal(normalizePhone("нет"), null);
  const answers = fieldDataToAnswers([
    { name: "first_name", values: ["Айгуль"] }, { name: "last_name", values: ["Серикова"] },
    { name: "phone_number", values: ["87011234567"] }, { name: "EMAIL", values: ["A@B.KZ"] },
    { name: "город", values: ["Алматы"] },
  ]);
  const lead = buildLead({ source: "meta", externalId: 1, answers });
  assert.equal(lead.name, "Айгуль Серикова");
  assert.equal(lead.phone, "+77011234567");
  assert.equal(lead.email, "a@b.kz");
  assert.equal(answersText(lead), "город: Алматы");
});

test("meta: polling forms with filtering and paging", async () => {
  const lead = (id) => ({ id, created_time: "2026-12-01T10:00:00+0000", field_data: [{ name: "full_name", values: ["L" + id] }, { name: "phone_number", values: ["+77010000000"] }], campaign_name: "Дома", ad_name: "Видео 1" });
  const f = fakeFetch([
    ["/page1/leadgen_forms", [200, { data: [{ id: "f1", status: "ACTIVE" }, { id: "f2", status: "ARCHIVED" }] }]],
    ["/f1/leads", [200, { data: [lead("1")], paging: { next: "https://graph.facebook.com/next-page" } }]],
    ["next-page", [200, { data: [lead("2")] }]],
  ]);
  const graph = graphClient({ version: "v23.0", token: "tok", fetchImpl: f });
  const leads = await pollLeads({ graph, cfg: { name: "Meta", page_id: "page1", form_ids: [] }, sinceSec: 1700000000 });
  assert.deepEqual(leads.map((l) => l.externalId), ["1", "2"]);
  assert.equal(leads[0].campaign, "Дома");
  assert.equal(leads[0].form, "f1");
  const leadsCall = f.calls.find((c) => c.url.includes("/f1/leads"));
  assert.match(decodeURIComponent(leadsCall.url), /"operator":"GREATER_THAN","value":1700000000/);
  assert.match(leadsCall.url, /access_token=tok/);
  assert.ok(!f.calls.some((c) => c.url.includes("/f2/")), "archived forms are skipped");
});

test("meta: API errors surface with code", async () => {
  const graph = graphClient({ version: "v23.0", token: "t", fetchImpl: fakeFetch([["x", [400, { error: { message: "Invalid token", code: 190 } }]]]) });
  await assert.rejects(graph.get("x"), /Invalid token \(code 190\)/);
});

test("meta webhook: signature and payload", () => {
  const body = Buffer.from(JSON.stringify({ object: "page", entry: [{ changes: [{ field: "leadgen", value: { leadgen_id: 444 } }, { field: "feed", value: {} }] }] }));
  const sig = "sha256=" + crypto.createHmac("sha256", "s3cret").update(body).digest("hex");
  assert.ok(verifySignature(body, sig, "s3cret"));
  assert.ok(!verifySignature(body, sig, "other"));
  assert.ok(!verifySignature(body, undefined, "s3cret"));
  assert.deepEqual(leadgenIdsFromWebhook(JSON.parse(body)), ["444"]);
});

test("form: UTM to campaign, utm fields dropped from answers", () => {
  const l = leadFromForm({ name: "Иван", phone: "87019998877", comment: "Хочу дом", utm_campaign: "spring", utm_term: "ad7", utm_source: "ig" }, "Сайт");
  assert.equal(l.campaign, "spring");
  assert.equal(l.ad, "ad7");
  assert.equal(l.phone, "+77019998877");
  assert.ok(!("utm_campaign" in l.answers));
  assert.equal(l.source, "Сайт");
});

test("amoCRM: complex lead with contact, tags, note", async () => {
  const f = fakeFetch([
    ["/api/v4/contacts", [204, null]],
    ["/api/v4/leads/complex", [200, [{ id: 555, contact_id: 9 }]]],
    ["/api/v4/leads/555/notes", [200, {}]],
  ]);
  const crm = amoCrm({ base_url: "https://acme.amocrm.ru/", access_token: "T", pipeline_id: 11, status_id: 22, tags: ["leadflow"] }, { fetchImpl: f });
  const lead = buildLead({ source: "meta", externalId: 1, answers: { full_name: "Ann", phone: "+77010000001", "бюджет": "10 млн" } });
  const r = await crm.createDeal(lead, { title: "Ann · Spring", note: "Источник: meta" });
  assert.equal(r.id, "555");
  assert.equal(r.url, "https://acme.amocrm.ru/leads/detail/555");
  const [deal] = f.calls[1].body;
  assert.equal(f.calls[1].opts.headers.Authorization, "Bearer T");
  assert.equal(deal.pipeline_id, 11);
  assert.equal(deal.status_id, 22);
  assert.deepEqual(deal._embedded.tags.map((t) => t.name), ["leadflow", "meta"]);
  assert.equal(deal._embedded.contacts[0].custom_fields_values[0].values[0].value, "+77010000001");
  assert.match(f.calls[2].body[0].params.text, /бюджет: 10 млн/);
});

test("Bitrix24 and webhook targets", async () => {
  const fb = fakeFetch([["crm.lead.add.json", [200, { result: 77 }]]]);
  const b = bitrix24({ webhook_url: "https://acme.bitrix24.kz/rest/1/abc", source_id: "WEB" }, { fetchImpl: fb });
  const lead = buildLead({ source: "form", externalId: 2, answers: { name: "Bo", email: "bo@x.io" }, campaign: "c1" });
  const r = await b.createDeal(lead, { title: "Bo", note: "n" });
  assert.equal(r.url, "https://acme.bitrix24.kz/crm/lead/details/77/");
  assert.equal(fb.calls[0].body.fields.EMAIL[0].VALUE, "bo@x.io");
  assert.equal(fb.calls[0].body.fields.UTM_CAMPAIGN, "c1");

  const fw = fakeFetch([["hook.test", [200, { id: "x1" }]]]);
  const w = webhookCrm({ url: "https://hook.test/in", secret: "k" }, { fetchImpl: fw });
  await w.createDeal(lead, { title: "Bo", note: "n" });
  const sent = fw.calls[0];
  const expected = "sha256=" + crypto.createHmac("sha256", "k").update(sent.opts.body).digest("hex");
  assert.equal(sent.opts.headers["X-Leadflow-Signature"], expected);
});

test("pipeline: dedupe, AI score in note, CRM failure → alert once → retry → delivered", async () => {
  const cfg = baseCfg({ qualification: { enabled: true, criteria: "бюджет" } });
  const db = openDb(":memory:");
  let crmUp = false;
  const crmCalls = [];
  const crm = { async createDeal(lead, d) { crmCalls.push(d); if (!crmUp) throw new Error("503"); return { id: "D1", url: "https://crm/D1" }; } };
  const sent = [];
  const tg = { async send(html) { sent.push(html); } };
  const qualify = async () => ({ score: 8, summary: "Готов строить весной", next_step: "Позвонить сегодня", is_spam: false });
  const p = makePipeline({ cfg, db, crm, tg, qualify, log: quiet, backoffSec: [0, 0] });

  const lead = buildLead({ source: "meta", externalId: "L1", answers: { full_name: "Dana <b>", phone: "+77010000002" }, campaign: "Дома" });
  const r1 = await p.handle(lead);
  assert.equal(r1.error, "503");
  assert.equal(await p.handle(lead), null, "same lead is ignored");
  assert.equal(sent.length, 1);
  assert.match(sent[0], /⚠️ В CRM не попала/);
  assert.match(sent[0], /8\/10/);
  assert.match(sent[0], /Dana &lt;b&gt;/, "HTML is escaped");
  assert.match(crmCalls[0].note, /Оценка AI: 8\/10/);
  assert.match(crmCalls[0].note, /Следующий шаг: Позвонить сегодня/);

  crmUp = true;
  const retried = await p.retryFailed();
  assert.equal(retried[0].crm.id, "D1");
  assert.equal(db.get(r1.id).status, "delivered");
  assert.equal(sent.length, 2);
  assert.match(sent[1], /доставлена в CRM после повтора/);
  assert.match(sent[1], /https:\/\/crm\/D1/);
  assert.equal((await p.retryFailed()).length, 0);
});

test("pipeline: AI failure does not block delivery", async () => {
  const cfg = baseCfg({ qualification: { enabled: true } });
  const db = openDb(":memory:");
  const crm = { async createDeal() { return { id: "ok" }; } };
  const p = makePipeline({ cfg, db, crm, tg: null, qualify: async () => { throw new Error("rate limit"); }, log: quiet });
  const r = await p.handle(buildLead({ source: "form", externalId: "z", answers: { name: "Z" } }));
  assert.equal(r.crm.id, "ok");
  assert.equal(r.score, null);
});

test("qualify: Claude structured call shape (fake client)", async () => {
  let seen;
  setClaude({ beta: { messages: { async parse(p) { seen = p; return { stop_reason: "end_turn", parsed_output: { score: 12, summary: "s", next_step: "n", is_spam: false } }; } } } });
  const cfg = baseCfg({ qualification: { enabled: true, criteria: "Бюджет от 10 млн" } });
  const r = await qualifyLead(buildLead({ source: "meta", externalId: 1, answers: { "бюджет": "15 млн" } }), cfg);
  assert.equal(r.score, 10, "clamped to 0..10");
  assert.equal(seen.model, "claude-opus-5-5");
  assert.equal(seen.fallbacks, "default");
  assert.equal(seen.output_config.format.type, "json_schema");
  assert.match(seen.system, /Бюджет от 10 млн/);
  assert.match(seen.messages[0].content, /бюджет: 15 млн/);
});

test("digest: lead actions not double-counted, totals and text", async () => {
  assert.equal(leadsFromActions([{ action_type: "lead", value: "5" }, { action_type: "onsite_conversion.lead_grouped", value: "5" }, { action_type: "link_click", value: "40" }]), 5);
  const f = fakeFetch([["/act_99/insights", [200, { data: [
    { campaign_name: "A", spend: "100", impressions: "1000", clicks: "20", ctr: "2", actions: [{ action_type: "lead", value: "4" }], account_currency: "USD" },
    { campaign_name: "B", spend: "50", impressions: "500", clicks: "5", ctr: "1", account_currency: "USD" },
  ] }]]]);
  const graph = graphClient({ version: "v23.0", token: "t", fetchImpl: f });
  const rows = await fetchCampaignStats({ graph, accountIds: ["99"] });
  assert.equal(rows[0].cpl, 25);
  assert.equal(rows[1].leads, 0);
  const text = digestText(rows, { headline: "Кампания B без лидов", tips: ["Отключить B"] }, baseCfg(), "30.11.2026");
  assert.match(text, /Расход: <b>150 USD<\/b>/);
  assert.match(text, /Лидов: <b>4<\/b>/);
  assert.match(text, /CPL: <b>37,5 USD<\/b>/);
  assert.match(text, /— Отключить B/);
});

test("server: form endpoint, honeypot, wrong token, health, Meta verify + signed POST", async () => {
  const secret = "app-secret";
  const cfg = baseCfg({
    sources: [
      { type: "form", token: "f".repeat(24), name: "Сайт" },
      { type: "meta", page_access_token: "pt", form_ids: ["f1"], app_secret: secret, verify_token: "vt" },
    ],
    server: { port: 0 },
  });
  const delivered = [];
  const crm = { async createDeal(lead) { delivered.push(lead); return { id: String(delivered.length) }; } };
  const graph = { async get(id) { return { id, field_data: [{ name: "full_name", values: ["Meta Lead"] }], campaign_name: "C" }; } };
  const app = createApp(cfg, { db: openDb(":memory:"), crm, tg: null, graph, log: quiet });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${app.server.address().port}`;
  const wait = () => new Promise((r) => setTimeout(r, 50));
  try {
    assert.equal((await (await fetch(`${base}/health`)).json()).ok, true);

    let res = await fetch(`${base}/hooks/form/${"f".repeat(24)}`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "name=Ira&phone=87015550000&utm_campaign=x" });
    assert.equal(res.status, 200);
    res = await fetch(`${base}/hooks/form/${"f".repeat(24)}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: "Bot", website: "spam.com" }) });
    assert.equal(res.status, 200);
    res = await fetch(`${base}/hooks/form/${"g".repeat(24)}`, { method: "POST", body: "a=1" });
    assert.equal(res.status, 404);

    res = await fetch(`${base}/hooks/meta?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42`);
    assert.equal(await res.text(), "42");
    res = await fetch(`${base}/hooks/meta?hub.mode=subscribe&hub.verify_token=bad&hub.challenge=42`);
    assert.equal(res.status, 403);

    const body = JSON.stringify({ object: "page", entry: [{ changes: [{ field: "leadgen", value: { leadgen_id: "777" } }] }] });
    res = await fetch(`${base}/hooks/meta`, { method: "POST", body, headers: { "X-Hub-Signature-256": "sha256=bad" } });
    assert.equal(res.status, 401);
    const sig = "sha256=" + crypto.createHmac("sha256", secret).update(body).digest("hex");
    res = await fetch(`${base}/hooks/meta`, { method: "POST", body, headers: { "X-Hub-Signature-256": sig } });
    assert.equal(res.status, 200);

    await wait();
    assert.deepEqual(delivered.map((l) => l.name), ["Ira", "Meta Lead"], "honeypot submission dropped");
    assert.equal(delivered[0].campaign, "x");
  } finally {
    await new Promise((r) => app.server.close(r));
  }
});

test("pollMeta: uses saved cursor and drops duplicates across polls", async () => {
  const cfg = baseCfg({ sources: [{ type: "meta", page_access_token: "pt", form_ids: ["f1"] }] });
  const seenSince = [];
  const graph = {
    async list(p, params) {
      seenSince.push(params.filtering[0].value);
      return [{ id: "A", field_data: [{ name: "full_name", values: ["A"] }] }];
    },
  };
  const crm = { async createDeal() { return { id: "1" }; } };
  const app = createApp(cfg, { db: openDb(":memory:"), crm, tg: null, graph, log: quiet });
  const r1 = await app.pollMeta();
  const r2 = await app.pollMeta();
  assert.deepEqual([r1.new, r2.new], [1, 0]);
  assert.ok(seenSince[1] >= seenSince[0]);
});

test("reliability: interrupted lead is recovered, backoff, final give-up alert, no parallel double delivery", async () => {
  const cfg = baseCfg();
  const db = openDb(":memory:");
  let now = 1000;
  let up = false;
  let calls = 0;
  const sent = [];
  const crm = { async createDeal() { calls++; await new Promise((r) => setTimeout(r, 5)); if (!up) throw new Error("HTTP 502 <html><head><title>502 Bad Gateway</title></head>"); return { id: "D" + calls }; } };
  const p = makePipeline({ cfg, db, crm, tg: { async send(h) { sent.push(h); } }, log: quiet, backoffSec: [300, 900], clock: () => now });

  // stored but never delivered: the process died between insert and CRM call
  const lostId = db.insertLead(buildLead({ source: "meta", externalId: "lost", answers: { phone: "+77010000009" } }));
  up = true;
  const rec = await p.retryFailed();
  assert.equal(rec.length, 1);
  assert.equal(db.get(lostId).status, "delivered");

  up = false;
  calls = 0;
  sent.length = 0;
  const lead = buildLead({ source: "meta", externalId: "b1", answers: { phone: "+77010000008" } });
  const [a, b] = await Promise.all([p.handle(lead), p.retryFailed()]);
  assert.equal(calls, 1, "retry job running at the same moment does not deliver the same lead again");
  assert.ok(!sent[0].includes("<html>") && !sent[0].includes("<title>"), "CRM error page cannot break the Telegram message");
  assert.equal((await p.retryFailed()).length, 0, "inside the backoff window");
  now += 301;
  await p.retryFailed();
  now += 901;
  await p.retryFailed();
  assert.equal(calls, 3);
  assert.equal(db.get(a.id).status, "failed");
  assert.match(sent.at(-1), /так и не попала в CRM/);
  assert.equal(sent.length, 2, "first failure + final give-up, no noise in between");
  now += 999999;
  assert.equal((await p.retryFailed()).length, 0);
  await p.idle();
  assert.ok(b);
});

test("amoCRM: a failed note does not fail the deal (no duplicate deal on retry)", async () => {
  const f = fakeFetch([
    ["/api/v4/leads/complex", [200, [{ id: 501 }]]],
    ["/notes", [429, { title: "Too Many Requests" }]],
  ]);
  const crm = amoCrm({ base_url: "https://x.amocrm.ru", access_token: "T", tags: [], retry_delay_ms: 1 }, { fetchImpl: f });
  const r = await crm.createDeal(buildLead({ source: "meta", externalId: "1", answers: { phone: "+77010000001" } }), { title: "T", note: "N" });
  assert.equal(r.id, "501");
  assert.match(r.warning, /примечание не записалось/);
  assert.equal(f.calls.filter((c) => c.url.includes("/complex")).length, 1);
});

test("meta polling: one broken form does not hide other forms; cursor waits; team is alerted about a dead token", async () => {
  const cfg = baseCfg({ sources: [{ type: "meta", page_access_token: "pt", form_ids: ["bad", "good"] }] });
  const db = openDb(":memory:");
  const sent = [];
  let tokenDead = true;
  const graph = { async list(p) {
    if (p.startsWith("bad") && tokenDead) throw Object.assign(new Error("Meta API: Error validating access token (code 190)"), { code: 190 });
    return p.startsWith("good") ? [{ id: "g1", created_time: "2026-12-01T10:00:00+0000", field_data: [{ name: "phone_number", values: ["+77010000000"] }] }] : [];
  } };
  const app = createApp(cfg, { db, crm: null, tg: { async send(h) { sent.push(h); } }, graph, log: quiet });
  const r1 = await app.pollMeta();
  assert.equal(r1.new, 1, "lead of the healthy form is delivered");
  assert.equal(r1.errors.length, 1);
  assert.equal(db.getState("meta.last_poll"), null, "cursor not advanced after a partial failure");
  await app.pollMeta();
  assert.equal(sent.filter((s) => /не забираются/.test(s)).length, 1, "one alert, not one per minute");
  tokenDead = false;
  assert.equal((await app.pollMeta()).errors.length, 0);
  assert.ok(db.getState("meta.last_poll"));
  db.close();
});

test("site form: rate limit, CORS for listed origins, custom honeypot, odd JSON values; Meta webhook needs a verify token", async () => {
  assert.throws(() => loadConfigFromObject({ sources: [{ type: "meta", page_access_token: "pt", app_secret: "s" }] }), /verify_token/);
  const token = "f".repeat(24);
  const cfg = baseCfg({ sources: [{ type: "form", token, honeypot: "hp_field", rate_per_minute: 3, allow_origins: ["https://shop.example"] }] });
  const got = [];
  const app = createApp(cfg, { db: openDb(":memory:"), crm: { async createDeal(l) { got.push(l); return { id: "1" }; } }, tg: null, log: quiet });
  await new Promise((r) => app.server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${app.server.address().port}/hooks/form/${token}`;
  try {
    let res = await fetch(url, { method: "OPTIONS", headers: { Origin: "https://shop.example" } });
    assert.equal(res.status, 204);
    assert.equal(res.headers.get("access-control-allow-origin"), "https://shop.example");
    res = await fetch(url, { method: "OPTIONS", headers: { Origin: "https://evil.example" } });
    assert.equal(res.headers.get("access-control-allow-origin"), null);
    const post = (body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://shop.example" }, body: JSON.stringify(body) });
    assert.equal((await post({ name: "Ира", phone: "87015550000", website: "https://my-company.kz", utm_campaign: ["a", 1], ad_id: 123 })).status, 200);
    assert.equal((await post({ name: "Bot", hp_field: "x" })).status, 200);
    assert.equal((await post({ name: "Олег", phone: "87015550001" })).status, 200);
    assert.equal((await post({ name: "Flood" })).status, 429);
    await new Promise((r) => setTimeout(r, 80));
    assert.deepEqual(got.map((l) => l.name), ["Ира", "Олег"], "a real 'website' field is kept, the honeypot is dropped");
    assert.equal(got[0].adId, "123");
  } finally {
    await app.stop();
  }
});

function loadConfigFromObject(extra) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "lf-")), "c.yaml");
  fs.writeFileSync(f, JSON.stringify({ client: { name: "T" }, ...extra }));
  return loadConfig(f);
}

test("finishing touches: undelivered Telegram alert is re-sent, amoCRM reuses a contact by phone, Meta rate limit pauses polling", async () => {
  // Telegram down on the first try
  const db = openDb(":memory:");
  let tgUp = false;
  const sent = [];
  const tg = { async send(h) { if (!tgUp) throw new Error("429"); sent.push(h); } };
  const p = makePipeline({ cfg: baseCfg(), db, crm: null, tg, log: quiet });
  await p.handle(buildLead({ source: "form", externalId: "t1", answers: { name: "Аня", phone: "+77010000003" } }));
  assert.equal(sent.length, 0);
  await p.retryFailed();
  tgUp = true;
  await p.retryFailed();
  await p.retryFailed();
  assert.equal(sent.length, 1, "sent once Telegram is back, and only once");
  assert.match(sent[0], /Аня/);

  // amoCRM contact lookup
  const f = fakeFetch([
    ["/api/v4/contacts", [200, { _embedded: { contacts: [{ id: 77, custom_fields_values: [{ field_code: "PHONE", values: [{ value: "8 (701) 000-00-03" }] }] }] } }]],
    ["/api/v4/leads/complex", [200, [{ id: 900 }]]],
    ["/notes", [200, {}]],
  ]);
  await amoCrm({ base_url: "https://x.amocrm.ru", access_token: "T", tags: [] }, { fetchImpl: f }).createDeal(buildLead({ source: "meta", externalId: "2", answers: { phone: "+77010000003" } }), { title: "T", note: "N" });
  assert.deepEqual(f.calls.find((c) => c.url.includes("/complex")).body[0]._embedded.contacts, [{ id: 77 }]);

  // Meta rate limit
  let now = new Date("2026-12-01T10:00:00Z");
  let calls = 0;
  const graph = { async list() { calls++; throw Object.assign(new Error("Meta API: rate limit (code 4)"), { code: 4 }); } };
  const app = createApp(baseCfg({ sources: [{ type: "meta", page_access_token: "pt", form_ids: ["f"] }] }), { db: openDb(":memory:"), crm: null, tg: null, graph, log: quiet, clock: () => now });
  await app.pollMeta();
  assert.equal((await app.pollMeta()).paused, true);
  assert.equal(calls, 1, "no requests during the pause");
  now = new Date(now.getTime() + 16 * 60000);
  await app.pollMeta();
  assert.equal(calls, 2);
});
