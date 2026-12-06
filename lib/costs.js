// Tannarx: BITO'da ikki joyda turadi —
//   1) kirim (prixod) tannarxi — sotuv hisobotidagi total_cost; mahsulot kirimsiz qo'shilgan bo'lsa 0;
//   2) "Tanarx (so'm)" narxlar ro'yxati — mahsulot kartochkasida qo'lda kiritilgan.
// Hisobotlar: kirim tannarxi bo'lsa — o'sha, bo'lmasa — ro'yxatdagi tannarx × dona (costOf).
import { bitoPost } from './bito.js';
import * as db from './store.js';
import { errText } from './util.js';

export const COST_PRICE_ID = () => process.env.BITO_COST_PRICE_ID || '6a33e92de83e793020ecb9d8';
const KEY = () => `${db.K.flag('costmap')}:${COST_PRICE_ID()}`;
const TTL = 30 * 60;

let mem = null; // { at, map }

export const RETAIL_PRICE_ID = () => process.env.BITO_RETAIL_PRICE_ID || '6a33e90ff8989c9af7d34d01';
const mems = {};

// { product_id: narx (1 dona) } istalgan narxlar ro'yxati bo'yicha — 30 daqiqa keshlanadi
export async function priceMap(priceId, { fresh = false } = {}) {
  if (priceId === COST_PRICE_ID()) return costMap({ fresh });
  const key = `${db.K.flag('pricemap')}:${priceId}`;
  const m = mems[priceId];
  if (!fresh && m && Date.now() - m.at < TTL * 1000) return m.map;
  if (!fresh) {
    const c = await db.redis().get(key).catch(() => null);
    if (c?.map && Date.now() - c.at < TTL * 1000) return (mems[priceId] = c).map;
  }
  let map;
  try {
    map = await loadPrices(priceId);
  } catch (e) {
    console.error(`pricemap ${priceId}: ${errText(e)}`);
    if (m) return m.map;
    throw e;
  }
  mems[priceId] = { at: Date.now(), map };
  await db.redis().set(key, mems[priceId], { ex: TTL }).catch(() => {});
  return map;
}

async function loadPrices(priceId) {
  const map = {};
  for (let page = 1; page <= 100; page++) {
    const data = await bitoPost('/price/items/get-paging', { page, limit: 200, price_id: priceId });
    const list = Array.isArray(data?.data) ? data.data : [];
    for (const it of list) {
      const pid = String(it.product?._id || it.product_id || '');
      const a = Number(it.amount);
      if (pid && a > 0) map[pid] = a;
    }
    if (list.length < 200) break;
  }
  return map;
}

// { product_id: tannarx (1 dona) } — 30 daqiqa keshlanadi
export async function costMap({ fresh = false } = {}) {
  if (!fresh && mem && Date.now() - mem.at < TTL * 1000) return mem.map;
  if (!fresh) {
    const c = await db.redis().get(KEY()).catch(() => null);
    if (c?.map && Date.now() - c.at < TTL * 1000) {
      mem = c;
      return c.map;
    }
  }
  const map = {};
  try {
    for (let page = 1; page <= 100; page++) {
      const data = await bitoPost('/price/items/get-paging', { page, limit: 200, price_id: COST_PRICE_ID() });
      const list = Array.isArray(data?.data) ? data.data : [];
      for (const it of list) {
        const pid = String(it.product?._id || it.product_id || '');
        const a = Number(it.amount);
        if (pid && a > 0) map[pid] = a;
      }
      if (list.length < 200) break;
    }
  } catch (e) {
    console.error(`costmap: ${errText(e)}`);
    if (mem) return mem.map;
  }
  mem = { at: Date.now(), map };
  await db.redis().set(KEY(), mem, { ex: TTL }).catch(() => {});
  return map;
}

// bitta sotuv qatori: { cost, src: 'kirim' | 'tanarx' | null }
export function costOf(raw, pid, units, map) {
  const kirim = Number(raw?.total_cost ?? raw?.cost) || 0;
  if (kirim > 0) return { cost: kirim, src: 'kirim' };
  const one = Number(map?.[pid]) || 0;
  if (one > 0 && units > 0) return { cost: one * units, src: 'tanarx' };
  return { cost: 0, src: null };
}

// Kirim (kelgan) narxi — ombordagi har bir mahsulot uchun BITO hisobotidan: { pid: 1 dona kirim narxi }.
// Integratsiya API'da yo'l nomi aniq emas — ro'yxatdan birinchi ishlagani olinadi (BITO_STOCKCOST_PATH bilan berish mumkin).
const KIRIM_PATHS = [
  '/reports/dashboard/summary/product/chart/paging',
  '/reports/dashboard/summary/product/chart-paging',
  '/reports/dashboard-summary/product/chart-paging',
  '/reports/dashboard-summary/product-chart/paging',
  '/reports/summary/product/chart-paging',
  '/reports/pos/summary/product/chart/paging',
];
let kirimMem = null; // { at, map, path, error }

export async function kirimCostMap({ fresh = false } = {}) {
  if (!fresh && kirimMem && Date.now() - kirimMem.at < TTL * 1000) return kirimMem;
  const paths = process.env.BITO_STOCKCOST_PATH ? [process.env.BITO_STOCKCOST_PATH] : KIRIM_PATHS;
  const tried = [];
  for (const path of paths) {
    try {
      const map = {};
      const body = (page) => ({ page, limit: 200, to_date: new Date().toISOString() });
      const first = await bitoPost(path, body(1));
      const rows = (d) => (Array.isArray(d?.data) ? d.data : Array.isArray(d?.list) ? d.list : Array.isArray(d) ? d : []);
      const add = (list) => {
        for (const r of list) {
          const pid = String(r._id || r.product_id || r.product?._id || '');
          const qty = Number(r.amount ?? r.in_stock) || 0;
          const c = Number(r.cost) || (qty > 0 ? Number(r.total_cost) / qty : 0);
          if (pid && c > 0) map[pid] = c;
        }
      };
      add(rows(first));
      const size = rows(first).length || 1;
      const pages = Math.min(200, Math.ceil((Number(first?.total) || size) / size));
      for (let p = 2; p <= pages; p += 5) {
        const batch = [];
        for (let q = p; q < p + 5 && q <= pages; q++) batch.push(bitoPost(path, body(q)).then(rows));
        for (const list of await Promise.all(batch)) add(list);
      }
      kirimMem = { at: Date.now(), map, path, error: null };
      return kirimMem;
    } catch (e) {
      tried.push(`${path}: ${e.details?.message || e.details?.http_status || errText(e)}`.slice(0, 160));
      if (e.details?.http_status && e.details.http_status !== 404 && !/not found|route/i.test(String(e.details.message))) break;
    }
  }
  kirimMem = { at: Date.now(), map: {}, path: null, error: tried.join('; ').slice(0, 600) };
  console.error(`kirimcost: ${kirimMem.error}`);
  return kirimMem;
}
