// "🚫 Istoriyaga chiqmasin" on the dashboard (📸 Istoriya navbati): find a product by name / SKU, "🗑 O'chirish":
// it leaves the queue and is kept out of every automatic story (queue, random, qayta keldi, oxirgi dona, Instagram stories), or post its story now.
// The product stays in BITO and in the channel posts. The filter itself is in lib/store.js (isStoryOff).
import { getProductById, priceFor, productImage, productStock, toItem } from './bito.js';
import { igSearch } from './ig.js';
import { postStoriesNow, storySummary } from './poster.js';
import { storyId, storyNow } from './storyweb.js';
import * as db from './store.js';

const PID = /^[0-9a-f]{24}$/i;
const queuedOf = async (pid) => (await db.readStoryQueue()).find((e) => String(e?.product_id) === pid);

export async function storyFind(q) {
  const r = await igSearch(q);
  if (!r.ok) return r;
  const [off, queue] = await Promise.all([db.getStoryOff(), db.readStoryQueue()]);
  const waiting = new Set(queue.map((e) => String(e?.product_id)));
  return { ...r, items: r.items.map((x) => ({ ...x, off: Boolean(off[x.pid]), queued: waiting.has(String(x.pid)) })) };
}

// pids: one or many ("belgilab o'chirish"). on: true — never in stories; false — back again
export async function storyOffSet({ pids, on } = {}) {
  const ids = [...new Set([].concat(pids || []).map(String))].filter((x) => PID.test(x)).slice(0, 1000);
  if (!ids.length) return { ok: false, message: 'Mahsulot tanlanmagan' };
  const many = ids.length > 1 ? `${ids.length} ta mahsulot ` : '';
  if (!on) {
    await db.redis().hdel(db.K.storyOff, ...ids);
    return { ok: true, message: `✅ ${many}yana istoriyaga chiqadi` };
  }
  const queue = new Map((await db.readStoryQueue()).map((e) => [String(e?.product_id), e]));
  const at = Date.now();
  await db.redis().hset(db.K.storyOff, Object.fromEntries(ids.map((pid) => [pid, { pid, sku: String(queue.get(pid)?.sku ?? ''), name: queue.get(pid)?.name || '', at }])));
  return { ok: true, message: `🗑 ${many}o'chirildi, istoriyaga chiqmaydi` };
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
