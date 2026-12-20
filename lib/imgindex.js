// 🔎 Rasm bo'yicha qidirish (ko'rinishi bo'yicha): BITO'dagi har bir mahsulot rasmi Gemini multimodal
// embedding modeli bilan bir marta vektorga aylantiriladi (Redis'da, int8, ~1 KB / mahsulot). Yangi rasm
// ham vektorga aylantiriladi va eng yaqinlari topiladi — rasmda yozuv bo'lmasa ham, boshqa burchakdan
// olingan bo'lsa ham.
// Indeks dashboard'dan yaratiladi (bir martalik), keyin mahsulot boti saqlagan har bir yangi mahsulot o'zi
// qo'shiladi; «Yangilash» bosilsa faqat indeksda yo'q (yoki rasmi almashgan) mahsulotlar qo'shiladi.

import { loadAiKeys } from './aikeys.js';
import { getProductsPage, imageUrl, productImage, productStock } from './bito.js';
import * as db from './store.js';
import { clock, errText, fetchWithTimeout, mapLimit } from './util.js';

const GAPI = 'https://generativelanguage.googleapis.com/v1beta/models';
export const EMBED_MODEL = () => process.env.IMG_EMBED_MODEL || 'gemini-embedding-2';
export const DIM = 768;
// taxminiy narx: bitta rasm ≈ 260 token; Google narxi o'zgarsa — env bilan tuzatiladi
export const EMBED_USD = () => Number(process.env.IMG_EMBED_USD) || 0.00015;
export const SAME = 0.9; // shundan yuqori — «aynan shu mahsulot bo'lishi mumkin»
export const NEAR = 0.8; // takror tekshiruvida shundan yuqorilari ko'rsatiladi

const VEC = () => db.K.flag('imgidx:vec'); // hash: productId -> { s: sku, n: name, i: image, v: base64 int8 }
const STATE = () => db.K.flag('imgidx:state');
const LOCK = () => db.K.flag('imgidx:lock');

const isTradable = (p) => p && p.is_product !== false && !p.is_archived && !p.is_deleted && !p.completely_deleted;

async function embedKey(key) {
  if (key) return key;
  await loadAiKeys().catch(() => {});
  return process.env.GEMINI_API_KEY || '';
}

// float vektor -> normallashtirilgan int8 (base64)
export function packVector(values) {
  const v = values.slice(0, DIM);
  const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1;
  const q = new Int8Array(v.length);
  for (let i = 0; i < v.length; i++) q[i] = Math.max(-127, Math.min(127, Math.round((v[i] / norm) * 127)));
  return Buffer.from(q.buffer).toString('base64');
}
const unpack = (b64) => {
  const b = Buffer.from(b64, 'base64');
  return new Int8Array(b.buffer, b.byteOffset, b.length);
};
export function similarity(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s / (127 * 127);
}

// Bitta rasm -> vektor (base64 int8). Band bo'lsa (429/503) kutib qayta urinadi.
export async function embedImage(buf, { key = '' } = {}) {
  const k = await embedKey(key);
  if (!k) throw new Error("Gemini kaliti yo'q (dashboard → AI kalitlari)");
  const sharp = (await import('sharp')).default;
  const jpeg = await sharp(buf).rotate().resize(512, 512, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  const body = { content: { parts: [{ inline_data: { mime_type: 'image/jpeg', data: jpeg.toString('base64') } }] }, outputDimensionality: DIM };
  for (let attempt = 0; ; attempt++) {
    const r = await fetchWithTimeout(`${GAPI}/${encodeURIComponent(EMBED_MODEL())}:embedContent`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': k }, body: JSON.stringify(body) }, 30000);
    const d = await r.json().catch(() => ({}));
    const values = d.embedding?.values || d.embeddings?.[0]?.values;
    if (r.ok && Array.isArray(values) && values.length) return packVector(values);
    const msg = d.error?.message || `HTTP ${r.status}`;
    if ((r.status === 429 || r.status >= 500) && attempt < 4) {
      const sec = Number((String(msg).match(/retry in\s+([\d.]+)s/i) || [])[1]) || 5 * (attempt + 1);
      await clock.sleep(Math.min(60, sec) * 1000);
      continue;
    }
    throw Object.assign(new Error(`Gemini embedding ${r.status}: ${msg.slice(0, 200)}`), { status: r.status });
  }
}

// ---------- indeks ----------

let mem = null; // { ver, at, items: [{ id, s, n, i, v: Int8Array }] }

export async function indexState() {
  const s = (await db.redis().get(STATE()).catch(() => null)) || {};
  const count = await db.redis().hlen(VEC()).catch(() => 0);
  return { running: false, done: 0, total: 0, added: 0, failed: 0, ver: 0, ...s, count: Number(count) || 0 };
}
const setState = async (patch) => {
  const s = (await db.redis().get(STATE()).catch(() => null)) || {};
  const next = { ...s, ...patch };
  await db.redis().set(STATE(), next);
  return next;
};

async function loadIndex() {
  const s = await indexState();
  if (mem && mem.ver === s.ver && Date.now() - mem.at < 10 * 60000) return mem;
  const all = (await db.redis().hgetall(VEC())) || {};
  const items = Object.entries(all)
    .map(([id, x]) => (x && x.v ? { id, s: x.s, n: x.n, i: x.i, v: unpack(x.v) } : null))
    .filter(Boolean);
  mem = { ver: s.ver, at: Date.now(), items };
  return mem;
}

export async function addToIndex(p, vec) {
  await db.redis().hset(VEC(), { [String(p._id || p.id)]: { s: String(p.sku || ''), n: String(p.name || '').slice(0, 120), i: productImage(p) || p.image || '', v: vec } });
  const s = await indexState();
  await setState({ ver: (s.ver || 0) + 1 });
}

// Eng o'xshash mahsulotlar: [{ id, sku, name, image, score }]
export async function searchVector(vec, top = 5) {
  const q = typeof vec === 'string' ? unpack(vec) : vec;
  const { items } = await loadIndex();
  return items
    .map((x) => ({ id: x.id, sku: x.s, name: x.n, image: x.i, score: similarity(q, x.v) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, top);
}

// Bir martalik / yangilash: indeksda yo'q yoki rasmi almashgan mahsulotlar. onSpend(usd, n) — xarajat.
// stop(): true qaytarsa to'xtaydi (masalan, chegara tugadi).
export async function buildIndex({ key = '', onSpend = async () => {}, stop = async () => null, pageSize = 100, concurrency = 3 } = {}) {
  if (!(await db.redis().set(LOCK(), 1, { nx: true, ex: 3600 }))) return { ok: false, message: '⏳ Indekslash allaqachon ishlayapti' };
  const existing = (await db.redis().hgetall(VEC())) || {};
  let st = await setState({ running: true, started_at: Date.now(), finished_at: null, done: 0, added: 0, failed: 0, total: 0, error: '', stopped: '' });
  let added = 0;
  let failed = 0;
  let done = 0;
  try {
    for (let page = 1; page <= 500; page++) {
      const { total, list } = await getProductsPage({ page, limit: pageSize });
      if (page === 1) st = await setState({ total });
      const todo = list.filter((p) => isTradable(p) && productImage(p) && existing[String(p._id)]?.i !== productImage(p));
      done += list.length - todo.length;
      const why = await stop();
      if (why) {
        await setState({ stopped: why });
        break;
      }
      let spent = 0;
      await mapLimit(todo, concurrency, async (p) => {
        try {
          const r = await fetchWithTimeout(imageUrl(productImage(p)), {}, 15000);
          if (!r.ok) throw new Error(`rasm HTTP ${r.status}`);
          const vec = await embedImage(Buffer.from(await r.arrayBuffer()), { key });
          await db.redis().hset(VEC(), { [String(p._id)]: { s: String(p.sku || ''), n: String(p.name || '').slice(0, 120), i: productImage(p), v: vec } });
          added++;
          spent += EMBED_USD();
        } catch (e) {
          failed++;
          if (failed <= 3) console.error(`imgindex: ${p.sku}: ${errText(e)}`);
          if (e.status === 400 || e.status === 401 || e.status === 403 || e.status === 404) throw e; // kalit / model xato — to'xtatamiz
        }
        done++;
      });
      if (spent) await onSpend(spent, todo.length);
      await db.redis().expire(LOCK(), 3600).catch(() => {});
      await setState({ done, added, failed, ver: (st.ver || 0) + page });
      if (list.length < pageSize) break;
    }
  } catch (e) {
    await setState({ error: errText(e).slice(0, 300) });
  } finally {
    await setState({ running: false, finished_at: Date.now(), done, added, failed });
    await db.redis().del(LOCK()).catch(() => {});
    mem = null;
  }
  return { ok: true, added, failed, done };
}

export const stockOf = (p) => (p ? productStock(p) : null);
