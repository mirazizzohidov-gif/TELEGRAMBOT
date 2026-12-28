// "🎲 Har akkauntga boshqa": every account (Telegram story profiles, Instagram 1 / 2, YouTube) gets its own
// random product instead of the same one everywhere. What each account published in the last 24 hours is
// remembered here, so the others take something else while there is a choice; with no other choice the
// product still goes out (nothing waits forever).
import { getProductById, priceFor, productImage, productStock, toItem } from './bito.js';
import * as db from './store.js';
import { shuffle } from './util.js';

const USES = () => db.K.flag('split:uses'); // hash "account|product" -> time
const WINDOW_MS = 24 * 3600000;

export const splitOn = (s) => s?.story_split !== false;
export const productKey = (item) => String(item?.product_id || item?.sku || '');

// Map product -> Set of accounts that published it in the last 24 hours
export async function recentUses(now = Date.now()) {
  const uses = new Map();
  if (!db.hasRedis()) return uses;
  const all = (await db.redis().hgetall(USES()).catch(() => null)) || {};
  const old = [];
  for (const [field, at] of Object.entries(all)) {
    const i = field.indexOf('|');
    if (now - Number(at) > WINDOW_MS) old.push(field);
    else noteUse(uses, field.slice(0, i), field.slice(i + 1));
  }
  if (old.length) await db.redis().hdel(USES(), ...old).catch(() => {});
  return uses;
}

export function noteUse(uses, account, key) {
  if (!uses.has(key)) uses.set(key, new Set());
  uses.get(key).add(account);
}

export async function markUse(account, item, now = Date.now()) {
  const key = productKey(item);
  if (key && db.hasRedis()) await db.redis().hset(USES(), { [`${account}|${key}`]: now }).catch(() => {});
}

export const usedElsewhere = (uses, account, item) => [...(uses.get(productKey(item)) || [])].some((a) => a !== account);

// Random order, products the other accounts just published last.
export function splitOrder(list, account, uses, itemOf = (x) => x) {
  const used = (x) => (usedElsewhere(uses, account, itemOf(x)) ? 1 : 0);
  return shuffle(list).sort((a, b) => used(a) - used(b));
}

// A random product that is in stock, with a photo and a price; skip(pid): not these.
export async function randomProduct(skip) {
  const stock = await db.redis().hgetall(db.K.stock);
  const pids = Object.entries(stock || {}).filter(([pid, x]) => x?.stock > 0 && x.img && !skip(pid)).map(([pid]) => pid);
  for (let i = 0; i < 10 && pids.length; i++) {
    const [pid] = pids.splice(Math.floor(Math.random() * pids.length), 1);
    const p = await getProductById(pid).catch(() => null);
    if (!p || !(productStock(p) > 0) || !productImage(p)) continue;
    const pr = await priceFor(p);
    if (pr.price > 0) return toItem(p, pr, pr.old_price > pr.price ? 'discount' : 'other');
  }
  return null;
}
