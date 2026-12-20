// 📦 Mahsulot qo'shish boti — asosiy botdan alohida Telegram bot.
// Rasm yuboriladi → AI (Gemini) nom, kategoriya va izohni to'ldiradi → tugmalar bilan tannarx, chakana, soni
// kiritiladi → «✅ Saqlash»: rasm BITO'ga yuklanadi, mahsulot yaratiladi (chakana, ulgurji = chakana + ustama %,
// tannarx), soni kirim (purchase, state done, auto income) bilan omborga kiritiladi.
// Sozlamalar dashboard'da (✈️ Telegram → 📦 Mahsulot qo'shish boti), Redis'da saqlanadi.
import { randomBytes } from 'node:crypto';
import { callGemini, imagePart, parseJson } from './ai.js';
import { bitoPost, findBySku, getAllCategories, getProductsPage } from './bito.js';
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
};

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
    },
    models: Object.entries(CLAUDE_MODELS).map(([id, m]) => ({ id, ...m })),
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
  for (const k of ['limit_day', 'limit_month', 'max_image_cents', 'usd_rate']) {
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
  return list.filter((c) => !c.child_count || c.item_count).map((c) => ({ id: c.id, name: c.name, path: path(c), n: c.item_count }));
}

const SYSTEM_RULES = [
  "Sen O'zbekistondagi sovg'a va o'yinchoq do'koni (Mixpodarok) uchun BITO ERP'ga mahsulot kartochkasini to'ldirasan.",
  'Rasmdagi mahsulotni aniqla va faqat JSON qaytar, boshqa matn yozma:',
  '{"name": "...", "categories": ["id1","id2","id3"], "description": "..."}',
  "name: o'zbek lotin yozuvida, qisqa (3–8 so'z), do'kondagi nomlar kabi: mahsulot turi + brend/personaj + muhim belgi (masalan detal soni). Model kodi berilgan bo'lsa, oxiriga qo'sh.",
  "categories: quyidagi ro'yxatdan eng mos 3 ta kategoriya id'si, eng mosi birinchi.",
  "description: 250–400 belgi, o'zbek lotin. Shu uslubda: «Bayramlar, tug‘ilgan kunlar va turli maxsus kunlarda yaqinlaringizga quvonch ulashing! «NOMI» …(rasmdagi afzalliklar, yosh)… Yaqinlaringiz uchun ajoyib sovg‘a!». Rasmda yo'q narsani o'ylab topma.",
].join('\n');
const systemText = (cats) => `${SYSTEM_RULES}\n\nKategoriyalar (id | yo'l):\n${cats.map((c) => `${c.id} | ${c.path}`).join('\n')}`;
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
export async function claudeEstimate(cfg, buf, hint = '', size = 1000) {
  const { jpeg, w, h } = await claudeJpeg(buf, size);
  const cats = await categoryList();
  const params = await claudeRequest(cfg, cats, jpeg, hint);
  const c = await claude(cfg);
  const { input_tokens } = await c.messages.countTokens({ model: params.model, system: params.system, messages: params.messages });
  const outGuess = 700; // JSON javob + qisqa o'ylash
  const usd = usageCost(cfg.claude_model, { input_tokens, output_tokens: outGuess });
  return { w, h, size, input_tokens, usd };
}

// Bitta rasm chegarasi (sent): taxminiy narx undan oshsa — ok: false, bot «rozimisiz?» deb so'raydi
export async function claudePlan(cfg, buf, hint = '') {
  const cap = (Number(cfg.max_image_cents) || 0) / 100;
  const est = await claudeEstimate(cfg, buf, hint);
  if (!cap || est.usd <= cap) return { ok: true, est };
  return { ok: false, over: true, est, why: `taxminiy narx ${usdText(est.usd, cfg.usd_rate)} rasm chegarasidan (${cfg.max_image_cents} sent) katta` };
}

async function claudeJpeg(buf, size = 1000) {
  const sharp = (await import('sharp')).default;
  // katta rasm baribir kichraytiriladi; rasm qancha kichik bo'lsa, shuncha kam token
  const jpeg = await sharp(buf).rotate().resize(size, size, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  const m = await sharp(jpeg).metadata();
  return { jpeg, w: m.width, h: m.height };
}

async function claudeAnalyze(cfg, cats, buf, hint, size = 1000) {
  const { jpeg } = await claudeJpeg(buf, size);
  const params = await claudeRequest(cfg, cats, jpeg, hint);
  const c = await claude(cfg);
  const withFallback = cfg.claude_model !== 'claude-haiku-5-5';
  const r = withFallback
    ? await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
    : await c.messages.create(params);
  const usd = usageCost(r.model || cfg.claude_model, r.usage);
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
      ({ text, spent } = await claudeAnalyze(cfg, cats, buf, hint, plan?.est?.size || 1000));
    } catch (e) {
      if (e.spent) await recordSpend({ ...e.spent, note: 'refusal' });
      throw e;
    }
  } else {
    text = await callGemini([{ text: `${systemText(cats)}\n\n${hintText(hint)}` }, await imagePart(buf, 768)], { json: true, temperature: 0.3 });
    spent = { provider: 'gemini', model: 'gemini', in: 0, out: 0, usd: 0, ...(useClaude ? { note: `Claude o'rniga: ${lim.why}` } : {}) };
  }
  const j = parseJson(text) || {};
  const ids = new Set(cats.map((c) => c.id));
  const picked = (Array.isArray(j.categories) ? j.categories : []).map(String).filter((id) => ids.has(id));
  const name = String(j.name || '').trim().slice(0, 120);
  const rec = await recordSpend({ ...spent, product: name });
  return {
    name,
    description: String(j.description || '').trim().slice(0, 900),
    cats: [...new Set(picked)].slice(0, 3).map((id) => {
      const c = cats.find((x) => x.id === id);
      return { id, name: c.name };
    }),
    spent: rec,
  };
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
    `📂 Kategoriya: ${esc(d.category_name || '—')}`,
    `💰 Tannarx: ${fmt(d.cost)}`,
    `🏷 Chakana: ${fmt(d.retail)}`,
    `📦 Ulgurji: ${d.retail > 0 ? `${fmt(wholesaleOf(d.retail, cfg.markup))} (chakana + ${cfg.markup}%)` : '—'}`,
    `🔢 Soni: ${d.qty == null ? '—' : `${d.qty} dona`}`,
    `🖼 Rasmlar: ${1 + (d.extra_photos || []).length} ta`,
  ];
  if (d.description) lines.push('', `📝 ${esc(d.description.length > 420 ? `${d.description.slice(0, 420)}…` : d.description)}`);
  const m = missing(d);
  lines.push('', m.length ? `⚠️ Kiriting: ${m.join(', ')}` : '✅ Hammasi tayyor — «Saqlash»ni bosing');
  if (d.ai_cost_text) lines.push(esc(d.ai_cost_text));
  if (d.ai_error) lines.push(`🤖 AI ishlamadi: ${esc(d.ai_error.slice(0, 120))} — nom va kategoriyani qo'lda kiriting`);
  return lines.join('\n').slice(0, 1024);
}

const keyboard = (d) => ({
  inline_keyboard: [
    [
      { text: '💰 Tannarx', callback_data: 'ab:ask:cost' },
      { text: '🏷 Chakana', callback_data: 'ab:ask:retail' },
      { text: '🔢 Soni', callback_data: 'ab:ask:qty' },
    ],
    [
      { text: '✏️ Nomi', callback_data: 'ab:ask:name' },
      { text: '📂 Kategoriya', callback_data: 'ab:cats' },
      { text: '📝 Izoh', callback_data: 'ab:ask:description' },
    ],
    [{ text: `🖼 Rasm qo'shish (${1 + (d.extra_photos || []).length}/${MAX_PHOTOS})`, callback_data: 'ab:addphoto' }],
    [
      { text: missing(d).length ? '✅ Saqlash (to\'ldiring)' : '✅ Saqlash', callback_data: 'ab:save' },
      { text: '❌ Bekor', callback_data: 'ab:cancel' },
    ],
  ],
});

const ASK = {
  cost: '💰 Tannarxni yozing (masalan: 77000)',
  retail: '🏷 Chakana narxni yozing (masalan: 155000)',
  qty: '🔢 Nechta dona? (masalan: 1). Kirim qilmaslik uchun 0 yozing',
  name: '✏️ Mahsulot nomini yozing',
  description: '📝 Yandex uchun izohni yozing',
  cat: "📂 Kategoriya nomidan bir qismini yozing (masalan: lego)",
};

const getDraft = async (chat) => db.redis().get(DRAFT_KEY(chat)).catch(() => null);
const putDraft = (chat, d) => db.redis().set(DRAFT_KEY(chat), d, { ex: DRAFT_TTL });

async function showCard(cfg, chat, d) {
  const payload = { chat_id: chat, caption: cardText(d, cfg), parse_mode: 'HTML', reply_markup: keyboard(d) };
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
    note: `📦 Mahsulot qo'shish boti: ${d.name}`.slice(0, 500),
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
              { price_id: PRICE_WHOLESALE(), amount: wholesaleOf(d.retail, cfg.markup) },
            ],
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
    for (const [i, fid] of (d.extra_photos || []).entries()) {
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
        image ? `🖼 ${1 + more.length} ta rasm qo'shildi${more.length < (d.extra_photos || []).length ? ` (${(d.extra_photos || []).length - more.length} tasi yuklanmadi)` : ''}` : `⚠️ Rasm qo'shilmadi${imgErr ? `: ${esc(imgErr.slice(0, 150))}` : ''}`,
      ]
        .filter(Boolean)
        .join('\n') + '\n\nKeyingi mahsulot rasmini yuboring.',
    );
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
  '3. Tugmalar bilan tannarx, chakana va sonini kiriting. Ulgurji o\'zi hisoblanadi.',
  "4. «✅ Saqlash» — mahsulot rasmi bilan BITO'ga qo'shiladi va omborga kirim qilinadi.",
].join('\n');

async function addExtra(cfg, chat, d, fids) {
  const room = MAX_PHOTOS - 1 - (d.extra_photos || []).length;
  const add = fids.filter((f) => f && f !== d.photo && !(d.extra_photos || []).includes(f)).slice(0, Math.max(0, room));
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
      const head = `🤖 ${priceOf(cfg.claude_model).name} · rasm ${e.w}×${e.h} · ~${e.input_tokens} token\nTaxminiy narx: ${usdText(e.usd, cfg.usd_rate)}`;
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
    if (ai.cats[0]) Object.assign(d, { category_id: ai.cats[0].id, category_name: ai.cats[0].name });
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
  await putDraft(chat, d);
  await showCard(cfg, chat, d);
}

async function categoryButtons(cfg, chat, d, list, title) {
  const rows = list.slice(0, 8).map((c) => [{ text: `📂 ${c.name}`.slice(0, 60), callback_data: `ab:cat:${c.id}` }]);
  rows.push([{ text: '🔎 Boshqasini qidirish', callback_data: 'ab:ask:cat' }]);
  await tga(cfg.token, 'sendMessage', { chat_id: chat, text: title, reply_markup: { inline_keyboard: rows } });
}

async function onText(cfg, msg) {
  const chat = msg.chat.id;
  const text = String(msg.text || '').trim();
  if (/^\/(start|help|yordam)/i.test(text)) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: HELP, parse_mode: 'HTML' });
  const d = await getDraft(chat);
  if (/^\/(bekor|cancel)/i.test(text)) {
    await db.redis().del(DRAFT_KEY(chat));
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: d ? '❌ Kartochka bekor qilindi' : "Kartochka yo'q. Mahsulot rasmini yuboring." });
  }
  if (!d) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '📷 Avval mahsulot rasmini yuboring.\n\n/start — yordam' });
  if (d.pending) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Avval AI tanlovini bosing (Ha / Gemini / Bekor).' });
  const w = d.wait;
  if (w === 'cost' || w === 'retail' || w === 'qty') {
    const n = num(text);
    if (n == null || n < 0 || (w !== 'qty' && n === 0)) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `❌ Raqam yozing. ${ASK[w]}` });
    d[w] = n;
  } else if (w === 'name' || w === 'description') {
    d[w] = text.slice(0, w === 'name' ? 120 : 900);
  } else if (w === 'cat') {
    const q = text.toLowerCase();
    const found = (await categoryList()).filter((c) => c.path.toLowerCase().includes(q)).sort((a, b) => b.n - a.n);
    if (!found.length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `🔎 «${text}» topilmadi. Boshqa so'z yozing.` });
    if (found.length > 1) return categoryButtons(cfg, chat, d, found, `🔎 ${found.length} ta topildi${found.length > 8 ? ' (birinchi 8 tasi)' : ''}:`);
    Object.assign(d, { category_id: found[0].id, category_name: found[0].name });
  } else {
    const nums = parseNumbers(text);
    if (!Object.keys(nums).filter((k) => k !== 'code').length) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Kartochkadagi tugmalardan birini bosing yoki yangi rasm yuboring.' });
    delete nums.code;
    Object.assign(d, nums);
  }
  d.wait = null;
  await putDraft(chat, d);
  await showCard(cfg, chat, d);
}

async function onCallback(cfg, cb) {
  const chat = cb.message?.chat?.id;
  const [, act, arg] = String(cb.data || '').split(':');
  await tga(cfg.token, 'answerCallbackQuery', { callback_query_id: cb.id }).catch(() => {});
  if (!chat) return;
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
  if (d.pending && act !== 'cancel') return tga(cfg.token, 'sendMessage', { chat_id: chat, text: '👆 Avval AI tanlovini bosing (Ha / Gemini / Bekor).' });
  if (act === 'ask' && ASK[arg]) {
    d.wait = arg;
    await putDraft(chat, d);
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: ASK[arg], reply_markup: { force_reply: true, input_field_placeholder: ASK[arg].slice(0, 60) } });
  }
  if (act === 'addphoto') {
    if (1 + (d.extra_photos || []).length >= MAX_PHOTOS) return tga(cfg.token, 'sendMessage', { chat_id: chat, text: `⚠️ Ko'pi bilan ${MAX_PHOTOS} ta rasm` });
    d.wait = 'photo';
    await putDraft(chat, d);
    return tga(cfg.token, 'sendMessage', { chat_id: chat, text: "🖼 Qo'shimcha rasmni yuboring (AI'ga ketmaydi, pul ketmaydi)" });
  }
  if (act === 'cats') return categoryButtons(cfg, chat, d, d.cats || [], d.cats?.length ? '📂 AI taklif qilgan kategoriyalar:' : '📂 Kategoriyani qidiring:');
  if (act === 'cat') {
    const c = (await categoryList()).find((x) => x.id === arg);
    if (!c) return;
    Object.assign(d, { category_id: c.id, category_name: c.name, wait: null });
    await putDraft(chat, d);
    return showCard(cfg, chat, d);
  }
  if (act === 'cancel') {
    await db.redis().del(DRAFT_KEY(chat));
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
