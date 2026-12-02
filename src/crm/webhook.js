import crypto from "node:crypto";

// Generic target: POSTs the lead as JSON (for Make/n8n/Zapier or a client's own system).
// With `secret`, adds X-Leadflow-Signature: sha256=<hmac of body>.

export function webhookCrm(cfg, { fetchImpl = fetch } = {}) {
  return {
    name: "Webhook",
    async createDeal(lead, { title, note }) {
      const body = JSON.stringify({ title, note, lead });
      const headers = { "Content-Type": "application/json" };
      if (cfg.secret) {
        headers["X-Leadflow-Signature"] = "sha256=" + crypto.createHmac("sha256", cfg.secret).update(body).digest("hex");
      }
      const res = await fetchImpl(cfg.url, { method: "POST", headers, body, signal: AbortSignal.timeout(30000) });
      if (!res.ok) throw new Error(`Webhook: HTTP ${res.status}`);
      const data = await res.json().catch(() => ({}));
      return { id: data.id ? String(data.id) : "sent", url: data.url ?? null };
    },
  };
}
