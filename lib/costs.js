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
