// 📦 Mahsulot qo'shish boti — asosiy botdan alohida Telegram bot.
// Rasm yuboriladi → AI (Gemini) nom, kategoriya va izohni to'ldiradi → tugmalar bilan tannarx, chakana, soni
// kiritiladi → «✅ Saqlash»: rasm BITO'ga yuklanadi, mahsulot yaratiladi (chakana, ulgurji = chakana + ustama %,
// tannarx), soni kirim (purchase, state done, auto income) bilan omborga kiritiladi.
// Sozlamalar dashboard'da (✈️ Telegram → 📦 Mahsulot qo'shish boti), Redis'da saqlanadi.
import { createHash, randomBytes } from 'node:crypto';
import { callGemini, imagePart, parseJson } from './ai.js';
import { loadAiKeys } from './aikeys.js';
import { bitoGet, bitoPost, bitoPut, findBySku, getAllCategories, getProductsPage } from './bito.js';
import * as db from './store.js';
import { fetchWithTimeout } from './util.js';
import { WAREHOUSES } from './warehouses.js';

const ORG = () => process.env.BITO_ORG_ID || '6a326b64864f8e1866f45167';
const CURRENCY = () => process.env.BITO_CURRENCY_ID || '6a326b61864f8e1866f44dc5';
const MEASURE = () => process.env.BITO_MEASURE_ID || '6a326b67864f8e1866f4545f'; // dona
const PRICE_RETAIL = () => process.env.BITO_RETAIL_PRICE_ID || '6a33e90ff8989c9af7d34d01'; // Chakana (so'm)
const PRICE_WHOLESALE = () => process.env.BITO_WHOLESALE_PRICE_ID || '6a33e9037f75460a661a10b4'; // Ulgurji (so'm)
const PRICE_COST = () => process.env.BITO_COST_PRICE_ID || '6a33e92de83e793020ecb9d8'; // Tanarx (so'm)
// mahsulotning qo'shimcha maydonlari (boshqa o'yinchoqlardagi kabi)
const CF_MXIK = '6a9fc73cd4c3a6440adf1e3c';
const CF_PACKAGE = '6a9fc754d4c3a6440adf1f0f';
const CF_DESC = '6abb9255d4c12d3e9ca57793'; // «Yandex uchun izoh»

export const DEFAULTS = {
  on: false,
  token: '',
  username: '',
  secret: '',
  users: [], // Telegram user id'lar (bo'sh — hech kim)
  markup: 25, // ulgurji = chakana + markup %
  warehouse: 'shop',
  supplier_id: process.env.BITO_SUPPLIER_ID || '6a33f313186b6fad1305480b', // «test»
  responsible_id: process.env.BITO_RESPONSIBLE_ID || '6a326b61864f8e1866f44da7',
  mxik: '09505001001000000',
  package_code: '1787284',
  provider: 'gemini', // 'gemini' (bepul) | 'claude'
  claude_key: '',
  claude_model: 'claude-opus-5-5',
  limit_day: 1, // $ — Claude uchun kunlik chegara (0 — chegarasiz)
  limit_month: 10, // $ — oylik chegara (0 — chegarasiz)
  max_image_cents: 0.5, // bitta rasm uchun eng ko'p, sent (0 — chegarasiz)
  usd_rate: 12700, // so'mda ko'rsatish uchun
  // 🎨 Foto tayyorlash: yoqilsa, oddiy rasmdan Gemini (rasm modeli) reklama rasmini chizadi → keyin kartochka
  photo_on: false,
  photo_model: 'gemini-3.1-flash-image',
  photo_key: '', // bo'sh — dashboard'dagi Gemini kaliti (rasm modellari odatda pullik kalit talab qiladi)
  photo_cents: 4.5, // bitta tayyor rasm narxi, sent (model tanlanganda o'zi qo'yiladi, o'zgartirsa bo'ladi)
  photo_max_cents: 5, // bitta tayyor rasm chegarasi, sent: oshsa «rozimisiz?» (0 — so'ramaydi)
  photo_style: '', // qo'shimcha ko'rsatma (masalan: «fon oq bo'lsin»)
  photo_prompt: '', // to'liq o'z prompti ({nomi}, {izoh}, {kod}); bo'sh — standart prompt
};

// Gemini rasm modellari: taxminiy narx, sent / 1 rasm (1K o'lcham). Google narxni o'zgartirsa — dashboard'da tuzating.
export const PHOTO_MODELS = {
  'gemini-3.1-flash-image': { name: 'Gemini 3.1 Flash Image', cents: 4.5 },
  'gemini-2.5-flash-image': { name: 'Gemini 2.5 Flash Image', cents: 3.9 },
  'gemini-3-pro-image': { name: 'Gemini 3 Pro Image', cents: 13.4 },
};
const photoModelName = (m) => PHOTO_MODELS[m]?.name || m;

// Claude narxlari, $ / 1M token (kesh yozish ≈ 1.25×, kesh o'qish ≈ 0.1×)
export const CLAUDE_MODELS = {
  'claude-opus-5-5': { name: 'Claude Opus 5.5', in: 4, out: 20, cr: 0.2 },
  'claude-sonnet-5-5': { name: 'Claude Sonnet 5.5', in: 2, out: 10, cr: 0.1 },
  'claude-haiku-5-5': { name: 'Claude Haiku 5.5', in: 0.1, out: 0.5, cr: 0.01 },
};
const priceOf = (model) => CLAUDE_MODELS[model] || CLAUDE_MODELS[Object.keys(CLAUDE_MODELS).find((m) => String(model).startsWith(m))] || CLAUDE_MODELS['claude-opus-5-5'];
export function usageCost(model, u = {}) {
  const p = priceOf(model);
  const usd = ((u.input_tokens || 0) * p.in + (u.cache_creation_input_tokens || 0) * p.in * 1.25 + (u.cache_read_input_tokens || 0) * p.cr + (u.output_tokens || 0) * p.out) / 1e6;
  return Math.round(usd * 1e6) / 1e6;
}

const CFG_KEY = () => db.K.flag('addbot:cfg');
const DRAFT_KEY = (chat) => db.K.flag(`addbot:draft:${chat}`);
const LOCK_KEY = (chat) => db.K.flag(`addbot:lock:${chat}`);
const DRAFT_TTL = 3 * 86400;
const KIRIM_KEY = (chat) => db.K.flag(`addbot:kirim:${chat}`); // «📥 Kirim» (bor mahsulotga) jarayoni
const KIRIM_TTL = 3600;
export const KIRIM_BTN = '📥 Kirim';
const MAX_PHOTOS = 5; // bitta mahsulotga
const GROUP_KEY = (id) => db.K.flag(`addbot:grp:${id}`); // albom: birinchi rasmni kim olgani
const GROUP_PHOTOS = (id) => db.K.flag(`addbot:grpph:${id}`); // albomning qolgan rasmlari
const SPEND_LOG = () => db.K.flag('addbot:spend:log'); // list: oxirgi 300 ta AI chaqiruvi
const SPEND = (period) => db.K.flag(`addbot:spend:${period}`); // { usd, n } — kun (YYYY-MM-DD) yoki oy (YYYY-MM)
const tashkent = (ms = Date.now()) => new Date(ms + 5 * 3600000).toISOString();
const periods = (ms) => ({ day: tashkent(ms).slice(0, 10), month: tashkent(ms).slice(0, 7) });

export async function getCfg() {
  const saved = db.hasRedis() ? await db.redis().get(CFG_KEY()).catch(() => null) : null;
  return { ...DEFAULTS, ...(saved || {}) };
}

// ---------- Telegram (bu botning o'z tokeni bilan) ----------

async function tga(token, method, payload = {}, timeout = 20000) {
  const r = await fetchWithTimeout(
    `https://api.telegram.org/bot${token}/${method}`,
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) },
    timeout,
  );
  const d = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!d.ok) throw new Error(`${method}: ${d.description || 'Telegram xatosi'}`);
  return d.result;
}

async function fileBuffer(token, fileId) {
  const f = await tga(token, 'getFile', { file_id: fileId });
  const r = await fetchWithTimeout(`https://api.telegram.org/file/bot${token}/${f.file_path}`, {}, 30000);
  if (!r.ok) throw new Error(`rasm yuklanmadi (HTTP ${r.status})`);
  return Buffer.from(await r.arrayBuffer());
}

// ---------- dashboard sozlamalari ----------

export async function cfgView() {
  const c = await getCfg();
  let webhook = null;
  if (c.token) webhook = await tga(c.token, 'getWebhookInfo', {}, 8000).catch((e) => ({ error: e.message }));
  return {
    ok: true,
    cfg: {
      on: c.on,
      token_hint: c.token ? `••••${c.token.slice(-4)}` : '',
      username: c.username,
      users: c.users.join(', '),
      markup: c.markup,
      warehouse: c.warehouse,
      supplier_id: c.supplier_id,
      responsible_id: c.responsible_id,
      mxik: c.mxik,
      package_code: c.package_code,
      provider: c.provider,
      claude_hint: c.claude_key ? `••••${c.claude_key.slice(-4)}` : '',
      claude_model: c.claude_model,
      limit_day: c.limit_day,
      limit_month: c.limit_month,
      max_image_cents: c.max_image_cents,
      usd_rate: c.usd_rate,
      photo_on: c.photo_on,
      photo_model: c.photo_model,
      photo_hint: c.photo_key ? `••••${c.photo_key.slice(-4)}` : '',
      photo_cents: c.photo_cents,
      photo_max_cents: c.photo_max_cents,
      photo_style: c.photo_style,
      photo_prompt: c.photo_prompt || '',
      photo_prompt_default: DEFAULT_PHOTO_PROMPT,
    },
    models: Object.entries(CLAUDE_MODELS).map(([id, m]) => ({ id, ...m })),
    photo_models: await photoModelList(c),
    spend: db.hasRedis() ? { ...(await spendNow()), log: await db.redis().lrange(SPEND_LOG(), 0, 49) } : null,
    warehouses: WAREHOUSES.map((w) => ({ key: w.key, name: w.name })),
    webhook: webhook ? { url: webhook.url || '', pending: webhook.pending_update_count || 0, error: webhook.error || webhook.last_error_message || '' } : null,
  };
}

export const parseIds = (v) => [...new Set(String(v ?? '').split(/[\s,;]+/).map((s) => s.trim()).filter((s) => /^-?\d{4,20}$/.test(s)))];

// body: { token, on, users, markup, warehouse, supplier_id, responsible_id, mxik, package_code }; host — webhook domeni
export async function setCfg(body = {}, host = '') {
  const c = await getCfg();
  const next = { ...c };
  const token = String(body.token ?? '').trim();
  if (token === '-') {
    if (c.token) await tga(c.token, 'deleteWebhook', {}).catch(() => {});
    Object.assign(next, { token: '', username: '', secret: '', on: false });
  } else if (token && token !== c.token) {
    if (!/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/.test(token)) return { ok: false, message: "❌ Token noto'g'ri ko'rinadi (BotFather bergan 123456:ABC… ko'rinishida bo'lishi kerak)" };
    if (process.env.BOT_TOKEN && token === process.env.BOT_TOKEN) return { ok: false, message: '❌ Bu asosiy botning tokeni. @BotFather\'da yangi bot oching.' };
    const me = await tga(token, 'getMe').catch((e) => ({ error: e.message }));
    if (me.error) return { ok: false, message: `❌ Token ishlamadi: ${me.error}` };
    Object.assign(next, { token, username: me.username || '', secret: randomBytes(24).toString('hex') });
  }
  if (body.on !== undefined) next.on = Boolean(body.on);
  if (body.users !== undefined) next.users = parseIds(body.users);
  if (body.markup !== undefined && body.markup !== '') {
    const m = Number(body.markup);
    if (!Number.isFinite(m) || m < 0 || m > 500) return { ok: false, message: "❌ Ustama 0–500% oralig'ida bo'lsin" };
    next.markup = m;
  }
  if (body.warehouse !== undefined && WAREHOUSES.some((w) => w.key === body.warehouse)) next.warehouse = body.warehouse;
  for (const k of ['supplier_id', 'responsible_id']) {
    const v = String(body[k] ?? '').trim();
    if (v && /^[a-f0-9]{24}$/i.test(v)) next[k] = v;
  }
  for (const k of ['mxik', 'package_code']) if (body[k] !== undefined) next[k] = String(body[k]).trim().slice(0, 40);
  if (body.provider === 'gemini' || body.provider === 'claude') next.provider = body.provider;
  if (body.claude_model && CLAUDE_MODELS[body.claude_model]) next.claude_model = body.claude_model;
  if (body.photo_on !== undefined) next.photo_on = Boolean(body.photo_on);
  const pm = String(body.photo_model ?? '').trim().replace(/^models\//, '');
  if (pm && pm !== c.photo_model) {
    if (!/^(gemini|imagen)-[\w.-]{2,60}$/i.test(pm)) return { ok: false, message: "❌ Rasm modeli nomi noto'g'ri" };
    next.photo_model = pm;
    // model almashsa va narx qo'lda o'zgartirilmasa — jadvaldagi narx
    if (PHOTO_MODELS[pm] && (body.photo_cents === undefined || body.photo_cents === '' || Number(body.photo_cents) === c.photo_cents)) {
      next.photo_cents = PHOTO_MODELS[pm].cents;
      delete body.photo_cents;
    }
  }
  if (body.photo_style !== undefined) next.photo_style = String(body.photo_style).trim().slice(0, 500);
  if (body.photo_prompt !== undefined) {
    const pp = String(body.photo_prompt).trim();
    next.photo_prompt = pp === DEFAULT_PHOTO_PROMPT.trim() ? '' : pp.slice(0, 3000);
  }
  const pk = String(body.photo_key ?? '').trim();
  if (pk === '-') next.photo_key = '';
  else if (pk) {
    // Google kalitlari: eski «AIza…» va yangi «AQ.…» — ikkalasi ham bo'ladi; haqiqiyligini Google'ning o'zi tekshiradi
    if (!/^[A-Za-z0-9._-]{20,300}$/.test(pk)) return { ok: false, message: "❌ Gemini API kaliti noto'g'ri ko'rinadi (AIza… yoki AQ.… bo'lishi kerak, bo'sh joysiz)" };
    if (pk !== c.photo_key) {
      const bad = await checkGeminiKey(pk);
      if (bad) return { ok: false, message: `❌ Gemini kaliti ishlamadi: ${bad}` };
      if (db.hasRedis()) await db.redis().del(db.K.flag('addbot:imgmodels')).catch(() => {});
    }
    next.photo_key = pk;
  }
  for (const k of ['limit_day', 'limit_month', 'max_image_cents', 'usd_rate', 'photo_cents', 'photo_max_cents']) {
    if (body[k] === undefined || body[k] === '') continue;
    const v = Number(body[k]);
    if (!Number.isFinite(v) || v < 0 || v > 1e6) return { ok: false, message: `❌ ${k}: noto'g'ri son` };
    next[k] = v;
  }
  const ck = String(body.claude_key ?? '').trim();
  if (ck === '-') next.claude_key = '';
  else if (ck) {
    if (!/^sk-ant-[A-Za-z0-9_-]{20,}$/.test(ck)) return { ok: false, message: "❌ Claude API kaliti sk-ant-… bilan boshlanadi" };
    next.claude_key = ck;
  }
  if (next.provider === 'claude' && !next.claude_key) return { ok: false, message: '❌ Claude tanlangan, lekin API kaliti kiritilmagan' };
  if (next.on && !next.token) return { ok: false, message: '❌ Avval bot tokenini kiriting' };
  // webhook: token yangi bo'lsa yoki bot yoqilsa — shu domenga ulanadi
  if (next.token && next.on && host && (next.token !== c.token || !c.on)) {
    const url = `https://${host}/api/addbot`;
    try {
      await tga(next.token, 'setWebhook', { url, secret_token: next.secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
      await tga(next.token, 'setMyCommands', { commands: [{ command: 'start', description: 'Yordam' }, { command: 'bekor', description: 'Joriy kartochkani bekor qilish' }] }).catch(() => {});
    } catch (e) {
      return { ok: false, message: `❌ Webhook ulanmadi: ${e.message}` };
    }
  }
  if (!next.on && c.on && c.token) await tga(c.token, 'deleteWebhook', {}).catch(() => {});
  await db.redis().set(CFG_KEY(), next);
  const warn = next.on && !next.users.length ? " ⚠️ Foydalanuvchi ID'lari bo'sh — botga hech kim yoza olmaydi." : '';
  return { ok: true, message: `💾 Saqlandi${next.username ? ` (@${next.username})` : ''}${next.on ? ' — ✅ yoqilgan' : " — ⏸ o'chiq"}.${warn}`, ...(await cfgView()) };
}

// ---------- matndan raqamlar ----------

const num = (s) => {
  const n = Number(String(s).replace(/[\s.,']/g, ''));
  return Number.isFinite(n) ? n : null;
};
const NUM = "(\\d{1,3}(?:[ .,']\\d{3})+|\\d+)"; // 155000 · 155 000 · 77.000

// «R8014\nTan. 77.000\nChakana 155000\nSoni 1» → { code: 'R8014', cost: 77000, retail: 155000, qty: 1 }
export function parseNumbers(text) {
  const t = String(text || '');
  const out = {};
  const pick = (re) => {
    const m = t.match(re);
    return m ? num(m[1]) : null;
  };
  const cost = pick(new RegExp(`(?:tan(?:n?arx)?|kelish|olish)\\b\\.?\\s*:?\\s*${NUM}`, 'i'));
  const retail = pick(new RegExp(`(?:chakana|sotish|sotuv)\\b\\.?\\s*(?:narx[i]?)?\\s*:?\\s*${NUM}`, 'i'));
  const qty = pick(/(?:soni|son|miqdori?|kirim)\b\.?\s*:?\s*(\d{1,6})/i) ?? pick(/(\d{1,6})\s*(?:dona|ta)\b/i);
  if (cost) out.cost = cost;
  if (retail) out.retail = retail;
  if (qty != null) out.qty = qty;
  // model kodi (masalan R8014, 9258-a): birinchi qatordagi harf va raqam aralash so'z
  const first = t.split(/\r?\n/)[0];
  const code = first.split(/\s+/).find((w) => w.length <= 20 && /[A-Za-z]/.test(w) && /\d/.test(w) && /^[A-Za-z0-9-]+$/.test(w));
  if (code) out.code = code;
  return out;
}

export const wholesaleOf = (retail, markup) => Math.round((Number(retail) * (100 + Number(markup))) / 100);
const fmt = (n) => (n == null || n === '' ? '—' : `${Number(n).toLocaleString('ru-RU').replace(/\u00a0/g, ' ')} so'm`);
const esc = (s) => String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);

// ---------- AI: rasmdan kartochka ----------

async function categoryList() {
  const { list } = await getAllCategories();
  const byId = new Map(list.map((c) => [c.id, c]));
  const path = (c) => {
    const parts = [c.name];
    let p = c.parent_id && byId.get(c.parent_id);
    for (let i = 0; p && i < 4; i++, p = p.parent_id && byId.get(p.parent_id)) parts.unshift(p.name);
    return parts.join(' / ');
  };
  // mahsulot qo'yiladigan kategoriyalar: ichida kategoriya yo'q yoki mahsuloti bor
  // tartib barqaror (yo'l bo'yicha): AI'ga qisqa raqam (no) beriladi, id emas — ro'yxat 8 baravar qisqaradi va keshlanadi
  return list
    .filter((c) => !c.child_count || c.item_count)
    .map((c) => ({ id: c.id, name: c.name, path: path(c), n: c.item_count }))
    .sort((a, b) => a.path.localeCompare(b.path) || a.id.localeCompare(b.id))
    .map((c, i) => ({ ...c, no: i + 1 }));
}

// «Ota / bo'lim: 12 Nomi; 13 Nomi» — bir xil ota bitta qatorda
export function categoryLines(cats) {
  const groups = new Map();
  for (const c of cats) {
    const parts = c.path.split(' / ');
    const parent = parts.slice(0, -1).join(' / ') || '—';
    if (!groups.has(parent)) groups.set(parent, []);
    groups.get(parent).push(`${c.no} ${parts.at(-1)}`);
  }
  return [...groups].map(([p, items]) => `${p}: ${items.join('; ')}`).join('\n');
}

const SYSTEM_RULES = [
  "Sen O'zbekistondagi sovg'a va o'yinchoq do'koni (Mixpodarok) uchun BITO ERP'ga mahsulot kartochkasini to'ldirasan.",
  'Rasmdagi mahsulotni aniqla va faqat JSON qaytar, boshqa matn yozma:',
  '{"name": "...", "categories": [12, 40, 7], "description": "..."}',
  "name: o'zbek lotin yozuvida, qisqa (3–8 so'z), do'kondagi nomlar kabi: mahsulot turi + brend/personaj + muhim belgi (masalan detal soni). Model kodi berilgan bo'lsa, oxiriga qo'sh.",
  "categories: quyidagi ro'yxatdan eng mos 3 ta kategoriya raqami, eng mosi birinchi.",
  "description: 250–400 belgi, o'zbek lotin. Shu uslubda: «Bayramlar, tug‘ilgan kunlar va turli maxsus kunlarda yaqinlaringizga quvonch ulashing! «NOMI» …(rasmdagi afzalliklar, yosh)… Yaqinlaringiz uchun ajoyib sovg‘a!». Rasmda yo'q narsani o'ylab topma.",
].join('\n');
const systemText = (cats) => `${SYSTEM_RULES}\n\nKategoriyalar (bo'lim: raqam nomi; …):\n${categoryLines(cats)}`;
const hintText = (hint) => (hint ? `Foydalanuvchi yozgan izoh / model kodi: ${hint}` : 'Rasmdagi mahsulot kartochkasini to\'ldir.');

// ---------- xarajatlar ----------

export async function spendNow(ms = Date.now()) {
  const p = periods(ms);
  const [day, month] = await Promise.all([db.redis().get(SPEND(p.day)), db.redis().get(SPEND(p.month))]);
  return { day: { usd: 0, n: 0, ...(day || {}) }, month: { usd: 0, n: 0, ...(month || {}) } };
}

// har bir AI chaqiruvi yoziladi: kim, qaysi model, tokenlar, $ narx
export async function recordSpend(entry) {
  const e = { at: Date.now(), ...entry };
  const p = periods(e.at);
  for (const key of [SPEND(p.day), SPEND(p.month)]) {
    const cur = (await db.redis().get(key)) || { usd: 0, n: 0 };
    await db.redis().set(key, { usd: Math.round(((cur.usd || 0) + (e.usd || 0)) * 1e6) / 1e6, n: (cur.n || 0) + 1 }, { ex: 400 * 86400 });
  }
  await db.redis().lpush(SPEND_LOG(), e);
  await db.redis().ltrim(SPEND_LOG(), 0, 299);
  return e;
}

// chegara: { ok, why }
export async function limitCheck(cfg, ms = Date.now()) {
  const s = await spendNow(ms);
  if (cfg.limit_day > 0 && s.day.usd >= cfg.limit_day) return { ok: false, why: `kunlik chegara $${cfg.limit_day} tugadi (bugun $${s.day.usd.toFixed(3)})` };
  if (cfg.limit_month > 0 && s.month.usd >= cfg.limit_month) return { ok: false, why: `oylik chegara $${cfg.limit_month} tugadi (bu oy $${s.month.usd.toFixed(3)})` };
  return { ok: true, spend: s };
}

export const usdText = (usd, rate) => `$${usd < 0.01 ? usd.toFixed(4) : usd.toFixed(3)} (~${Math.max(1, Math.round(usd * (rate || 12700))).toLocaleString('ru-RU').replace(/\u00a0/g, ' ')} so'm)`;

// ---------- Claude ----------

let claudeClient = null;
async function claude(cfg) {
  if (!claudeClient || claudeClient.key !== cfg.claude_key) {
    let Anthropic;
    try {
      Anthropic = (await import('@anthropic-ai/sdk')).default;
    } catch {
      throw new Error("@anthropic-ai/sdk o'rnatilmagan: serverda `cd /opt/mixbot && npm install` qiling");
    }
    claudeClient = { key: cfg.claude_key, c: new Anthropic({ apiKey: cfg.claude_key }) };
  }
  return claudeClient.c;
}

async function claudeRequest(cfg, cats, jpeg, hint) {
  const params = {
    model: cfg.claude_model,
    max_tokens: 4000,
    // kategoriyalar ro'yxati 5 daqiqa keshlanadi: ketma-ket rasmlarda u 10 baravar arzon
    system: [{ type: 'text', text: systemText(cats), cache_control: { type: 'ephemeral' } }],
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } },
          { type: 'text', text: hintText(hint) },
        ],
      },
    ],
  };
  // oddiy vazifa: kam o'ylash yetadi (Haiku 5.5 ham shu parametrni oladi)
  params.output_config = { effort: 'low' };
  return params;
}

// Rasm yuborilishidan oldin: Claude'ga ketadigan tokenlar soni (bepul so'rov) va taxminiy narx
export async function claudeEstimate(cfg, buf, hint = '', size = CLAUDE_PX) {
  const { jpeg, w, h } = await claudeJpeg(buf, size);
  const cats = await categoryList();
  const params = await claudeRequest(cfg, cats, jpeg, hint);
  const c = await claude(cfg);
  const { input_tokens } = await c.messages.countTokens({ model: params.model, system: params.system, messages: params.messages });
  const outGuess = 700; // JSON javob + qisqa o'ylash
  // kategoriyalar ro'yxati oxirgi 5 daqiqada yuborilgan bo'lsa — keshdan o'qiladi (10 baravar arzon)
  const sysHash = createHash('sha1').update(params.system[0].text).digest('hex').slice(0, 16);
  const warm = (await db.redis().get(WARM_KEY(cfg.claude_model)).catch(() => null)) === sysHash;
  let sys = sysTokens.get(`${cfg.claude_model}:${sysHash}`);
  if (sys == null) {
    sys = (await c.messages.countTokens({ model: params.model, system: params.system, messages: [{ role: 'user', content: '.' }] })).input_tokens;
    sysTokens.set(`${cfg.claude_model}:${sysHash}`, sys);
  }
  const usage = warm ? { input_tokens: Math.max(0, input_tokens - sys), cache_read_input_tokens: sys, output_tokens: outGuess } : { input_tokens, output_tokens: outGuess };
  const usd = usageCost(cfg.claude_model, usage);
  return { w, h, size, input_tokens, sys_tokens: sys, warm, usd };
}
const sysTokens = new Map();
const WARM_KEY = (model) => db.K.flag(`addbot:cwarm:${model}`);
const CLAUDE_PX = 800;

// Bitta rasm chegarasi (sent): taxminiy narx undan oshsa — ok: false, bot «rozimisiz?» deb so'raydi
export async function claudePlan(cfg, buf, hint = '') {
  const cap = (Number(cfg.max_image_cents) || 0) / 100;
  const est = await claudeEstimate(cfg, buf, hint);
  if (!cap || est.usd <= cap) return { ok: true, est };
  return { ok: false, over: true, est, why: `taxminiy narx ${usdText(est.usd, cfg.usd_rate)} rasm chegarasidan (${cfg.max_image_cents} sent) katta` };
}

async function claudeJpeg(buf, size = CLAUDE_PX) {
  const sharp = (await import('sharp')).default;
  // katta rasm baribir kichraytiriladi; rasm qancha kichik bo'lsa, shuncha kam token
  const jpeg = await sharp(buf).rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  const m = await sharp(jpeg).metadata();
  return { jpeg, w: m.width, h: m.height };
}

async function claudeAnalyze(cfg, cats, buf, hint, size = CLAUDE_PX) {
  const { jpeg } = await claudeJpeg(buf, size);
  const params = await claudeRequest(cfg, cats, jpeg, hint);
  const c = await claude(cfg);
  const withFallback = cfg.claude_model !== 'claude-haiku-5-5';
  const r = withFallback
    ? await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
    : await c.messages.create(params);
  const usd = usageCost(r.model || cfg.claude_model, r.usage);
  if ((r.usage?.cache_creation_input_tokens || 0) + (r.usage?.cache_read_input_tokens || 0) > 0)
    await db.redis().set(WARM_KEY(cfg.claude_model), createHash('sha1').update(params.system[0].text).digest('hex').slice(0, 16), { ex: 280 }).catch(() => {});
  const spent = { provider: 'claude', model: r.model || cfg.claude_model, in: r.usage?.input_tokens || 0, out: r.usage?.output_tokens || 0, cache_w: r.usage?.cache_creation_input_tokens || 0, cache_r: r.usage?.cache_read_input_tokens || 0, usd };
  if (r.stop_reason === 'refusal') throw Object.assign(new Error('Claude javob bermadi (refusal)'), { spent });
  const text = (r.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('\n');
  return { text, spent };
}

export async function analyzePhoto(buf, hint = '', cfg = DEFAULTS, plan = null) {
  const cats = await categoryList();
  let text;
  let spent;
  const useClaude = cfg.provider === 'claude' && cfg.claude_key;
  let lim = useClaude ? await limitCheck(cfg) : { ok: true };
  if (lim.ok && plan && !plan.ok && !plan.confirmed) lim = plan;
  if (plan?.gemini) lim = { ok: false, why: 'siz Gemini (bepul)ni tanladingiz' };
  if (useClaude && lim.ok) {
    try {
      ({ text, spent } = await claudeAnalyze(cfg, cats, buf, hint, plan?.est?.size || CLAUDE_PX));
    } catch (e) {
      if (e.spent) await recordSpend({ ...e.spent, note: 'refusal' });
      throw e;
    }
  } else {
    text = await callGemini([{ text: `${systemText(cats)}\n\n${hintText(hint)}` }, await imagePart(buf, 768)], { json: true, temperature: 0.3 });
    spent = { provider: 'gemini', model: 'gemini', in: 0, out: 0, usd: 0, ...(useClaude ? { note: `Claude o'rniga: ${lim.why}` } : {}) };
  }
  const j = parseJson(text) || {};
  const byNo = new Map(cats.map((c) => [String(c.no), c.id]));
  const ids = new Set(cats.map((c) => c.id));
  const picked = (Array.isArray(j.categories) ? j.categories : [])
    .map((x) => String(x).trim())
    .map((x) => byNo.get(x) || (ids.has(x) ? x : null))
    .filter(Boolean);
  const name = String(j.name || '').trim().slice(0, 120);
  const rec = await recordSpend({ ...spent, product: name });
  return {
    name,
    description: String(j.description || '').trim().slice(0, 900),
    cats: [...new Set(picked)].slice(0, 3).map((id) => {
      const c = cats.find((x) => x.id === id);
      return { id, name: c.name, path: c.path };
    }),
    spent: rec,
  };
}

// ---------- 🎨 Foto tayyorlash (Gemini rasm modeli) ----------

const GAPI = 'https://generativelanguage.googleapis.com/v1beta/models';
const photoKey = async (cfg) => {
  if (cfg.photo_key) return cfg.photo_key;
  await loadAiKeys().catch(() => {});
  return process.env.GEMINI_API_KEY || '';
};

// Kalitni saqlashdan oldin Google'da sinash (pul ketmaydi: modellar ro'yxati). Xato bo'lsa — matni, bo'lmasa ''.
// Tarmoq xatosida kalit rad etilmaydi.
export async function checkGeminiKey(key) {
  try {
    const r = await fetchWithTimeout(`${GAPI}?pageSize=1`, { headers: { 'x-goog-api-key': key } }, 8000);
    if (r.ok || r.status >= 500 || r.status === 429) return '';
    const d = await r.json().catch(() => ({}));
    return `${r.status} ${d.error?.status || ''} ${String(d.error?.message || '').slice(0, 160)}`.replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
}

// dashboard uchun: shu kalit ishlata oladigan rasm modellari (Google'dan, kuniga bir marta) + jadval
async function photoModelList(cfg) {
  const known = Object.entries(PHOTO_MODELS).map(([id, m]) => ({ id, ...m }));
  let names = db.hasRedis() ? await db.redis().get(db.K.flag('addbot:imgmodels')).catch(() => null) : null;
  if (!Array.isArray(names)) {
    names = [];
    try {
      const key = await photoKey(cfg);
      if (key) {
        const r = await fetchWithTimeout(`${GAPI}?pageSize=200`, { headers: { 'x-goog-api-key': key } }, 8000);
        const d = await r.json().catch(() => ({}));
        names = (d.models || [])
          .filter((m) => (m.supportedGenerationMethods || []).includes('generateContent') && /image/i.test(m.name))
          .map((m) => String(m.name).replace(/^models\//, ''));
        if (db.hasRedis() && r.ok) await db.redis().set(db.K.flag('addbot:imgmodels'), names, { ex: 86400 }).catch(() => {});
      }
    } catch {
      names = [];
    }
  }
  const extra = names.filter((n) => !PHOTO_MODELS[n]).map((id) => ({ id, name: id, cents: null }));
  const list = [...known, ...extra];
  if (cfg.photo_model && !list.some((m) => m.id === cfg.photo_model)) list.push({ id: cfg.photo_model, name: cfg.photo_model, cents: null });
  return list.map((m) => ({ ...m, available: names.length ? names.includes(m.id) : null }));
}

// Standart prompt. Dashboard'da o'z promptingizni yozsangiz, shu o'rniga ishlatiladi.
// {nomi}, {izoh}, {kod} — mahsulot ma'lumotlari bilan almashtiriladi.
export const DEFAULT_PHOTO_PROMPT = [
  'Make a professional square (1:1) e-commerce marketing image for an online toy and gift shop, based on THIS exact product photo.',
  'Keep the product itself identical: same shape, colors, parts, printed logos and text on the box. Do not invent a different product, do not add parts it does not have.',
  'Put it on a clean, bright, attractive background that fits the product, with soft studio lighting.',
  'Add a large title in Uzbek (Latin script): "{nomi}".',
  'Add 3-4 short feature badges with simple icons, in Uzbek (Latin script), taken only from this description and what is visible in the photo:',
  '"{izoh}"',
  'If an age is visible on the box, add a round age badge (e.g. "6+ yosh").',
  'Spell Uzbek words exactly as given. No prices, phone numbers, website addresses, watermarks or other shop names.',
].join('\n');

export function photoPrompt(d, cfg) {
  const vars = { nomi: d.name || 'Mahsulot', izoh: String(d.description || '').slice(0, 400), kod: d.code || '' };
  const tpl = String(cfg.photo_prompt || '').trim() || DEFAULT_PHOTO_PROMPT;
  return [
    tpl.replace(/\{(nomi|izoh|kod)\}/g, (_, k) => vars[k]),
    cfg.photo_style ? `Extra instructions from the shop: ${cfg.photo_style}` : '',
    d.photo_note ? `Extra instructions for THIS image (most important, follow them): ${d.photo_note}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// Oldindan: narx (jadval / dashboard), chegaradan oshadimi, kunlik/oylik limit
export async function photoPlan(cfg) {
  const usd = (Number(cfg.photo_cents) || 0) / 100;
  const lim = await limitCheck(cfg);
  if (!lim.ok) return { ok: false, limit: true, usd, why: lim.why };
  const cap = (Number(cfg.photo_max_cents) || 0) / 100;
  if (cap && usd > cap) return { ok: false, over: true, usd, why: `tayyor rasm ~${usdText(usd, cfg.usd_rate)} — chegara ${cfg.photo_max_cents} sent` };
  return { ok: true, usd };
}

// Rasm modeli: oddiy rasm → reklama rasmi (Buffer). Har bir chaqiruv jurnalga yoziladi.
export async function generatePhoto(cfg, buf, d) {
  const key = await photoKey(cfg);
  if (!key) throw new Error("Gemini kaliti yo'q (dashboard → AI kalitlari yoki shu yerdagi «Gemini kaliti»)");
  const sharp = (await import('sharp')).default;
  const jpeg = await sharp(buf).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  const body = {
    contents: [{ role: 'user', parts: [{ text: photoPrompt(d, cfg) }, { inline_data: { mime_type: 'image/jpeg', data: jpeg.toString('base64') } }] }],
    generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: '1:1' } },
  };
  const r = await fetchWithTimeout(
    `${GAPI}/${encodeURIComponent(cfg.photo_model)}:generateContent`,
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key }, body: JSON.stringify(body) },
    150000,
  );
  const data = await r.json().catch(() => ({}));
  if (!r.ok || data.error) {
    const msg = data.error?.message || `HTTP ${r.status}`;
    const hint = r.status === 429 ? ' (bepul kalitda rasm modeli yo\'q yoki limit tugagan — pullik kalit kerak)' : r.status === 404 ? ' (bunday model yo\'q — dashboard\'da boshqasini tanlang)' : '';
    throw new Error(`Gemini rasm ${r.status}: ${msg.slice(0, 160)}${hint}`);
  }
  const parts = data.candidates?.[0]?.content?.parts || [];
  const img = parts.map((p) => p.inlineData || p.inline_data).find((x) => x?.data);
  const u = data.usageMetadata || {};
  const spent = { provider: 'gemini-image', model: cfg.photo_model, in: u.promptTokenCount || 0, out: (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0), usd: (Number(cfg.photo_cents) || 0) / 100, product: `🎨 ${d.name || ''}`.trim() };
  if (!img) {
    // rasm qaytmadi: Google pul olmaydi deb hisoblaymiz, lekin yozib qo'yamiz
    await recordSpend({ ...spent, usd: 0, note: `rasm qaytmadi: ${data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || '?'}` });
    throw new Error(`Gemini rasm qaytarmadi (${data.candidates?.[0]?.finishReason || data.promptFeedback?.blockReason || "sabab yo'q"})`);
  }
  const rec = await recordSpend(spent);
  return { buf: Buffer.from(img.data, 'base64'), spent: rec };
}

// Telegram'ga fayl bilan rasm (multipart)
async function tgaUpload(token, method, fields, file) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) if (v !== undefined) fd.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  fd.append(file.field, new Blob([file.buf], { type: 'image/jpeg' }), file.name);
  const r = await fetchWithTimeout(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body: fd }, 60000);
  const d = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!d.ok) throw new Error(`${method}: ${d.description || 'Telegram xatosi'}`);
  return d.result;
}

// Tayyor rasmni chizdirib, kartochkaning asosiy rasmi qiladi (asl rasm ikkinchi bo'lib qoladi)
async function makePhoto(cfg, chat, d, statusId) {
  const say = (text) => (statusId ? tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: statusId, text }).catch(() => {}) : null);
  await say(`🎨 Rasm tayyorlanmoqda (${photoModelName(cfg.photo_model)}, ~${usdText((Number(cfg.photo_cents) || 0) / 100, cfg.usd_rate)})… 10–60 soniya`);
  try {
    const sharp = (await import('sharp')).default;
    const g = await generatePhoto(cfg, await fileBuffer(cfg.token, d.orig_photo || d.photo), d);
    const jpeg = await sharp(g.buf).jpeg({ quality: 90 }).toBuffer();
    d.orig_photo = d.orig_photo || d.photo;
    if (d.msg_id) await tga(cfg.token, 'deleteMessage', { chat_id: chat, message_id: d.msg_id }).catch(() => {});
    const m = await tgaUpload(cfg.token, 'sendPhoto', { chat_id: chat, caption: '…', reply_markup: { inline_keyboard: [] } }, { field: 'photo', buf: jpeg, name: 'tayyor.jpg' });
    d.msg_id = m.message_id;
    d.gen_photo = m.photo[m.photo.length - 1].file_id;
    d.photo = d.gen_photo;
    d.gen_n = (d.gen_n || 0) + 1;
    d.photo_text = `🎨 ${photoModelName(g.spent.model)}: ${usdText(g.spent.usd, cfg.usd_rate)}`;
    delete d.photo_error;
  } catch (e) {
    d.photo_error = errText(e);
    console.error(`addbot: foto: ${d.photo_error}`);
  }
  if (statusId) await tga(cfg.token, 'deleteMessage', { chat_id: chat, message_id: statusId }).catch(() => {});
}

// AI kartochkani to'ldirgandan keyin: foto yoqilgan bo'lsa — chegara tekshiriladi, kerak bo'lsa so'raladi
async function photoStep(cfg, chat, d) {
  const plan = await photoPlan(cfg);
  if (plan.limit) {
    d.photo_error = `tayyorlanmadi: ${plan.why}`;
    return false;
  }
  if (plan.over) {
    const m = await tga(cfg.token, 'sendMessage', {
      chat_id: chat,
      text: `🎨 Tayyor rasm: ${photoModelName(cfg.photo_model)}\nNarxi: ~${usdText(plan.usd, cfg.usd_rate)}\n⚠️ Bu chegaradan (${cfg.photo_max_cents} sent) qimmat. Rozimisiz?`,
      reply_markup: { inline_keyboard: [[{ text: `✅ Ha, tayyorla`, callback_data: 'ab:ph:yes' }, { text: '⏭ Asl rasm bilan', callback_data: 'ab:ph:no' }]] },
    });
    d.ph_pending = { wait_id: m.message_id };
    return true; // javob kutiladi
  }
  const st = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: '🎨 …' });
  await makePhoto(cfg, chat, d, st.message_id);
  return false;
}

// ---------- kartochka ----------

export function missing(d) {
  const m = [];
  if (!d.name) m.push('nomi');
  if (!d.category_id) m.push('kategoriya');
  if (!(d.cost > 0)) m.push('tannarx');
  if (!(d.retail > 0)) m.push('chakana');
  if (d.qty == null) m.push('soni');
  return m;
}

export function cardText(d, cfg) {
  const lines = [
    `📦 <b>${esc(d.name || 'Nomi yo\'q')}</b>`,
    `🔤 Model kodi: ${esc(d.code || '—')}`,
    `📂 Kategoriya: ${esc(d.category_path || d.category_name || '—')}${d.category_id ? (d.category_by === 'ai' ? ' <i>(AI rasmga qarab tanladi)</i>' : ' <i>(siz tanladingiz)</i>') : ''}`,
    ...(d.category_by === 'ai' && (d.cats || []).length > 1 ? [`   boshqa takliflar: ${esc(d.cats.slice(1).map((c) => c.path || c.name).join(' · '))}`] : []),
    `💰 Tannarx: ${fmt(d.cost)}`,
    `🏷 Chakana: ${fmt(d.retail)}`,
    `📦 Ulgurji: ${d.retail > 0 ? `${fmt(wholesaleOf(d.retail, cfg.markup))} (chakana + ${cfg.markup}%)` : '—'}`,
    `🔢 Soni: ${d.qty == null ? '—' : `${d.qty} dona`}`,
    `🖼 Rasmlar: ${photoCount(d)} ta${d.gen_photo ? (d.photo === d.gen_photo ? ' (asosiysi — 🎨 tayyor rasm)' : ' (asosiysi — asl rasm)') : ''}`,
  ];
  if (d.description) lines.push('', `📝 ${esc(d.description.length > 420 ? `${d.description.slice(0, 420)}…` : d.description)}`);
  const m = missing(d);
  const low = lowPrice(d, cfg);
  if (low) lines.push('', `🔻 Diqqat: ${esc(low)}!${d.low_ok ? ' (siz tasdiqladingiz)' : ''}`);
  lines.push('', m.length ? `⚠️ Kiriting: ${m.join(', ')}` : '✅ Hammasi tayyor — «Saqlash»ni bosing');
  if (d.ai_cost_text) lines.push(esc(d.ai_cost_text));
  if (d.photo_text) lines.push(esc(d.photo_text));
  if (d.photo_error) lines.push(`🎨 Rasm ${esc(d.photo_error.slice(0, 160))}`);
  if (d.ai_error) lines.push(`🤖 AI ishlamadi: ${esc(d.ai_error.slice(0, 120))} — nom va kategoriyani qo'lda kiriting`);
  return lines.join('\n').slice(0, 1024);
}

// asosiy + (tayyor bo'lsa) ikkinchisi + qo'shimchalar
const altPhoto = (d) => (d.gen_photo && d.orig_photo ? (d.photo === d.gen_photo ? d.orig_photo : d.gen_photo) : null);
const photoCount = (d) => 1 + (altPhoto(d) ? 1 : 0) + (d.extra_photos || []).length;

const keyboard = (d, cfg = {}) =>
  d.edit
    ? editKeyboard(d, cfg)
    : {
        inline_keyboard: [
          [
            { text: missing(d).length ? "✅ Saqlash (to'ldiring)" : '✅ Saqlash', callback_data: 'ab:save' },
            { text: "✏️ O'zgartirish", callback_data: 'ab:edit' },
          ],
          [{ text: '❌ Bekor', callback_data: 'ab:cancel' }],
        ],
      };

const editKeyboard = (d, cfg = {}) => ({
  inline_keyboard: [
    [
      { text: '💰 Tannarx', callback_data: 'ab:ask:cost' },
      { text: '🏷 Chakana', callback_data: 'ab:ask:retail' },
      { text: '🔢 Soni', callback_data: 'ab:ask:qty' },
    ],
    [
      { text: '✏️ Nomi', callback_data: 'ab:ask:name' },
      { text: '🔤 Kod', callback_data: 'ab:ask:code' },
      { text: '📝 Izoh', callback_data: 'ab:ask:description' },
    ],
    [{ text: '📂 Kategoriya', callback_data: 'ab:cats' }],
    [{ text: `🖼 Rasm qo'shish (${photoCount(d)}/${MAX_PHOTOS})`, callback_data: 'ab:addphoto' }],
    ...(cfg.photo_on || d.gen_photo
      ? [
          [
            { text: d.gen_photo ? '🎨 Qayta tayyorlash' : '🎨 Rasm tayyorlash', callback_data: 'ab:ph:again' },
            ...(d.gen_photo ? [{ text: d.photo === d.gen_photo ? '↩️ Asl rasm asosiy' : '🎨 Tayyor rasm asosiy', callback_data: 'ab:ph:swap' }] : []),
          ],
          [{ text: d.photo_note ? "✍️ Rasm ko'rsatmasi ✓" : "✍️ Rasm uchun ko'rsatma", callback_data: 'ab:ask:photo_note' }],
        ]
      : []),
    [{ text: '⬅️ Orqaga', callback_data: 'ab:back' }],
  ],
});

const ASK = {
  code: "🔤 Model kodini yozing (masalan: R8014). Kodi bo'lmasa — «-»",
  cost: '💰 Tannarxni yozing (masalan: 77000)',
  retail: '🏷 Chakana narxni yozing (masalan: 155000)',
  qty: '🔢 Nechta dona? (masalan: 1). Kirim qilmaslik uchun 0 yozing',
  name: '✏️ Mahsulot nomini yozing',
  description: '📝 Yandex uchun izohni yozing',
  cat: "📂 Kategoriya nomidan bir qismini yozing (masalan: lego)",
  photo_note: "✍️ Shu rasm uchun ko'rsatma yozing (masalan: «fon ko'k bo'lsin, yonida bola o'ynayotgan bo'lsin»). Yozganingizdan keyin rasm qayta tayyorlanadi. O'chirish uchun «-»",
};

const getDraft = async (chat) => db.redis().get(DRAFT_KEY(chat)).catch(() => null);
const putDraft = (chat, d) => db.redis().set(DRAFT_KEY(chat), d, { ex: DRAFT_TTL });

async function showCard(cfg, chat, d) {
  const payload = { chat_id: chat, caption: cardText(d, cfg), parse_mode: 'HTML', reply_markup: keyboard(d, cfg) };
  if (d.msg_id) {
    try {
      await tga(cfg.token, 'editMessageCaption', { ...payload, message_id: d.msg_id });
      return;
    } catch (e) {
      if (/not modified/i.test(e.message)) return;
    }
  }
  const m = await tga(cfg.token, 'sendPhoto', { ...payload, photo: d.photo });
  d.msg_id = m.message_id;
  await putDraft(chat, d);
}

// ---------- BITO'ga saqlash ----------

async function uploadImage(buf, name) {
  const sharp = (await import('sharp')).default;
  const jpeg = await sharp(buf).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
  const d = await bitoPost('/file/upload', { filename: `${name}.jpg`, content_base64: jpeg.toString('base64'), mimetype: 'image/jpeg' });
  const key = typeof d === 'string' ? d : d?.key || d?.path || d?.url || d?.data;
  if (!key || typeof key !== 'string') throw new Error("BITO rasm kalitini qaytarmadi");
  return key;
}

// BITO'dagi mahsulotning asosiy rasmini almashtirish. /product/update hamma maydonni qayta yuborishni talab qiladi
// (yuborilmagan ixtiyoriy maydonlar tozalanadi), shuning uchun mahsulot va uning narxlari avval o'qiladi,
// keyin o'zgarmagan holda qaytariladi — faqat image/images yangi. Oxirida narxlar qayta tekshiriladi.
export function productUpdatePayload(p, prices, image) {
  const keep = (v) => (v === null || v === undefined || v === '' ? undefined : v);
  const old = Array.isArray(p.images) ? p.images : [];
  const main = p.image || old[0];
  const wh = Object.entries(p._warehouses || {}).map(([id, w]) => ({ warehouse_id: id, max_stock: w.max_stock || 0, yellow_line: w.yellow_line || 0, red_line: w.red_line || 0, standard: w.standard ?? 10 }));
  const body = {
    _id: String(p._id),
    name: p.name,
    sku: p.sku,
    measure_id: p.measure?._id || p.measure_id,
    category_id: keep(p.category?._id || p.category_id),
    box_type_id: keep(p.box_type_id),
    box_item: Number(p.box_item) || 0,
    barcode: keep(p.barcode),
    barcodes: (p.barcodes || []).map((b) => (typeof b === 'string' ? { barcode: b, is_active: true } : { barcode: b.barcode, is_active: b.is_active !== false })).filter((b) => b.barcode),
    supplier_ids: p.supplier_ids || [],
    note: p.note ?? '',
    warehouse_number: keep(p.warehouse_number),
    is_product: Boolean(p.is_product),
    is_semi_product: Boolean(p.is_semi_product),
    is_material: Boolean(p.is_material),
    is_marked: Boolean(p.is_marked),
    is_variant: Boolean(p.is_variant),
    dimension: p.dimension,
    measure_ratios: p.measure_ratios || [],
    custom_fields: (p.custom_fields || []).map((f) => ({ _id: f._id, value: f.value ?? null })),
    image,
    images: [image, ...old.filter((x) => x && x !== main && x !== image)].slice(0, 10),
    organizations: (p.organizations || []).map((o) => ({
      organization_id: o.organization_id,
      is_available: o.is_available !== false,
      is_available_for_sale: o.is_available_for_sale !== false,
      max_stock: o.max_stock || 0,
      yellow_line: o.yellow_line || 0,
      red_line: o.red_line || 0,
      standard: o.standard ?? 10,
      prices: o.organization_id === ORG() ? prices : undefined,
      ...(o.organization_id === ORG() && wh.length ? { warehouses: wh } : {}),
    })),
  };
  return JSON.parse(JSON.stringify(body)); // undefined maydonlar olib tashlanadi
}

const PRICE_LISTS = () => [PRICE_RETAIL(), PRICE_WHOLESALE(), PRICE_COST()];

async function productPrices(pid) {
  const vals = await Promise.all(PRICE_LISTS().map((id) => priceOfProduct(id, pid)));
  return PRICE_LISTS().map((price_id, i) => ({ price_id, amount: vals[i] })).filter((x) => x.amount > 0);
}

export async function replaceProductImage(pid, image) {
  const r = await bitoGet(`/product/get-by-id/${encodeURIComponent(pid)}`);
  const p = r?.data && r.data._id ? r.data : r;
  if (!p?._id) throw new Error("mahsulot BITO'da topilmadi");
  const before = await productPrices(pid);
  await bitoPut('/product/update', productUpdatePayload(p, before, image));
  // narxlar o'zgarmaganini tekshirish
  const after = await productPrices(pid).catch(() => null);
  const changed = after ? before.filter((b) => !after.some((a) => a.price_id === b.price_id && a.amount === b.amount)) : [];
  return { changed: changed.length };
}

// eng yangi mahsulotlarning eng katta raqamli SKU'si + 1 (band bo'lsa keyingisi)
export async function nextSku() {
  const { list } = await getProductsPage({ page: 1, limit: 30, sort: '-created_at' });
  const max = Math.max(0, ...list.map((p) => (/^\d{1,12}$/.test(String(p.sku)) ? Number(p.sku) : 0)));
  for (let s = max + 1; s < max + 20; s++) {
    if (!(await findBySku(String(s), { fresh: true }).catch(() => null))) return String(s);
  }
  throw new Error("bo'sh SKU topilmadi");
}

export function productPayload(d, cfg, sku, image, more = []) {
  return {
    name: d.name,
    sku,
    measure_id: MEASURE(),
    category_id: d.category_id,
    note: d.code ? `${d.name} ${d.code}`.slice(0, 200) : d.name,
    is_product: true,
    is_semi_product: false,
    is_material: false,
    is_marked: false,
    ...(image ? { image, images: [image, ...more] } : more.length ? { image: more[0], images: more } : {}),
    organizations: [
      {
        organization_id: ORG(),
        is_available: true,
        is_available_for_sale: true,
        prices: [
          { price_id: PRICE_RETAIL(), amount: d.retail },
          { price_id: PRICE_WHOLESALE(), amount: wholesaleOf(d.retail, cfg.markup) },
          { price_id: PRICE_COST(), amount: d.cost },
        ],
      },
    ],
    custom_fields: [
      { _id: CF_MXIK, value: cfg.mxik || null },
      { _id: CF_PACKAGE, value: cfg.package_code || null },
      { _id: CF_DESC, value: d.description || null },
    ],
  };
}

export function purchasePayload(d, cfg, productId) {
  const wh = WAREHOUSES.find((w) => w.key === cfg.warehouse) || WAREHOUSES[0];
  return {
    organization_id: ORG(),
    state: 'done',
    date: new Date().toISOString(),
    responsible_id: cfg.responsible_id,
    supplier_id: cfg.supplier_id,
    warehouse_id: wh.id,
    currency_id: CURRENCY(),
    is_auto_income: true,
    note: `📦 Mahsulot qo'shish boti${d.kirim ? ' (kirim)' : ''}: ${d.name}`.slice(0, 500),
    orders: [
      {
        products: [
          {
            product_id: productId,
            amount: d.qty,
            cost: d.cost,
            // faqat sotuv narxlari (tannarx narx ro'yxati bu yerda qabul qilinmaydi)
            prices: [
              { price_id: PRICE_RETAIL(), amount: d.retail },
              { price_id: PRICE_WHOLESALE(), amount: d.wholesale ?? wholesaleOf(d.retail, cfg.markup) },
            ].filter((x) => x.amount > 0),
          },
        ],
      },
    ],
    additional_costs: [],
  };
}

const errText = (e) => (e?.details ? `${e.details.message || e.message} (${e.details.code ?? e.details.http_status ?? ''})` : e?.message || String(e));

async function save(cfg, chat, d) {
  const m = missing(d);
  if (m.length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Avval kiriting: ${m.join(', ')}` });
  if (lowPrice(d, cfg) && !d.low_ok) return lowWarn(cfg, chat, d); // tannarxdan past narx tasdiqlanmagan
  if (!(await db.redis().set(LOCK_KEY(chat), 1, { nx: true, ex: 120 }))) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '⏳ Saqlanmoqda, kuting…' });
  const status = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: "⏳ BITO'ga saqlanmoqda…" });
  const say = (text) => tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: status.message_id, text, parse_mode: 'HTML' }).catch(() => {});
  try {
    const sku = await nextSku();
    let image = null;
    let imgErr = '';
    try {
      image = await uploadImage(await fileBuffer(cfg.token, d.photo), sku);
    } catch (e) {
      imgErr = errText(e);
      console.error(`addbot: rasm yuklanmadi: ${imgErr}`);
    }
    // qo'shimcha rasmlar (AI'ga ketmaydi, faqat BITO'ga)
    const more = [];
    for (const [i, fid] of [altPhoto(d), ...(d.extra_photos || [])].filter(Boolean).entries()) {
      try {
        more.push(await uploadImage(await fileBuffer(cfg.token, fid), `${sku}-${i + 2}`));
      } catch (e) {
        imgErr = imgErr || errText(e);
        console.error(`addbot: qo'shimcha rasm yuklanmadi: ${errText(e)}`);
      }
    }
    const p = await bitoPost('/product/create', productPayload(d, cfg, sku, image, more));
    const pid = String(p?._id || p?.id || '');
    if (!pid) throw new Error('BITO mahsulot id qaytarmadi');
    let stock = '';
    if (d.qty > 0) {
      try {
        const pu = await bitoPost('/purchase/create', purchasePayload(d, cfg, pid));
        const wh = WAREHOUSES.find((w) => w.key === cfg.warehouse) || WAREHOUSES[0];
        stock = `📥 Kirim №${pu?.number || '?'}: ${d.qty} dona → ${wh.name}`;
      } catch (e) {
        stock = `⚠️ Kirim qilinmadi: ${esc(errText(e))} — sonini BITO'da kiriting`;
      }
    }
    await db.redis().del(DRAFT_KEY(chat));
    await tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: d.msg_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await say(
      [
        `✅ <b>${esc(d.name)}</b> BITO'ga qo'shildi`,
        `SKU: <code>${sku}</code> · 📂 ${esc(d.category_name)}`,
        `🏷 ${fmt(d.retail)} · 📦 ulgurji ${fmt(wholesaleOf(d.retail, cfg.markup))} · 💰 ${fmt(d.cost)}`,
        stock,
        image ? `🖼 ${1 + more.length} ta rasm qo'shildi${more.length < photoCount(d) - 1 ? ` (${photoCount(d) - 1 - more.length} tasi yuklanmadi)` : ''}` : `⚠️ Rasm qo'shilmadi${imgErr ? `: ${esc(imgErr.slice(0, 150))}` : ''}`,
      ]
        .filter(Boolean)
        .join('\n') + '\n\nKeyingi mahsulot rasmini yuboring.',
    );
    // SKU alohida xabar: bosilsa nusxalanadi, boshqa chatga yuborish oson
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `<code>${sku}</code>`, parse_mode: 'HTML' }).catch(() => {});
  } catch (e) {
    console.error('addbot: save', e);
    await say(`❌ Saqlanmadi: ${esc(errText(e))}\nKartochka turibdi — qayta «Saqlash»ni bosing.`);
  } finally {
    await db.redis().del(LOCK_KEY(chat)).catch(() => {});
  }
}

// ---------- update'lar ----------

const HELP = [
  "📦 <b>Mahsulot qo'shish boti</b>",
  '',
  '1. Mahsulot rasmini yuboring (tagiga model kodi, narxlarni yozsangiz ham bo\'ladi: <code>R8014 tan 77000 chakana 155000 soni 1</code>).',
  '2. Bot nom, kategoriya va izohni o\'zi to\'ldiradi.',
  "3. Bot ketma-ket so'raydi: tannarx → chakana → soni. Ulgurji o'zi hisoblanadi.",
  "4. Kartochkani tekshirasiz: xato bo'lsa «✏️ O'zgartirish», to'g'ri bo'lsa «✅ Saqlash».",
  "5. «✅ Saqlash» — mahsulot rasmi bilan BITO'ga qo'shiladi va omborga kirim qilinadi.",
  "🎨 Dashboard'da «Foto tayyorlash» yoqilsa, bot oddiy rasmdan reklama rasmini chizadi (pullik, narxi oldindan aytiladi).",
  '',
  "📥 <b>Kirim</b> (BITO'da bor mahsulotga): pastdagi «📥 Kirim» tugmasi yoki /kirim → SKU, model kodi yoki nomi → soni → tannarx → «✅ Kirim qilish».",
].join('\n');

const MAIN_KB = { keyboard: [[{ text: KIRIM_BTN }]], resize_keyboard: true, is_persistent: true };

// ---------- 📥 Kirim: BITO'da bor mahsulotga (yangi mahsulot ochilmaydi) ----------

const getKirim = async (chat) => db.redis().get(KIRIM_KEY(chat)).catch(() => null);
const putKirim = (chat, k) => db.redis().set(KIRIM_KEY(chat), k, { ex: KIRIM_TTL });

async function priceOfProduct(priceId, productId) {
  const data = await bitoPost('/price/items/get-paging', { page: 1, limit: 20, price_id: priceId, product_id: productId });
  const list = Array.isArray(data) ? data : data?.data || data?.list || data?.items || [];
  const it = list.find((i) => String(i.product?._id || i.product_id || '') === productId);
  return it && Number(it.amount) > 0 ? Number(it.amount) : null;
}

const stockOf = (p, whId) => Number(p._warehouses?.[whId]?.amount ?? 0) || 0;
const totalStock = (p) => (p.organizations || []).reduce((a, o) => a + (Number(o.amount) || 0), 0);

export function kirimText(k, cfg) {
  const wh = WAREHOUSES.find((w) => w.key === cfg.warehouse) || WAREHOUSES[0];
  return [
    `📥 <b>Kirim</b>`,
    `📦 <b>${esc(k.name)}</b>`,
    `SKU: <code>${esc(k.sku)}</code> · qoldiq: ${k.stock} dona (${esc(wh.name)}: ${k.wh_stock})`,
    `🏷 Chakana: ${fmt(k.retail)} · 📦 Ulgurji: ${fmt(k.wholesale)}`,
    `💰 Tannarx: ${fmt(k.cost)}${k.old_cost && k.cost !== k.old_cost ? ` (avval ${fmt(k.old_cost)})` : ''}`,
    `🔢 Keldi: ${k.qty == null ? '—' : `${k.qty} dona → ${esc(wh.name)}`}`,
  ].join('\n');
}

async function kirimStart(cfg, chat) {
  await putKirim(chat, { wait: 'q' });
  return tga(cfg.token, 'sendMessage', {
    chat_id: chat,
    text: "📥 Kirim — BITO'da bor mahsulotga.\nSKU, model kodi yoki nomidan bir qismini yozing (masalan: 678330 yoki R8014).\nBekor qilish — /bekor",
    reply_markup: { force_reply: true, input_field_placeholder: 'SKU / kod / nom' },
  });
}

async function kirimPick(cfg, chat, p) {
  const pid = String(p._id);
  const wh = WAREHOUSES.find((w) => w.key === cfg.warehouse) || WAREHOUSES[0];
  const [retail, wholesale, cost] = await Promise.all([PRICE_RETAIL(), PRICE_WHOLESALE(), PRICE_COST()].map((id) => priceOfProduct(id, pid).catch(() => null)));
  const k = { pid, name: p.name || 'Nomsiz', sku: String(p.sku || ''), stock: totalStock(p), wh_stock: stockOf(p, wh.id), retail, wholesale, cost, old_cost: cost, qty: null, wait: 'qty' };
  await putKirim(chat, k);
  await tga(cfg.token, 'sendMessage', { chat_id: chat, text: kirimText(k, cfg), parse_mode: 'HTML', reply_markup: { inline_keyboard: [[{ text: '🖼 Rasmni almashtirish', callback_data: 'ab:kimg' }]] } });
  return tga(cfg.token, 'sendMessage', {
    chat_id: chat,
    text: '🔢 Nechta dona keldi? Tugmani bosing yoki sonini yozing.',
    reply_markup: { inline_keyboard: [[1, 2, 3, 5, 10].map((n) => ({ text: String(n), callback_data: `ab:kq:${n}` })), [{ text: '❌ Bekor', callback_data: 'ab:kno' }]] },
  });
}

// soni yozildi: tannarx bor bo'lsa — bitta tugma bilan kirim («✅ To'g'ri»), o'zgargan bo'lsa yangisi yoziladi
async function kirimAfterQty(cfg, chat, k) {
  k.wait = 'cost';
  await putKirim(chat, k);
  if (!(k.cost > 0)) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '💰 Tannarxni yozing (masalan: 77000)', reply_markup: { force_reply: true, input_field_placeholder: 'tannarx' } });
  return tga(cfg.token, 'sendMessage', {
    chat_id: chat,
    text: `${kirimText(k, cfg)}\n\n💰 Tannarx to'g'rimi? To'g'ri bo'lsa tugmani bosing, o'zgargan bo'lsa yangisini yozing.`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: `✅ To'g'ri — kirim qilish`, callback_data: 'ab:kok' }], [{ text: '❌ Bekor', callback_data: 'ab:kno' }]] },
  });
}

async function kirimImage(cfg, chat, k, fileId) {
  k.img_wait = false;
  await putKirim(chat, k);
  const st = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: "🖼 BITO'ga yuklanyapti…" });
  const say = (text) => tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: st.message_id, text, parse_mode: 'HTML' }).catch(() => {});
  try {
    const path = await uploadImage(await fileBuffer(cfg.token, fileId), `${k.sku || k.pid}-${Date.now().toString(36)}`);
    const r = await replaceProductImage(k.pid, path);
    await say(`✅ Rasm almashtirildi: <b>${esc(k.name)}</b>${r.changed ? "\n⚠️ Narxlardan biri o'zgarib qoldi — BITO'da tekshiring!" : ''}${k.wait ? '\n\nKirimni davom ettiring 👆' : ''}`);
  } catch (e) {
    console.error('addbot: rasm almashtirish', e);
    await say(`❌ Rasm almashmadi: ${esc(errText(e))}`);
  }
}

async function kirimConfirm(cfg, chat, k) {
  k.wait = null;
  await putKirim(chat, k);
  return tga(cfg.token, 'sendMessage', {
    chat_id: chat,
    text: `${kirimText(k, cfg)}\n\nTo'g'rimi?`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: '✅ Kirim qilish', callback_data: 'ab:kok' }, { text: '❌ Bekor', callback_data: 'ab:kno' }]] },
  });
}

// matn kirim jarayoniga tegishli bo'lsa — true
async function kirimText_(cfg, chat, text, k) {
  if (k.wait === 'q') {
    if (text.length < 2) {
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: '🔎 Kamida 2 ta belgi yozing.' });
      return true;
    }
    const { list } = await getProductsPage({ page: 1, limit: 8, search: text });
    const exact = list.find((p) => String(p.sku) === text);
    if (exact || list.length === 1) {
      await kirimPick(cfg, chat, exact || list[0]);
      return true;
    }
    if (!list.length) {
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🔎 «${text}» topilmadi. Boshqacha yozing (SKU, kod yoki nomdan bir so'z) yoki /bekor` });
      return true;
    }
    k.found = list.map((p) => ({ _id: String(p._id), name: p.name, sku: p.sku, organizations: (p.organizations || []).map((o) => ({ amount: o.amount })), _warehouses: p._warehouses || {} }));
    await putKirim(chat, k);
    const rows = list.map((p) => [{ text: `${p.sku || ''} · ${p.name || ''}`.slice(0, 64), callback_data: `ab:kp:${p._id}` }]);
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🔎 ${list.length} ta topildi${list.length >= 8 ? " (birinchi 8 tasi — aniqroq yozsangiz kamayadi)" : ''}. Qaysi biri?`, reply_markup: { inline_keyboard: rows } });
    return true;
  }
  if (k.wait === 'qty' || k.wait === 'cost') {
    if (k.wait === 'cost' && text === '-' && k.cost > 0) return (await kirimConfirm(cfg, chat, k)), true;
    const m = text.match(new RegExp(NUM));
    const n = m ? num(m[1]) : null;
    if (n == null || n <= 0) {
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: k.wait === 'qty' ? '❌ Sonini raqam bilan yozing (masalan: 5)' : '❌ Tannarxni raqam bilan yozing (masalan: 77000)' });
      return true;
    }
    if (k.wait === 'qty') {
      k.qty = n;
      await kirimAfterQty(cfg, chat, k);
      return true;
    }
    k.cost = n;
    await kirimConfirm(cfg, chat, k);
    return true;
  }
  return false;
}

async function kirimCallback(cfg, cb, chat, act, arg) {
  const k = await getKirim(chat);
  const msgId = cb.message?.message_id;
  const clear = () => (msgId ? tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: msgId, reply_markup: { inline_keyboard: [] } }).catch(() => {}) : null);
  if (!k) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `Bu kirim eskirgan. «${KIRIM_BTN}» ni qayta bosing.`, reply_markup: MAIN_KB });
  if (act === 'kp') {
    if (k.wait !== 'q' || !arg) return;
    const p = (k.found || []).find((x) => x._id === arg);
    await clear();
    if (!p || !p._id) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '❌ Mahsulot ochilmadi. Qaytadan qidiring.' });
    return kirimPick(cfg, chat, p);
  }
  if (act === 'kimg') {
    if (!k.pid) return;
    k.img_wait = true;
    await putKirim(chat, k);
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🖼 «${k.name}» uchun yangi rasmni yuboring (BITO'dagi asosiy rasm almashadi). Bekor qilish — /bekor` });
  }
  if (act === 'kq') {
    const n = Number(arg);
    if (k.wait !== 'qty' || !(n > 0)) return;
    k.qty = n;
    await clear();
    return kirimAfterQty(cfg, chat, k);
  }
  if (act === 'kno') {
    await db.redis().del(KIRIM_KEY(chat));
    await clear();
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '❌ Kirim bekor qilindi', reply_markup: MAIN_KB });
  }
  if (act === 'kok') {
    if (!(k.qty > 0) || !(k.cost > 0) || !k.pid) return;
    if (!(await db.redis().set(LOCK_KEY(chat), 1, { nx: true, ex: 60 }))) return;
    await clear();
    try {
      const pu = await bitoPost('/purchase/create', purchasePayload({ name: k.name, qty: k.qty, cost: k.cost, retail: k.retail, wholesale: k.wholesale, kirim: true }, cfg, k.pid));
      const wh = WAREHOUSES.find((w) => w.key === cfg.warehouse) || WAREHOUSES[0];
      await db.redis().del(KIRIM_KEY(chat));
      return tga(cfg.token, 'sendMessage', {
        chat_id: chat,
        text: `✅ Kirim №${esc(pu?.number || '?')}: <b>${esc(k.name)}</b>\n+${k.qty} dona → ${esc(wh.name)} · tannarx ${fmt(k.cost)}\nSKU: <code>${esc(k.sku)}</code>`,
        parse_mode: 'HTML',
        reply_markup: MAIN_KB,
      });
    } catch (e) {
      console.error('addbot: kirim', e);
      return tga(cfg.token, 'sendMessage', {
        chat_id: chat,
        text: `❌ Kirim qilinmadi: ${esc(errText(e))}`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🔁 Qayta urinish', callback_data: 'ab:kok' }, { text: '❌ Bekor', callback_data: 'ab:kno' }]] },
      });
    } finally {
      await db.redis().del(LOCK_KEY(chat)).catch(() => {});
    }
  }
}

async function addExtra(cfg, chat, d, fids) {
  const room = MAX_PHOTOS - photoCount(d);
  const add = fids.filter((f) => f && f !== d.photo && f !== altPhoto(d) && !(d.extra_photos || []).includes(f)).slice(0, Math.max(0, room));
  d.extra_photos = [...(d.extra_photos || []), ...add];
  return { added: add.length, dropped: fids.length - add.length };
}

async function onPhoto(cfg, msg) {
  const chat = msg.chat.id;
  const photo = msg.photo[msg.photo.length - 1].file_id;
  const caption = String(msg.caption || '');
  const group = msg.media_group_id ? String(msg.media_group_id) : '';
  if (group && !(await db.redis().set(GROUP_KEY(group), 1, { nx: true, ex: 600 }))) {
    // albomning keyingi rasmi: birinchi rasmning kartochkasiga qo'shiladi
    const cur = await getDraft(chat);
    if (cur && cur.group === group && cur.msg_id) {
      await addExtra(cfg, chat, cur, [photo]);
      await putDraft(chat, cur);
      return showCard(cfg, chat, cur);
    }
    await db.redis().rpush(GROUP_PHOTOS(group), photo);
    await db.redis().expire(GROUP_PHOTOS(group), 600);
    return;
  }
  const kir = group ? null : await getKirim(chat);
  if (kir?.img_wait && kir.pid) return kirimImage(cfg, chat, kir, photo);
  await db.redis().del(KIRIM_KEY(chat)).catch(() => {}); // yangi rasm — kirim jarayoni (bo'lsa) to'xtaydi
  const prev = await getDraft(chat);
  if (prev && prev.wait === 'photo' && !group) {
    // «🖼 Rasm qo'shish» bosilgan: bu rasm joriy mahsulotga qo'shiladi
    const r = await addExtra(cfg, chat, prev, [photo]);
    prev.wait = null;
    await putDraft(chat, prev);
    if (!r.added) await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Ko'pi bilan ${MAX_PHOTOS} ta rasm` });
    return showCard(cfg, chat, prev);
  }
  const nums = parseNumbers(caption);
  const d = { photo, group, extra_photos: [], caption: caption.slice(0, 300), at: Date.now(), name: '', description: '', category_id: '', category_name: '', cats: [], cost: null, retail: null, qty: null, code: '', wait: null, msg_id: null, ...nums };
  const wait = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: '🤖 Rasmni o\'qiyapman…' });
  const img = await fileBuffer(cfg.token, photo);
  let plan = null;
  if (cfg.provider === 'claude' && cfg.claude_key) {
    // Claude'ga yuborishdan oldin: rasm o'lchami, tokenlar va taxminiy narx (token sanash bepul)
    try {
      plan = await claudePlan(cfg, img, d.caption);
      const lim = await limitCheck(cfg);
      const e = plan.est;
      const cheap = cfg.claude_model !== 'claude-haiku-5-5' ? usageCost('claude-haiku-5-5', { input_tokens: e.input_tokens, output_tokens: 700 }) : null;
      const head = `🤖 ${priceOf(cfg.claude_model).name} · rasm ${e.w}×${e.h} · ~${e.input_tokens} token${e.warm ? ' (ro\'yxat keshda)' : ''}\nTaxminiy narx: ${usdText(e.usd, cfg.usd_rate)}${cheap != null ? `\n💡 Haiku 5.5 bilan ~${usdText(cheap, cfg.usd_rate)} (dashboard'da model tanlanadi)` : ''}`;
      if (lim.ok && plan.over) {
        // chegaradan qimmat: rozilik so'raladi
        d.pending = { est: e, wait_id: wait.message_id };
        await putDraft(chat, d);
        return tga(cfg.token, 'editMessageText', {
          chat_id: chat,
          message_id: wait.message_id,
          text: `${head}\n⚠️ Bu rasm chegaradan (${cfg.max_image_cents} sent) qimmat. Rozimisiz?`,
          reply_markup: {
            inline_keyboard: [
              [{ text: `✅ Ha, Claude (${usdText(e.usd, cfg.usd_rate)})`.slice(0, 60), callback_data: 'ab:ai:claude' }],
              [{ text: '🆓 Gemini (bepul)', callback_data: 'ab:ai:gemini' }, { text: '❌ Bekor', callback_data: 'ab:cancel' }],
            ],
          },
        });
      }
      await tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: wait.message_id, text: `${head}${lim.ok ? '' : `\n⚠️ ${lim.why} — Gemini (bepul) ishlatiladi`}\nO'qiyapman…` }).catch(() => {});
    } catch (e) {
      console.error(`addbot: estimate: ${errText(e)}`);
    }
  }
  await analyzeAndShow(cfg, chat, d, img, plan, wait.message_id);
}

async function analyzeAndShow(cfg, chat, d, img, plan, waitId) {
  try {
    const ai = await analyzePhoto(img, [d.code, d.caption].filter(Boolean).join(' | ').slice(0, 300), cfg, plan);
    d.ai_cost = ai.spent;
    d.name = ai.name;
    d.description = ai.description;
    d.cats = ai.cats;
    if (ai.cats[0]) Object.assign(d, { category_id: ai.cats[0].id, category_name: ai.cats[0].name, category_path: ai.cats[0].path, category_by: 'ai' });
    if (d.code && d.name && !d.name.toLowerCase().includes(d.code.toLowerCase())) d.name = `${d.name} ${d.code}`;
  } catch (e) {
    d.ai_error = errText(e);
    console.error(`addbot: AI: ${d.ai_error}`);
  }
  if (d.ai_cost?.provider === 'claude') {
    const sp = await spendNow();
    d.ai_cost_text = `🤖 ${priceOf(d.ai_cost.model).name}: ${usdText(d.ai_cost.usd, cfg.usd_rate)} · bu oy $${sp.month.usd.toFixed(sp.month.usd < 1 ? 3 : 2)}${cfg.limit_month > 0 ? ` / $${cfg.limit_month}` : ''}`;
  } else if (d.ai_cost?.note) d.ai_cost_text = `🤖 Gemini (bepul) — ${d.ai_cost.note}`;
  delete d.pending;
  if (d.group) {
    const rest = (await db.redis().lrange(GROUP_PHOTOS(d.group), 0, -1).catch(() => [])) || [];
    if (rest.length) {
      await addExtra(cfg, chat, d, rest.map(String));
      await db.redis().del(GROUP_PHOTOS(d.group)).catch(() => {});
    }
  }
  if (waitId) await tga(cfg.token, 'deleteMessage', { chat_id: chat, message_id: waitId }).catch(() => {});
  if (cfg.photo_on && !d.ai_error && (await photoStep(cfg, chat, d))) return putDraft(chat, d); // «rozimisiz?» javobi kutiladi
  await putDraft(chat, d);
  await showCard(cfg, chat, d);
  await askNext(cfg, chat, d);
}

// Model kodi: nomning oxirida ham turadi (eski kod almashtiriladi)
export function setCode(d, raw) {
  const code = String(raw || '').trim().replace(/\s+/g, ' ').slice(0, 40);
  const old = d.code;
  if (old && d.name && d.name.toLowerCase().endsWith(old.toLowerCase())) d.name = d.name.slice(0, -old.length).trim();
  d.code = code;
  d.code_done = true;
  if (code && d.name && !d.name.toLowerCase().includes(code.toLowerCase())) d.name = `${d.name} ${code}`.slice(0, 120);
}

// Ketma-ket so'rash: tannarx → chakana → soni (→ kategoriya / nom, agar AI topmagan bo'lsa).
// Hammasi yozilgach — kartochka «✅ Saqlash» / «✏️ O'zgartirish» bilan qoladi.
// Chakana yoki ulgurji tannarxdan past bo'lsa — matn (aks holda null)
export function lowPrice(d, cfg) {
  if (!(d.cost > 0) || !(d.retail > 0)) return null;
  const whole = wholesaleOf(d.retail, cfg.markup ?? 25);
  const bad = [];
  if (d.retail < d.cost) bad.push(`chakana ${fmt(d.retail)}`);
  if (whole < d.cost) bad.push(`ulgurji ${fmt(whole)}`);
  return bad.length ? `${bad.join(' va ')} tannarxdan (${fmt(d.cost)}) past` : null;
}

export function nextField(d, cfg = {}) {
  if (!d.code && !d.code_done) return 'code';
  if (d.category_by === 'ai' && d.category_id) return 'catok'; // AI tanlagan kategoriya ko'rsatilib, tasdiqlanadi
  for (const k of ['cost', 'retail']) if (d[k] == null) return k;
  if (lowPrice(d, cfg) && !d.low_ok) return 'lowprice';
  if (d.qty == null) return 'qty';
  if (!d.category_id) return 'cat';
  if (!d.name) return 'name';
  return null;
}
async function lowWarn(cfg, chat, d) {
  return tga(cfg.token, 'sendMessage', {
    chat_id: chat,
    text: `⚠️ Diqqat: ${lowPrice(d, cfg)}! Zarariga sotiladi.\nTo'g'rimi?`,
    reply_markup: {
      inline_keyboard: [
        [{ text: '🏷 Chakanani qayta yozish', callback_data: 'ab:ask:retail' }, { text: '💰 Tannarxni qayta yozish', callback_data: 'ab:ask:cost' }],
        [{ text: "✅ Ha, to'g'ri — davom etish", callback_data: 'ab:lowok' }],
      ],
    },
  });
}

async function askNext(cfg, chat, d) {
  const k = nextField(d, cfg);
  if (!k) {
    // hammasi yozildi: tayyor kartochka pastda yangidan yuboriladi (eskisi yuqorida qolib ketgan)
    if (d.msg_id) await tga(cfg.token, 'deleteMessage', { chat_id: chat, message_id: d.msg_id }).catch(() => {});
    d.msg_id = null;
    d.wait = null;
    d.edit = false;
    await putDraft(chat, d);
    return showCard(cfg, chat, d);
  }
  d.wait = k;
  await putDraft(chat, d);
  if (k === 'lowprice') return lowWarn(cfg, chat, d);
  if (k === 'catok') {
    const list = [d.cats.find((c) => c.id === d.category_id) || { id: d.category_id, name: d.category_name, path: d.category_path }, ...d.cats.filter((c) => c.id !== d.category_id)];
    return categoryButtons(cfg, chat, d, list, `📂 AI rasmga qarab shu kategoriyani tanladi:\n<b>${esc(d.category_path || d.category_name)}</b>\n\nTo'g'ri bo'lsa ✅ ni bosing, bo'lmasa boshqasini tanlang yoki qidiring.`);
  }
  if (k === 'cat' && d.cats?.length) return categoryButtons(cfg, chat, d, d.cats, '📂 Kategoriyani tanlang:');
  return tga(cfg.token, 'sendMessage', { chat_id: chat, text: ASK[k], reply_markup: { force_reply: true, input_field_placeholder: ASK[k].slice(0, 60) } });
}

async function categoryButtons(cfg, chat, d, list, title) {
  const short = (c) => (c.path ? c.path.split(' / ').slice(-2).join(' › ') : c.name);
  const rows = list.slice(0, 8).map((c, i) => [{ text: `${d.wait === 'catok' && i === 0 ? '✅' : '📂'} ${short(c)}`.slice(0, 64), callback_data: `ab:cat:${c.id}` }]);
  rows.push([{ text: '🔎 Boshqasini qidirish', callback_data: 'ab:ask:cat' }]);
  await tga(cfg.token, 'sendMessage', { chat_id: chat, text: title, parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
}

async function onText(cfg, msg) {
  const chat = msg.chat.id;
  const text = String(msg.text || '').trim();
  if (/^\/(start|help|yordam)/i.test(text)) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: HELP, parse_mode: 'HTML', reply_markup: MAIN_KB });
  if (text === KIRIM_BTN || /^\/kirim\b/i.test(text)) return kirimStart(cfg, chat);
  const k = await getKirim(chat);
  if (k && /^\/(bekor|cancel)/i.test(text)) {
    await db.redis().del(KIRIM_KEY(chat));
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '❌ Kirim bekor qilindi', reply_markup: MAIN_KB });
  }
  if (k?.wait && (await kirimText_(cfg, chat, text, k))) return;
  const d = await getDraft(chat);
  if (/^\/(bekor|cancel)/i.test(text)) {
    await db.redis().del(DRAFT_KEY(chat));
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: d ? '❌ Kartochka bekor qilindi' : "Kartochka yo'q. Mahsulot rasmini yuboring." });
  }
  if (!d) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '📷 Avval mahsulot rasmini yuboring.\n\n/start — yordam' });
  if (d.pending || d.ph_pending) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Avval tugmalardan birini bosing.' });
  const w = d.wait;
  if (w === 'cost' || w === 'retail' || w === 'qty') {
    const m = text.match(new RegExp(NUM)); // «2 dona», «155 000 so'm» ham bo'ladi
    const n = m ? num(m[1]) : null;
    if (n == null || n < 0 || (w !== 'qty' && n === 0)) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ Raqam yozing. ${ASK[w]}` });
    d[w] = n;
    if (w === 'cost' || w === 'retail') d.low_ok = false; // narx o'zgardi — tannarxdan pastlik qayta tekshiriladi
  } else if (w === 'code') {
    setCode(d, text === '-' ? '' : text);
  } else if (w === 'photo_note') {
    d.photo_note = text === '-' ? '' : text.slice(0, 500);
    d.wait = null;
    await putDraft(chat, d);
    if (!d.photo_note) {
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: "✍️ Ko'rsatma o'chirildi" });
      return showCard(cfg, chat, d);
    }
    return regenPhoto(cfg, chat, d);
  } else if (w === 'name' || w === 'description') {
    d[w] = text.slice(0, w === 'name' ? 120 : 900);
  } else if (w === 'cat' || w === 'catok') {
    const q = text.toLowerCase();
    const found = (await categoryList()).filter((c) => c.path.toLowerCase().includes(q)).sort((a, b) => b.n - a.n);
    if (!found.length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🔎 «${text}» topilmadi. Boshqa so'z yozing.` });
    if (found.length > 1) return categoryButtons(cfg, chat, d, found, `🔎 ${found.length} ta topildi${found.length > 8 ? ' (birinchi 8 tasi)' : ''}:`);
    Object.assign(d, { category_id: found[0].id, category_name: found[0].name, category_path: found[0].path, category_by: 'user' });
  } else {
    const nums = parseNumbers(text);
    if (!Object.keys(nums).filter((k) => k !== 'code').length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Kartochkadagi tugmalardan birini bosing yoki yangi rasm yuboring.' });
    delete nums.code;
    Object.assign(d, nums);
  }
  d.wait = null;
  d.edit = false;
  await putDraft(chat, d);
  await showCard(cfg, chat, d);
  await askNext(cfg, chat, d);
}

// 🎨 Qayta tayyorlash (tugma yoki yangi ko'rsatmadan keyin): chegara tekshiriladi, qimmat bo'lsa «Rozimisiz?»
async function regenPhoto(cfg, chat, d) {
  if (!d.gen_photo && photoCount(d) >= MAX_PHOTOS) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Ko'pi bilan ${MAX_PHOTOS} ta rasm` });
  const plan = await photoPlan(cfg);
  if (plan.limit) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🎨 ${plan.why}` });
  if (plan.over) {
    const m = await tga(cfg.token, 'sendMessage', {
      chat_id: chat,
      text: `🎨 ${photoModelName(cfg.photo_model)}: ~${usdText(plan.usd, cfg.usd_rate)}\n⚠️ Chegaradan (${cfg.photo_max_cents} sent) qimmat. Rozimisiz?`,
      reply_markup: { inline_keyboard: [[{ text: '✅ Ha, tayyorla', callback_data: 'ab:ph:yes' }, { text: '⏭ Kerak emas', callback_data: 'ab:ph:no' }]] },
    });
    d.ph_pending = { wait_id: m.message_id };
    return putDraft(chat, d);
  }
  const st = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: '🎨 …' });
  await makePhoto(cfg, chat, d, st.message_id);
  await putDraft(chat, d);
  return showCard(cfg, chat, d);
}

async function onCallback(cfg, cb) {
  const chat = cb.message?.chat?.id;
  const [, act, arg] = String(cb.data || '').split(':');
  await tga(cfg.token, 'answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
  if (!chat) return;
  if (act === 'kp' || act === 'kq' || act === 'kimg' || act === 'kok' || act === 'kno') return kirimCallback(cfg, cb, chat, act, arg);
  const d = await getDraft(chat);
  if (!d) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: "Bu kartochka eskirgan. Mahsulot rasmini qaytadan yuboring." });
  if (act === 'ai' && d.pending) {
    const waitId = d.pending.wait_id;
    const plan = { ok: false, est: d.pending.est, confirmed: arg === 'claude', gemini: arg !== 'claude' };
    d.pending = { ...d.pending, busy: true };
    await putDraft(chat, d);
    await tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: waitId, text: `🤖 ${arg === 'claude' ? priceOf(cfg.claude_model).name : 'Gemini'} o'qiyapti…` }).catch(() => {});
    return analyzeAndShow(cfg, chat, d, await fileBuffer(cfg.token, d.photo), plan, waitId);
  }
  if (act === 'ph') {
    if (d.ph_pending && (arg === 'yes' || arg === 'no')) {
      const waitId = d.ph_pending.wait_id;
      delete d.ph_pending;
      await putDraft(chat, d);
      await tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: waitId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      if (arg === 'yes') await makePhoto(cfg, chat, d, waitId);
      else await tga(cfg.token, 'deleteMessage', { chat_id: chat, message_id: waitId }).catch(() => {});
      await putDraft(chat, d);
      await showCard(cfg, chat, d);
      return askNext(cfg, chat, d);
    }
    if (d.pending || d.ph_pending) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Avval tugmalardan birini bosing.' });
    if (arg === 'swap' && d.gen_photo && d.orig_photo) {
      d.photo = d.photo === d.gen_photo ? d.orig_photo : d.gen_photo;
      await putDraft(chat, d);
      await tga(cfg.token, 'editMessageMedia', { chat_id: chat, message_id: d.msg_id, media: { type: 'photo', media: d.photo, caption: cardText(d, cfg), parse_mode: 'HTML' }, reply_markup: keyboard(d, cfg) }).catch(async () => {
        d.msg_id = null;
        await showCard(cfg, chat, d);
      });
      return putDraft(chat, d);
    }
    if (arg === 'again') return regenPhoto(cfg, chat, d);
    return;
  }
  if ((d.pending || d.ph_pending) && act !== 'cancel') return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Avval tugmalardan birini bosing.' });
  if (act === 'ask' && ASK[arg]) {
    d.wait = arg;
    await putDraft(chat, d);
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: ASK[arg], reply_markup: { force_reply: true, input_field_placeholder: ASK[arg].slice(0, 60) } });
  }
  if (act === 'addphoto') {
    if (photoCount(d) >= MAX_PHOTOS) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Ko'pi bilan ${MAX_PHOTOS} ta rasm` });
    d.wait = 'photo';
    await putDraft(chat, d);
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: "🖼 Qo'shimcha rasmni yuboring (AI'ga ketmaydi, pul ketmaydi)" });
  }
  if (act === 'lowok') {
    d.low_ok = true;
    d.wait = null;
    await putDraft(chat, d);
    if (cb.message?.message_id) await tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await showCard(cfg, chat, d);
    return askNext(cfg, chat, d);
  }
  if (act === 'edit' || act === 'back') {
    d.edit = act === 'edit';
    await putDraft(chat, d);
    return showCard(cfg, chat, d);
  }
  if (act === 'cats') return categoryButtons(cfg, chat, d, d.cats || [], d.cats?.length ? '📂 AI taklif qilgan kategoriyalar:' : '📂 Kategoriyani qidiring:');
  if (act === 'cat') {
    const c = (await categoryList()).find((x) => x.id === arg);
    if (!c) return;
    Object.assign(d, { category_id: c.id, category_name: c.name, category_path: c.path, category_by: 'user', wait: null, edit: false });
    await putDraft(chat, d);
    // tanlov xabari: tugmalar olinadi, nima tanlangani yoziladi (keyingi savol shundan keyin)
    if (cb.message?.message_id)
      await tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: cb.message.message_id, text: `📂 Kategoriya tanlandi ✅\n<b>${esc(c.path)}</b>`, parse_mode: 'HTML' }).catch(() => {});
    await showCard(cfg, chat, d);
    return askNext(cfg, chat, d);
  }
  if (act === 'cancel') {
    await db.redis().del(DRAFT_KEY(chat));
    if (d.ph_pending?.wait_id) await tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: d.ph_pending.wait_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    if (d.pending?.wait_id) await tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: d.pending.wait_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: d.msg_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '❌ Bekor qilindi. Yangi rasm yuboring.' });
  }
  if (act === 'save') return save(cfg, chat, d);
}

export async function handleAddbotUpdate(update, cfg = null) {
  cfg = cfg || (await getCfg());
  if (!cfg.on || !cfg.token) return;
  const msg = update.message;
  const cb = update.callback_query;
  const from = String((msg || cb)?.from?.id || '');
  const chat = (msg || cb?.message)?.chat;
  if (!from || !chat || chat.type !== 'private') return;
  if (!cfg.users.includes(from)) {
    if (msg) await tga(cfg.token, 'sendMessage', { chat_id: chat.id, text: `⛔ Ruxsat yo'q. ID'ingiz: ${from}\nUni dashboard → ✈️ Telegram → 📦 Mahsulot qo'shish botiga qo'shing.` }).catch(() => {});
    return;
  }
  try {
    if (cb) return await onCallback(cfg, cb);
    if (msg.photo) return await onPhoto(cfg, msg);
    if (msg.document && /^image\//.test(msg.document.mime_type || '')) return await tga(cfg.token, 'sendMessage', { chat_id: chat.id, text: '📷 Rasmni fayl emas, oddiy rasm (siqilgan) qilib yuboring.' });
    if (msg.text) return await onText(cfg, msg);
  } catch (e) {
    console.error('addbot', e);
    await tga(cfg.token, 'sendMessage', { chat_id: chat.id, text: `❌ Xato: ${errText(e).slice(0, 300)}` }).catch(() => {});
  }
}
