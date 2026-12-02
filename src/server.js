import http from "node:http";
import crypto from "node:crypto";
import { leadFromForm } from "./sources/form.js";
import { verifySignature, leadgenIdsFromWebhook, fetchLead } from "./sources/meta.js";

const MAX_BODY = 256 * 1024;

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error("payload too large"), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseFields(raw, contentType = "") {
  const text = raw.toString("utf8");
  if (contentType.includes("application/json")) return JSON.parse(text || "{}");
  return Object.fromEntries(new URLSearchParams(text));
}

const safeEqual = (a = "", b = "") =>
  a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * Endpoints:
 *   GET  /health
 *   POST /hooks/form/<token>          — website forms
 *   GET  /hooks/meta                  — Meta webhook verification (hub.challenge)
 *   POST /hooks/meta                  — Meta leadgen webhook (signed)
 * Leads are acknowledged right away and processed in the background.
 */
export function makeServer({ cfg, pipeline, graph, dashboard, log = console }) {
  const forms = cfg.sources.filter((s) => s.type === "form");
  const meta = cfg.sources.find((s) => s.type === "meta" && s.app_secret);

  const json = (res, status, body, headers = {}) => {
    res.writeHead(status, { "Content-Type": "application/json", ...headers });
    res.end(JSON.stringify(body));
  };
  const hits = new Map(); // form token → timestamps of the last minute
  const overLimit = (src) => {
    const now = Date.now();
    const list = (hits.get(src.token) ?? []).filter((t) => now - t < 60000);
    list.push(now);
    hits.set(src.token, list);
    return list.length > src.rate_per_minute;
  };
  const cors = (req, src) => {
    const origin = req.headers.origin;
    return origin && src.allow_origins.includes(origin)
      ? { "Access-Control-Allow-Origin": origin, "Access-Control-Allow-Methods": "POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type", Vary: "Origin" }
      : {};
  };
  const background = (p) => p.catch((e) => log.error?.(`[${cfg.slug}] ${e.message}`));

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://local");
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true, client: cfg.slug });

      const dash = url.pathname.match(/^\/dashboard\/([A-Za-z0-9_-]+)$/);
      if (dash && req.method === "GET" && dashboard && cfg.analytics.enabled) {
        if (!safeEqual(dash[1], cfg.analytics.dashboard_token)) return json(res, 404, { ok: false });
        const days = [7, 30, 90].includes(Number(url.searchParams.get("days"))) ? Number(url.searchParams.get("days")) : cfg.analytics.days;
        const level = url.searchParams.get("level") === "ad" ? "ad" : "campaign";
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "Referrer-Policy": "no-referrer" });
        return res.end(dashboard({ days, level }));
      }

      const formMatch = url.pathname.match(/^\/hooks\/form\/([A-Za-z0-9_-]+)$/);
      if (formMatch && (req.method === "POST" || req.method === "OPTIONS")) {
        const src = forms.find((f) => safeEqual(f.token, formMatch[1]));
        if (!src) return json(res, 404, { ok: false });
        const headers = cors(req, src);
        if (req.method === "OPTIONS") {
          res.writeHead(204, headers);
          return res.end();
        }
        if (overLimit(src)) return json(res, 429, { ok: false }, headers);
        const fields = parseFields(await readBody(req), req.headers["content-type"]);
        if (!fields || typeof fields !== "object" || Array.isArray(fields)) return json(res, 422, { ok: false }, headers);
        if (fields[src.honeypot]) return json(res, 200, { ok: true }, headers); // honeypot field filled by bots
        background(pipeline.handle(leadFromForm(fields, src.name)));
        return json(res, 200, { ok: true }, headers);
      }

      if (url.pathname === "/hooks/meta" && meta) {
        if (req.method === "GET") {
          const ok = url.searchParams.get("hub.mode") === "subscribe" && Boolean(meta.verify_token) && safeEqual(url.searchParams.get("hub.verify_token") ?? "", meta.verify_token);
          res.writeHead(ok ? 200 : 403, { "Content-Type": "text/plain" });
          return res.end(ok ? url.searchParams.get("hub.challenge") : "forbidden");
        }
        if (req.method === "POST") {
          const raw = await readBody(req);
          if (!verifySignature(raw, req.headers["x-hub-signature-256"], meta.app_secret)) return json(res, 401, { ok: false });
          const ids = leadgenIdsFromWebhook(JSON.parse(raw.toString("utf8") || "{}"));
          json(res, 200, { ok: true });
          for (const id of ids) {
            background(fetchLead({ graph, leadgenId: id, sourceName: meta.name }).then((lead) => pipeline.handle(lead)));
          }
          return;
        }
      }
      json(res, 404, { ok: false });
    } catch (e) {
      json(res, e.status ?? 400, { ok: false });
    }
  });
}
