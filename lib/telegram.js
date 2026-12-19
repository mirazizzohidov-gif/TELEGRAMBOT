import { clock, fetchWithTimeout } from './util.js';

// Media methods make Telegram download/upload files and can take longer; aborting them early could
// lead to duplicates (Telegram finishes, we retry), so they get a longer timeout.
const SLOW_METHODS = new Set(['sendVideo', 'sendMediaGroup', 'postStory', 'sendPhoto', 'editMessageMedia']);

export class TgError extends Error {
  constructor(method, data) {
    super(`${method}: ${data.description || 'Telegram error'}`);
    this.code = data.error_code;
    this.retryAfter = data.parameters?.retry_after;
    this.data = data;
  }
}

// Optional observer of successful calls (the stock report remembers the messages it sends).
let afterOk = null;
export const onTgResult = (fn) => {
  afterOk = fn;
};

// Calls a Bot API method. On 429 waits retry_after and retries (if it fits before `deadline`).
const moved = new Map(); // eski chat id → yangi (superguruhga aylangan guruhlar), shu jarayon uchun

export async function tg(method, payload = {}, { deadline, retries = 3 } = {}, migrated = false) {
  if (!(payload instanceof FormData) && payload.chat_id != null && moved.has(String(payload.chat_id))) payload = { ...payload, chat_id: moved.get(String(payload.chat_id)) };
  const url = `https://api.telegram.org/bot${process.env.BOT_TOKEN}/${method}`;
  for (let attempt = 0; ; attempt++) {
    const init =
      payload instanceof FormData
        ? { method: 'POST', body: payload }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) };
    const r = await fetchWithTimeout(url, init, SLOW_METHODS.has(method) ? 30000 : 10000);
    const data = await r.json().catch(() => ({ ok: false, error_code: r.status, description: `HTTP ${r.status}` }));
    if (data.ok) {
      if (afterOk) await Promise.resolve(afterOk(method, payload, data.result)).catch(() => {});
      return data.result;
    }
    const waitMs = data.error_code === 429 ? ((data.parameters?.retry_after || 1) + 0.5) * 1000 : 0;
    if (waitMs && attempt < retries && (!deadline || Date.now() + waitMs < deadline)) {
      await clock.sleep(waitMs);
      continue;
    }
    // guruh superguruhga aylangan (masalan «Mavzular» yoqilgach): yangi id saqlanadi va chaqiruv shu id bilan takrorlanadi
    const to = data.parameters?.migrate_to_chat_id;
    if (to && !migrated && !(payload instanceof FormData) && payload.chat_id != null) {
      moved.set(String(payload.chat_id), String(to));
      await import('./groupmigrate.js').then((m) => m.migrateGroup(payload.chat_id, to)).catch(() => {});
      return tg(method, { ...payload, chat_id: String(to) }, { deadline, retries }, true);
    }
    // Telegram rasmni havoladan ola olmadi (sayt sekin/bloklagan, rasm juda katta yoki formati mos emas):
    // rasmni o'zimiz yuklab, JPEG qilib, fayl sifatida yuboramiz
    if (method === 'sendPhoto' && !(payload instanceof FormData) && isUrl(payload.photo) && URL_PHOTO_ERR.test(data.description || '')) {
      const form = await uploadForm(payload).catch((e) => {
        console.error(`sendPhoto: rasmni o'zimiz yuklab bo'lmadi (${String(payload.photo).slice(0, 120)}): ${e?.message || e}`);
        return null;
      });
      if (form) return tg(method, form, { deadline, retries }, migrated);
    }
    throw new TgError(method, data);
  }
}

const isUrl = (v) => typeof v === 'string' && /^https?:\/\//i.test(v);
const URL_PHOTO_ERR = /failed to get HTTP URL content|wrong type of the web page content|wrong file identifier\/HTTP URL specified|IMAGE_PROCESS_FAILED|PHOTO_INVALID_DIMENSIONS|PHOTO_SAVE_FILE_INVALID|WEBPAGE_CURL_FAILED|WEBPAGE_MEDIA_EMPTY/i;
const MAX_PHOTO_BYTES = 9.5 * 1024 * 1024;

let sharpLib = null;
const loadSharp = async () => (sharpLib ||= (await import('sharp')).default);

// Downloads the photo URL and builds a multipart sendPhoto payload with a JPEG Telegram accepts
// (≤ 2560 px on the long side, under 10 MB, transparent parts white).
async function uploadForm(payload) {
  const r = await fetchWithTimeout(payload.photo, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; bot)' } }, 20000);
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const bytes = Buffer.from(await r.arrayBuffer());
  if (!bytes.length) throw new Error("bo'sh javob");
  const sharp = await loadSharp();
  const base = sharp(bytes, { failOn: 'none' }).rotate().resize(2560, 2560, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' });
  let jpeg = null;
  for (const quality of [90, 80, 70, 60]) {
    jpeg = await base.clone().jpeg({ quality }).toBuffer();
    if (jpeg.length < MAX_PHOTO_BYTES) break;
  }
  const form = new FormData();
  for (const [k, v] of Object.entries(payload)) {
    if (k === 'photo' || v === undefined || v === null) continue;
    form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  }
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'photo.jpg');
  return form;
}
