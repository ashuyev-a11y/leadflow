// Usage: node src/index.js clients/<client>.yaml
// Secrets come from the environment (systemd EnvironmentFile=clients/<client>.env).
import "dotenv/config";
import path from "node:path";
import { loadConfig } from "./config.js";
import { createApp } from "./app.js";

const file = process.argv[2];
if (!file) {
  console.error("Укажите конфиг клиента: node src/index.js clients/<client>.yaml");
  process.exit(1);
}
const cfg = loadConfig(path.resolve(file));
const app = createApp(cfg);
await app.start();
console.log(`[${cfg.slug}] Leadflow запущен на ${cfg.server.host}:${cfg.server.port}`);

const stop = async () => {
  await app.stop();
  process.exit(0);
};
process.once("SIGINT", stop);
process.once("SIGTERM", stop);
