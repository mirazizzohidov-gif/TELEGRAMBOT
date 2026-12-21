// Tannarx: BITO'da ikki joyda turadi —
//   1) kirim (prixod) tannarxi — sotuv hisobotidagi total_cost; mahsulot kirimsiz qo'shilgan bo'lsa 0;
//   2) "Tanarx (so'm)" narxlar ro'yxati — mahsulot kartochkasida qo'lda kiritilgan.
// Hisobotlar: kirim tannarxi bo'lsa — o'sha, bo'lmasa — ro'yxatdagi tannarx × dona (costOf).
import { bitoPost, loadPriceRows } from './bito.js';
import * as db from './store.js';
import { errText } from './util.js';

export const COST_PRICE_ID = () => process.env.BITO_COST_PRICE_ID || '6a33e92de83e793020ecb9d8';
const KEY = () => `${db.K.flag('costmap')}:${COST_PRICE_ID()}`;
const TTL = 30 * 60;

export const RETAIL_PRICE_ID = () => process.env.BITO_RETAIL_PRICE_ID || '6a33e90ff8989c9af7d34d01';
const mems = {}; // price_id -> { at, map }
const STALE = 24 * 3600; // BITO xato bersa, shu vaqtgacha oxirgi to'liq ro'yxat ishlatiladi
const keyOf = (id) => (id === COST_PRICE_ID() ? KEY() : `${db.K.flag('pricemap')}:${id}`);

// { product_id: narx (1 dona) } istalgan narxlar ro'yxati bo'yicha — 30 daqiqa keshlanadi.
// Ro'yxat to'liq olinmasa chala natija saqlanmaydi: oxirgi to'liq ro'yxat, u ham bo'lmasa (yoki strict) — xato.
export async function priceMap(priceId, { fresh = false, strict = false } = {}) {
  const key = keyOf(priceId);
  const live = (c) => c?.map && Date.now() - c.at < TTL * 1000;
  if (!fresh && live(mems[priceId])) return mems[priceId].map;
  if (!fresh) {
    const c = await db.redis().get(key).catch(() => null);
    if (live(c)) return (mems[priceId] = c).map;
  }
  const map = {};
  try {
    for (const [pid, amount] of await loadPriceRows(priceId)) if (pid && amount > 0) map[pid] = amount;
  } catch (e) {
    console.error(`pricemap ${priceId}: ${errText(e)}`);
    if (strict) throw e;
    const old = mems[priceId] || (await db.redis().get(key).catch(() => null));
    if (old?.map && Date.now() - old.at < STALE * 1000) return old.map;
    throw e;
  }
  mems[priceId] = { at: Date.now(), map };
  await db.redis().set(key, mems[priceId], { ex: STALE }).catch(() => {});
  return map;
}

// { product_id: tannarx (1 dona) }
export const costMap = (opts) => priceMap(COST_PRICE_ID(), opts);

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
