// Funnel per campaign / ad for a period: spend → leads → qualified → sales → revenue.

const QUALIFIED_SCORE = 7;

const ymdIn = (timeZone) => {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  return (d) => f.format(d);
};

/**
 * The last `days` calendar days including today, in the client's timezone. Spend (stored per day)
 * and leads (stored per second) are cut on the same day boundaries so cost per lead is not skewed.
 */
export function periodBounds(days, now = new Date(), timeZone = "UTC") {
  const ymd = ymdIn(timeZone);
  const first = new Date(now.getTime() - (days - 1) * 86400000);
  const t = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }).formatToParts(first);
  const part = (k) => Number(t.find((p) => p.type === k).value);
  const midnight = Math.floor(first.getTime() / 1000) - part("hour") * 3600 - part("minute") * 60 - part("second");
  return { fromSec: midnight, toSec: Math.floor(now.getTime() / 1000) + 1, fromDay: ymd(first), toDay: ymd(now) };
}

function finish(r, { revenueCurrency, currencyRate } = {}) {
  const div = (a, b) => (b ? a / b : null);
  // Revenue and spend can only be compared in one currency; without a rate ROAS is not shown at all.
  const sameCurrency = !revenueCurrency || !r.currency || revenueCurrency === r.currency;
  const spendInRevenueCurrency = sameCurrency ? r.spend : currencyRate ? r.spend * currencyRate : null;
  return {
    ...r,
    cpl: div(r.spend, r.leads),
    cpq: div(r.spend, r.qualified),
    cps: div(r.spend, r.won),
    roas: spendInRevenueCurrency == null ? null : div(r.revenue, spendInRevenueCurrency),
    ctr: div(r.clicks * 100, r.impressions),
    lead_rate: div(r.won * 100, r.leads),
  };
}

/**
 * level: "campaign" | "ad". Spend comes from ad_stats; leads/qualified/won/revenue from our own
 * leads table joined by ad_id (falls back to campaign name for leads without ids).
 */
export function funnel(db, { days = 30, level = "campaign", now = new Date(), timeZone = "UTC", revenueCurrency, currencyRate } = {}) {
  const money = { revenueCurrency, currencyRate };
  const p = periodBounds(days, now, timeZone);
  const keyCol = level === "ad" ? "ad_id" : "campaign_id";
  const nameCol = level === "ad" ? "ad" : "campaign";

  const spendRows = db.raw
    .prepare(`SELECT ${keyCol} AS k, max(${nameCol}) AS name, max(campaign) AS campaign, sum(spend) spend, sum(impressions) impressions,
        sum(clicks) clicks, sum(meta_leads) meta_leads, max(currency) currency
      FROM ad_stats WHERE date >= ? AND date <= ? GROUP BY ${keyCol}`)
    .all(p.fromDay, p.toDay);

  const leadRows = db.raw
    .prepare(`SELECT coalesce(${keyCol}, 'name:' || coalesce(${nameCol}, '—')) AS k, max(${nameCol}) AS name, count(*) leads,
        sum(CASE WHEN score >= ${QUALIFIED_SCORE} THEN 1 ELSE 0 END) qualified,
        sum(CASE WHEN crm_won = 1 THEN 1 ELSE 0 END) won,
        sum(CASE WHEN crm_won = 1 THEN coalesce(crm_price, 0) ELSE 0 END) revenue,
        sum(CASE WHEN crm_status = 'lost' THEN 1 ELSE 0 END) lost
      FROM leads WHERE received_at >= ? AND received_at < ? AND source != 'test' GROUP BY k`)
    .all(p.fromSec, p.toSec);

  const map = new Map();
  const blank = (k, name) => ({ key: k, name: name ?? "—", campaign: null, spend: 0, impressions: 0, clicks: 0, meta_leads: 0, currency: null, leads: 0, qualified: 0, won: 0, lost: 0, revenue: 0 });
  for (const s of spendRows) map.set(s.k, { ...blank(s.k, s.name), ...s, key: s.k, name: s.name ?? "—" });
  // Leads that carry only a name (site forms with utm tags) join the row whose name matches exactly.
  const byName = new Map();
  for (const s of spendRows) if (s.name) byName.set(s.name, byName.has(s.name) ? null : s.k); // null = ambiguous name
  for (const l of leadRows) {
    const k = l.k.startsWith("name:") && byName.get(l.k.slice(5)) ? byName.get(l.k.slice(5)) : l.k;
    const row = map.get(k) ?? blank(k, l.name);
    for (const f of ["leads", "qualified", "won", "lost", "revenue"]) row[f] += l[f];
    if (row.name === "—" && l.name) row.name = l.name;
    map.set(k, row);
  }
  const rows = [...map.values()].map((r) => finish(r, money)).sort((a, b) => b.spend - a.spend || b.leads - a.leads);
  const currencies = new Set(rows.map((r) => r.currency).filter(Boolean));
  const total = finish(rows.reduce((t, r) => {
    for (const f of ["spend", "impressions", "clicks", "meta_leads", "leads", "qualified", "won", "lost", "revenue"]) t[f] += r[f];
    t.currency ??= r.currency;
    return t;
  }, blank("total", "Итого")), money);
  // Ad accounts in different currencies cannot be added up: money totals are hidden rather than wrong.
  const mixedCurrencies = currencies.size > 1;
  if (mixedCurrencies) Object.assign(total, { spend: null, cpl: null, cpq: null, cps: null, roas: null, currency: null });

  const daily = db.raw
    .prepare("SELECT date, sum(spend) spend FROM ad_stats WHERE date >= ? AND date <= ? GROUP BY date ORDER BY date")
    .all(p.fromDay, p.toDay);
  const ymd = ymdIn(timeZone);
  const perDay = new Map();
  for (const { received_at } of db.raw.prepare("SELECT received_at FROM leads WHERE received_at >= ? AND received_at < ? AND source != 'test'").all(p.fromSec, p.toSec)) {
    const d = ymd(new Date(received_at * 1000));
    perDay.set(d, (perDay.get(d) ?? 0) + 1);
  }
  const leadsDaily = [...perDay].map(([date, leads]) => ({ date, leads }));
  const byDay = new Map(daily.map((d) => [d.date, { date: d.date, spend: d.spend, leads: 0 }]));
  for (const l of leadsDaily) byDay.set(l.date, { date: l.date, spend: byDay.get(l.date)?.spend ?? 0, leads: l.leads });

  return { period: p, days, level, rows, total, mixedCurrencies, daily: [...byDay.values()].sort((a, b) => a.date.localeCompare(b.date)) };
}
