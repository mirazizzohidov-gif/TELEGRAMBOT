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
