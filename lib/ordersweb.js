// Dashboard «🛒 Buyurtmalar»: BITO sale orders with where each came from (Yandex / sayt / Telegram bot /
// BITO'da qo'lda), what was ordered, when, and the customer's phone. The source is read from the order's
// note — the Yandex and website integrations write "Yandex Retail #…" / "Sayt buyurtmasi #…" there.
// Order lines are not in the paging list, so each order is read once by id and kept in Redis.
import { bitoGet, bitoPost, imageUrl } from './bito.js';
import * as db from './store.js';
import { errText } from './util.js';

const DAY = 86400000;
const asList = (v) => (Array.isArray(v) ? v : []);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

export const SOURCES = {
  yandex: '🟡 Yandex',
  site: '🌐 Sayt',
  bot: '✈️ Telegram bot',
  bito: "🏪 BITO (qo'lda)",
};

const STATES = { new: '🆕 Yangi', in_progress: '⏳ Jarayonda', done: '✅ Bajarildi', canceled: '❌ Bekor qilindi', cancelled: '❌ Bekor qilindi' };

const PAY = { CARD: 'Karta', CASH: 'Naqd', ONLINE: 'Onlayn' };

// What the note says about the order: source, the number on that platform, payment, delivery.
export function orderSource(note) {
  const t = String(note || '');
  let m = t.match(/Yandex[^#\n]*#\s*([\w-]+)/i);
  if (m || /yandex/i.test(t)) {
    const pay = t.match(/type\s*=\s*([A-Z_]+)/i)?.[1]?.toUpperCase() || '';
    return { src: 'yandex', ext: m?.[1] || '', pay: PAY[pay] || (pay ? pay.toLowerCase() : ''), delivery: '' };
  }
  m = t.match(/Sayt buyurtmasi\s*#\s*(\w+)/i);
  if (m || /^\s*sayt/i.test(t)) {
    const pay = clean(t.match(/To'lov:\s*([^.]+)/i)?.[1] || '');
    const delivery = /olib ketadi/i.test(t) ? "O'zi olib ketadi" : /yetkaz/i.test(t.replace(/To'lov:[^.]*\./i, '')) ? 'Yetkazib berish' : '';
    return { src: 'site', ext: m?.[1] || '', pay, delivery };
  }
  m = t.match(/Telegram bot\s*#\s*(\w+)\s*:?\s*(.*)/i);
  if (m) return { src: 'bot', ext: m[1], pay: '', delivery: /olib ketadi/i.test(m[2]) ? "O'zi olib ketadi" : clean(m[2]) ? 'Yetkazib berish' : '' };
  return { src: 'bito', ext: '', pay: '', delivery: '' };
}

const GENERIC_NAME = /^(client|клиент|mijoz|customer)$/i;

function lineItems(full) {
  return asList(full?.products).length ? full.products : asList(full?.items);
}

// Only the fields the page shows — no prices list, warehouses, etc.
export function orderRow(row, full = null) {
  const o = full || row;
  const c = (o.customer && typeof o.customer === 'object' ? o.customer : row.customer) || {};
  const note = String(o.note ?? row.note ?? '');
  const s = orderSource(note);
  const name = clean(c.name);
  const items = full
    ? lineItems(full)
        .filter((it) => it && typeof it === 'object')
        .map((it) => ({ name: clean(it.name || it.product?.name || it.product_name) || '?', qty: num(it.amount ?? it.quantity), price: num(it.price), sum: num(it.total_price) || num(it.price) * num(it.amount ?? it.quantity), img: String(it.img || '') }))
    : null;
  const state = String(o.state || row.state || '');
  return {
    id: String(row._id || ''),
    number: String(row.number || row.uuid || ''),
    at: Date.parse(row.date || row.created_at || '') || 0,
    src: s.src,
    src_label: SOURCES[s.src],
    ext: s.ext,
    pay: s.pay,
    delivery: s.delivery,
    customer: name && !GENERIC_NAME.test(name) ? name : '',
    phone: clean(c.phone_number || asList(c.phone_numbers).find(Boolean) || ''),
    total: num(o.total_to_pay ?? row.total_to_pay),
    qty: num(o.total_amount ?? row.total_amount),
    state,
    state_label: o.dynamic_state?.name ? `${STATES[state]?.split(' ')[0] || '•'} ${o.dynamic_state.name}` : STATES[state] || state,
    items,
    note: s.src === 'bito' ? clean(note).slice(0, 200) : '',
  };
}

const DETAIL = (id) => db.K.flag(`ordersweb:d2:${id}`);
const DETAIL_TTL = 60 * 60 * 24 * 14;

// Lines of one order. Kept per updated_at, so an edited order is read again.
async function details(row) {
  const id = String(row._id || '');
  if (!id) return null;
  const stamp = String(row.updated_at || '');
  if (db.hasRedis()) {
    const c = await db.redis().get(DETAIL(id)).catch(() => null);
    if (c && c.stamp === stamp) return c.full;
  }
  const full = await bitoGet(`/sale-order/get-by-id/${encodeURIComponent(id)}`);
  if (!full || typeof full !== 'object') return null;
  const slim = {
    note: full.note,
    state: full.state,
    dynamic_state: full.dynamic_state ? { name: full.dynamic_state.name } : null,
    total_to_pay: full.total_to_pay,
    total_amount: full.total_amount,
    customer: full.customer ? { name: full.customer.name, phone_number: full.customer.phone_number, phone_numbers: full.customer.phone_numbers } : null,
    products: lineItems(full).map((it) => ({ name: it?.name || it?.product?.name || '', amount: it?.amount ?? it?.quantity, price: it?.price, total_price: it?.total_price, img: imageUrl(it?.image || it?.product?.image || '') || '' })),
  };
  if (db.hasRedis()) await db.redis().set(DETAIL(id), { stamp, full: slim }, { ex: DETAIL_TTL }).catch(() => {});
  return slim;
}

const pageList = (data) => (Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : []);

let cache = null; // { at, days, data }
let inflight = null;
const FRESH_MS = 60000;

async function build(days) {
  const since = Date.now() - days * DAY;
  const rows = [];
  for (let page = 1; page <= 5; page++) {
    const data = await bitoPost('/sale-order/get-paging', { page, limit: 50 });
    const list = pageList(data).filter((o) => o && typeof o === 'object');
    rows.push(...list);
    const last = list[list.length - 1];
    if (list.length < 50 || !last || (Date.parse(last.date || last.created_at || '') || 0) < since) break;
  }
  const recent = rows.filter((r) => (Date.parse(r.date || r.created_at || '') || 0) >= since).sort((a, b) => Date.parse(b.date || b.created_at) - Date.parse(a.date || a.created_at));
  const out = [];
  let missing = 0;
  for (const r of recent.slice(0, 150)) {
    let full = null;
    try {
      full = await details(r);
    } catch (e) {
      missing++;
      console.error(`ordersweb ${r.number || r._id}: ${errText(e)}`);
    }
    out.push(orderRow(r, full));
  }
  const count = {};
  for (const o of out) count[o.src] = (count[o.src] || 0) + 1;
  return { ok: true, days, at: Date.now(), orders: out, count, sources: SOURCES, missing };
}

export async function ordersView({ days = 3, fresh = false } = {}) {
  const d = [1, 3, 7, 30].includes(Number(days)) ? Number(days) : 3;
  if (!fresh && cache && cache.days === d && Date.now() - cache.at < FRESH_MS) return cache.data;
  if (inflight && inflight.days === d) return inflight.job;
  const job = build(d)
    .then((data) => {
      cache = { at: Date.now(), days: d, data };
      return data;
    })
    .catch((e) => ({ ok: false, error: errText(e) }))
    .finally(() => {
      if (inflight?.job === job) inflight = null;
    });
  inflight = { days: d, job };
  return job;
}
