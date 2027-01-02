// 📋 Sanash: xodimlar sahifasi («Mix Sanash» ilovasi shu sahifani ochadi, kompyuterda ham ishlaydi).
//   GET  /api/sanash            → sahifa          ?f=app.js|sw.js|dash.js|zxing.js|zxing.wasm
//   GET  ?img=<pid>&h=<belgi>   → kichik rasm     ?dl=<token> → Excel/PDF (30 daqiqalik havola)
//   POST ?a=login | sync | cat  (X-Sanash: xodim kaliti)
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { file, rowOf, staffCatalog, sync } from '../lib/sanash/index.js';
import { thumb } from '../lib/sanash/catalog.js';
import { login, userByToken } from '../lib/sanash/store.js';
import { hasRedis } from '../lib/store.js';

const WEB = join(dirname(fileURLToPath(import.meta.url)), '../lib/sanash/web');
const zx = () => join(createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm'), '../..');
const JS = 'text/javascript; charset=utf-8';
const FILES = {
  'app.html': ['text/html; charset=utf-8', () => join(WEB, 'app.html')],
  'app.js': [JS, () => join(WEB, 'app.js')],
  'sw.js': [JS, () => join(WEB, 'sw.js')],
  'dash.js': [JS, () => join(WEB, 'dash.js')],
  'zxing.js': [JS, () => join(zx(), 'iife/reader/index.js')],
  'zxing.wasm': ['application/wasm', () => join(zx(), 'reader/zxing_reader.wasm')],
};
const cache = new Map();
function asset(name) {
  if (!cache.has(name)) {
    let buf = readFileSync(FILES[name][1]());
    // sahifa fayllaridan biri o'zgarsa, sw.js ham o'zgaradi — telefonlar yangisini oladi
    if (name === 'sw.js') buf = Buffer.from(buf.toString('utf8').replace('__VER__', createHash('sha1').update(Buffer.concat(['app.html', 'app.js', 'zxing.js', 'zxing.wasm'].map((n) => asset(n).buf))).digest('hex').slice(0, 12)));
    cache.set(name, { buf, etag: `"${createHash('sha1').update(buf).digest('hex').slice(0, 20)}"` });
  }
  return cache.get(name);
}

export default async function handler(req, res) {
  const q = req.query || {};
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (req.method === 'GET') {
    if (q.img) {
      const row = await rowOf(String(q.img));
      const buf = row && String(q.h) === row[5] ? await thumb(row).catch(() => null) : null;
      res.setHeader('Cache-Control', buf ? 'public, max-age=31536000, immutable' : 'no-store');
      if (!buf) return res.status(404).send('Not found');
      res.setHeader('Content-Type', 'image/webp');
      return res.status(200).send(buf);
    }
    if (q.dl) {
      const f = await file(q.dl);
      res.setHeader('Cache-Control', 'no-store');
      if (!f) return res.status(404).send("Havola eskirgan. Dashboarddan qayta yuklab oling.");
      if (f.none) return res.status(200).send(f.none.replace(/</g, '&lt;'));
      res.setHeader('Content-Type', f.type);
      res.setHeader('Content-Disposition', `${f.type === 'application/pdf' ? 'inline' : 'attachment'}; filename="${f.name}"`);
      return res.status(200).send(f.buf);
    }
    const name = q.f ? String(q.f) : 'app.html';
    if (!Object.hasOwn(FILES, name)) return res.status(404).send('Not found');
    const a = asset(name);
    res.setHeader('Content-Type', FILES[name][0]);
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', a.etag);
    if (req.headers['if-none-match'] === a.etag) return res.status(304).end();
    return res.status(200).send(name === 'zxing.wasm' ? a.buf : a.buf.toString('utf8'));
  }
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ ok: false });
  if (!hasRedis()) return res.status(500).json({ ok: false, message: "Baza ulanmagan" });
  const body = req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body) ? req.body : {};
  if (q.a === 'login') return res.status(200).json(await login(body, String(req.headers['x-forwarded-for'] || '').split(',').pop().trim()));
  const u = await userByToken(req.headers['x-sanash']);
  if (!u) return res.status(401).json({ ok: false, message: 'Qayta kiring' });
  if (q.a === 'sync') return res.status(200).json(await sync(u, body));
  if (q.a === 'cat') return res.status(200).json(await staffCatalog(u));
  return res.status(400).json({ ok: false });
}
