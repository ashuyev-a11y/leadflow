import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export function openDb(file) {
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.exec(`
    CREATE TABLE IF NOT EXISTS leads (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      source      TEXT NOT NULL,
      external_id TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      name        TEXT,
      phone       TEXT,
      email       TEXT,
      campaign    TEXT,
      ad          TEXT,
      form        TEXT,
      payload     TEXT NOT NULL,          -- normalized lead as JSON
      score       INTEGER,
      summary     TEXT,
      crm_id      TEXT,
      status      TEXT NOT NULL DEFAULT 'new', -- new|delivered|failed
      error       TEXT,
      attempts    INTEGER NOT NULL DEFAULT 0,
      UNIQUE (source, external_id)
    );
    CREATE TABLE IF NOT EXISTS state (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ad_stats (             -- daily Meta stats per ad (Ads Analyst)
      date        TEXT NOT NULL,                      -- YYYY-MM-DD in the ad account's timezone
      account     TEXT NOT NULL,
      campaign_id TEXT, campaign TEXT,
      adset_id    TEXT, adset TEXT,
      ad_id       TEXT NOT NULL, ad TEXT,
      spend       REAL NOT NULL DEFAULT 0,
      impressions INTEGER NOT NULL DEFAULT 0,
      clicks      INTEGER NOT NULL DEFAULT 0,
      meta_leads  INTEGER NOT NULL DEFAULT 0,         -- leads as Meta counts them
      currency    TEXT,
      PRIMARY KEY (date, ad_id)
    );
  `);
  // Columns added later; added in place so existing client databases keep working.
  const have = new Set(db.prepare("PRAGMA table_info(leads)").all().map((c) => c.name));
  for (const [col, type] of Object.entries({
    ad_id: "TEXT", campaign_id: "TEXT",
    crm_status: "TEXT", crm_won: "INTEGER", crm_price: "REAL", crm_checked_at: "INTEGER",
    next_at: "INTEGER NOT NULL DEFAULT 0", // earliest time of the next CRM attempt
    alert_pending: "TEXT", alert_attempts: "INTEGER NOT NULL DEFAULT 0", // Telegram message that has not been delivered yet
  })) {
    if (!have.has(col)) db.exec(`ALTER TABLE leads ADD COLUMN ${col} ${type}`);
  }
  return {
    raw: db,
    /** Stores a lead once; returns its row id, or null if it was already known. */
    insertLead(lead) {
      const r = db
        .prepare(`INSERT OR IGNORE INTO leads (source, external_id, received_at, name, phone, email, campaign, ad, form, payload, ad_id, campaign_id)
          VALUES (@source, @external_id, @received_at, @name, @phone, @email, @campaign, @ad, @form, @payload, @ad_id, @campaign_id)`)
        .run({
          source: lead.source,
          external_id: lead.externalId,
          received_at: lead.receivedAt,
          name: lead.name ?? null,
          phone: lead.phone ?? null,
          email: lead.email ?? null,
          campaign: lead.campaign ?? null,
          ad: lead.ad ?? null,
          form: lead.form ?? null,
          payload: JSON.stringify(lead),
          ad_id: lead.adId ?? null,
          campaign_id: lead.campaignId ?? null,
        });
      return r.changes ? Number(r.lastInsertRowid) : null;
    },
    update(id, fields) {
      const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(", ");
      db.prepare(`UPDATE leads SET ${sets} WHERE id = @id`).run({ id, ...fields });
    },
    get(id) {
      return db.prepare("SELECT * FROM leads WHERE id = ?").get(id);
    },
    retryable(nowSec = Math.floor(Date.now() / 1000), maxAttempts = 8) {
      return db.prepare("SELECT * FROM leads WHERE (status = 'new' OR (status = 'failed' AND attempts < ? AND next_at <= ?)) ORDER BY id").all(maxAttempts, nowSec);
    },
    pendingAlerts(maxAttempts = 12) {
      return db.prepare("SELECT id, alert_pending, alert_attempts FROM leads WHERE alert_pending IS NOT NULL AND alert_attempts < ? ORDER BY id").all(maxAttempts);
    },
    getState(key, fallback = null) {
      return db.prepare("SELECT value FROM state WHERE key = ?").get(key)?.value ?? fallback;
    },
    setState(key, value) {
      db.prepare("INSERT INTO state (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
    },
    countSince(sinceSec) {
      return db.prepare("SELECT status, count(*) n FROM leads WHERE received_at >= ? GROUP BY status").all(sinceSec);
    },
    close() {
      db.close();
    },
  };
}
