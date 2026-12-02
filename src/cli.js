// Ops commands for one client:
//   node src/cli.js check  clients/x.yaml   — validate config, ping CRM-less parts
//   node src/cli.js poll   clients/x.yaml   — poll Meta once now
//   node src/cli.js test   clients/x.yaml   — push a fake test lead through the whole chain
//   node src/cli.js digest clients/x.yaml   — send the ads digest now
//   node src/cli.js sync     clients/x.yaml — Ads Analyst: pull Meta stats + CRM deal statuses now
//   node src/cli.js analyze  clients/x.yaml [--send] — funnel analysis with AI actions
//   node src/cli.js dashboard clients/x.yaml > report.html — dashboard as a file (to send to a client)
import "dotenv/config";
import path from "node:path";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";
import { buildLead } from "./normalize.js";
import { runDigest } from "./digest/insights.js";
import { telegram } from "./notify/telegram.js";

const [cmd, file] = process.argv.slice(2);
if (!cmd || !file) {
  console.error("node src/cli.js <check|poll|test|digest|sync|analyze|dashboard> clients/<client>.yaml");
  process.exit(1);
}
const cfg = loadConfig(path.resolve(file));

if (cmd === "check") {
  console.log(`Конфиг ${cfg.slug} в порядке.`);
  console.log(`  Источники: ${cfg.sources.map((s) => s.type).join(", ")}`);
  console.log(`  CRM: ${cfg.crm?.type ?? "нет"} · Telegram: ${cfg.telegram ? "да" : "нет"} · AI-оценка: ${cfg.qualification.enabled ? "да" : "нет"} · Сводка: ${cfg.digest.enabled ? cfg.digest.cron : "нет"}`);
  console.log(`  Ads Analyst: ${cfg.analytics.enabled ? `да, дашборд /dashboard/${cfg.analytics.dashboard_token.slice(0, 4)}…` : "нет"}`);
  process.exit(0);
}

const app = createApp(cfg);
try {
  if (cmd === "poll") {
    console.log(await app.pollMeta());
  } else if (cmd === "test") {
    const lead = buildLead({
      source: "test",
      externalId: `test-${Date.now()}`,
      answers: { full_name: "Тестовый лид", phone_number: "+77000000000", "что вас интересует": "Проверка интеграции Leadflow" },
      campaign: "Тестовая кампания",
      ad: "Тестовое объявление",
    });
    console.log(await app.pipeline.handle(lead));
  } else if (cmd === "sync") {
    console.log(`Статистика Meta: ${await app.analytics.syncAds()} строк; статусы CRM обновлены: ${await app.analytics.syncCrm()}`);
  } else if (cmd === "analyze") {
    const r = await app.analytics.weekly({ send: process.argv.includes("--send") });
    console.log(r.text.replace(/<[^>]+>/g, ""));
  } else if (cmd === "dashboard") {
    process.stdout.write(app.analytics.dashboard({ days: cfg.analytics.days, level: "campaign" }));
  } else if (cmd === "digest") {
    const r = await runDigest({ cfg, tg: cfg.telegram ? telegram(cfg.telegram) : null });
    console.log(r.text.replace(/<[^>]+>/g, ""));
  } else {
    console.error(`Неизвестная команда: ${cmd}`);
    process.exitCode = 1;
  }
} finally {
  app.db.close();
}
