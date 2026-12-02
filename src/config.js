import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Values like "${AMO_TOKEN}" are taken from the environment, so secrets never live in the YAML.
function expandEnv(value) {
  if (typeof value === "string") {
    return value.replace(/\$\{([A-Z0-9_]+)\}/g, (_, name) => process.env[name] ?? "");
  }
  if (Array.isArray(value)) return value.map(expandEnv);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandEnv(v)]));
  }
  return value;
}

const MetaSource = z.object({
  type: z.literal("meta"),
  name: z.string().default("Meta Lead Ads"),
  page_access_token: z.string().min(1),
  form_ids: z.array(z.string()).default([]), // empty = all forms of the page
  page_id: z.string().optional(),
  poll_cron: z.string().default("* * * * *"),
  lookback_minutes: z.number().int().positive().default(60),
  app_secret: z.string().optional(), // enables the webhook endpoint
  verify_token: z.string().optional(),
});

const FormSource = z.object({
  type: z.literal("form"),
  name: z.string().default("Website form"),
  token: z.string().min(16), // URL secret: POST /hooks/form/<token>
  honeypot: z.string().default("website"), // hidden field only bots fill; rename if the real form has such a field
  rate_per_minute: z.number().int().positive().default(30), // more than this is a flood, not customers
  allow_origins: z.array(z.string()).default([]), // sites allowed to post from the browser (CORS), e.g. https://example.com
});

const AmoCrm = z.object({
  type: z.literal("amocrm"),
  base_url: z.string().url(), // https://<subdomain>.amocrm.ru or https://<subdomain>.kommo.com
  access_token: z.string().min(1), // long-lived token from an amoCRM private integration
  pipeline_id: z.number().int().optional(),
  status_id: z.number().int().optional(),
  responsible_user_id: z.number().int().optional(),
  tags: z.array(z.string()).default([]),
});

const Bitrix24 = z.object({
  type: z.literal("bitrix24"),
  webhook_url: z.string().url(), // https://<portal>.bitrix24.kz/rest/<user>/<code>/
  source_id: z.string().default("WEB"),
  assigned_by_id: z.number().int().optional(),
});

const WebhookCrm = z.object({
  type: z.literal("webhook"),
  url: z.string().url(),
  secret: z.string().optional(),
});

export const ConfigSchema = z.object({
  client: z.object({
    name: z.string().min(1),
    timezone: z.string().default("Asia/Almaty"),
    currency: z.string().default("USD"),
    language: z.enum(["ru", "en", "kk"]).default("ru"),
    business: z.string().default(""), // a few sentences about the business, used by AI steps
  }),
  sources: z.array(z.discriminatedUnion("type", [MetaSource, FormSource])).min(1),
  crm: z.discriminatedUnion("type", [AmoCrm, Bitrix24, WebhookCrm]).optional(),
  telegram: z
    .object({ bot_token: z.string().min(1), chat_ids: z.array(z.string()).min(1) })
    .optional(),
  qualification: z
    .object({
      enabled: z.boolean().default(false),
      model: z.string().default("claude-opus-5-5"),
      criteria: z.string().default(""), // who is a good lead, in plain words
    })
    .prefault({}),
  digest: z
    .object({
      enabled: z.boolean().default(false),
      ad_account_ids: z.array(z.string()).default([]), // "act_123..." or "123..."
      access_token: z.string().default(""),
      cron: z.string().default("0 9 * * *"),
      advice: z.boolean().default(true),
      model: z.string().default("claude-opus-5-5"),
    })
    .prefault({}),
  // Ads Analyst: funnel ad → lead → qualified → sale. Uses digest.ad_account_ids / digest.access_token.
  analytics: z
    .object({
      enabled: z.boolean().default(false),
      dashboard_token: z.string().default(""), // GET /dashboard/<token>
      revenue_currency: z.string().optional(), // currency of deal amounts in the CRM, if it differs from the ad account's
      currency_rate: z.number().positive().optional(), // 1 unit of ad-account currency = N units of revenue currency
      days: z.number().int().default(30),
      ads_sync_cron: z.string().default("20 */3 * * *"),
      crm_sync_cron: z.string().default("45 * * * *"),
      weekly_cron: z.string().default("0 10 * * 1"),
    })
    .prefault({}),
  server: z.object({ port: z.number().int().default(8080), host: z.string().default("127.0.0.1") }).prefault({}),
  meta_api_version: z.string().default("v23.0"),
  db_path: z.string().optional(),
});

export function loadConfig(file) {
  const raw = YAML.parse(fs.readFileSync(file, "utf8"));
  const parsed = ConfigSchema.safeParse(expandEnv(raw));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  - ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`Ошибка в конфиге ${file}:\n${issues}`);
  }
  const cfg = parsed.data;
  for (const s of cfg.sources) {
    if (s.type === "meta" && s.app_secret && !s.verify_token) throw new Error(`Ошибка в конфиге ${file}: для вебхука Meta (app_secret) нужен непустой verify_token`);
  }
  if (cfg.analytics.enabled) {
    if (cfg.analytics.dashboard_token.length < 16) throw new Error(`Ошибка в конфиге ${file}: analytics.dashboard_token — минимум 16 символов`);
    if (!cfg.digest.access_token || !cfg.digest.ad_account_ids.length) throw new Error(`Ошибка в конфиге ${file}: для analytics нужны digest.access_token и digest.ad_account_ids`);
  }
  const slug = path.basename(file).replace(/\.ya?ml$/, "");
  cfg.slug = slug;
  cfg.db_path ??= path.join(process.env.DB_DIR || path.join(ROOT, "data"), `${slug}.db`);
  return cfg;
}
