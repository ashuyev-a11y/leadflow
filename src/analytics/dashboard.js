// Server-rendered dashboard: no JS framework, no external assets, works on a phone.

const esc = (s = "") => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const num = (v, d = 0) => (v == null || Number.isNaN(v) ? "—" : Number(v).toLocaleString("ru-RU", { maximumFractionDigits: d, minimumFractionDigits: 0 }));
const VERDICT = { scale: ["Масштабировать", "ok"], keep: ["Оставить", "neutral"], fix: ["Исправить", "warn"], stop: ["Остановить", "bad"] };

function chart(daily) {
  if (!daily.length) return `<p class="muted">Нет данных за период.</p>`;
  const W = 720, H = 180, pad = 28;
  const maxS = Math.max(...daily.map((d) => d.spend), 1);
  const maxL = Math.max(...daily.map((d) => d.leads), 1);
  const bw = (W - pad * 2) / daily.length;
  const bars = daily.map((d, i) => {
    const h = ((H - pad * 2) * d.spend) / maxS;
    return `<rect x="${pad + i * bw + 1}" y="${H - pad - h}" width="${Math.max(bw - 2, 1)}" height="${h}" rx="2" class="bar"><title>${esc(d.date)}: расход ${num(d.spend)}</title></rect>`;
  }).join("");
  const pts = daily.map((d, i) => `${pad + i * bw + bw / 2},${H - pad - ((H - pad * 2) * d.leads) / maxL}`).join(" ");
  const dots = daily.map((d, i) => `<circle cx="${pad + i * bw + bw / 2}" cy="${H - pad - ((H - pad * 2) * d.leads) / maxL}" r="3" class="dot"><title>${esc(d.date)}: лидов ${d.leads}</title></circle>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Расход и лиды по дням">
    <line x1="${pad}" y1="${H - pad}" x2="${W - pad}" y2="${H - pad}" class="axis"/>
    ${bars}<polyline points="${pts}" class="line"/>${dots}
    <text x="${pad}" y="${H - 8}" class="lbl">${esc(daily[0].date)}</text>
    <text x="${W - pad}" y="${H - 8}" class="lbl" text-anchor="end">${esc(daily.at(-1).date)}</text>
  </svg>
  <div class="legend"><span><i class="sw bar"></i>Расход</span><span><i class="sw line"></i>Лиды</span></div>`;
}

export function renderDashboard({ f, advice, cfg, token, generatedAt = new Date() }) {
  const t = f.total;
  const cur = esc(t.currency ?? cfg.client.currency);
  const tile = (label, value, sub = "") => `<div class="tile"><div class="tl">${label}</div><div class="tv">${value}</div>${sub ? `<div class="ts">${sub}</div>` : ""}</div>`;
  const link = (days, level, label, active) => `<a class="${active ? "on" : ""}" href="?days=${days}&level=${level}">${label}</a>`;
  const verdicts = new Map((advice?.campaigns ?? []).map((c) => [c.name, c.verdict]));
  const rows = f.rows.map((r) => {
    const v = verdicts.get(r.name);
    return `<tr>
      <td class="name">${esc(r.name)}${v && f.level === "campaign" ? ` <span class="badge ${VERDICT[v][1]}">${VERDICT[v][0]}</span>` : ""}</td>
      <td>${num(r.spend)}</td><td>${num(r.clicks)}</td><td>${num(r.ctr, 2)}%</td><td>${r.leads}</td><td>${num(r.cpl)}</td>
      <td>${r.qualified}</td><td>${num(r.cpq)}</td><td>${r.won}</td><td>${num(r.cps)}</td><td>${num(r.revenue)}</td><td>${num(r.roas, 2)}</td>
    </tr>`;
  }).join("");

  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Реклама · ${esc(cfg.client.name)}</title><meta name="robots" content="noindex">
<style>
:root{--bg:#f6f5f1;--card:#fff;--fg:#1b1b1f;--muted:#6b6b76;--line:#e4e2da;--acc:#e4572e;--acc2:#2b2a8c;--ok:#1e7a52;--warn:#b7791f;--bad:#c53030}
@media (prefers-color-scheme:dark){:root{--bg:#141418;--card:#1e1e24;--fg:#f2f2f4;--muted:#9a9aa6;--line:#2d2d35;--acc:#ff7a52;--acc2:#a5a4ff;--ok:#4cc38a;--warn:#f0b351;--bad:#f87171}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:15px/1.45 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
main{max-width:1180px;margin:0 auto;padding:20px 16px 40px}h1{font-size:22px;margin:0 0 4px}.muted{color:var(--muted)}
nav{display:flex;flex-wrap:wrap;gap:8px;margin:14px 0}nav a{padding:6px 12px;border:1px solid var(--line);border-radius:999px;color:var(--fg);text-decoration:none;background:var(--card)}nav a.on{background:var(--fg);color:var(--bg);border-color:var(--fg)}
.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0}.tile{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 14px}
.tl{color:var(--muted);font-size:13px}.tv{font-size:24px;font-weight:700;margin-top:2px}.ts{color:var(--muted);font-size:12px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:14px;margin:12px 0}
svg{width:100%;height:auto}.bar{fill:var(--acc);opacity:.75}.line{fill:none;stroke:var(--acc2);stroke-width:2.5}.dot{fill:var(--acc2)}.axis{stroke:var(--line)}.lbl{fill:var(--muted);font-size:11px}
.legend{display:flex;gap:16px;color:var(--muted);font-size:13px}.sw{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:6px;vertical-align:-1px}.sw.bar{background:var(--acc)}.sw.line{background:var(--acc2)}
.tablewrap{overflow-x:auto}table{border-collapse:collapse;width:100%;min-width:900px;font-variant-numeric:tabular-nums}th,td{padding:8px 10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}
th{color:var(--muted);font-weight:600;font-size:13px}td.name,th.name{text-align:left;white-space:normal;min-width:220px}tfoot td{font-weight:700}
.badge{display:inline-block;font-size:11px;padding:2px 8px;border-radius:999px;margin-left:6px;border:1px solid}.badge.ok{color:var(--ok)}.badge.neutral{color:var(--muted)}.badge.warn{color:var(--warn)}.badge.bad{color:var(--bad)}
ul{margin:8px 0 0;padding-left:18px}li{margin:4px 0}
</style></head><body><main>
<h1>Реклама → продажи · ${esc(cfg.client.name)}</h1>
<div class="muted">${esc(f.period.fromDay)} — ${esc(f.period.toDay)} · обновлено ${esc(generatedAt.toLocaleString("ru-RU", { timeZone: cfg.client.timezone }))}</div>
<nav>${[7, 30, 90].map((d) => link(d, f.level, `${d} дней`, f.days === d)).join("")}
${link(f.days, "campaign", "Кампании", f.level === "campaign")}${link(f.days, "ad", "Объявления", f.level === "ad")}</nav>
<section class="tiles">
${tile("Расход", `${num(t.spend)} ${cur}`)}
${tile("Лиды", num(t.leads), `CPL ${num(t.cpl)} ${cur}`)}
${tile("Квалифицированные", num(t.qualified), `${t.leads ? num((t.qualified * 100) / t.leads) : "—"}% от лидов`)}
${tile("Продажи", num(t.won), `цена продажи ${num(t.cps)} ${cur}`)}
${tile("Выручка", `${num(t.revenue)}`, `ROAS ${num(t.roas, 2)}`)}
</section>
<section class="card"><b>По дням</b>${chart(f.daily)}</section>
${advice ? `<section class="card"><b>💡 ${esc(advice.headline)}</b><ul>${advice.actions.map((a) => `<li>${esc(a.action)} <span class="muted">— ${esc(a.why)}</span></li>`).join("")}</ul></section>` : ""}
<section class="card tablewrap"><table>
<thead><tr><th class="name">${f.level === "ad" ? "Объявление" : "Кампания"}</th><th>Расход</th><th>Клики</th><th>CTR</th><th>Лиды</th><th>CPL</th><th>Квал.</th><th>Цена квал.</th><th>Продажи</th><th>Цена продажи</th><th>Выручка</th><th>ROAS</th></tr></thead>
<tbody>${rows || `<tr><td class="name muted" colspan="12">Нет данных за период</td></tr>`}</tbody>
<tfoot><tr><td class="name">Итого</td><td>${num(t.spend)}</td><td>${num(t.clicks)}</td><td>${num(t.ctr, 2)}%</td><td>${t.leads}</td><td>${num(t.cpl)}</td><td>${t.qualified}</td><td>${num(t.cpq)}</td><td>${t.won}</td><td>${num(t.cps)}</td><td>${num(t.revenue)}</td><td>${num(t.roas, 2)}</td></tr></tfoot>
</table></section>
<p class="muted">Квалифицированные — AI-оценка лида 7+ из 10. Продажи и выручка — по статусу сделок в CRM. Лиды без ID объявления сгруппированы по названию кампании.</p>
</main></body></html>`;
}
