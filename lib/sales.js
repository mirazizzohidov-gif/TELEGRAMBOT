// Sales numbers from BITO's Integration API reports (docs.bito.uz/api/report-sales.html — "/reports/...",
// plural), and what is built on them:
// - "📉 Sotilmayotganlar": in stock, but not sold for N days (money lying on the shelf) -> discount idea
// - "🛒 Buyurtma qilish kerak": selling fast, stock lasts only a few days -> order before it runs out
// - "📈 Haftalik hisobot": last week vs the week before, profit (owner), categories, slow movers, AI summary
//
// Sales: POST /reports/trade/by-product/pagin — one row per sold line ({ amount, total_price, product })
// or per product ({ product_id, items_sold, net_sales }); rows are added up per product either way.
// Unsold: POST /reports/sales/items/unsold-paging. BITO_SALES_PATH / BITO_UNSOLD_PATH (optional) are
// tried first; the path that answers is remembered.

import { aiEnabled, callGemini } from './ai.js';
import { bitoPost, formatPrice } from './bito.js';
import * as db from './store.js';
import { notifyAdmins } from './report.js';
import { tg } from './telegram.js';
import { channel2Owner } from './channel2.js';
import { clock, errText } from './util.js';
import { costMap, costOf } from './costs.js';

export const SALES_PATHS = ['/reports/trade/by-product/pagin', '/reports/trade/items/pagin'];
export const UNSOLD_PATHS = ['/reports/sales/items/unsold-paging'];
export const PAY_PATHS = ['/reports/sales/by-payment-method/pagin', '/reports/sales/by-payment-method/paging', '/reports/pos/sales/by-payment-method/paging', '/reports/sales/payment-method/pagin'];
const PAGE = 200;
const MAX_PAGES = 60;
// Sold lines: 90 days are 21 000+ lines (108 pages) — a cap of 60 silently left the older half out of the ABC.
const MAX_SALES_PAGES = 400;
const DAY = 86400000;

const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const tashkentDay = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const iso = (day, end) => `${day}T${end ? '23:59:59' : '00:00:00'}+05:00`;

const REPORTS = {
  sales: { env: 'BITO_SALES_PATH', paths: SALES_PATHS, key: () => db.K.salesPath },
  unsold: { env: 'BITO_UNSOLD_PATH', paths: UNSOLD_PATHS, key: () => `${db.K.salesPath}:unsold` },
  pay: { env: 'BITO_PAY_PATH', paths: PAY_PATHS, key: () => `${db.K.salesPath}:pay` },
};

async function reportPaths(kind) {
  const r = REPORTS[kind];
  const env = process.env[r.env];
  const saved = db.hasRedis() ? await db.redis().get(r.key()).catch(() => null) : null;
  return [...new Set([env, saved, ...r.paths].filter(Boolean))];
}

// One page; tries the paths until one answers (then remembered). Throws with what every path said.
async function reportPage(kind, payload) {
  const tried = [];
  for (const path of await reportPaths(kind)) {
    try {
      const data = await bitoPost(path, payload);
      if (db.hasRedis()) await db.redis().set(REPORTS[kind].key(), path).catch(() => {});
      return data;
    } catch (e) {
      tried.push(`${path}: ${e.details?.message || e.details?.http_status || errText(e)}`);
      // a path that exists but refuses (rights, bad request) is not "try the next form"
      if (e.details?.http_status && e.details.http_status !== 404 && !/not found|route/i.test(String(e.details.message))) break;
    }
  }
  throw Object.assign(new Error(`BITO ${kind === 'unsold' ? 'sotilmayotganlar' : 'sotuv'} hisobotini olib bo'lmadi (${tried.join('; ')})`), { tried });
}

// The body per docs (date_from / date_to) plus from_date / to_date to be safe.
const reportBody = (page, from, to) => ({ page, limit: PAGE, date_from: iso(from), date_to: iso(to, true), from_date: iso(from), to_date: iso(to, true) });

// { data: { list, total } } | { data: { data, total, total_amounts } } | { data: [...] } -> { list, total, totals }
export function reportList(data) {
  const list = Array.isArray(data) ? data : Array.isArray(data?.list) ? data.list : Array.isArray(data?.data) ? data.data : [];
  return { list, total: Number(data?.total) || 0, totals: data?.total_data || data?.total_amounts || null };
}

// All pages of a report for [from, till]. Page 1 gives the total; the rest are asked `par` at a time (the
// BITO gate in lib/bito.js still spaces the calls), not one after another. Calls onPage(list); returns the totals.
const PAR = 4;
async function rangePages(kind, from, till, onPage, par) {
  const first = reportList(await reportPage(kind, reportBody(1, from, till)));
  onPage(first.list);
  if (first.list.length < PAGE) return first;
  if (!first.total) {
    // no total: page by page until a short page
    for (let page = 2; page <= MAX_SALES_PAGES; page++) {
      const { list } = reportList(await reportPage(kind, reportBody(page, from, till)));
      onPage(list);
      if (list.length < PAGE) break;
    }
    return first;
  }
  const pages = Math.min(MAX_SALES_PAGES, Math.ceil(first.total / (first.list.length || PAGE)));
  for (let p = 2; p <= pages; p += par) {
    const batch = [];
    for (let q = p; q < p + par && q <= pages; q++) batch.push(reportPage(kind, reportBody(q, from, till)).then(reportList));
    for (const { list } of await Promise.all(batch)) onPage(list);
  }
  return first;
}

// BITO adds up the whole requested range again for EVERY page: a page of a 150-day range takes ~17 s, of a
// 7-day range ~2 s (measured 2026-12-23). So a range over two weeks is read week by week, newest first.
const CHUNK_DAYS = 7;
export function weekChunks(from, till) {
  const out = [];
  const at = (d) => Date.parse(`${d}T12:00:00+05:00`);
  for (let end = at(till); end >= at(from); end -= CHUNK_DAYS * DAY) {
    out.push([tashkentDay(Math.max(at(from), end - (CHUNK_DAYS - 1) * DAY)), tashkentDay(end)]);
  }
  return out;
}

// Runs fn over the items, PAR at a time; after an error no new item is started.
export async function inParallel(items, fn) {
  const queue = [...items];
  const worker = async () => {
    while (queue.length) {
      try {
        await fn(queue.shift());
      } catch (e) {
        queue.length = 0;
        throw e;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PAR, queue.length) }, worker));
}

async function eachReportPage(kind, from, till, onPage) {
  const chunks = weekChunks(from, till);
  if (chunks.length < 3) return (await rangePages(kind, from, till, onPage, PAR)).totals;
  const sum = {};
  let complete = true;
  const read = async ([a, b]) => {
    const { list, totals } = await rangePages(kind, a, b, onPage, 1);
    if (totals) {
      for (const [k, v] of Object.entries(totals)) if (typeof v === 'number') sum[k] = (sum[k] || 0) + v;
    } else if (list.length) complete = false; // a week without totals: the callers add the rows up themselves
  };
  await read(chunks.shift()); // alone: it finds the report path that answers, or fails before the rest is asked
  await inParallel(chunks, read);
  return complete && Object.keys(sum).length ? sum : null;
}

const num = (...v) => {
  for (const x of v) if (x !== undefined && x !== null && x !== '' && Number.isFinite(Number(x))) return Number(x);
  return 0;
};

// One report row -> { pid, name, sold, net, category } (a sold line or a product total).
export function saleRow(r) {
  const p = r.product && typeof r.product === 'object' ? r.product : null;
  const pid = r.product_id || p?._id || (p || r.amount !== undefined ? null : r._id);
  return {
    pid: pid ? String(pid) : null,
    name: r.product_name || p?.name || r.name || '',
    sold: num(r.items_sold, r.amount, r.quantity) - num(r.items_refunded),
    net: num(r.net_sales, r.total_price, r.gross_sales, num(r.price) * num(r.amount)),
    category: r.category_name || r.category?.name || p?.category?.name || '',
  };
}

const cancelled = (r) => /cancel|refund|return|delete/i.test(String(r.state || ''));

// Sales by product for the last `days` days: { rows: [{ pid, name, sold, net, category }], total }.
export async function salesByItem(days) {
  const to = Date.now();
  const key = `sales2:${days}:${tashkentDay(to)}`;
  return db.cached(key, 60 * 60, async () => {
    const from = tashkentDay(to - (days - 1) * DAY);
    const till = tashkentDay(to);
    const by = new Map();
    const totals = await eachReportPage('sales', from, till, (list) => {
      for (const raw of list) {
        if (cancelled(raw)) continue;
        const r = saleRow(raw);
        if (!r.pid) continue;
        const cur = by.get(r.pid) || { pid: r.pid, name: r.name, sold: 0, net: 0, category: r.category };
        cur.sold += r.sold;
        cur.net += r.net;
        by.set(r.pid, cur);
      }
    });
    const rows = [...by.values()];
    const sum = (f) => rows.reduce((n, r) => n + r[f], 0);
    return {
      rows,
      total: {
        sold: num(totals?.items_sold, totals?.amount, sum('sold')),
        net: num(totals?.net_sales, totals?.total_price, sum('net')),
        gross: num(totals?.gross_sales, totals?.total_price),
      },
    };
  });
}

async function stockRecords() {
  const all = (await db.redis().hgetall(db.K.stock)) || {};
  return Object.entries(all).map(([pid, r]) => ({ ...r, pid }));
}

// BITO's "unsold" report: products with stock and no sale in the period ({ _id, product_name,
// quantity (stock), items_sold, days_in_warehouse }). Rows that did sell are dropped; if the report did
// not filter at all (every row sold), null — the caller works it out from the sales report instead.
async function unsoldFromReport(days) {
  const to = Date.now();
  const from = tashkentDay(to - (days - 1) * DAY);
  const till = tashkentDay(to);
  const out = [];
  let rows = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { list, total } = reportList(await reportPage('unsold', reportBody(page, from, till)));
    rows += list.length;
    for (const r of list) {
      const pid = String(r.product_id || r.product?._id || r._id || '');
      if (!pid || num(r.items_sold) > 0) continue;
      out.push({ pid, name: r.product_name || r.product?.name || r.name || '', stock: num(r.quantity, r.stock), days: num(r.days_in_warehouse) });
    }
    if (list.length < PAGE || (total && rows >= total)) break;
  }
  return rows && !out.length ? null : out;
}

// "📉 Sotilmayotganlar": in stock, not sold in the last N days; most money first (stock × price).
// From BITO's unsold report (enriched with SKU / price from the stock records); if that report fails
// or does not filter, from the sales report (in stock and not in it).
export async function slowMovers(s, { limit = 30 } = {}) {
  const days = db.limit(s, 'unsold_days');
  const records = await stockRecords();
  const byPid = new Map(records.map((r) => [String(r.pid), r]));
  let source = 'unsold';
  let base = null;
  try {
    const rows = await unsoldFromReport(days);
    if (rows) {
      base = rows
        .map((r) => ({ ...(byPid.get(r.pid) || {}), pid: r.pid, name: byPid.get(r.pid)?.name || r.name, stock: r.stock || byPid.get(r.pid)?.stock || 0, days_in_warehouse: r.days }))
        .filter((r) => r.stock > 0);
    }
  } catch (e) {
    console.error(`unsold report: ${errText(e)} — using the sales report`);
  }
  if (!base) {
    source = 'sales';
    const { rows } = await salesByItem(days);
    const sold = new Set(rows.filter((r) => r.sold > 0).map((r) => r.pid));
    base = records.filter((r) => r.stock > 0 && !sold.has(String(r.pid)) && (!r.seen_at || Date.now() - r.seen_at > 3 * DAY));
  }
  const list = base.map((r) => ({ ...r, money: r.stock * (Number(r.price) || 0) })).sort((a, b) => b.money - a.money || b.stock - a.stock);
  return { days, source, total: list.length, list: list.slice(0, limit), money: list.reduce((n, r) => n + r.money, 0) };
}

// "🛒 Buyurtma qilish kerak": sold in the last 14 days, the stock lasts <= N days at that speed.
export async function reorderList(s, { limit = 40 } = {}) {
  const horizon = db.limit(s, 'reorder_days');
  const { rows } = await salesByItem(14);
  const speed = new Map(rows.filter((r) => r.sold >= 2).map((r) => [r.pid, r.sold / 14]));
  const list = (await stockRecords())
    .filter((r) => r.stock > 0 && speed.has(String(r.pid)))
    .map((r) => ({ ...r, perDay: speed.get(String(r.pid)), daysLeft: r.stock / speed.get(String(r.pid)) }))
    .filter((r) => r.daysLeft <= horizon)
    .sort((a, b) => a.daysLeft - b.daysLeft || b.perDay - a.perDay);
  return { horizon, total: list.length, list: list.slice(0, limit) };
}

const fmtNum = (n) => (n >= 10 ? Math.round(n) : Math.round(n * 10) / 10).toString().replace('.', ',');

export function reorderLines(r) {
  if (!r.total) return [`🛒 Buyurtma qilish kerak: yo'q — tez sotilayotganlarning qoldig'i ${r.horizon} kundan ko'proqqa yetadi.`];
  return [
    `🛒 Buyurtma qilish kerak (qoldig'i ≤ ${r.horizon} kunga yetadi): ${r.total} ta`,
    '',
    ...r.list.map((x, i) => `${i + 1}. ${x.name} — SKU ${x.sku} — qoldiq ${x.stock} — kuniga ~${fmtNum(x.perDay)} — ~${fmtNum(x.daysLeft)} kunga`),
  ];
}

export function slowLines(r) {
  if (!r.total) return [`📉 Sotilmayotgan tovar yo'q: sotuvdagi hamma mahsulot oxirgi ${r.days} kunda sotilgan.`];
  return [
    `📉 Oxirgi ${r.days} kunda sotilmagan (sotuvda bor): ${r.total} ta${r.money ? `, ~${formatPrice(r.money)} so'mlik tovar` : ''}`,
    '',
    ...r.list.map((x, i) => `${i + 1}. ${x.name}${x.sku ? ` — SKU ${x.sku}` : ''} — qoldiq ${x.stock}${x.price > 0 ? ` — ${formatPrice(x.price)} so'm` : ''}${x.days_in_warehouse ? ` — omborda ${x.days_in_warehouse} kun` : ''}`),
  ];
}

// "📈 Haftalik hisobot": the last full week (Mon–Sun) against the week before — sales, profit (owner
// only: opts.profit), items, out / back, top sellers, categories that grew / fell, slow movers, a short
// AI summary. Mondays to the owner (salesTick), on demand from the admin panel.
const shortDay = (d) => d.slice(5).split('-').reverse().join('.');
const pctChange = (now, before) => {
  if (!before) return now ? ' (yangi)' : '';
  const c = Math.round(((now - before) / before) * 100);
  return c === 0 ? " (o'tgan haftadek)" : ` (${c > 0 ? '▲' : '▼'} ${Math.abs(c)}%)`;
};

async function rangeTotals(from, till) {
  const r = await salesRange(from, till);
  const t = r.totals || {};
  const rows = r.rows || [];
  const sum = (f) => rows.reduce((a, x) => a + num(x[f]), 0);
  const net = t.net_sales != null ? num(t.net_sales) : sum('net');
  const cost = t.cost != null ? num(t.cost) : sum('cost');
  return { net, cost, profit: t.profit != null ? num(t.profit) : net - cost, items: t.items_sold != null ? num(t.items_sold) : sum('sold'), rows };
}

const byCategory = (rows) => {
  const m = new Map();
  for (const x of rows) {
    const k = x.category || 'Boshqa';
    m.set(k, (m.get(k) || 0) + num(x.net));
  }
  return m;
};

export async function weeklyReport(s, { profit = false, now = Date.now() } = {}) {
  const day = (k) => tashkentDay(now - k * DAY);
  const [from, till, pFrom, pTill] = [day(7), day(1), day(14), day(8)];
  const head = [`📈 <b>Haftalik hisobot</b> (${shortDay(from)} — ${shortDay(till)})`, ''];
  const lines = [];
  let w = null;
  let p = null;
  try {
    [w, p] = await Promise.all([rangeTotals(from, till), rangeTotals(pFrom, pTill).catch(() => null)]);
  } catch (e) {
    lines.push(`⚠️ ${esc(errText(e))}`);
  }
  const days = Array.from({ length: 7 }, (_, i) => day(i + 1));
  const events = (await Promise.all(days.map((d) => db.redis().lrange(db.K.stockDay(d), 0, -1).catch(() => [])))).flat().filter(Boolean);
  const outN = new Set(events.filter((e) => e.type === 'out').map((e) => e.pid)).size;
  const backN = new Set(events.filter((e) => e.type === 'back').map((e) => e.pid)).size;

  if (w) {
    head.push(`💰 Sotuv: <b>${formatPrice(w.net)}</b> so'm${pctChange(w.net, p?.net)}`);
    if (profit) head.push(`📈 Foyda: <b>${formatPrice(w.profit)}</b> so'm (marja ${w.net ? Math.round((w.profit / w.net) * 1000) / 10 : 0}%)${pctChange(w.profit, p?.profit)}`);
    head.push(`🛍 Sotilgan: ${w.items} dona, ${w.rows.length} xil mahsulot${pctChange(w.items, p?.items)}`);
  }
  head.push(`❌ Tugagan: ${outN} ta mahsulot, ✅ qayta kelgan: ${backN} ta`);
  let reorder = null;
  let slow = null;
  if (w) {
    reorder = await reorderList(s).catch(() => null);
    slow = await slowMovers(s, { limit: 5 }).catch(() => null);
    if (reorder) head.push(`🛒 Buyurtma qilish kerak: ${reorder.total} ta`);
  }

  const top = w ? [...w.rows].sort((a, b) => num(b.net) - num(a.net)).slice(0, 10) : [];
  if (top.length) {
    const prevSold = new Map((p?.rows || []).map((r) => [r.pid, num(r.sold)]));
    head.push('', "🏆 <b>Eng ko'p sotilganlar</b>");
    top.forEach((r, i) => {
      const before = prevSold.get(r.pid) || 0;
      const trend = before ? (r.sold > before ? ' ▲' : r.sold < before ? ' ▼' : '') : ' 🆕';
      head.push(`${i + 1}. ${esc(r.name)} — ${r.sold} dona, ${formatPrice(r.net)}${trend}`);
    });
  }

  // categories: the biggest rises and falls (by sales) against the week before
  if (w && p?.rows?.length) {
    const cur = byCategory(w.rows);
    const old = byCategory(p.rows);
    const all = [...new Set([...cur.keys(), ...old.keys()])].map((k) => ({ k, now: cur.get(k) || 0, before: old.get(k) || 0 })).filter((c) => c.now + c.before >= 100000);
    const diff = (c) => c.now - c.before;
    const up = all.filter((c) => diff(c) > 0).sort((a, b) => diff(b) - diff(a)).slice(0, 3);
    const down = all.filter((c) => diff(c) < 0).sort((a, b) => diff(a) - diff(b)).slice(0, 3);
    if (up.length || down.length) {
      head.push('', '🗂 <b>Kategoriyalar</b> (o\'tgan haftaga nisbatan)');
      for (const c of up) head.push(`📈 ${esc(c.k)}: ${formatPrice(c.now)}${pctChange(c.now, c.before)}`);
      for (const c of down) head.push(`📉 ${esc(c.k)}: ${formatPrice(c.now)}${pctChange(c.now, c.before)}`);
    }
  }

  if (slow?.total) {
    head.push('', `💤 <b>${slow.days} kundan beri sotilmayotganlar</b>: ${slow.total} ta${slow.money ? `, ~${formatPrice(slow.money)} so'mlik tovar` : ''}`);
    slow.list.forEach((x, i) => head.push(`${i + 1}. ${esc(x.name)} — qoldiq ${x.stock}${x.price > 0 ? `, ${formatPrice(x.price)} so'm` : ''}`));
  }

  // a short AI summary of the numbers above (profit is left out unless this report shows it)
  if (aiEnabled(s) && top.length) {
    try {
      const text = await callGemini(
        [
          {
            text:
              "Sen do'kon egasiga haftalik savdo bo'yicha 2-3 gaplik qisqa xulosa va bitta amaliy maslahat yozasan. Faqat o'zbek tilida (lotin), oddiy matn, raqamlarni o'ylab topma.\n\n" +
              [...head, ...lines].join('\n').replace(/<[^>]+>/g, ''),
          },
        ],
        { temperature: 0.4 },
      );
      head.push('', `🤖 ${esc(text.replace(/[*_#`]/g, '').trim().replace(/^["«“]+|["»”]+$/g, ''))}`);
    } catch (e) {
      console.error(`weekly AI summary: ${errText(e)}`);
    }
  }
  return [...head, ...(lines.length ? ['', ...lines] : [])].join('\n');
}

// ---- the 15-minute tick ----
// Daily (at the stock list time): "🛒 Buyurtma qilish kerak" to the report group (or the admins);
// Mondays at that time: "📈 Haftalik hisobot" to the admins. A failed send is tried again next tick.
const tashkentParts = (ms) =>
  Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Tashkent', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false })
      .formatToParts(new Date(ms))
      .map((x) => [x.type, x.value]),
  );

export async function salesTick(s, { now = clock.now(), reportChat = null } = {}) {
  const result = {};
  const p = tashkentParts(now);
  const hhmm = `${p.hour === '24' ? '00' : p.hour}:${p.minute}`;
  if (hhmm < (s.stock_daily_time || '09:00')) return result;
  const day = tashkentDay(now);
  const send = async (text, html = false) => {
    if (reportChat) {
      for (const part of splitText(text)) await tg('sendMessage', { chat_id: reportChat, text: part, ...(html ? { parse_mode: 'HTML' } : {}) });
    } else {
      for (const part of splitText(text)) await notifyAdmins({ text: part, ...(html ? { parse_mode: 'HTML' } : {}) });
    }
  };
  if (s.reorder_daily !== false && (await db.once(`reorder:${day}`, 60 * 60 * 30))) {
    try {
      const r = await reorderList(s);
      await send(reorderLines(r).join('\n'));
      result.reorder = r.total;
    } catch (e) {
      await db.clearFlag(`reorder:${day}`);
      result.reorder_error = errText(e);
      console.error(`reorder list: ${errText(e)}`);
    }
  }
  if (s.weekly_report !== false && p.weekday === 'Mon' && (await db.once(`weekly:${day}`, 60 * 60 * 30))) {
    try {
      // profit inside: only to the owner
      const text = await weeklyReport(s, { profit: true, now });
      for (const part of splitText(text)) await tg('sendMessage', { chat_id: channel2Owner(), text: part, parse_mode: 'HTML' });
      result.weekly = true;
    } catch (e) {
      await db.clearFlag(`weekly:${day}`);
      result.weekly_error = errText(e);
      console.error(`weekly report: ${errText(e)}`);
    }
  }
  return result;
}

function splitText(text, limit = 3900) {
  const out = [];
  let cur = '';
  for (const l of String(text).split('\n')) {
    if (cur && cur.length + l.length + 1 > limit) {
      out.push(cur);
      cur = '';
    }
    cur = cur ? `${cur}\n${l}` : l;
  }
  if (cur) out.push(cur);
  return out;
}

// "🧾 Kunlik savdo hisoboti" (lib/dayreport.js): one day's sales per product with cost and profit + BITO totals.
export const salesDay = (day) => salesRange(day, day);

// Sales by product from `from` to `till` (Tashkent days, inclusive) with cost / profit + BITO totals.
// Tannarx (lib/costs.js): kirim tannarxi bo'lsa — o'sha, bo'lmasa "Tanarx (so'm)" ro'yxati × dona.
// Foyda = sof sotuv − tannarx (BITO'ning profit maydoni kirimsiz mahsulotlarda butun narxni foyda deydi).
export async function salesRange(from, till) {
  const by = new Map();
  const days = new Map();
  // the cost list (cached 30 min) is read alongside the sales pages, not before them
  const mapP = costMap().catch(() => ({}));
  const lists = [];
  const totals = await eachReportPage('sales', from, till, (list) => lists.push(list));
  const map = await mapP;
  for (const list of lists) {
    for (const raw of list) {
      if (cancelled(raw)) continue;
      const r = saleRow(raw);
      if (!r.pid) continue;
      const { cost, src } = costOf(raw, r.pid, r.sold, map);
      const cur = by.get(r.pid) || { pid: r.pid, name: r.name, category: r.category, sold: 0, net: 0, cost: 0, profit: 0, src: null };
      cur.sold += r.sold;
      cur.net += r.net;
      cur.cost += cost;
      cur.profit += r.net - cost;
      if (src && cur.src !== 'kirim') cur.src = src;
      by.set(r.pid, cur);
      const day = raw.sold_at ? tashkentDay(Date.parse(raw.sold_at)) : null;
      if (day) {
        const d = days.get(day) || { day, net: 0, cost: 0, profit: 0, sold: 0 };
        d.net += r.net;
        d.cost += cost;
        d.profit += r.net - cost;
        d.sold += r.sold;
        days.set(day, d);
      }
    }
  }
  return { rows: [...by.values()], totals: totals || {}, days: [...days.values()].sort((a, b) => a.day.localeCompare(b.day)) };
}

// Kun × mahsulot bo'yicha sotuv (lib/tahlil.js): { days: { 'YYYY-MM-DD': { pid: [dona, sotuv, kirim tannarxi, kirimsiz dona] } }, names: { pid: [nom, kategoriya] } }
// Tannarx ro'yxati bu yerda kutilmaydi (u ham daqiqadan ko'p yuklanishi mumkin) — keyin withCosts bilan qo'shiladi.
export async function salesByDay(from, till) {
  const lists = [];
  await eachReportPage('sales', from, till, (list) => lists.push(list));
  const days = {};
  const names = {};
  for (const raw of lists.flat()) {
    if (cancelled(raw)) continue;
    const r = saleRow(raw);
    if (!r.pid) continue;
    const at = Date.parse(raw.sold_at);
    const day = Number.isFinite(at) ? tashkentDay(at) : from === till ? from : null;
    if (!day) continue;
    const { cost, src } = costOf(raw, r.pid, r.sold, null);
    const d = (days[day] ||= {});
    const c = (d[r.pid] ||= [0, 0, 0, 0]);
    c[0] += r.sold;
    c[1] += r.net;
    c[2] += cost;
    if (!src && r.sold > 0) c[3] += r.sold;
    names[r.pid] ||= [r.name, r.category];
  }
  return { days, names };
}

// salesByDay kunlari -> { kun: { pid: [dona, sotuv, tannarx] } }: kirimsiz donalarga «Tanarx (so'm)» narxi
export function withCosts(days, map) {
  const one = (pid) => Number(map?.[pid]) || 0;
  return Object.fromEntries(Object.entries(days).map(([d, items]) => [d, Object.fromEntries(Object.entries(items).map(([pid, [sold, net, cost, bare]]) => [pid, [sold, net, cost + bare * one(pid)]]))]));
}

// "💰 Savdo": to'lov turlari bo'yicha (Naqd, Karta, Yandex, Qarz…).
// Integratsiya API'da to'lov turlari hisoboti yo'q bo'lsa — moliya tranzaksiyalaridan (kirim, "Savdo") yig'iladi.
export async function salesByPayment(from, till) {
  if (!process.env.BITO_PAY_PATH) return payFromTransactions(from, till);
  try {
    const data = await reportPage('pay', reportBody(1, from, till));
    const list = Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : [];
    return list
      .map((r) => ({ name: r.payment_method_name || r.name || r.payment_method?.name || 'Boshqa', net: num(r.net_sales, r.gross_sales, r.amount), refund: num(r.refund) }))
      .filter((r) => r.net || r.refund)
      .sort((a, b) => b.net - a.net);
  } catch {
    return payFromTransactions(from, till);
  }
}

const SALE_RE = /savdo|sotish|sale|trade/i;
const REFUND_RE = /qaytar|vozvrat|refund|return/i;

async function payFromTransactions(from, till) {
  const t0 = Date.parse(iso(from));
  const t1 = Date.parse(iso(till, true));
  const by = new Map();
  for (let page = 1; page <= 80; page++) {
    const data = await bitoPost('/transaction/get-paging', { page, limit: PAGE, sort: '-created_at', ...reportBody(page, from, till) });
    const list = Array.isArray(data?.data) ? data.data : [];
    let older = 0;
    for (const x of list) {
      const at = Date.parse(x.date || x.created_at);
      if (!Number.isFinite(at)) continue;
      if (at < t0) {
        older++;
        continue;
      }
      if (at > t1 || x.is_deleted || (x.state && x.state !== 'done')) continue;
      const pt = `${x.payment_type?.name || ''} ${x.payment_type?.payment_type || ''}`;
      const sale = x.type === 'income' && SALE_RE.test(pt);
      const refund = x.type === 'expense' && REFUND_RE.test(pt);
      if (!sale && !refund) continue;
      const name = x.payment_method?.name || 'Boshqa';
      const cur = by.get(name) || { name, net: 0, refund: 0 };
      const amt = num(x.amount_in_main, x.amount);
      if (sale) cur.net += amt;
      else cur.refund += amt;
      by.set(name, cur);
    }
    if (list.length < PAGE || (list.length && older === list.length)) break;
  }
  return [...by.values()].map((x) => ({ ...x, net: x.net - x.refund })).filter((x) => x.net || x.refund).sort((a, b) => b.net - a.net);
}
