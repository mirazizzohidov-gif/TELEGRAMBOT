// 📋 Sanash: mahsulotlar ro'yxati (telefonlar internetsiz ishlashi uchun to'liq yuklab oladi), do'kondagi qoldiq
// o'zgarishlari jurnali (sanash paytida sotilsa — son qaysi vaqtdagi qoldiq bilan solishtirilishini bilish uchun)
// va kichik rasmlar.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { bitoPost, getProductsPage, imageUrl, productImage } from '../bito.js';
import { priceMap, RETAIL_PRICE_ID } from '../costs.js';
import { mediaFile } from '../media.js';
import * as db from '../store.js';
import { errText, fetchWithTimeout, mapLimit } from '../util.js';
import { WAREHOUSES } from '../warehouses.js';
import { getSess, patchSess, skey } from './store.js';

const r = () => db.redis();
export const SHOP = () => WAREHOUSES.find((w) => w.main) || WAREHOUSES[0];
const LIMIT = 200;
const REFRESH_MS = () => Number(process.env.SANASH_REFRESH_MS) || 60000;

// qator: [pid, sku, nom, narx, boshlang'ich qoldiq, rasm belgisi, [shtrix-kodlar], yaratilgan vaqt, kategoriya, rasm yo'li]
const imgHash = (path) => (path ? createHash('sha1').update(path).digest('hex').slice(0, 8) : '');
const shopAmount = (p) => Number(p._warehouses?.[SHOP().id]?.amount) || 0;
function toRow(p, prices, amount) {
  const img = productImage(p);
  const bars = [...(p.barcodes || []).map((b) => (typeof b === 'string' ? b : b?.barcode)), p.barcode].filter(Boolean).map(String);
  return [String(p._id), String(p.sku ?? ''), p.name || 'Nomsiz', Number(prices[p._id]) || 0, amount, imgHash(img), [...new Set(bars)], Date.parse(p.created_at) || 0, p.category?.name || '', img];
}

// ---- xotira (bitta jarayon): Redis'dagi nusxasi asosiy ----
const mem = new Map(); // sid -> { rows, byPid, jr, extra }
export const forget = () => mem.clear();
async function load(sid) {
  if (mem.has(sid)) return mem.get(sid);
  const [cat, jr, extra] = await Promise.all([r().get(skey(sid, 'cat')), r().hgetall(skey(sid, 'jr')), r().hgetall(skey(sid, 'yangi'))]);
  if (!cat) return null;
  if (mem.has(sid)) return mem.get(sid);
  const m = { rows: cat, byPid: new Map(cat.map((x) => [x[0], x])), jr: jr || {}, extra: extra || {} };
  for (const e of Object.values(m.extra)) m.byPid.set(e.row[0], e.row);
  if (mem.size > 3) mem.clear();
  mem.set(sid, m);
  return m;
}
export const catalog = async (sid) => (await load(sid)) || { rows: [], byPid: new Map(), jr: {}, extra: {} };

// Jurnal: pid -> [[qachon o'zgargan, qoldiq, biz qachon bilganmiz], ...]
export const amountAt = (m, pid, t) => {
  let a = m.byPid.get(pid)?.[4] || 0;
  for (const e of m.jr[pid] || []) if (e[0] <= t) a = e[1];
  return a;
};
export const amountNow = (m, pid) => {
  const l = m.jr[pid];
  return l?.length ? l[l.length - 1][1] : m.byPid.get(pid)?.[4] || 0;
};
async function note(sid, m, changes) {
  const out = {};
  for (const [pid, amount, at] of changes) {
    if (!m.byPid.has(pid) || amountNow(m, pid) === amount) continue;
    const l = m.jr[pid] || [];
    const t = Math.max(at, l.length ? l[l.length - 1][0] : 0);
    m.jr[pid] = out[pid] = [...l, [t, amount, Date.now()]];
  }
  if (Object.keys(out).length) await r().hset(skey(sid, 'jr'), out);
  return Object.keys(out).length;
}
export const noteAmounts = async (sid, changes) => note(sid, await catalog(sid), changes);

// ---- tayyorlash ----

const building = new Map();
// Sanash boshlanganda butun ro'yxat o'qiladi (7 mingga yaqin mahsulot, 1–2 daqiqa). Server qayta ishga tushsa,
// tick yana chaqiradi va boshidan o'qiydi.
export function build(sid) {
  if (!building.has(sid)) building.set(sid, doBuild(sid).finally(() => building.delete(sid)));
  return building.get(sid);
}
async function doBuild(sid) {
  const s = await getSess(sid);
  if (!s || s.state !== 'prep') return;
  const started = Date.now();
  try {
    const prices = await priceMap(RETAIL_PRICE_ID(), { fresh: true });
    const rows = new Map();
    let total = 0;
    for (let page = 1; page <= 200; page++) {
      const d = await getProductsPage({ page, limit: LIMIT });
      total = d.total || total;
      for (const p of d.list) if (p?._id && !p.is_deleted && !p.is_archived) rows.set(String(p._id), toRow(p, prices, shopAmount(p)));
      if (d.list.length < LIMIT || page * LIMIT >= total) break;
    }
    if (!rows.size || rows.size < total * 0.9) throw new Error(`ro'yxat chala keldi: ${rows.size} / ${total}`);
    await r().set(skey(sid, 'cat'), [...rows.values()]);
    mem.delete(sid);
    await r().set(skey(sid, 'since'), started);
    if ((await getSess(sid))?.state !== 'prep') return; // tayyorlanayotganda bekor qilingan
    await patchSess(sid, { state: 'open', started_at: Date.now(), products: rows.size, error: null });
    console.log(`sanash: ${rows.size} mahsulot tayyor, ${Math.round((Date.now() - started) / 1000)}s`);
    warmImages(sid).catch((e) => console.error(`sanash rasm: ${errText(e)}`));
  } catch (e) {
    const msg = e?.details?.message || errText(e);
    console.error(`sanash: ro'yxat tayyorlanmadi: ${msg}`);
    await patchSess(sid, { error: String(msg).slice(0, 200) });
  }
}

// ---- qoldiq o'zgarishlari ----

let refreshing = null;
let lastRefresh = 0;
let pause = 0;
export function refresh(sid, { force = false } = {}) {
  if (refreshing) return force ? refreshing.catch(() => {}).then(() => refresh(sid, { force: true })) : refreshing;
  if (!force && Date.now() - lastRefresh < Math.max(REFRESH_MS(), pause)) return Promise.resolve();
  const started = Date.now();
  refreshing = doRefresh(sid).finally(() => {
    refreshing = null;
    lastRefresh = Date.now();
    pause = (Date.now() - started) * 5; // BITO sekin javob bersa, uni band qilib qo'ymaymiz
  });
  return refreshing;
}
async function doRefresh(sid) {
  const m = await load(sid);
  if (!m) return;
  const started = Date.now();
  const since = (Number(await r().get(skey(sid, 'since'))) || started) - 120000;
  // yangi qo'shilgan mahsulotlar (eng yangisi birinchi keladi)
  const fresh = [];
  for (let page = 1; page <= 20; page++) {
    const { list } = await getProductsPage({ page, limit: 50, sort: '-created_at' });
    const hits = list.filter((p) => Date.parse(p.created_at) >= since);
    fresh.push(...hits);
    if (hits.length < list.length || list.length < 50) break;
  }
  const news = fresh.filter((p) => !m.byPid.has(String(p._id)));
  if (news.length) {
    const prices = await priceMap(RETAIL_PRICE_ID(), { fresh: true }).catch(() => ({}));
    const add = {};
    for (const p of news) {
      const row = toRow(p, prices, 0);
      add[row[0]] = { row, seen: Date.now() };
    }
    await r().hset(skey(sid, 'yangi'), add);
    Object.assign(m.extra, add);
    for (const e of Object.values(add)) m.byPid.set(e.row[0], e.row);
    await note(sid, m, news.map((p) => [String(p._id), shopAmount(p), Date.parse(p.created_at) || started]));
  }
  // o'zgargan qoldiqlar (BITO «updated_at» dan keyingilarni beradi; filtr ishlamasa ham natija to'g'ri, faqat sekinroq)
  const changes = [];
  for (let page = 1; page <= 150; page++) {
    const data = await bitoPost('/product-warehouse/get-paging', { page, limit: LIMIT, updated_at: new Date(since).toISOString() });
    const list = Array.isArray(data?.data) ? data.data : [];
    for (const x of list) if (x?.warehouse_id === SHOP().id && !x.is_deleted) changes.push([String(x.product_id), Number(x.amount) || 0, Math.min(Date.parse(x.updated_at) || started, Date.now())]);
    if (list.length < LIMIT || page * LIMIT >= (Number(data?.total) || Infinity)) break;
  }
  await note(sid, m, changes);
  await r().set(skey(sid, 'since'), started);
}

// Tuzatishdan oldin shu mahsulotlarning hozirgi qoldig'i to'g'ridan-to'g'ri BITO'dan
export async function liveAmounts(sid, pids) {
  const out = {};
  for (let page = 1; page <= 10; page++) {
    const data = await bitoPost('/product-warehouse/get-paging', { page, limit: LIMIT, product_ids: pids });
    const list = Array.isArray(data?.data) ? data.data : [];
    for (const x of list) if (x?.warehouse_id === SHOP().id && !x.is_deleted && pids.includes(String(x.product_id))) out[x.product_id] = Number(x.amount) || 0;
    if (list.length < LIMIT || page * LIMIT >= (Number(data?.total) || Infinity)) break;
  }
  await noteAmounts(sid, Object.entries(out).map(([pid, a]) => [pid, a, Date.now()]));
  return out;
}

// ---- telefonlar uchun ----

const forPhone = (x) => x.slice(0, 7);
export async function phoneCatalog(sid) {
  const m = await catalog(sid);
  const at = Date.now();
  const rows = [...m.rows, ...Object.values(m.extra).map((e) => e.row)].map((x) => {
    const y = forPhone(x);
    y[4] = amountNow(m, x[0]);
    return y;
  });
  return { ok: true, sid, at, rows };
}
export async function phoneDelta(sid, since) {
  const m = await catalog(sid);
  const at = Date.now();
  const amt = {};
  for (const [pid, l] of Object.entries(m.jr)) if (l[l.length - 1][2] > since) amt[pid] = l[l.length - 1][1];
  const rows = Object.values(m.extra).filter((e) => e.seen > since).map((e) => {
    const y = forPhone(e.row);
    y[4] = amountNow(m, y[0]);
    return y;
  });
  return { at: at - 2000, amt, rows };
}

// ---- kichik rasmlar ----

const thumbFile = (pid, h) => mediaFile(`sanash/rasm/${pid}-${h}.webp`);
const making = new Map();
export async function thumb(row) {
  const [pid, , , , , h] = row;
  if (!h || !/^[0-9a-f]{24}$/.test(pid)) return null;
  const file = thumbFile(pid, h);
  if (existsSync(file)) return readFileSync(file);
  if (!making.has(file)) {
    making.set(
      file,
      (async () => {
        const res = await fetchWithTimeout(imageUrl(row[9]), {}, 20000);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const sharp = (await import('sharp')).default;
        const buf = await sharp(Buffer.from(await res.arrayBuffer())).rotate().resize(360, 360, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 68 }).toBuffer();
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(`${file}.tmp`, buf);
        renameSync(`${file}.tmp`, file);
        return buf;
      })().finally(() => making.delete(file)),
    );
  }
  return making.get(file);
}
// PDF uchun kichik JPEG rasmlar (pdfkit webp'ni ochmaydi). Vaqt tugasa qolganlari rasmsiz chiqadi.
export async function pdfPics(rows, job = {}, ms = 180000) {
  const out = new Map();
  const end = Date.now() + ms;
  const sharp = (await import('sharp')).default;
  const list = rows.filter((x) => x?.[5]);
  Object.assign(job, { n: 0, all: list.length });
  await mapLimit(list, 6, async (row) => {
    job.n++;
    if (Date.now() > end) return;
    try {
      const buf = await thumb(row);
      if (buf) out.set(row[0], await sharp(buf).resize(140, 140, { fit: 'inside' }).flatten({ background: '#fff' }).jpeg({ quality: 70 }).toBuffer());
    } catch {}
  });
  return out;
}

let warming = false;
export async function warmImages(sid) {
  if (warming) return;
  warming = true;
  try {
    const m = await catalog(sid);
    const list = m.rows.filter((x) => x[5]).sort((a, b) => (b[4] !== 0) - (a[4] !== 0));
    let bad = 0;
    await mapLimit(list, 3, (row) => thumb(row).catch(() => bad++));
    console.log(`sanash: ${list.length - bad} rasm tayyor, ${bad} tasi olinmadi`);
  } finally {
    warming = false;
  }
}
