export const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Telegram rejects messages over 4096 chars: split on line breaks, hard-cut a single huge line. */
export function chunks(text, max = 3900) {
  const out = [];
  let cur = "";
  for (const line of text.split("\n").flatMap((l) => (l.length > max ? l.match(new RegExp(`.{1,${max}}`, "gs")) : [l]))) {
    if (cur && cur.length + line.length + 1 > max) {
      out.push(cur);
      cur = "";
    }
    cur += (cur ? "\n" : "") + line;
  }
  if (cur) out.push(cur);
  return out;
}

export function telegram(cfg, { fetchImpl = fetch } = {}) {
  return {
    async send(html) {
      const errors = [];
      for (const chatId of cfg.chat_ids) {
        for (const part of chunks(html)) {
          try {
            const res = await fetchImpl(`https://api.telegram.org/bot${cfg.bot_token}/sendMessage`, {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ chat_id: chatId, text: part, parse_mode: "HTML", link_preview_options: { is_disabled: true } }),
              signal: AbortSignal.timeout(20000),
            });
            const body = await res.json().catch(() => ({}));
            if (!body.ok) throw new Error(body.description ?? String(res.status));
          } catch (e) {
            errors.push(`${chatId}: ${e.message}`);
            break;
          }
        }
      }
      if (errors.length) throw new Error(`Telegram: ${errors.join("; ")}`);
    },
  };
}

export function leadAlert(lead, { crmLink, score, summary, clientName }) {
  const lines = [
    `🔔 <b>Новая заявка</b>${clientName ? " · " + esc(clientName) : ""}`,
    lead.name && `👤 ${esc(lead.name)}`,
    lead.phone && `📞 ${esc(lead.phone)}`,
    lead.email && `✉️ ${esc(lead.email)}`,
    (lead.campaign || lead.ad) && `📣 ${esc([lead.campaign, lead.ad].filter(Boolean).join(" → "))}`,
    `🧭 Источник: ${esc(lead.source)}`,
    score != null && `⭐ Оценка AI: <b>${score}/10</b>`,
    summary && `💡 ${esc(summary)}`,
    crmLink && `🔗 <a href="${esc(crmLink)}">Открыть в CRM</a>`,
  ];
  return lines.filter(Boolean).join("\n");
}
