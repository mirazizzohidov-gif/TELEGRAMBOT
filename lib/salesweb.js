// Dashboard "💰 Savdo": davr bo'yicha sotuv, tannarx, foyda, marja, kunlar, eng ko'p sotilganlar,
// kategoriyalar. Davr: 1 (bugun) | 3 | 5 | 7 | 15 | 30 kun | month (oy boshidan). 5 daqiqa keshlanadi.
import { salesByPayment, salesRange } from './sales.js';
import { errText } from './util.js';
import * as db from './store.js';

const DAY = 86400000;
const day = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);

export function periodRange(p, now = Date.now()) {
  const till = day(now);
  if (p === 'month') return { from: `${till.slice(0, 8)}01`, till, label: 'Oy boshidan' };
  const d = [1, 3, 5, 7, 15, 30].includes(Number(p)) ? Number(p) : 7;
  return { from: day(now - (d - 1) * DAY), till, label: d === 1 ? 'Bugun' : `${d} kun` };
}

// solishtirish: oldingi xuddi shunday uzunlikdagi davr
export function prevRange(from, till) {
  const len = Math.round((Date.parse(`${till}T12:00:00+05:00`) - Date.parse(`${from}T12:00:00+05:00`)) / DAY) + 1;
  const pTill = day(Date.parse(`${from}T12:00:00+05:00`) - DAY);
  return { from: day(Date.parse(`${pTill}T12:00:00+05:00`) - (len - 1) * DAY), till: pTill, len };
}

function summarize(r) {
  const rows = r.rows || [];
  const sum = (f, list = rows) => list.reduce((a, x) => a + n(x[f]), 0);
  const net = sum('net');
  const cost = sum('cost');
  const noCost = rows.filter((x) => n(x.net) > 0 && n(x.cost) <= 0);
  return {
    net,
    cost,
    profit: net - cost,
    margin: pct(net - cost, net),
    discount: n(r.totals?.discount),
    sold: sum('sold'),
    kinds: rows.length,
    no_cost: { count: noCost.length, net: sum('net', noCost) },
    src: { kirim: rows.filter((x) => x.src === 'kirim').length, tanarx: rows.filter((x) => x.src === 'tanarx').length },
  };
}

// Shown at once from the last result: up to 5 minutes old as is, older one while a new one is read in
// the background (one read per period at a time, however many pages ask).
const FRESH_MS = 5 * 60000;
const KEEP = 26 * 3600;
const jobs = new Map();
function build(period, key) {
  let p = jobs.get(key);
  if (!p) {
    p = buildView(period, key).finally(() => jobs.delete(key));
    p.catch((e) => console.error(`salesweb ${period}: ${errText(e)}`));
    jobs.set(key, p);
  }
  return p;
}

// Oldindan tayyorlash (lib/tahlil.js warmTahlil): natija yo'q yoki maxAge'dan eski bo'lsa qayta o'qiladi
export async function warmSales(period, maxAge) {
  const { from, till } = periodRange(period);
  const key = `${db.K.flag('salesweb')}:${from}:${till}`;
  const c = await db.redis().get(key).catch(() => null);
  if (c?.ok && Date.now() - Number(c.at || 0) < maxAge) return false;
  await build(period, key);
  return true;
}

export async function salesView(period = '7', { fresh = false } = {}) {
  const { from, till } = periodRange(period);
  const key = `${db.K.flag('salesweb')}:${from}:${till}`;
  if (!fresh) {
    const c = await db.redis().get(key).catch(() => null);
    if (c?.ok) {
      if (Date.now() - Number(c.at || 0) < FRESH_MS) return c;
      build(period, key).catch(() => {});
      return { ...c, stale: true };
    }
  }
  return build(period, key);
}

async function buildView(period, key) {
  const { from, till, label } = periodRange(period);
  const { from: pFrom, till: pTill } = prevRange(from, till);
  const [cur, prev, pay] = await Promise.all([
    salesRange(from, till),
    salesRange(pFrom, pTill).catch(() => null),
    salesByPayment(from, till).catch((e) => ({ error: errText(e).slice(0, 200) })),
  ]);
  const rows = cur.rows || [];
  const cats = new Map();
  for (const x of rows) {
    const k = x.category || 'Boshqa';
    const c = cats.get(k) || { name: k, net: 0, profit: 0, sold: 0 };
    c.net += n(x.net);
    c.profit += n(x.profit);
    c.sold += n(x.sold);
    cats.set(k, c);
  }
  const top = (f) =>
    [...rows]
      .sort((a, b) => n(b[f]) - n(a[f]))
      .slice(0, 15)
      .map((x) => ({ name: x.name, sold: n(x.sold), net: n(x.net), cost: n(x.cost), profit: n(x.profit), src: x.src }));
  const out = {
    ok: true,
    period: String(period),
    label,
    from,
    till,
    prev: prev ? { from: pFrom, till: pTill, ...summarize(prev) } : null,
    ...summarize(cur),
    days: (cur.days || []).map((d) => ({ ...d, margin: pct(d.profit, d.net) })),
    top_net: top('net'),
    top_sold: top('sold'),
    no_cost: { ...summarize(cur).no_cost, list: rows.filter((x) => n(x.net) > 0 && n(x.cost) <= 0).sort((a, b) => n(b.net) - n(a.net)).slice(0, 20).map((x) => ({ name: x.name, net: n(x.net), sold: n(x.sold) })) },
    pay: Array.isArray(pay) ? pay : [],
    pay_error: Array.isArray(pay) ? null : pay?.error || null,
    cats: [...cats.values()].sort((a, b) => b.net - a.net).slice(0, 15).map((c) => ({ ...c, margin: pct(c.profit, c.net) })),
    at: Date.now(),
  };
  await db.redis().set(key, out, { ex: KEEP }).catch(() => {});
  return out;
}
