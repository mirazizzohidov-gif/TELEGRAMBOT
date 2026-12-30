// "🚫 Istoriyaga chiqmasin" on the dashboard (📸 Istoriya navbati): find a product by name / SKU, keep it out of
// every automatic story (queue, random, qayta keldi, oxirgi dona, Instagram stories), or post its story now.
// The product stays in BITO and in the channel posts. The filter itself is in lib/store.js (isStoryOff).
import { getProductById, imageUrl, priceFor, productImage, productStock, toItem } from './bito.js';
import { igSearch } from './ig.js';
import { postStoriesNow, storySummary } from './poster.js';
import { storyId, storyNow } from './storyweb.js';
import * as db from './store.js';

const PID = /^[0-9a-f]{24}$/i;
const queuedOf = async (pid) => (await db.readStoryQueue()).find((e) => String(e?.product_id) === pid);

export async function storyOffList() {
  const items = Object.values(await db.getStoryOff()).sort((a, b) => b.at - a.at);
  return { ok: true, total: items.length, items };
}

export async function storyFind(q) {
  const r = await igSearch(q);
  if (!r.ok) return r;
  const [off, queue] = await Promise.all([db.getStoryOff(), db.readStoryQueue()]);
  const waiting = new Set(queue.map((e) => String(e?.product_id)));
  return { ...r, items: r.items.map((x) => ({ ...x, off: Boolean(off[x.pid]), queued: waiting.has(String(x.pid)) })) };
}

// on: true — never in stories; false — back again
export async function storyOffSet({ pid, on } = {}) {
  pid = String(pid || '');
  if (!PID.test(pid)) return { ok: false, message: "Noto'g'ri mahsulot" };
  if (!on) {
    await db.redis().hdel(db.K.storyOff, pid);
    return { ok: true, message: '✅ Yana istoriyaga chiqadi' };
  }
  const p = await getProductById(pid).catch(() => null);
  const e = p ? null : await queuedOf(pid); // BITO did not answer: the queue knows the name and photo
  if (!p && !e) return { ok: false, message: 'Mahsulot BITO\'da topilmadi, qayta urinib ko\'ring' };
  const image = p ? productImage(p) && imageUrl(productImage(p)) : e.image_url;
  await db.redis().hset(db.K.storyOff, { [pid]: { pid, sku: String((p || e).sku ?? ''), name: (p || e).name || '', image: image || null, at: Date.now() } });
  return { ok: true, message: '🚫 Endi istoriyaga chiqmaydi' };
}

// "🚀 Hozir chiqarish" of a found product: its waiting story if it has one, otherwise a new one
export async function storyPostPid(pid) {
  pid = String(pid || '');
  if (!PID.test(pid)) return { ok: false, message: "Noto'g'ri mahsulot" };
  const e = await queuedOf(pid);
  if (e) return storyNow(storyId(e));
  if (!(await db.once(`storypost:${pid}`, 60))) return { ok: false, message: 'Bu mahsulot hozirgina yuborildi, 1 daqiqa kuting' };
  const p = await getProductById(pid);
  if (!p || !productImage(p)) return { ok: false, message: 'Rasmli mahsulot topilmadi' };
  if (!(productStock(p) > 0)) return { ok: false, message: 'Omborda qolmagan (qoldiq 0)' };
  const price = await priceFor(p);
  if (!(price.price > 0)) return { ok: false, message: "Narxi yo'q" };
  const s = await db.getSettings();
  const r = await postStoriesNow([toItem(p, price, 'new', { force: true })], s);
  return { ok: r.posted > 0, message: storySummary(r, 1, s).join(' · ').replace(/<[^>]+>/g, '') };
}
