// 📦 Mahsulot qo'shish boti — asosiy botdan alohida Telegram bot.
// Rasm yuboriladi → AI (Gemini) nom, kategoriya va izohni to'ldiradi → tugmalar bilan tannarx, chakana, soni
// kiritiladi → «✅ Saqlash»: rasm BITO'ga yuklanadi, mahsulot yaratiladi (chakana, ulgurji = chakana + ustama %,
// tannarx), soni kirim (purchase, state done, auto income) bilan omborga kiritiladi.
// Sozlamalar dashboard'da (✈️ Telegram → 📦 Mahsulot qo'shish boti), Redis'da saqlanadi.
import { createHash, randomBytes } from 'node:crypto';
import { callGemini, imagePart, parseJson } from './ai.js';
import { loadAiKeys } from './aikeys.js';
import { bitoGet, bitoPost, bitoPut, findBySku, getAllCategories, getProductsPage, imageUrl } from './bito.js';
import * as db from './store.js';
import { fetchWithTimeout } from './util.js';
import { WAREHOUSES } from './warehouses.js';
import { MAX_COPIES, PRINT_MODES, enqueuePrint, lastSeenSec, newPrintToken, printStatus } from './addprint.js';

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
  // 🖨 yorliq pechati (do'kondagi kompyuterdagi bito-print-bot navbatni so'rab oladi)
  print_mode: 'off', // off | button (🖨 tugmasi) | auto (saqlash / kirimdan keyin o'zi)
  print_token: '',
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
      print_mode: c.print_mode || 'off',
      print_token: c.print_token || '',
      photo_prompt_default: DEFAULT_PHOTO_PROMPT,
    },
    models: Object.entries(CLAUDE_MODELS).map(([id, m]) => ({ id, ...m })),
    print: db.hasRedis() ? await printStatus().catch(() => null) : null,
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
  if (PRINT_MODES[body.print_mode]) next.print_mode = body.print_mode;
  if (body.print_token === 'new' || (next.print_mode !== 'off' && !next.print_token)) next.print_token = newPrintToken();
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
    const plain =
      r.status === 429
        ? "Gemini limiti tugagan (429) — AI Studio'da billing'ni tekshiring yoki keyinroq urining. Rasmsiz ham saqlasa bo'ladi"
        : r.status === 404
          ? "Gemini: bunday rasm modeli yo'q (404) — dashboard'da boshqasini tanlang"
          : r.status === 400 && /api key|API_KEY/i.test(msg)
            ? "Gemini kaliti noto'g'ri — dashboard'da yangilang"
            : r.status === 403
              ? "Gemini kalitiga ruxsat yo'q (403) — kalitda billing yoqilganini tekshiring"
              : r.status >= 500
                ? `Gemini serveri band (${r.status}) — qayta urinib ko'ring`
                : `Gemini xatosi ${r.status}: ${msg.slice(0, 120)}`;
    throw new Error(plain);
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
  if (d.photo_error) lines.push(`🎨 Rasm chizilmadi: ${esc(d.photo_error.slice(0, 220))}`);
  if (d.ai_error) lines.push(`🤖 AI ishlamadi: ${esc(d.ai_error.slice(0, 200))} — nom va kategoriyani qo'lda kiriting`);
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
    images: [image, ...old.filter((x) => x && x !== main && x !== image)].filter(Boolean).slice(0, 10),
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
// after — shu SKU band bo'lib chiqdi (masalan, o'chirilgan mahsulotda qolgan), undan keyingisini qidiradi
export async function nextSku(after = 0) {
  const { list } = await getProductsPage({ page: 1, limit: 30, sort: '-created_at' });
  const max = Math.max(0, Number(after) || 0, ...list.map((p) => (/^\d{1,12}$/.test(String(p.sku)) ? Number(p.sku) : 0)));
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

// Xatoni foydalanuvchiga tushunarli qilib yozadi: nima bo'ldi va nima qilish kerak (BITO kodlari: docs.bito.uz/guide/errors.md)
const BITO_ERRORS = {
  26001: "BITO: bunday mahsulot allaqachon bor (SKU yoki shtrix-kod band, o'chirilgan mahsulotda ham bo'lishi mumkin)",
  26018: "BITO: bunday shtrix-kod boshqa mahsulotda bor",
  26000: "BITO: mahsulot topilmadi (o'chirilgan bo'lishi mumkin)",
  26002: "BITO: asosiy rasm rasmlar ro'yxatida yo'q",
  26022: "BITO: mahsulot bu tashkilotda yoqilmagan",
  26023: "BITO: MXIK kodi katalogda topilmadi — dashboard'da MXIK kodini tekshiring",
  26024: "BITO: qadoq kodi katalogda topilmadi — dashboard'da qadoq kodini tekshiring",
  26025: "BITO: soliq katalogi javob bermayapti — birozdan keyin qayta urinib ko'ring",
  25000: "BITO: kategoriya topilmadi (o'chirilgan bo'lishi mumkin) — «✏️ O'zgartirish» → kategoriyani qayta tanlang",
  182000: "BITO: ombor topilmadi — dashboard'da «Kirim qaysi omborga»ni qayta tanlang",
  124009: "BITO: omborda qoldiq yetarli emas",
  149003: "BITO: omborda qoldiq yetarli emas",
  124000: "BITO: bu omborda mahsulot qoldig'i yozuvi yo'q",
  132002: "BITO: hujjatdagi tovar ishlatilib bo'lgan, bekor qilib bo'lmaydi — qoldiqni yangi hujjat bilan to'g'rilang",
  10021: "BITO: juda ko'p so'rov (soniyasiga 1 ta) — 1 daqiqa kutib qayta bosing",
  10004: "BITO API kaliti yo'q yoki eskirgan — serverdagi BITO kalitini tekshiring",
  115006: "BITO API kaliti noto'g'ri — serverdagi BITO kalitini tekshiring",
  11000: "BITO API kaliti noto'g'ri — serverdagi BITO kalitini tekshiring",
  10003: "BITO: integratsiyaga bu amal uchun ruxsat berilmagan — BITO → Integratsiyalar'da ruxsatni yoqing",
  10024: "BITO: server IP manzili integratsiyaning IP ro'yxatida yo'q",
  10031: "BITO: sana kelajakda — server soatini tekshiring",
  10000: "BITO serverida nosozlik — birozdan keyin qayta urinib ko'ring",
  10032: "BITO serverida nosozlik — birozdan keyin qayta urinib ko'ring",
};
export function errText(e) {
  const det = e?.details;
  if (det) {
    const code = Number(det.code);
    if (BITO_ERRORS[code]) return `${BITO_ERRORS[code]} (kod ${code}${code === 10003 && det.data ? `, ruxsat: ${det.data}` : ''})`;
    if (code === 10001 || code === 10028) return `BITO maydonni qabul qilmadi${det.data ? `: «${det.data}»` : ''} — kartochkadagi qiymatlarni tekshiring (kod ${code})`;
    if (!det.code && !det.http_status) return `BITO javob bermadi (internet yoki BITO serveri: ${det.message || e.message}) — biroz kutib qayta urinib ko'ring`;
    const text = det.message_uz || det.message || '';
    return `BITO xatosi${text ? `: ${text}` : ''} (kod ${det.code ?? det.http_status})`;
  }
  // Claude (Anthropic SDK) xatolari
  if (typeof e?.status === 'number' && (e.headers || e.error)) {
    const m = String(e.message || '');
    if (e.status === 401) return "Claude API kaliti noto'g'ri — dashboard'da Claude kalitini yangilang";
    if (/credit balance/i.test(m)) return "Claude hisobida pul tugagan — console.anthropic.com → Billing'da to'ldiring";
    if (e.status === 429) return "Claude limiti tugagan (juda ko'p so'rov) — bir oz kutib qayta urinib ko'ring";
    if (e.status === 529 || /overloaded/i.test(m)) return "Claude hozir band — 1 daqiqadan keyin rasmni qayta yuboring";
    if (e.status === 404) return "Claude modeli topilmadi — dashboard'da boshqa modelni tanlang";
    return `Claude xatosi ${e.status}: ${m.slice(0, 150)}`;
  }
  const m = e?.message || String(e);
  if (/abort|timed? ?out|ETIMEDOUT|ECONNRESET|fetch failed/i.test(m)) return `Javob kelmadi (internet sekin yoki server band: ${m.slice(0, 80)}) — qayta urinib ko'ring`;
  return m;
}

async function save(cfg, chat, d) {
  const m = missing(d);
  if (m.length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Avval kiriting: ${m.join(', ')}` });
  if (lowPrice(d, cfg) && !d.low_ok) return lowWarn(cfg, chat, d); // tannarxdan past narx tasdiqlanmagan
  if (!(await db.redis().set(LOCK_KEY(chat), 1, { nx: true, ex: 120 }))) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '⏳ Saqlanmoqda, kuting…' });
  const status = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: "⏳ BITO'ga saqlanmoqda…" });
  const say = (text) => tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: status.message_id, text, parse_mode: 'HTML' }).catch(() => {});
  try {
    let sku = await nextSku();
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
    // 26001 — «bunday mahsulot allaqachon bor»: SKU o'chirilgan mahsulotda band qolgan bo'lishi mumkin
    // (qidiruv o'chirilganlarni ko'rsatmaydi). Mahsulot yaratilmagan, shuning uchun keyingi SKU bilan qayta urinamiz.
    let p;
    for (let tries = 0; ; tries++) {
      try {
        p = await bitoPost('/product/create', productPayload(d, cfg, sku, image, more));
        break;
      } catch (e) {
        if (Number(e?.details?.code) !== 26001 || tries >= 5) throw e;
        console.log(`addbot: SKU ${sku} band (26001) — keyingisini olaman`);
        sku = await nextSku(sku);
      }
    }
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
    let printLine = '';
    if (cfg.print_mode === 'auto') printLine = await queuePrint(cfg, chat, [{ pid, sku, name: d.name, qty: Math.max(1, Number(d.qty) || 0) }]).catch((e) => `❌ Pechat: ${errText(e)}`);
    await say(
      [
        `✅ <b>${esc(d.name)}</b> BITO'ga qo'shildi`,
        `SKU: <code>${sku}</code> · 📂 ${esc(d.category_name)}`,
        `🏷 ${fmt(d.retail)} · 📦 ulgurji ${fmt(wholesaleOf(d.retail, cfg.markup))} · 💰 ${fmt(d.cost)}`,
        stock,
        printLine && esc(printLine),
        image ? `🖼 ${1 + more.length} ta rasm qo'shildi${more.length < photoCount(d) - 1 ? ` (${photoCount(d) - 1 - more.length} tasi yuklanmadi)` : ''}` : `⚠️ Rasm qo'shilmadi${imgErr ? `: ${esc(imgErr.slice(0, 150))}` : ''}`,
      ]
        .filter(Boolean)
        .join('\n') + '\n\nKeyingi mahsulot rasmini yuboring.',
    );
    // SKU alohida xabar: bosilsa nusxalanadi, boshqa chatga yuborish oson
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `<code>${sku}</code>`, parse_mode: 'HTML', }).catch(() => {});
    if (cfg.print_mode === 'button') await askPrint(cfg, chat, { pid, sku, name: d.name, qty: d.qty }).catch(() => {});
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
  '<b>Pastdagi menyu — rejimlar</b> (bir marta bosasiz, keyin ketma-ket ishlaysiz):',
  '➕ <b>Yangi</b> — yangi mahsulot rasmi (yuqoridagi tartib).',
  "📥 <b>Kirim</b> — SKU / kod / nom / shtrix-kod rasmi → soni → «✅ To'g'ri — kirim qilish». Bir nechtasi: har qatorda <code>678330 5</code>.",
  '🗑 <b>Chiqarish</b> — SKU → soni → sabab → «✅ Hisobdan chiqarish». Bir nechtasi ham bo\'ladi.',
  "🔍 <b>Qoldiq</b> — SKU / nom → qoldiq, narxlar, rasm; kartochkada 📥 / 🗑 / 💰 Narx / 🖼 Rasm.",
  "Har kirim / chiqarishdan keyin «↩️ Bekor qilish» tugmasi chiqadi.",
].join('\n');

// ---------- Menyu va rejimlar: ➕ Yangi / 📥 Kirim / 🗑 Chiqarish / 🔍 Qoldiq ----------
// Rejim saqlanadi: bir marta bosiladi, keyin ketma-ket SKU / nom / shtrix-kod rasmi yuboriladi.

export const NEW_BTN = '➕ Yangi';
export const CHIQAR_BTN = '🗑 Chiqarish';
export const QOLDIQ_BTN = '🔍 Qoldiq';
const MODES = {
  new: { btn: NEW_BTN, title: '➕ Yangi mahsulot', hint: '📷 Yangi mahsulot rasmini yuboring.' },
  kirim: { btn: KIRIM_BTN, title: '📥 Kirim', hint: "SKU, model kodi, nom yoki shtrix-kod rasmini yuboring.\nBir nechtasi birdan — har qatorda «SKU soni», masalan:\n<code>678330 5\n678332 3</code>" },
  chiqar: { btn: CHIQAR_BTN, title: '🗑 Hisobdan chiqarish', hint: "SKU, model kodi, nom yoki shtrix-kod rasmini yuboring.\nBir nechtasi birdan — har qatorda «SKU soni»." },
  qoldiq: { btn: QOLDIQ_BTN, title: '🔍 Qoldiq', hint: 'SKU, model kodi, nom yoki shtrix-kod rasmini yuboring.' },
};
const MODE_KEY = (chat) => db.K.flag(`addbot:mode:${chat}`);
export async function getMode(chat) {
  const m = await db.redis().get(MODE_KEY(chat)).catch(() => null);
  return MODES[m] ? m : 'new';
}
const modeLine = (m) => `<i>Rejim: ${MODES[m].title}</i>`;
const MAIN_KB = { keyboard: [[{ text: NEW_BTN }, { text: KIRIM_BTN }], [{ text: CHIQAR_BTN }, { text: QOLDIQ_BTN }]], resize_keyboard: true, is_persistent: true };
const modeOfButton = (text) => Object.keys(MODES).find((m) => MODES[m].btn === text) || ({ '/kirim': 'kirim', '/chiqar': 'chiqar', '/qoldiq': 'qoldiq', '/yangi': 'new' })[text.toLowerCase().split(/[\s@]/)[0]] || null;

async function setMode(cfg, chat, m) {
  await db.redis().set(MODE_KEY(chat), m, { ex: 90 * 86400 });
  await db.redis().del(KIRIM_KEY(chat));
  return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `${modeLine(m)}\n${MODES[m].hint}`, parse_mode: 'HTML', reply_markup: MAIN_KB });
}

const getKirim = async (chat) => db.redis().get(KIRIM_KEY(chat)).catch(() => null);
const putKirim = (chat, k) => db.redis().set(KIRIM_KEY(chat), k, { ex: KIRIM_TTL });
const curWh = (cfg) => WAREHOUSES.find((w) => w.key === cfg.warehouse) || WAREHOUSES[0];

async function priceOfProduct(priceId, productId) {
  const data = await bitoPost('/price/items/get-paging', { page: 1, limit: 20, price_id: priceId, product_id: productId });
  const list = Array.isArray(data) ? data : data?.data || data?.list || data?.items || [];
  const it = list.find((i) => String(i.product?._id || i.product_id || '') === productId);
  return it && Number(it.amount) > 0 ? Number(it.amount) : null;
}

const stockOf = (p, whId) => Number(p._warehouses?.[whId]?.amount ?? 0) || 0;
const totalStock = (p) => (p.organizations || []).reduce((a, o) => a + (Number(o.amount) || 0), 0);

// shtrix-kod bo'yicha (BITO'dagi barcode maydoni)
async function byBarcode(code) {
  const r = await bitoPost('/product/get-by-barcode', { barcode: code, organization_id: ORG() }).catch(() => null);
  const p = r?._id ? r : r?.data?._id ? r.data : Array.isArray(r) ? r[0] : null;
  return p?._id ? p : null;
}

// matn bo'yicha: aniq SKU → shtrix-kod → qidiruv (8 tagacha)
export async function findProducts(q) {
  const { list } = await getProductsPage({ page: 1, limit: 8, search: q });
  const exact = list.find((p) => String(p.sku) === q);
  if (exact) return [exact];
  if (/^\d{8,14}$/.test(q)) {
    const b = await byBarcode(q);
    if (b) return [b];
  }
  return list;
}

// rasmdagi shtrix-kod(lar)ni o'qish (zxing-wasm, mahalliy, bepul)
let zxReady = null;
export async function readCodes(buf) {
  if (!zxReady) {
    zxReady = (async () => {
      const R = await import('zxing-wasm/reader');
      const { readFileSync } = await import('node:fs');
      const { createRequire } = await import('node:module');
      const wasm = createRequire(import.meta.url).resolve('zxing-wasm/reader/zxing_reader.wasm');
      R.prepareZXingModule({ overrides: { wasmBinary: readFileSync(wasm) }, fireImmediately: true });
      return R;
    })().catch((e) => {
      zxReady = null;
      throw e;
    });
  }
  const R = await zxReady;
  const sharp = (await import('sharp')).default;
  const { data, info } = await sharp(buf).rotate().resize(1600, 1600, { fit: 'inside', withoutEnlargement: true }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const r = await R.readBarcodes({ data: new Uint8ClampedArray(data), width: info.width, height: info.height, colorSpace: 'srgb' }, { tryHarder: true, tryRotate: true, maxNumberOfSymbols: 4 });
  return [...new Set(r.filter((x) => x.isValid !== false && x.text).map((x) => String(x.text).trim()))];
}

async function findByCodes(codes) {
  for (const c of codes) {
    const p = (await byBarcode(c)) || (await findBySku(c, { fresh: true }).catch(() => null));
    if (p) return p;
  }
  return null;
}

let reasonCache = { at: 0, list: null };
export async function writeOffReasons() {
  if (reasonCache.list && Date.now() - reasonCache.at < 600000) return reasonCache.list;
  const data = await bitoPost('/reason/get-paging', { page: 1, limit: 100 });
  const list = (Array.isArray(data) ? data : data?.data || []).filter((r) => r.type === 'write_off' && r.is_active !== false && !r.is_deleted).map((r) => ({ id: String(r._id), name: r.name || '—' }));
  reasonCache = { at: Date.now(), list };
  return list;
}

const opTitle = (k) => (k.op === 'kirim' ? '📥 <b>Kirim</b>' : k.op === 'chiqar' ? '🗑 <b>Hisobdan chiqarish</b>' : '🔍 <b>Qoldiq</b>');

export function kirimText(k, cfg) {
  const wh = curWh(cfg);
  const lines = [
    opTitle(k),
    `📦 <b>${esc(k.name)}</b>`,
    `SKU: <code>${esc(k.sku)}</code> · qoldiq: ${k.stock} dona (${esc(wh.name)}: ${k.wh_stock})`,
    `🏷 Chakana: ${fmt(k.retail)} · 📦 Ulgurji: ${fmt(k.wholesale)}`,
    `💰 Tannarx: ${fmt(k.cost)}${k.old_cost && k.cost !== k.old_cost ? ` (avval ${fmt(k.old_cost)})` : ''}`,
  ];
  if (k.op === 'kirim') lines.push(`🔢 Keldi: ${k.qty == null ? '—' : `${k.qty} dona → ${esc(wh.name)}`}`);
  if (k.op === 'chiqar') {
    lines.push(`🔢 Chiqariladi: ${k.qty == null ? '—' : `${k.qty} dona (${esc(wh.name)})`}`);
    if (k.reason_name) lines.push(`📝 Sabab: ${esc(k.reason_name)}`);
    if (k.qty > k.wh_stock) lines.push(`⚠️ ${esc(wh.name)}da ${k.wh_stock} dona bor — ko'proq chiqarilyapti!`);
  }
  return lines.join('\n');
}

const cardButtons = (k, cfg = {}) => [
  ...(k.op ? [] : [[{ text: '📥 Kirim', callback_data: 'ab:kop:kirim' }, { text: '🗑 Chiqarish', callback_data: 'ab:kop:chiqar' }]]),
  [{ text: "💰 Narxni o'zgartirish", callback_data: 'ab:kpr' }, { text: '🖼 Rasmni almashtirish', callback_data: 'ab:kimg' }],
  ...(printOn(cfg) && !k.op ? [[{ text: '🖨 Yorliq chiqarish', callback_data: 'ab:kpq' }]] : []),
];

const qtyKb = () => ({ inline_keyboard: [[1, 2, 3, 5, 10].map((n) => ({ text: String(n), callback_data: `ab:kq:${n}` })), [{ text: '❌ Bekor', callback_data: 'ab:kno' }]] });

async function askQty(cfg, chat, k) {
  k.wait = 'qty';
  await putKirim(chat, k);
  return tga(cfg.token, 'sendMessage', { chat_id: chat, text: k.op === 'chiqar' ? '🔢 Nechta dona chiqariladi?' : '🔢 Nechta dona keldi? Tugmani bosing yoki sonini yozing.', reply_markup: qtyKb() });
}

async function kirimPick(cfg, chat, p, op, qty = null) {
  const pid = String(p._id);
  const wh = curWh(cfg);
  const [retail, wholesale, cost] = await Promise.all([PRICE_RETAIL(), PRICE_WHOLESALE(), PRICE_COST()].map((id) => priceOfProduct(id, pid).catch(() => null)));
  const k = { op: op === 'qoldiq' || op === 'new' ? null : op, pid, name: p.name || 'Nomsiz', sku: String(p.sku || ''), stock: totalStock(p), wh_stock: stockOf(p, wh.id), retail, wholesale, cost, old_cost: cost, qty: null, wait: null };
  await putKirim(chat, k);
  const img = p.image || (p.images || [])[0];
  const caption = kirimText(k, cfg);
  const kb = { inline_keyboard: cardButtons(k, cfg) };
  let shown = false;
  if (img && !k.op) {
    const url = imageUrl(img);
    shown = await tga(cfg.token, 'sendPhoto', { chat_id: chat, photo: url, caption, parse_mode: 'HTML', reply_markup: kb }).then(() => true).catch(() => false);
  }
  if (!shown) await tga(cfg.token, 'sendMessage', { chat_id: chat, text: caption, parse_mode: 'HTML', reply_markup: kb });
  if (!k.op) return;
  if (qty > 0) {
    k.qty = qty;
    return afterQty(cfg, chat, k);
  }
  return askQty(cfg, chat, k);
}

async function afterQty(cfg, chat, k) {
  if (k.op === 'chiqar') return askReason(cfg, chat, k);
  return kirimAfterQty(cfg, chat, k);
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

async function askReason(cfg, chat, k) {
  k.wait = 'reason';
  await putKirim(chat, k);
  const list = await writeOffReasons().catch(() => []);
  if (!list.length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: "❌ BITO'da hisobdan chiqarish sababi yo'q. BITO → Sozlamalar → Sabablar'da «Hisobdan chiqarish» turidagi sabab qo'shing." });
  const rows = [];
  for (let i = 0; i < list.length && i < 12; i += 2) rows.push(list.slice(i, i + 2).map((r) => ({ text: r.name.slice(0, 30), callback_data: `ab:kr:${r.id}` })));
  rows.push([{ text: '❌ Bekor', callback_data: 'ab:kno' }]);
  const what = k.items ? `${k.items.length} ta mahsulot` : `${esc(k.name)} — ${k.qty} dona`;
  return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🗑 ${what}\n📝 Sababini tanlang:`, parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
}

async function kirimConfirm(cfg, chat, k) {
  k.wait = null;
  await putKirim(chat, k);
  const btn = k.op === 'chiqar' ? '✅ Hisobdan chiqarish' : '✅ Kirim qilish';
  return tga(cfg.token, 'sendMessage', {
    chat_id: chat,
    text: `${k.items ? bulkText(k, cfg) : kirimText(k, cfg)}\n\nTo'g'rimi?`,
    parse_mode: 'HTML',
    reply_markup: { inline_keyboard: [[{ text: btn, callback_data: 'ab:kok' }, { text: '❌ Bekor', callback_data: 'ab:kno' }]] },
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
    await say(`✅ Rasm almashtirildi: <b>${esc(k.name)}</b>${r.changed ? "\n⚠️ Narxlardan biri o'zgarib qoldi — BITO'da tekshiring!" : ''}${k.wait ? '\n\nDavom ettiring 👆' : ''}`);
  } catch (e) {
    console.error('addbot: rasm almashtirish', e);
    await say(`❌ Rasm almashmadi: ${esc(errText(e))}`);
  }
}

// ---- ko'p qatorli: «678330 5» ----
const BULK_LINE = /^(\S+)\s+(\d{1,5})\s*(?:ta|dona)?$/i;
export function parseBulk(text) {
  const lines = String(text).split(/\n+/).map((s) => s.trim()).filter(Boolean);
  if (!lines.length || !lines.every((l) => BULK_LINE.test(l))) return null;
  return lines.map((l) => {
    const m = l.match(BULK_LINE);
    return { code: m[1], qty: Number(m[2]) };
  });
}

function bulkText(k, cfg) {
  const wh = curWh(cfg);
  const lines = [opTitle(k), ''];
  k.items.forEach((it, i) => {
    lines.push(`${i + 1}. <code>${esc(it.sku)}</code> ${esc(it.name.slice(0, 40))} — ${k.op === 'kirim' ? '+' : '−'}${it.qty} dona${k.op === 'kirim' ? ` · tannarx ${fmt(it.cost)}` : ''}${k.op === 'chiqar' && it.qty > it.wh_stock ? ` ⚠️ (${esc(wh.name)}da ${it.wh_stock})` : ''}`);
  });
  if (k.bad?.length) lines.push('', ...k.bad.map((b) => `❌ ${esc(b)}`));
  lines.push('', `${k.op === 'kirim' ? '📥 Ombor' : '🗑 Ombor'}: ${esc(wh.name)} · jami ${k.items.reduce((a, x) => a + x.qty, 0)} dona`);
  if (k.reason_name) lines.push(`📝 Sabab: ${esc(k.reason_name)}`);
  return lines.join('\n');
}

async function startBulk(cfg, chat, op, rows) {
  const st = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🔎 ${rows.length} ta qator tekshirilyapti…` });
  const wh = curWh(cfg);
  const items = [];
  const bad = [];
  for (const r of rows) {
    let p = null;
    try {
      p = (await findBySku(r.code, { fresh: true })) || (/^\d{8,14}$/.test(r.code) ? await byBarcode(r.code) : null);
    } catch {
      p = null;
    }
    if (!p) {
      bad.push(`${r.code} — topilmadi`);
      continue;
    }
    const pid = String(p._id);
    const it = { pid, sku: String(p.sku || r.code), name: p.name || 'Nomsiz', qty: r.qty, wh_stock: stockOf(p, wh.id) };
    if (op === 'kirim') {
      [it.retail, it.wholesale, it.cost] = await Promise.all([PRICE_RETAIL(), PRICE_WHOLESALE(), PRICE_COST()].map((id) => priceOfProduct(id, pid).catch(() => null)));
      if (!(it.cost > 0)) {
        bad.push(`${it.sku} ${it.name.slice(0, 30)} — tannarxi yo'q, alohida kiriting`);
        continue;
      }
    }
    items.push(it);
  }
  await tga(cfg.token, 'deleteMessage', { chat_id: chat, message_id: st.message_id }).catch(() => {});
  if (!items.length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ Hech biri qo'shilmadi:\n${bad.join('\n')}` });
  const k = { op, items, bad, wait: null };
  if (op === 'chiqar') {
    await putKirim(chat, k);
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: bulkText(k, cfg), parse_mode: 'HTML' });
    return askReason(cfg, chat, k);
  }
  return kirimConfirm(cfg, chat, k);
}

export function purchaseMultiPayload(items, cfg, note) {
  const base = purchasePayload({ name: note, qty: 1, cost: 1, retail: 1, kirim: true }, cfg, 'x');
  base.note = `📦 Mahsulot qo'shish boti (kirim): ${note}`.slice(0, 500);
  base.orders[0].products = items.map((it) => ({
    product_id: it.pid,
    amount: it.qty,
    cost: it.cost,
    prices: [
      { price_id: PRICE_RETAIL(), amount: it.retail },
      { price_id: PRICE_WHOLESALE(), amount: it.wholesale ?? (it.retail ? wholesaleOf(it.retail, cfg.markup) : null) },
    ].filter((x) => x.amount > 0),
  }));
  return base;
}

export function writeOffPayload(items, cfg, reasonId, note) {
  return {
    organization_id: ORG(),
    write_date: new Date().toISOString(),
    source_warehouse_id: curWh(cfg).id,
    responsible_id: cfg.responsible_id,
    reason_id: reasonId,
    currency_id: CURRENCY(),
    action: 'remove',
    note: `📦 Mahsulot qo'shish boti: ${note}`.slice(0, 500),
    products: items.map((it) => ({ product_id: it.pid, amount: it.qty })),
  };
}

// narxni o'zgartirish: chakana yangi, ulgurji = chakana + ustama; tannarx va rasm o'zgarmaydi
export async function changeProductPrice(pid, retail, wholesale) {
  const r = await bitoGet(`/product/get-by-id/${encodeURIComponent(pid)}`);
  const p = r?.data && r.data._id ? r.data : r;
  if (!p?._id) throw new Error("mahsulot BITO'da topilmadi");
  const before = await productPrices(pid);
  const prices = [{ price_id: PRICE_RETAIL(), amount: retail }, { price_id: PRICE_WHOLESALE(), amount: wholesale }, ...before.filter((x) => x.price_id !== PRICE_RETAIL() && x.price_id !== PRICE_WHOLESALE())];
  await bitoPut('/product/update', productUpdatePayload(p, prices, p.image || (p.images || [])[0]));
  const after = await productPrices(pid).catch(() => null);
  return { ok: !after || after.some((a) => a.price_id === PRICE_RETAIL() && a.amount === retail) };
}

// matn: true — kirim/chiqarish/qoldiq jarayoniga tegishli
async function kirimText_(cfg, chat, text, k, mode) {
  if (k?.wait === 'price') {
    const m = text.match(new RegExp(NUM));
    const n = m ? num(m[1]) : null;
    if (!(n > 0)) {
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: '❌ Chakana narxni raqam bilan yozing (masalan: 155000)' });
      return true;
    }
    k.new_retail = n;
    k.wait = k.prev_wait || null;
    await putKirim(chat, k);
    const ws = wholesaleOf(n, cfg.markup);
    await tga(cfg.token, 'sendMessage', {
      chat_id: chat,
      text: `💰 <b>${esc(k.name)}</b>\n🏷 Chakana: ${fmt(k.retail)} → <b>${fmt(n)}</b>\n📦 Ulgurji: ${fmt(k.wholesale)} → <b>${fmt(ws)}</b> (chakana + ${cfg.markup}%)${k.cost > 0 && n < k.cost ? `\n🔻 Diqqat: chakana tannarxdan (${fmt(k.cost)}) past!` : ''}`,
      parse_mode: 'HTML',
      reply_markup: { inline_keyboard: [[{ text: '✅ Saqlash', callback_data: 'ab:kpok' }, { text: '❌ Bekor', callback_data: 'ab:kpno' }]] },
    });
    return true;
  }
  if (k?.wait === 'qty' || k?.wait === 'cost') {
    if (k.wait === 'cost' && text === '-' && k.cost > 0) return (await kirimConfirm(cfg, chat, k)), true;
    const m = text.match(new RegExp(NUM));
    const n = m ? num(m[1]) : null;
    if (n == null || n <= 0) {
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: k.wait === 'qty' ? '❌ Sonini raqam bilan yozing (masalan: 5)' : '❌ Tannarxni raqam bilan yozing (masalan: 77000)' });
      return true;
    }
    if (k.wait === 'qty') {
      k.qty = n;
      await afterQty(cfg, chat, k);
      return true;
    }
    k.cost = n;
    await kirimConfirm(cfg, chat, k);
    return true;
  }
  if (k?.wait === 'reason') {
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Sababni tugmadan tanlang.' });
    return true;
  }
  // rejim bo'yicha yangi qidiruv (kirim / chiqarish / qoldiq); yangi mahsulot rejimida — eski xatti-harakat
  const op = k?.wait === 'q' ? k.op || mode : mode;
  if (op === 'new' || (k && k.wait && k.wait !== 'q')) return false;
  if (k?.pid && !k.wait && mode === 'new') return false;
  if (op === 'kirim' || op === 'chiqar') {
    const rows = parseBulk(text);
    if (rows && rows.length > 1) return (await startBulk(cfg, chat, op, rows)), true;
    if (rows) {
      const p = await findBySku(rows[0].code, { fresh: true }).catch(() => null);
      if (p) return (await kirimPick(cfg, chat, p, op, rows[0].qty)), true;
    }
  }
  if (text.length < 2) {
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: '🔎 Kamida 2 ta belgi yozing.' });
    return true;
  }
  const list = await findProducts(text);
  if (list.length === 1) return (await kirimPick(cfg, chat, list[0], op)), true;
  if (!list.length) {
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🔎 «${text}» topilmadi. Boshqacha yozing (SKU, kod yoki nomdan bir so'z).\n${modeLine(op)}`, parse_mode: 'HTML' });
    return true;
  }
  const nk = { op, wait: 'q', found: list.map((p) => ({ _id: String(p._id), name: p.name, sku: p.sku, image: p.image, images: p.images, organizations: (p.organizations || []).map((o) => ({ amount: o.amount })), _warehouses: p._warehouses || {} })) };
  await putKirim(chat, nk);
  const rows = list.map((p) => [{ text: `${p.sku || ''} · ${p.name || ''}`.slice(0, 64), callback_data: `ab:kp:${p._id}` }]);
  await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🔎 ${list.length} ta topildi${list.length >= 8 ? ' (birinchi 8 tasi — aniqroq yozsangiz kamayadi)' : ''}. Qaysi biri?\n${modeLine(op)}`, parse_mode: 'HTML', reply_markup: { inline_keyboard: rows } });
  return true;
}

const undoKb = (type, id) => (id ? { inline_keyboard: [[{ text: '↩️ Bekor qilish', callback_data: `ab:kun:${type}:${id}` }]] } : undefined);

// ---- 🖨 yorliq pechati ----
const printOn = (cfg) => cfg.print_mode === 'button' || cfg.print_mode === 'auto';
const LASTPRINT_KEY = (chat) => db.K.flag(`addbot:lastprint:${chat}`);
// 🖨 «nechta yorliq?»: son yoziladi (qayta yozilsa o'zgaradi), keyin «Chiqarish» bosiladi
const PRINTASK_KEY = (chat) => db.K.flag(`addbot:printask:${chat}`);
const PRINTASK_TTL = 30 * 60;
const printAskText = (a) => `🖨 Yorliq: <b>${esc(a.name || a.sku || '')}</b>${a.sku ? ` · <code>${esc(a.sku)}</code>` : ''}\nSoni: <b>${a.qty}</b> ta — boshqa son kerak bo'lsa yozing (1–${MAX_COPIES}).`;
const printAskKb = (a) => ({ inline_keyboard: [[{ text: `🖨 Chiqarish — ${a.qty} ta`, callback_data: 'ab:kpg' }, { text: '✖️', callback_data: 'ab:kpx' }]] });
async function askPrint(cfg, chat, it) {
  const a = { pid: it.pid, sku: it.sku || '', name: it.name || '', qty: Math.min(MAX_COPIES, Math.max(1, Math.round(Number(it.qty) || 0))) };
  const r = await tga(cfg.token, 'sendMessage', { chat_id: chat, text: printAskText(a), parse_mode: 'HTML', reply_markup: printAskKb(a) });
  a.msg_id = r?.message_id || r?.result?.message_id || null;
  await db.redis().set(PRINTASK_KEY(chat), a, { ex: PRINTASK_TTL });
}
// son yozildi → «Chiqarish» tugmasidagi son yangilanadi
async function printAskText_(cfg, chat, text) {
  if (!/^\d{1,4}$/.test(text)) return false;
  const a = await db.redis().get(PRINTASK_KEY(chat)).catch(() => null);
  if (!a?.pid) return false;
  const n = Number(text);
  if (!(n >= 1 && n <= MAX_COPIES)) {
    await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ Yorliq soni 1 dan ${MAX_COPIES} gacha bo'lsin.` });
    return true;
  }
  a.qty = n;
  await db.redis().set(PRINTASK_KEY(chat), a, { ex: PRINTASK_TTL });
  const edited = a.msg_id ? await tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: a.msg_id, text: printAskText(a), parse_mode: 'HTML', reply_markup: printAskKb(a) }).then(() => true, () => false) : false;
  if (!edited) await askPrint(cfg, chat, a);
  return true;
}

// navbatga qo'shadi va foydalanuvchiga ko'rsatiladigan qatorni qaytaradi
async function queuePrint(cfg, chat, items) {
  let total = 0;
  for (const it of items) {
    const j = await enqueuePrint({ pid: it.pid, sku: it.sku, name: it.name, copies: it.qty, chat });
    if (j) total += j.copies;
  }
  const seen = await lastSeenSec().catch(() => 0);
  const warn = !seen || seen > 90 ? `\n⚠️ Pechat kompyuteri ${seen ? `${Math.round(seen / 60)} daqiqadan beri` : 'hali'} ulanmagan — bito-print-bot ishlayaptimi?` : '';
  return `🖨 ${total} ta yorliq pechatga yuborildi${warn}`;
}

// kompyuter natijani qaytardi → Telegram'ga qisqa xabar
export async function printResult(cfg, job) {
  if (!job.chat || !cfg.token) return;
  const text = job.ok ? `🖨 Chiqarildi: ${esc(job.name || job.sku)} — ${job.copies} dona` : `❌ Pechat bo'lmadi: ${esc(job.name || job.sku)} — ${esc(job.error || 'xato')}`;
  return tga(cfg.token, 'sendMessage', { chat_id: job.chat, text, parse_mode: 'HTML', disable_notification: job.ok });
}

async function kirimCallback(cfg, cb, chat, act, arg, rest) {
  const msgId = cb.message?.message_id;
  const clear = () => (msgId ? tga(cfg.token, 'editMessageReplyMarkup', { chat_id: chat, message_id: msgId, reply_markup: { inline_keyboard: [] } }).catch(() => {}) : null);
  const mode = await getMode(chat);
  if (act === 'kun') {
    // ↩️ oxirgi hujjatni bekor qilish (BITO: kirim — state canceled, chiqarish — status canceled)
    const id = rest;
    if (!/^[\w-]{2,40}$/.test(id || '')) return;
    if (!(await db.redis().set(LOCK_KEY(chat), 1, { nx: true, ex: 60 }))) return;
    try {
      if (arg === 'p') await bitoPut('/purchase/set-state', { _id: id, state: 'canceled' });
      else if (arg === 'w') await bitoPut(`/write-off/set-status/${encodeURIComponent(id)}`, { status: 'canceled', reason: 'Telegram bot: bekor qilindi' });
      else return;
      await clear();
      return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `↩️ Bekor qilindi: ${arg === 'p' ? 'kirim' : 'hisobdan chiqarish'} BITO'da «canceled», qoldiq qaytdi.` });
    } catch (e) {
      return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ Bekor qilinmadi: ${esc(errText(e))}\nBITO'ning o'zida bekor qiling.`, parse_mode: 'HTML' });
    } finally {
      await db.redis().del(LOCK_KEY(chat)).catch(() => {});
    }
  }
  if (act === 'kpg' || act === 'kpx') {
    const a = await db.redis().get(PRINTASK_KEY(chat)).catch(() => null);
    const mine = a && (!a.msg_id || !msgId || a.msg_id === msgId);
    if (!mine) return clear();
    await db.redis().del(PRINTASK_KEY(chat));
    if (act === 'kpx') return msgId ? tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: msgId, text: '🖨 Yorliq chiqarilmadi.' }).catch(() => {}) : null;
    if (!printOn(cfg)) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: "🖨 Pechat dashboard'da o'chiq." });
    try {
      const line = await queuePrint(cfg, chat, [a]);
      if (msgId) await tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: msgId, text: `${esc(a.name || a.sku)}\n${esc(line)}`, parse_mode: 'HTML' }).catch(() => {});
      else await tga(cfg.token, 'sendMessage', { chat_id: chat, text: line });
    } catch (e) {
      return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ ${errText(e)}` });
    }
    return;
  }
  if (act === 'kpp' || act === 'kpa') {
    if (!printOn(cfg)) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: "🖨 Pechat dashboard'da o'chiq." });
    let items = [];
    if (act === 'kpp') {
      const n = Number(arg);
      if (!(n > 0) || !/^[\w-]{2,40}$/.test(rest || '')) return;
      items = [{ pid: rest, qty: n }];
    } else items = (await db.redis().get(LASTPRINT_KEY(chat)).catch(() => null)) || [];
    if (!items.length) return;
    try {
      return tga(cfg.token, 'sendMessage', { chat_id: chat, text: await queuePrint(cfg, chat, items) });
    } catch (e) {
      return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ ${errText(e)}` });
    }
  }
  const k = await getKirim(chat);
  if (act === 'kpq') {
    if (!k?.pid || !printOn(cfg)) return;
    return askPrint(cfg, chat, { pid: k.pid, sku: k.sku, name: k.name, qty: 1 });
  }
  if (act === 'knew') {
    // shtrix-kod topilgan / o'qilmagan rasm — baribir yangi mahsulot
    const ph = k?.new_photo;
    await clear();
    await db.redis().del(KIRIM_KEY(chat));
    if (!ph) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '📷 Rasmni qaytadan yuboring.' });
    return startNew(cfg, chat, ph.photo, ph.caption || '', '');
  }
  if (!k) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `Bu kartochka eskirgan. SKU'ni qaytadan yozing.\n${modeLine(mode)}`, parse_mode: 'HTML', reply_markup: MAIN_KB });
  if (act === 'kp') {
    if (k.wait !== 'q' || !arg) return;
    const p = (k.found || []).find((x) => x._id === arg);
    await clear();
    if (!p) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '❌ Mahsulot ochilmadi. Qaytadan qidiring.' });
    return kirimPick(cfg, chat, p, k.op || mode);
  }
  if (act === 'kop') {
    if (!k.pid || (arg !== 'kirim' && arg !== 'chiqar')) return;
    k.op = arg;
    return askQty(cfg, chat, k);
  }
  if (act === 'kimg') {
    if (!k.pid) return;
    k.img_wait = true;
    await putKirim(chat, k);
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🖼 «${k.name}» uchun yangi rasmni yuboring (BITO'dagi asosiy rasm almashadi). Bekor qilish — /bekor` });
  }
  if (act === 'kpr') {
    if (!k.pid) return;
    if (k.wait !== 'price') k.prev_wait = k.wait || null;
    k.wait = 'price';
    await putKirim(chat, k);
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `💰 Yangi chakana narxni yozing (hozir ${fmt(k.retail)}). Ulgurji o'zi hisoblanadi (+${cfg.markup}%).`, reply_markup: { force_reply: true, input_field_placeholder: 'masalan: 155000' } });
  }
  if (act === 'kpno') {
    delete k.new_retail;
    await putKirim(chat, k);
    await clear();
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: "💰 Narx o'zgartirilmadi" });
  }
  if (act === 'kpok') {
    if (!(k.new_retail > 0) || !k.pid) return;
    if (!(await db.redis().set(LOCK_KEY(chat), 1, { nx: true, ex: 60 }))) return;
    await clear();
    try {
      const ws = wholesaleOf(k.new_retail, cfg.markup);
      const r = await changeProductPrice(k.pid, k.new_retail, ws);
      Object.assign(k, { retail: k.new_retail, wholesale: ws });
      delete k.new_retail;
      await putKirim(chat, k);
      return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `✅ Narx o'zgartirildi: <b>${esc(k.name)}</b>\n🏷 ${fmt(k.retail)} · 📦 ${fmt(ws)}${r.ok ? '' : "\n⚠️ BITO'da tekshiring — yangi narx ko'rinmadi"}${k.wait ? '\n\nDavom ettiring 👆' : ''}`, parse_mode: 'HTML' });
    } catch (e) {
      console.error('addbot: narx', e);
      return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ Narx o'zgarmadi: ${esc(errText(e))}`, parse_mode: 'HTML' });
    } finally {
      await db.redis().del(LOCK_KEY(chat)).catch(() => {});
    }
  }
  if (act === 'kq') {
    const n = Number(arg);
    if (k.wait !== 'qty' || !(n > 0)) return;
    k.qty = n;
    await clear();
    return afterQty(cfg, chat, k);
  }
  if (act === 'kr') {
    if (k.wait !== 'reason' || !arg) return;
    const r = (await writeOffReasons().catch(() => [])).find((x) => x.id === arg);
    if (!r) return;
    Object.assign(k, { reason_id: r.id, reason_name: r.name });
    if (msgId) await tga(cfg.token, 'editMessageText', { chat_id: chat, message_id: msgId, text: `📝 Sabab: ${r.name} ✅` }).catch(() => {});
    return kirimConfirm(cfg, chat, k);
  }
  if (act === 'kno') {
    await db.redis().del(KIRIM_KEY(chat));
    await clear();
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ Bekor qilindi\n${modeLine(mode)}`, parse_mode: 'HTML', reply_markup: MAIN_KB });
  }
  if (act === 'kok') {
    const items = k.items || (k.pid ? [{ pid: k.pid, sku: k.sku, name: k.name, qty: k.qty, cost: k.cost, retail: k.retail, wholesale: k.wholesale }] : []);
    if (!items.length || items.some((it) => !(it.qty > 0))) return;
    if (k.op === 'kirim' && items.some((it) => !(it.cost > 0))) return;
    if (k.op === 'chiqar' && !k.reason_id) return askReason(cfg, chat, k);
    if (k.op !== 'kirim' && k.op !== 'chiqar') return;
    if (!(await db.redis().set(LOCK_KEY(chat), 1, { nx: true, ex: 60 }))) return;
    await clear();
    const wh = curWh(cfg);
    const note = items.length === 1 ? items[0].name : `${items.length} ta mahsulot`;
    const list = items.length > 1 ? `\n${items.map((it) => `• <code>${esc(it.sku)}</code> ${esc(it.name.slice(0, 40))} — ${it.qty}`).join('\n')}` : '';
    const total = items.reduce((a, x) => a + x.qty, 0);
    try {
      let text;
      let kb;
      if (k.op === 'kirim') {
        const pu = await bitoPost('/purchase/create', items.length === 1 && !k.items ? purchasePayload({ name: k.name, qty: k.qty, cost: k.cost, retail: k.retail, wholesale: k.wholesale, kirim: true }, cfg, k.pid) : purchaseMultiPayload(items, cfg, note));
        text = `✅ Kirim №${esc(pu?.number || '?')}: <b>${esc(note)}</b>\n+${total} dona → ${esc(wh.name)}${items.length === 1 ? ` · tannarx ${fmt(items[0].cost)}\nSKU: <code>${esc(items[0].sku)}</code>` : list}`;
        kb = undoKb('p', String(pu?._id || pu?.id || ''));
        if (cfg.print_mode === 'auto') text += `\n${await queuePrint(cfg, chat, items)}`;
        else if (cfg.print_mode === 'button') {
          if (items.length > 1) {
            kb = kb || { inline_keyboard: [] };
            await db.redis().set(LASTPRINT_KEY(chat), items.map((it) => ({ pid: it.pid, sku: it.sku, name: it.name, qty: it.qty })), { ex: 86400 });
            kb.inline_keyboard.push([{ text: `🖨 Hammasiga yorliq (${total})`, callback_data: 'ab:kpa' }]);
          }
        }
      } else {
        const wo = await bitoPost('/write-off/create', writeOffPayload(items, cfg, k.reason_id, `${k.reason_name || ''}: ${note}`));
        text = `✅ Hisobdan chiqarildi${wo?.number ? ` №${esc(wo.number)}` : ''}: <b>${esc(note)}</b>\n−${total} dona (${esc(wh.name)}) · sabab: ${esc(k.reason_name || '—')}${items.length === 1 ? `\nSKU: <code>${esc(items[0].sku)}</code>` : list}`;
        kb = undoKb('w', String(wo?._id || wo?.id || ''));
      }
      await db.redis().del(KIRIM_KEY(chat));
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text, parse_mode: 'HTML', reply_markup: kb });
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `${modeLine(mode)}\nKeyingisini yozing.`, parse_mode: 'HTML', reply_markup: MAIN_KB });
      if (k.op === 'kirim' && cfg.print_mode === 'button' && items.length === 1) await askPrint(cfg, chat, items[0]).catch(() => {});
      return;
    } catch (e) {
      console.error('addbot: kirim/chiqarish', e);
      return tga(cfg.token, 'sendMessage', {
        chat_id: chat,
        text: `❌ ${k.op === 'kirim' ? 'Kirim qilinmadi' : 'Hisobdan chiqarilmadi'}: ${esc(errText(e))}`,
        parse_mode: 'HTML',
        reply_markup: { inline_keyboard: [[{ text: '🔁 Qayta urinish', callback_data: 'ab:kok' }, { text: '❌ Bekor', callback_data: 'ab:kno' }]] },
      });
    } finally {
      await db.redis().del(LOCK_KEY(chat)).catch(() => {});
    }
  }
}

// rejimdagi rasm: shtrix-kod o'qiladi → mahsulot topilsa, shu rejimdagi ish; yangi rejimida — «bor» deb ogohlantiradi
async function stockPhoto(cfg, chat, mode, photo, caption) {
  let codes = [];
  try {
    codes = await readCodes(await fileBuffer(cfg.token, photo));
  } catch (e) {
    console.error('addbot: shtrix-kod', e.message);
  }
  const p = codes.length ? await findByCodes(codes) : null;
  if (p) {
    if (mode === 'new') {
      await kirimPick(cfg, chat, p, 'qoldiq');
      const k = await getKirim(chat);
      if (k) {
        k.new_photo = { photo, caption };
        await putKirim(chat, k);
      }
      await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Bu shtrix-kod (${codes[0]}) BITO'dagi mahsulotniki — yangi ochish shart emasdir.`, reply_markup: { inline_keyboard: [[{ text: '➕ Baribir yangi mahsulot', callback_data: 'ab:knew' }]] } });
      return true;
    }
    await kirimPick(cfg, chat, p, mode);
    return true;
  }
  if (mode === 'new') return false;
  await putKirim(chat, { op: mode === 'qoldiq' ? null : mode, wait: 'q', new_photo: { photo, caption } });
  await tga(cfg.token, 'sendMessage', {
    chat_id: chat,
    text: codes.length ? `🔎 Shtrix-kod o'qildi (${codes.join(', ')}), lekin BITO'da topilmadi. SKU yoki nomini yozing.` : "📷 Shtrix-kod o'qilmadi. Yaqinroqdan, tekis suratga oling yoki SKU / nomini yozing.",
    reply_markup: { inline_keyboard: [[{ text: '➕ Yangi mahsulot sifatida ochish', callback_data: 'ab:knew' }]] },
  });
  return true;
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
  const prev = await getDraft(chat);
  if (prev && prev.wait === 'photo' && !group) {
    // «🖼 Rasm qo'shish» bosilgan: bu rasm joriy mahsulotga qo'shiladi
    const r = await addExtra(cfg, chat, prev, [photo]);
    prev.wait = null;
    await putDraft(chat, prev);
    if (!r.added) await tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Ko'pi bilan ${MAX_PHOTOS} ta rasm` });
    return showCard(cfg, chat, prev);
  }
  if (!group) {
    // rejim: kirim / chiqarish / qoldiq — shtrix-kod rasmi; yangi rejimida ham shtrix-kod BITO'da bo'lsa ogohlantiriladi
    const mode = await getMode(chat);
    if (await stockPhoto(cfg, chat, mode, photo, caption)) return;
  }
  await db.redis().del(KIRIM_KEY(chat)).catch(() => {});
  return startNew(cfg, chat, photo, caption, group);
}

async function startNew(cfg, chat, photo, caption, group) {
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
  const btnMode = modeOfButton(text);
  if (btnMode) return setMode(cfg, chat, btnMode);
  const k = await getKirim(chat);
  if (k && /^\/(bekor|cancel)/i.test(text)) {
    await db.redis().del(KIRIM_KEY(chat));
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '❌ Bekor qilindi', reply_markup: MAIN_KB });
  }
  const mode = await getMode(chat);
  if ((k?.wait || mode !== 'new') && !/^\//.test(text)) {
    // yangi mahsulot kartochkasi savol kutayotgan bo'lsa (masalan tannarx), u ustun
    const dd = mode !== 'new' && !k?.wait ? await getDraft(chat) : null;
    if (!(dd?.wait && dd.wait !== 'photo') && !k?.wait && printOn(cfg) && (await printAskText_(cfg, chat, text))) return;
    if (!(dd?.wait && dd.wait !== 'photo') && (await kirimText_(cfg, chat, text, k, mode))) return;
  }
  const d = await getDraft(chat);
  if (!k?.wait && !(d?.wait && d.wait !== 'photo') && printOn(cfg) && !/^\//.test(text) && (await printAskText_(cfg, chat, text))) return;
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
  if (/^k(p|q|r|op|img|ok|no|un|new|pr|pok|pno|pp|pa|pq|pg|px)$/.test(act)) return kirimCallback(cfg, cb, chat, act, arg, String(cb.data || '').split(':')[3]);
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
