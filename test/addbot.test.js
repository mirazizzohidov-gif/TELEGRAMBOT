// node --test — 📦 Mahsulot qo'shish boti: matndan narxlar, kartochka, rasm → AI → tugmalar → BITO (mahsulot + kirim).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemRedis } from './_mem.js';

process.env.BOT_TOKEN = 'MAIN';
process.env.BITO_API_KEY = 'k';
process.env.GEMINI_API_KEY = 'g'.repeat(30);
process.env.BITO_MIN_GAP_MS = '1';
process.env.BITO_METHOD_GAP_MS = '1';

const store = await import('../lib/store.js');
const redis = new MemRedis();
store.setRedis(redis);
const ab = await import('../lib/addbot.js');

test('parseNumbers: foydalanuvchi yozgan ko\'rinishlar', () => {
  assert.deepEqual(ab.parseNumbers('R8014\nTan. 77.000\nChakana 155000\nUlgurji.  Chakanadan 25%\nSoni 1'), { code: 'R8014', cost: 77000, retail: 155000, qty: 1 });
  assert.deepEqual(ab.parseNumbers('tannarx 55 000 chakana: 85000 2 dona'), { cost: 55000, retail: 85000, qty: 2 });
  assert.deepEqual(ab.parseNumbers('chakana 120000'), { retail: 120000 });
  assert.deepEqual(ab.parseNumbers('salom'), {});
});

test('ulgurji = chakana + ustama', () => {
  assert.equal(ab.wholesaleOf(155000, 25), 193750);
  assert.equal(ab.wholesaleOf(10000, 0), 10000);
});

test('kartochka: yetishmayotganlar ko\'rsatiladi', () => {
  const d = { name: 'Roblox', category_id: 'c1', category_name: 'Lego', cost: 77000, retail: null, qty: null };
  assert.deepEqual(ab.missing(d), ['chakana', 'soni']);
  const t = ab.cardText(d, { markup: 25 });
  assert.match(t, /Kiriting: chakana, soni/);
  assert.match(t, /Tannarx: 77 000 so'm/);
  d.retail = 155000;
  d.qty = 1;
  assert.match(ab.cardText(d, { markup: 25 }), /Ulgurji: 193 750 so'm \(chakana \+ 25%\)[\s\S]*Hammasi tayyor/);
});

test('mahsulot va kirim so\'rovlari', () => {
  const cfg = { ...ab.DEFAULTS, markup: 25 };
  const d = { name: 'Roblox konstruktor R8014', code: 'R8014', category_id: 'cat1', cost: 77000, retail: 155000, qty: 2, description: 'izoh' };
  const p = ab.productPayload(d, cfg, '678331', '/uploads/x.jpg');
  assert.equal(p.sku, '678331');
  assert.deepEqual(p.images, ['/uploads/x.jpg']);
  assert.deepEqual(p.organizations[0].prices.map((x) => x.amount), [155000, 193750, 77000]);
  assert.equal(p.custom_fields.find((f) => f._id === '6abb9255d4c12d3e9ca57793').value, 'izoh');
  const pu = ab.purchasePayload(d, cfg, 'pid1');
  assert.equal(pu.state, 'done');
  assert.equal(pu.is_auto_income, true);
  assert.equal(pu.warehouse_id, '6a33f0e2e83e793020f386ed');
  const item = pu.orders[0].products[0];
  assert.deepEqual([item.product_id, item.amount, item.cost], ['pid1', 2, 77000]);
  // kirimda tannarx narx ro'yxati yuborilmaydi (BITO: «Bu sotuv narxi emas»)
  assert.ok(!item.prices.some((x) => x.price_id === '6a33e92de83e793020ecb9d8'));
});

test('parseIds', () => {
  assert.deepEqual(ab.parseIds('123456, 7890123 abc 123456'), ['123456', '7890123']);
});

// ---- to'liq oqim: rasm → kartochka → tugmalar → saqlash ----
const sharp = (await import('sharp')).default;
const JPEG = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#c04040' } }).jpeg().toBuffer();
let tgCalls = [];
let bitoCalls = [];
let nextMsg = 100;
let anthropicCalls = [];
let geminiImageCalls = [];
let claudeIn = 9000;
let fileImage = null;
const products = [{ _id: 'p0', sku: '678330', created_at: '2026-12-20T00:00:00Z' }];

globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body instanceof FormData ? Object.fromEntries([...opts.body.entries()].filter(([, v]) => typeof v === 'string')) : {};
  const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (url.startsWith('https://api.telegram.org/file/')) return new Response(fileImage || JPEG);
  if (url.startsWith('https://api.telegram.org/bot')) {
    const method = url.split('/').pop();
    tgCalls.push({ method, body });
    if (method === 'getFile') return ok({ ok: true, result: { file_path: 'photos/1.jpg' } });
    if (method === 'getMe') return ok({ ok: true, result: { username: 'mix_add_bot' } });
    if (opts.body instanceof FormData) return ok({ ok: true, result: { message_id: nextMsg++, photo: [{ file_id: 'gen-s' }, { file_id: `gen${nextMsg}` }] } });
    return ok({ ok: true, result: { message_id: nextMsg++ } });
  }
  if (url.includes('generativelanguage.googleapis.com')) {
    if (String(opts.headers?.['x-goog-api-key'] || '').startsWith('BAD')) return new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'API key not valid.' } }), { status: 400 });
    if (url.includes('/models?') || url.endsWith('/models')) return ok({ models: [] });
    if (url.includes('-image:generateContent')) {
      geminiImageCalls.push({ url, body });
      return ok({ candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: JPEG.toString('base64') } }] } }], usageMetadata: { promptTokenCount: 900, candidatesTokenCount: 1290 } });
    }
    const reply = { name: 'Roblox konstruktor to\'plami', categories: ['cat-lego', 'nope'], description: 'Bayramlar… Yaqinlaringiz uchun ajoyib sovg‘a!' };
    return ok({ candidates: [{ content: { parts: [{ text: JSON.stringify(reply) }] } }] });
  }
  if (url.includes('api.anthropic.com')) {
    anthropicCalls.push({ url, body });
    if (url.includes('/count_tokens')) return ok({ input_tokens: claudeIn });
    const reply = { name: 'Roblox konstruktor to\'plami', categories: [1], description: 'Claude izohi' };
    return ok({ id: 'msg_1', type: 'message', role: 'assistant', model: body.model, stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(reply) }], usage: { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 8000, cache_read_input_tokens: 0 } });
  }
  if (url.includes('api.bito.uz')) {
    const path = url.replace(/^.*\/api\/v2/, '');
    bitoCalls.push({ path, body });
    if (path === '/category/get-paging') return ok({ code: 0, data: { total: 2, data: [{ _id: 'cat-lego', name: 'Lego', item_count: 12, child_count: 0, parent_id: 'cat-top' }, { _id: 'cat-top', name: "Stol o'yinlari", item_count: 0, child_count: 1 }] } });
    if (path === '/product/get-paging') {
      if (body.search) return ok({ code: 0, data: { total: 0, data: products.filter((p) => p.sku === body.search || (p.name && p.name.toLowerCase().includes(body.search.toLowerCase()))) } });
      return ok({ code: 0, data: { total: products.length, data: products } });
    }
    if (path === '/price/items/get-paging') {
      const v = { '6a33e90ff8989c9af7d34d01': 155000, '6a33e9037f75460a661a10b4': 193750, '6a33e92de83e793020ecb9d8': 77000 }[body.price_id];
      return ok({ code: 0, data: { total: 1, data: body.product_id === 'kp1' ? [{ product: { _id: 'kp1' }, amount: v }] : [] } });
    }
    if (path.startsWith('/product/get-by-id/')) return ok({ code: 0, data: { ...products.find((x) => x._id === path.split('/').pop()), measure: { _id: 'm1' }, category: { _id: 'c1' }, images: ['/old.jpg', '/old2.jpg'], image: '/old.jpg', organizations: [{ organization_id: '6a326b64864f8e1866f45167', amount: 3, standard: 10 }], custom_fields: [{ _id: 'f1', value: 'x' }], box_item: 0, is_product: true, barcode: null } });
    if (path === '/product/update') return ok({ code: 0, data: { _id: body._id } });
    if (path === '/product/get-by-barcode') return ok({ code: 0, data: null });
    if (path === '/reason/get-paging') return ok({ code: 0, data: { total: 3, data: [{ _id: 'r1', name: 'Singan', type: 'write_off', is_active: true }, { _id: 'rx', name: 'Vazvrat', type: 'customer_return' }, { _id: 'r2', name: 'Ishxona', type: 'write_off', is_active: true }] } });
    if (path === '/write-off/create') return ok({ code: 0, data: { _id: 'wo1', number: '77' } });
    if (path === '/purchase/set-state' || path.startsWith('/write-off/set-status/')) return ok({ code: 0, data: {} });
    if (path === '/file/upload') return ok({ code: 0, data: '/uploads/acc/integration/file-abc.jpg' });
    if (path === '/product/create') return takenSkus.has(body.sku) ? ok({ code: 26001, status_code: 400 }) : ok({ code: 0, data: { _id: 'new1', sku: body.sku } });
    if (path === '/purchase/create') return ok({ code: 0, data: { _id: 'pu1', number: '10147' } });
  }
  throw new Error(`unexpected fetch ${url}`);
};

const CHAT = { id: 555, type: 'private' };
const FROM = { id: 555 };
const upd = (x) => ({ update_id: Math.random(), ...x });
let takenSkus = new Set(); // o'chirilgan mahsulotda band qolgan SKU'lar (BITO 26001)
const sent = (m) => tgCalls.filter((c) => c.method === m);

test('to\'liq oqim', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  const cfg = await ab.getCfg();

  // begona foydalanuvchi: ID'si aytiladi, boshqa hech narsa
  await ab.handleAddbotUpdate(upd({ message: { chat: { id: 9, type: 'private' }, from: { id: 9 }, text: 'salom' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Ruxsat yo'q\. ID'ingiz: 9/);

  tgCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'small' }, { file_id: 'big' }], caption: 'R8014 tan 77000' } }), cfg);
  const card = sent('sendPhoto').at(-1).body;
  assert.equal(card.photo, 'big');
  assert.match(card.caption, /Roblox konstruktor to'plami R8014/);
  assert.match(card.caption, /Kategoriya: Stol o'yinlari \/ Lego <i>\(AI rasmga qarab tanladi\)/);
  assert.match(card.caption, /Model kodi: R8014/);
  assert.match(card.caption, /Tannarx: 77 000/);
  assert.match(card.caption, /Kiriting: chakana, soni/);

  // AI kategoriyasi tasdiqlanadi
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q0', from: FROM, message: { chat: CHAT }, data: 'ab:cat:cat-lego' } }), cfg);

  // «🏷 Chakana» → raqam
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q1', from: FROM, message: { chat: CHAT }, data: 'ab:ask:retail' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Chakana narxni yozing/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '155 000' } }), cfg);
  assert.match(sent('editMessageCaption').at(-1).body.caption, /Chakana: 155 000[\s\S]*Ulgurji: 193 750/);

  // saqlashga hali erta
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q2', from: FROM, message: { chat: CHAT }, data: 'ab:save' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Avval kiriting: soni/);
  assert.equal(bitoCalls.filter((c) => c.path === '/product/create').length, 0);

  // soni oddiy matn bilan ham bo'ladi
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '2 dona' } }), cfg);
  assert.match(sent('editMessageCaption').at(-1).body.caption, /Soni: 2 dona[\s\S]*Hammasi tayyor/);

  // 678331 o'chirilgan mahsulotda band (qidiruvda ko'rinmaydi) → BITO 26001 → keyingi SKU bilan qayta
  takenSkus = new Set(['678331']);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q3', from: FROM, message: { chat: CHAT }, data: 'ab:save' } }), cfg);
  takenSkus = new Set();
  assert.deepEqual(bitoCalls.filter((c) => c.path === '/product/create').map((c) => c.body.sku), ['678331', '678332']);
  const create = bitoCalls.filter((c) => c.path === '/product/create').at(-1).body;
  assert.equal(create.sku, '678332');
  assert.equal(create.category_id, 'cat-lego');
  assert.equal(create.image, '/uploads/acc/integration/file-abc.jpg');
  assert.deepEqual(create.organizations[0].prices.map((x) => x.amount), [155000, 193750, 77000]);
  const pu = bitoCalls.find((c) => c.path === '/purchase/create').body;
  assert.equal(pu.orders[0].products[0].product_id, 'new1');
  assert.equal(pu.orders[0].products[0].amount, 2);
  const done = sent('editMessageText').at(-1).body.text;
  assert.match(done, /BITO'ga qo'shildi/);
  assert.match(done, /SKU: <code>678332<\/code>/);
  assert.match(done, /Kirim №10147: 2 dona → Do'kon/);
  assert.match(done, /1 ta rasm qo'shildi/);
  assert.equal(sent('sendMessage').at(-1).body.text, '<code>678332</code>'); // SKU alohida, nusxalash uchun
  assert.equal(await redis.get(store.K.flag('addbot:draft:555')), null);
});

test('usageCost: Claude narxlari', () => {
  // Opus 5.5: 1200×$4 + 8000×$5 (kesh yozish) + 300×$20 = 0.0508 $
  assert.equal(ab.usageCost('claude-opus-5-5', { input_tokens: 1200, output_tokens: 300, cache_creation_input_tokens: 8000 }), 0.0508);
  assert.equal(ab.usageCost('claude-haiku-5-5', { input_tokens: 10000, output_tokens: 1000 }), 0.0015);
});

test('Claude: chegaradan arzon — darhol o\'qiydi, sarf yoziladi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'], provider: 'claude', claude_key: 'sk-ant-' + 'x'.repeat(30), claude_model: 'claude-haiku-5-5', max_image_cents: 0.5 });
  const cfg = await ab.getCfg();
  tgCalls = [];
  anthropicCalls = [];
  claudeIn = 9000; // Haiku: 9000×0.1 + 700×0.5 = 0.00125 $ < 0.5 sent
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'p2' }], caption: '' } }), cfg);
  assert.match(sent('editMessageText')[0].body.text, /Claude Haiku 5\.5 · rasm 20×20 · ~9000 token\nTaxminiy narx: \$0\.0013/);
  const req = anthropicCalls.find((c) => !c.url.includes('count_tokens')).body;
  assert.equal(req.model, 'claude-haiku-5-5');
  assert.equal(req.system[0].cache_control.type, 'ephemeral');
  assert.match(sent('sendPhoto').at(-1).body.caption, /Claude Haiku 5\.5: \$0\.0013/);
  const log = await redis.lrange(store.K.flag('addbot:spend:log'), 0, 0);
  assert.equal(log[0].model, 'claude-haiku-5-5');
  assert.equal(log[0].product, "Roblox konstruktor to'plami");
  assert.ok((await ab.spendNow()).month.usd > 0);
});

test('Claude: chegaradan qimmat — «rozimisiz?», Ha bosilsa o\'qiydi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...(await ab.getCfg()), claude_model: 'claude-opus-5-5', max_image_cents: 0.5 });
  const cfg = await ab.getCfg();
  tgCalls = [];
  anthropicCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'p3' }], caption: '' } }), cfg);
  const ask = sent('editMessageText').at(-1).body;
  assert.match(ask.text, /chegaradan \(0\.5 sent\) qimmat\. Rozimisiz\?/);
  assert.equal(ask.reply_markup.inline_keyboard[0][0].callback_data, 'ab:ai:claude');
  assert.equal(anthropicCalls.filter((c) => !c.url.includes('count_tokens')).length, 0);
  assert.equal(sent('sendPhoto').length, 0);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q9', from: FROM, message: { chat: CHAT }, data: 'ab:ai:claude' } }), cfg);
  const req = anthropicCalls.find((c) => !c.url.includes('count_tokens')).body;
  assert.equal(req.model, 'claude-opus-5-5');
  assert.equal(req.fallbacks, 'default');
  assert.match(sent('sendPhoto').at(-1).body.caption, /Claude Opus 5\.5: \$0\.051 /);
});

test('Claude: «Gemini (bepul)» tanlansa Claude\'ga yuborilmaydi', async () => {
  const cfg = await ab.getCfg();
  tgCalls = [];
  anthropicCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'p4' }], caption: '' } }), cfg);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q10', from: FROM, message: { chat: CHAT }, data: 'ab:ai:gemini' } }), cfg);
  assert.equal(anthropicCalls.filter((c) => !c.url.includes('count_tokens')).length, 0);
  assert.match(sent('sendPhoto').at(-1).body.caption, /Gemini \(bepul\) — Claude o'rniga: siz Gemini \(bepul\)ni tanladingiz/);
});

test('bir nechta rasm: albom va «🖼 Rasm qo\'shish»', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  const cfg = await ab.getCfg();
  tgCalls = [];
  bitoCalls = [];
  // albom: 3 ta rasm birdan (media_group_id bir xil); faqat birinchisi AI'ga ketadi
  await Promise.all(['a1', 'a2', 'a3'].map((f, i) => ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, media_group_id: 'G1', photo: [{ file_id: f }], ...(i ? {} : { caption: 'tan 1000 chakana 2000 soni 1' }) } }), cfg)));
  let d = await redis.get(store.K.flag('addbot:draft:555'));
  assert.equal(d.photo, 'a1');
  assert.deepEqual(d.extra_photos.sort(), ['a2', 'a3']);
  assert.match(sent('sendPhoto').at(-1).body.caption + (sent('editMessageCaption').at(-1)?.body.caption || ''), /Rasmlar: 3 ta/);
  // tugma bilan yana bitta
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q20', from: FROM, message: { chat: CHAT }, data: 'ab:addphoto' } }), cfg);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'a4' }] } }), cfg);
  d = await redis.get(store.K.flag('addbot:draft:555'));
  assert.equal(d.photo, 'a1');
  assert.equal(d.extra_photos.length, 3);
  assert.match(sent('editMessageCaption').at(-1).body.caption, /Rasmlar: 4 ta/);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q21', from: FROM, message: { chat: CHAT }, data: 'ab:save' } }), cfg);
  assert.equal(bitoCalls.filter((c) => c.path === '/file/upload').length, 4);
  assert.equal(bitoCalls.find((c) => c.path === '/product/create').body.images.length, 4);
  assert.match(sent('editMessageText').at(-1).body.text, /4 ta rasm qo'shildi/);
});

test('🎨 Foto tayyorlash: rasm chiziladi, asosiy bo\'ladi, asl rasm ikkinchi; chegara oshsa so\'raladi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'], photo_on: true, photo_max_cents: 5 });
  let cfg = await ab.getCfg();
  tgCalls = [];
  bitoCalls = [];
  geminiImageCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'raw1' }], caption: 'tan 1000 chakana 2000 soni 1' } }), cfg);
  assert.equal(geminiImageCalls.length, 1);
  assert.match(geminiImageCalls[0].url, /gemini-3\.1-flash-image:generateContent/);
  assert.deepEqual(geminiImageCalls[0].body.generationConfig.responseModalities, ['IMAGE']);
  assert.match(geminiImageCalls[0].body.contents[0].parts[0].text, /Roblox konstruktor to'plami/);
  let d = await redis.get(store.K.flag('addbot:draft:555'));
  assert.equal(d.orig_photo, 'raw1');
  assert.equal(d.photo, d.gen_photo);
  assert.match(sent('editMessageCaption').at(-1).body.caption, /Rasmlar: 2 ta \(asosiysi — 🎨 tayyor rasm\)[\s\S]*🎨 Gemini 3\.1 Flash Image: \$0\.045/);
  const log = await redis.lrange(store.K.flag('addbot:spend:log'), 0, 0);
  assert.equal(log[0].provider, 'gemini-image');
  assert.equal(log[0].usd, 0.045);
  assert.equal(log[0].out, 1290);
  // «↩️ Asl rasm asosiy»
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q30', from: FROM, message: { chat: CHAT }, data: 'ab:ph:swap' } }), cfg);
  d = await redis.get(store.K.flag('addbot:draft:555'));
  assert.equal(d.photo, 'raw1');
  assert.equal(sent('editMessageMedia').at(-1).body.media.media, 'raw1');
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q31', from: FROM, message: { chat: CHAT }, data: 'ab:save' } }), cfg);
  assert.equal(bitoCalls.filter((c) => c.path === '/file/upload').length, 2);
  assert.match(sent('editMessageText').at(-1).body.text, /2 ta rasm qo'shildi/);

  // chegara 1 sent: avval so'raydi, «⏭» bosilsa chizilmaydi
  await redis.set(store.K.flag('addbot:cfg'), { ...cfg, photo_max_cents: 1 });
  cfg = await ab.getCfg();
  geminiImageCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'raw2' }], caption: '' } }), cfg);
  assert.equal(geminiImageCalls.length, 0);
  assert.match(sent('sendMessage').at(-1).body.text, /chegaradan \(1 sent\) qimmat\. Rozimisiz\?/);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q32', from: FROM, message: { chat: CHAT }, data: 'ab:ph:no' } }), cfg);
  assert.equal(geminiImageCalls.length, 0);
  assert.equal(sent('sendPhoto').at(-1).body.photo, 'raw2');
  // «🎨 Qayta tayyorlash» → so'raydi → Ha
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q33', from: FROM, message: { chat: CHAT }, data: 'ab:ph:again' } }), cfg);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q34', from: FROM, message: { chat: CHAT }, data: 'ab:ph:yes' } }), cfg);
  assert.equal(geminiImageCalls.length, 1);
  d = await redis.get(store.K.flag('addbot:draft:555'));
  assert.equal(d.orig_photo, 'raw2');
  assert.equal(d.photo, d.gen_photo);
});

test('🎨 prompt: standart, o\'z shabloni ({nomi}/{izoh}/{kod}), rasm uchun ko\'rsatma', async () => {
  const d = { name: 'Mashina', description: 'metall', code: 'X7' };
  const def = ab.photoPrompt(d, { ...ab.DEFAULTS });
  assert.match(def, /title in Uzbek \(Latin script\): "Mashina"/);
  assert.match(def, /"metall"/);
  const own = ab.photoPrompt({ ...d, photo_note: 'fon ko\'k' }, { ...ab.DEFAULTS, photo_prompt: 'Draw {nomi} ({kod}): {izoh}', photo_style: 'oq yozuv' });
  assert.equal(own, "Draw Mashina (X7): metall\nExtra instructions from the shop: oq yozuv\nExtra instructions for THIS image (most important, follow them): fon ko'k");
  // dashboard: standart matn saqlansa — bo'sh (keyin standart yangilansa ham ishlaydi)
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS });
  assert.equal((await ab.setCfg({ photo_prompt: ab.DEFAULT_PHOTO_PROMPT })).ok, true);
  assert.equal((await ab.getCfg()).photo_prompt, '');
  await ab.setCfg({ photo_prompt: '  Draw {nomi}  ' });
  assert.equal((await ab.getCfg()).photo_prompt, 'Draw {nomi}');
  const v = await ab.cfgView();
  assert.equal(v.cfg.photo_prompt, 'Draw {nomi}');
  assert.equal(v.cfg.photo_prompt_default, ab.DEFAULT_PHOTO_PROMPT);
});

test('✍️ Rasm uchun ko\'rsatma: yozilsa rasm qayta tayyorlanadi, «-» o\'chiradi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'], photo_on: true, photo_max_cents: 5 });
  const cfg = await ab.getCfg();
  tgCalls = [];
  geminiImageCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'raw9' }], caption: 'tan 1000 chakana 2000 soni 1' } }), cfg);
  assert.equal(geminiImageCalls.length, 1);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q40', from: FROM, message: { chat: CHAT }, data: 'ab:edit' } }), cfg);
  const kb = JSON.stringify(sent('editMessageCaption').at(-1)?.body.reply_markup || sent('sendPhoto').at(-1).body.reply_markup);
  assert.match(kb, /ab:ask:photo_note/);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q41', from: FROM, message: { chat: CHAT }, data: 'ab:ask:photo_note' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Shu rasm uchun ko'rsatma/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: 'fon qizil bo\'lsin' } }), cfg);
  assert.equal(geminiImageCalls.length, 2);
  assert.match(geminiImageCalls[1].body.contents[0].parts[0].text, /THIS image \(most important, follow them\): fon qizil bo'lsin/);
  let d = await redis.get(store.K.flag('addbot:draft:555'));
  assert.equal(d.photo_note, "fon qizil bo'lsin");
  assert.equal(d.wait, null);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q42', from: FROM, message: { chat: CHAT }, data: 'ab:ask:photo_note' } }), cfg);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '-' } }), cfg);
  assert.equal(geminiImageCalls.length, 2);
  d = await redis.get(store.K.flag('addbot:draft:555'));
  assert.equal(d.photo_note, '');
});

test('🎨 Gemini kaliti: yangi «AQ.» ko\'rinishi ham qabul qilinadi, ishlamaydigan kalit Google javobi bilan rad etiladi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS });
  const aq = 'AQ.Ab8RN6' + 'x'.repeat(40);
  const r = await ab.setCfg({ photo_key: aq });
  assert.equal(r.ok, true, r.message);
  assert.equal((await ab.getCfg()).photo_key, aq);
  assert.equal((await ab.setCfg({ photo_key: 'AIza' + 'y'.repeat(35) })).ok, true);
  const bad = await ab.setCfg({ photo_key: 'BAD' + 'z'.repeat(36) });
  assert.equal(bad.ok, false);
  assert.match(bad.message, /ishlamadi: 400 INVALID_ARGUMENT API key not valid/);
  assert.equal((await ab.setCfg({ photo_key: 'bor bo\'sh joy' })).ok, false);
});

const KP = [
  { _id: 'kp1', sku: '700001', name: 'Mashina X7 qizil', organizations: [{ amount: 3 }], _warehouses: { '6a33f0e2e83e793020f386ed': { amount: 2 } } },
  { _id: 'kp2', sku: '700003', name: 'Mashina X7 ko\'k', organizations: [], _warehouses: {} },
];
async function withStock(fn) {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  const cfg = await ab.getCfg();
  products.push(...KP);
  tgCalls = [];
  bitoCalls = [];
  try {
    await fn(cfg);
  } finally {
    products.splice(products.length - KP.length, KP.length);
    fileImage = null;
    await redis.del(store.K.flag('addbot:kirim:555'));
    await redis.del(store.K.flag('addbot:mode:555'));
    await redis.del(store.K.flag('addbot:draft:555'));
  }
}
const say = (cfg, text) => ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text } }), cfg);
const tap = (cfg, data) => ab.handleAddbotUpdate(upd({ callback_query: { id: String(Math.random()), from: FROM, message: { chat: CHAT, message_id: 50 }, data } }), cfg);
const lastText = () => sent('sendMessage').at(-1).body.text;
const lastKb = () => sent('sendMessage').at(-1).body.reply_markup?.inline_keyboard;

test('📥 Kirim rejimi: menyu, qidiruv, soni tugmasi, «✅ To\'g\'ri», ↩️ bekor, rejim saqlanadi', () =>
  withStock(async (cfg) => {
    await say(cfg, '/start');
    assert.deepEqual(sent('sendMessage').at(-1).body.reply_markup.keyboard.flat().map((b) => b.text), [ab.NEW_BTN, ab.KIRIM_BTN, ab.CHIQAR_BTN, ab.QOLDIQ_BTN]);
    await say(cfg, ab.KIRIM_BTN);
    assert.match(lastText(), /Rejim: 📥 Kirim/);
    assert.equal(await ab.getMode(555), 'kirim');
    // ikkitasi topiladi → tugmalar
    await say(cfg, 'x7');
    assert.deepEqual(lastKb().map((r) => r[0].callback_data), ['ab:kp:kp1', 'ab:kp:kp2']);
    await tap(cfg, 'ab:kp:kp1');
    const info = sent('sendMessage').at(-2).body;
    assert.match(info.text, /Mashina X7 qizil[\s\S]*SKU: <code>700001<\/code> · qoldiq: 3 dona \(Do'kon: 2\)/);
    assert.match(info.text, /Chakana: 155 000 so'm · 📦 Ulgurji: 193 750 so'm/);
    assert.deepEqual(info.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['ab:kpr', 'ab:kimg']);
    assert.match(lastText(), /Nechta dona keldi/);
    await say(cfg, '5 dona');
    assert.match(lastText(), /Keldi: 5 dona → Do'kon[\s\S]*Tannarx to'g'rimi\?/);
    await say(cfg, '80000');
    assert.match(lastText(), /Tannarx: 80 000 so'm \(avval 77 000 so'm\)[\s\S]*To'g'rimi/);
    await tap(cfg, 'ab:kok');
    const item = bitoCalls.find((c) => c.path === '/purchase/create').body.orders[0].products[0];
    assert.deepEqual([item.product_id, item.amount, item.cost], ['kp1', 5, 80000]);
    assert.deepEqual(item.prices.map((x) => x.amount), [155000, 193750]);
    const done = sent('sendMessage').at(-2).body;
    assert.match(done.text, /Kirim №10147[\s\S]*\+5 dona → Do'kon/);
    assert.equal(done.reply_markup.inline_keyboard[0][0].callback_data, 'ab:kun:p:pu1');
    assert.match(lastText(), /Rejim: 📥 Kirim[\s\S]*Keyingisini/);
    // ↩️ bekor qilish → purchase canceled
    await tap(cfg, 'ab:kun:p:pu1');
    assert.deepEqual(bitoCalls.find((c) => c.path === '/purchase/set-state').body, { _id: 'pu1', state: 'canceled' });
    assert.match(lastText(), /Bekor qilindi: kirim/);
    // rejim saqlangan: yana SKU + soni bir qatorda → darhol tannarx savoli; tugma bilan kirim
    await say(cfg, '700001 2');
    assert.match(lastText(), /Keldi: 2 dona[\s\S]*Tannarx to'g'rimi/);
    await tap(cfg, 'ab:kok');
    assert.deepEqual(bitoCalls.filter((c) => c.path === '/purchase/create').at(-1).body.orders[0].products[0].amount, 2);
    // soni tugmasi
    await say(cfg, '700001');
    assert.equal(lastKb()[0][1].callback_data, 'ab:kq:2');
    await tap(cfg, 'ab:kq:3');
    assert.match(lastText(), /Keldi: 3 dona/);
    await tap(cfg, 'ab:kno');
    assert.match(lastText(), /Bekor qilindi/);
    assert.equal(bitoCalls.filter((c) => c.path === '/product/create').length, 0);
  }));

test('📥 Ko\'p qatorli kirim: bitta hujjat, topilmagani va tannarxsizi alohida', () =>
  withStock(async (cfg) => {
    await say(cfg, ab.KIRIM_BTN);
    await say(cfg, '700001 5\n700003 2\n999999 1');
    const t = lastText();
    assert.match(t, /1\. <code>700001<\/code> Mashina X7 qizil — \+5 dona · tannarx 77 000 so'm/);
    assert.match(t, /❌ 700003 Mashina X7 ko'k — tannarxi yo'q/);
    assert.match(t, /❌ 999999 — topilmadi/);
    await tap(cfg, 'ab:kok');
    const pu = bitoCalls.find((c) => c.path === '/purchase/create').body;
    assert.deepEqual(pu.orders[0].products.map((x) => [x.product_id, x.amount, x.cost]), [['kp1', 5, 77000]]);
  }));

test('🗑 Hisobdan chiqarish: soni → BITO sababi → tasdiqlash → write-off, ↩️ bekor', () =>
  withStock(async (cfg) => {
    await say(cfg, ab.CHIQAR_BTN);
    assert.match(lastText(), /Rejim: 🗑 Hisobdan chiqarish/);
    await say(cfg, '700001');
    assert.match(lastText(), /Nechta dona chiqariladi/);
    await tap(cfg, 'ab:kq:5');
    // sabablar BITO'dan (faqat write_off turidagi)
    assert.deepEqual(lastKb().flat().map((b) => b.text), ['Singan', 'Ishxona', '❌ Bekor']);
    await tap(cfg, 'ab:kr:r1');
    const t = lastText();
    assert.match(t, /Chiqariladi: 5 dona[\s\S]*Sabab: Singan[\s\S]*Do'konda 2 dona bor — ko'proq/);
    await tap(cfg, 'ab:kok');
    const wo = bitoCalls.find((c) => c.path === '/write-off/create').body;
    assert.equal(wo.reason_id, 'r1');
    assert.equal(wo.action, 'remove');
    assert.equal(wo.source_warehouse_id, '6a33f0e2e83e793020f386ed');
    assert.deepEqual(wo.products, [{ product_id: 'kp1', amount: 5 }]);
    const done = sent('sendMessage').at(-2).body;
    assert.match(done.text, /Hisobdan chiqarildi №77[\s\S]*−5 dona/);
    await tap(cfg, done.reply_markup.inline_keyboard[0][0].callback_data);
    assert.ok(bitoCalls.some((c) => c.path === '/write-off/set-status/wo1' && c.body.status === 'canceled'));
    // ko'p qatorli chiqarish: avval ro'yxat, keyin sabab
    await say(cfg, '700001 1\n700003 1');
    await tap(cfg, 'ab:kr:r2');
    await tap(cfg, 'ab:kok');
    assert.deepEqual(bitoCalls.filter((c) => c.path === '/write-off/create').at(-1).body.products.map((p) => p.product_id), ['kp1', 'kp2']);
  }));

test('🔍 Qoldiq: kartochka, 💰 narxni o\'zgartirish (ulgurji +25%), 🖼 rasm almashtirish', () =>
  withStock(async (cfg) => {
    await say(cfg, ab.QOLDIQ_BTN);
    await say(cfg, '700001');
    const card = sent('sendMessage').at(-1).body;
    assert.match(card.text, /🔍 <b>Qoldiq[\s\S]*qoldiq: 3 dona/);
    assert.deepEqual(card.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['ab:kop:kirim', 'ab:kop:chiqar', 'ab:kpr', 'ab:kimg']);
    await tap(cfg, 'ab:kpr');
    await say(cfg, '160000');
    assert.match(lastText(), /Chakana: 155 000 so'm → <b>160 000 so'm[\s\S]*Ulgurji: 193 750 so'm → <b>200 000 so'm/);
    await tap(cfg, 'ab:kpok');
    const u = bitoCalls.find((c) => c.path === '/product/update').body;
    assert.deepEqual(u.organizations[0].prices.map((x) => [x.price_id, x.amount]), [['6a33e90ff8989c9af7d34d01', 160000], ['6a33e9037f75460a661a10b4', 200000], ['6a33e92de83e793020ecb9d8', 77000]]);
    assert.equal(u.image, '/old.jpg');
    assert.deepEqual(u.images, ['/old.jpg', '/old2.jpg']);
    assert.match(lastText(), /Narx o'zgartirildi/);
    // rasm almashtirish
    await tap(cfg, 'ab:kimg');
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'newimg' }] } }), cfg);
    const u2 = bitoCalls.filter((c) => c.path === '/product/update').at(-1).body;
    assert.equal(u2.image, '/uploads/acc/integration/file-abc.jpg');
    assert.deepEqual(u2.images, ['/uploads/acc/integration/file-abc.jpg', '/old2.jpg']);
    assert.deepEqual(u2.custom_fields, [{ _id: 'f1', value: 'x' }]);
    assert.match(sent('editMessageText').at(-1).body.text, /Rasm almashtirildi/);
    // qoldiq kartochkasidan kirim
    await tap(cfg, 'ab:kop:kirim');
    assert.match(lastText(), /Nechta dona keldi/);
    assert.equal(bitoCalls.filter((c) => c.path === '/product/create').length, 0);
  }));

test('📷 Shtrix-kod rasmi: kirim rejimida mahsulot topiladi; yangi rejimida «bor» deb ogohlantiradi', () =>
  withStock(async (cfg) => {
    const W = await import('zxing-wasm/writer');
    const { readFileSync } = await import('node:fs');
    W.prepareZXingModule({ overrides: { wasmBinary: readFileSync(new URL('../node_modules/zxing-wasm/dist/writer/zxing_writer.wasm', import.meta.url)) }, fireImmediately: true });
    const w = await W.writeBarcode('700001', { format: 'Code128', scale: 3 });
    fileImage = await sharp(Buffer.from(w.svg), { density: 150 }).flatten({ background: '#fff' }).extend({ top: 80, bottom: 80, left: 80, right: 80, background: '#fff' }).jpeg().toBuffer();
    assert.deepEqual(await ab.readCodes(fileImage), ['700001']);
    await say(cfg, ab.KIRIM_BTN);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'label' }] } }), cfg);
    assert.match(sent('sendMessage').at(-2).body.text, /Mashina X7 qizil/);
    assert.match(lastText(), /Nechta dona keldi/);
    // yangi rejim: shtrix-kod BITO'da bor → ogohlantirish, AI ishlamaydi
    await say(cfg, ab.NEW_BTN);
    anthropicCalls = [];
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'box' }] } }), cfg);
    assert.match(lastText(), /BITO'dagi mahsulotniki/);
    assert.equal(lastKb()[0][0].callback_data, 'ab:knew');
    // o'qilmaydigan rasm kirim rejimida → «yangi sifatida ochish» taklifi
    fileImage = null;
    await say(cfg, ab.KIRIM_BTN);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'plain' }] } }), cfg);
    assert.match(lastText(), /Shtrix-kod o'qilmadi/);
    assert.equal(lastKb()[0][0].callback_data, 'ab:knew');
  }));

test('🖨 Pechat: avto rejimda saqlash va kirimdan keyin navbatga tushadi; API kalit bilan oladi va natija xabari keladi', async () => {
  const pr = await import('../lib/addprint.js');
  const api = (await import('../api/addbot-print.js')).default;
  const call = async (method, headers = {}, body) => {
    let out;
    const res = { status: (c) => ({ json: (j) => (out = { c, j }) }) };
    await api({ method, headers, body }, res);
    return out;
  };
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  // o'chiq: API yopiq
  assert.equal((await call('GET', { 'x-print-token': 'x' })).c, 403);
  // avto yoqilsa kalit o'zi yaratiladi
  assert.equal((await ab.setCfg({ print_mode: 'auto' })).ok, true);
  let cfg = await ab.getCfg();
  assert.equal(cfg.print_mode, 'auto');
  assert.match(cfg.print_token, /^[a-f0-9]{48}$/);
  assert.equal((await call('GET', { 'x-print-token': 'noto\'g\'ri' })).c, 401);
  products.push(...KP);
  try {
    tgCalls = [];
    await say(cfg, ab.KIRIM_BTN);
    await say(cfg, '700001 3');
    await tap(cfg, 'ab:kok');
    assert.match(sent('sendMessage').at(-2).body.text, /🖨 3 ta yorliq pechatga yuborildi\n⚠️ Pechat kompyuteri hali ulanmagan/);
    // kompyuter so'raydi
    const g = await call('GET', { 'x-print-token': cfg.print_token });
    assert.equal(g.c, 200);
    assert.deepEqual(g.j.jobs.map((j) => [j.pid, j.copies]), [['kp1', 3]]);
    assert.deepEqual((await call('GET', { 'x-print-token': cfg.print_token })).j.jobs, []);
    // natija → Telegram xabari
    tgCalls = [];
    const p = await call('POST', { 'x-print-token': cfg.print_token }, { id: g.j.jobs[0].id, ok: true, name: 'Mashina X7 qizil' });
    assert.equal(p.j.known, true);
    assert.match(sent('sendMessage').at(-1).body.text, /Chiqarildi: Mashina X7 qizil — 3 dona/);
    assert.ok((await pr.printStatus()).seen > 0);
    // tugma rejimi: kirimdan keyin 🖨 tugmalari, qoldiq kartochkasida «🖨 Yorliq chiqarish»
    await ab.setCfg({ print_mode: 'button' });
    cfg = await ab.getCfg();
    tgCalls = [];
    await say(cfg, '700001 2');
    await tap(cfg, 'ab:kok');
    // kirimdan keyin «nechta yorliq?» xabari: soni kirim soni, son yozilsa tugma o'zgaradi
    const ask = sent('sendMessage').at(-1);
    assert.match(ask.body.text, /Soni: <b>2<\/b>/);
    assert.equal(ask.body.reply_markup.inline_keyboard[0][0].text, '🖨 Chiqarish — 2 ta');
    const askId = (await redis.get(store.K.flag('addbot:printask:555'))).msg_id;
    assert.ok(askId);
    await say(cfg, '7');
    assert.equal(sent('editMessageText').at(-1).body.message_id, askId);
    assert.equal(sent('editMessageText').at(-1).body.reply_markup.inline_keyboard[0][0].text, '🖨 Chiqarish — 7 ta');
    await say(cfg, '4');
    assert.equal(sent('editMessageText').at(-1).body.reply_markup.inline_keyboard[0][0].text, '🖨 Chiqarish — 4 ta');
    await say(cfg, '99');
    assert.match(lastText(), /1 dan 50 gacha/);
    assert.deepEqual(await pr.takeJobs(), []);
    const tapMsg = (data, message_id) => ab.handleAddbotUpdate(upd({ callback_query: { id: String(Math.random()), from: FROM, message: { chat: CHAT, message_id }, data } }), cfg);
    await tapMsg('ab:kpg', askId);
    assert.match(sent('editMessageText').at(-1).body.text, /4 ta yorliq pechatga yuborildi/);
    assert.deepEqual((await pr.takeJobs()).map((j) => [j.pid, j.copies]), [['kp1', 4]]);
    assert.equal(await redis.get(store.K.flag('addbot:printask:555')), null);
    // eski tugma qayta bosilsa hech narsa chiqmaydi
    await tapMsg('ab:kpg', askId);
    assert.deepEqual(await pr.takeJobs(), []);
    await say(cfg, ab.QOLDIQ_BTN);
    await say(cfg, '700001');
    assert.ok(sent('sendMessage').at(-1).body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'ab:kpq'));
    await tap(cfg, 'ab:kpq');
    assert.equal(lastKb()[0][0].text, '🖨 Chiqarish — 1 ta');
    await say(cfg, '3');
    const id2 = (await redis.get(store.K.flag('addbot:printask:555'))).msg_id;
    await tapMsg('ab:kpx', id2);
    assert.match(sent('editMessageText').at(-1).body.text, /chiqarilmadi/);
    assert.deepEqual(await pr.takeJobs(), []);
    // yangi kalit
    const old = cfg.print_token;
    await ab.setCfg({ print_token: 'new' });
    assert.notEqual((await ab.getCfg()).print_token, old);
  } finally {
    products.splice(products.length - KP.length, KP.length);
    await redis.del(store.K.flag('addbot:kirim:555'));
    await redis.del(store.K.flag('addbot:mode:555'));
    await redis.del(store.K.flag('addbot:printask:555'));
    await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS });
  }
});

test('🎨 sozlamalar: model almashsa narx o\'zi qo\'yiladi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS });
  const r = await ab.setCfg({ photo_on: true, photo_model: 'gemini-3-pro-image', photo_cents: '4.5', photo_max_cents: '15' });
  assert.equal(r.ok, true, r.message);
  const c = await ab.getCfg();
  assert.equal(c.photo_model, 'gemini-3-pro-image');
  assert.equal(c.photo_cents, 13.4);
  assert.equal(c.photo_max_cents, 15);
  assert.equal((await ab.setCfg({ photo_model: 'bad model!' })).ok, false);
});

test('kategoriyalar AI uchun qisqa: raqam + nom, ota bitta qatorda', () => {
  const cats = [
    { id: 'a'.repeat(24), name: 'Lego', path: "Stol o'yinlari / Lego", no: 1 },
    { id: 'b'.repeat(24), name: 'Pazl', path: "Stol o'yinlari / Pazl", no: 2 },
    { id: 'c'.repeat(24), name: 'Sovg\'alar', path: "Sovg'alar", no: 3 },
  ];
  const t = ab.categoryLines(cats);
  assert.equal(t, "Stol o'yinlari: 1 Lego; 2 Pazl\n—: 3 Sovg'alar");
  assert.ok(!t.includes('aaaa'));
});

test('ketma-ket: tannarx → chakana → soni, keyin «Saqlash» / «O\'zgartirish»', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  const cfg = await ab.getCfg();
  tgCalls = [];
  bitoCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'w1' }] } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Model kodini yozing/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: 'X77' } }), cfg);
  assert.match(sent('editMessageCaption').at(-1).body.caption, /to'plami X77<\/b>[\s\S]*Model kodi: X77/);
  // AI tanlagan kategoriya ko'rsatiladi va tasdiqlanadi
  const ask = sent('sendMessage').at(-1).body;
  assert.match(ask.text, /AI rasmga qarab shu kategoriyani tanladi:\n<b>Stol o'yinlari \/ Lego<\/b>/);
  assert.equal(ask.reply_markup.inline_keyboard[0][0].text, "✅ Stol o'yinlari › Lego");
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'w0', from: FROM, message: { chat: CHAT, message_id: 77 }, data: 'ab:cat:cat-lego' } }), cfg);
  assert.deepEqual([sent('editMessageText').at(-1).body.message_id, sent('editMessageText').at(-1).body.text], [77, "📂 Kategoriya tanlandi ✅\n<b>Stol o'yinlari / Lego</b>"]);
  assert.match(sent('editMessageCaption').at(-1).body.caption, /\(siz tanladingiz\)/);
  assert.match(sent('sendMessage').at(-1).body.text, /Tannarxni yozing/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '77000' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Chakana narxni yozing/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: "155 000 so'm" } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Nechta dona/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '1' } }), cfg);
  // tayyor kartochka pastda yangidan: eskisi o'chiriladi
  assert.ok(sent('deleteMessage').length > 0);
  assert.equal(tgCalls.at(-1).method, 'sendPhoto');
  assert.match(tgCalls.at(-1).body.caption, /Soni: 1 dona[\s\S]*Hammasi tayyor/);
  const kb = tgCalls.at(-1).body.reply_markup.inline_keyboard.flat().map((b) => b.callback_data);
  assert.deepEqual(kb, ['ab:save', 'ab:edit', 'ab:cancel']);
  assert.equal(bitoCalls.filter((c) => c.path === '/product/create').length, 0); // o'zi saqlamaydi
  // ✏️ O'zgartirish → maydon tugmalari → chakana → qaytadan asosiy tugmalar
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'w2', from: FROM, message: { chat: CHAT }, data: 'ab:edit' } }), cfg);
  assert.ok(sent('editMessageCaption').at(-1).body.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'ab:ask:retail'));
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'w3', from: FROM, message: { chat: CHAT }, data: 'ab:ask:retail' } }), cfg);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '150000' } }), cfg);
  assert.equal(tgCalls.at(-1).method, 'sendPhoto');
  const last = tgCalls.at(-1).body;
  assert.match(last.caption, /Chakana: 150 000/);
  assert.equal(last.reply_markup.inline_keyboard[0][0].callback_data, 'ab:save');
});

test('model kodi: «-» — kodsiz; almashtirilsa nomdagi eski kod ham almashadi', () => {
  const d = { name: 'Mashina R1' , code: 'R1' };
  ab.setCode(d, 'R2');
  assert.equal(d.name, 'Mashina R2');
  ab.setCode(d, '');
  assert.equal(d.name, 'Mashina');
  assert.equal(d.code_done, true);
  assert.equal(ab.nextField({ code: '', code_done: true, cost: 1, retail: 2, qty: 0, category_id: 'c', name: 'n' }), null);
  assert.equal(ab.nextField({ cost: 1 }), 'code');
});

test('chakana / ulgurji tannarxdan past — ogohlantiriladi, tasdiqlanmaguncha saqlanmaydi', async () => {
  assert.equal(ab.lowPrice({ cost: 100000, retail: 90000 }, { markup: 25 }), "chakana 90 000 so'm tannarxdan (100 000 so'm) past");
  assert.equal(ab.lowPrice({ cost: 100000, retail: 120000 }, { markup: 25 }), null);
  assert.match(ab.lowPrice({ cost: 100000, retail: 120000 }, { markup: -20 }), /^ulgurji 96 000/);

  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  const cfg = await ab.getCfg();
  tgCalls = [];
  bitoCalls = [];
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'lp1' }], caption: 'K1 tan 100000' } }), cfg);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'l0', from: FROM, message: { chat: CHAT, message_id: 5 }, data: 'ab:cat:cat-lego' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Chakana narxni yozing/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '90000' } }), cfg);
  const warn = sent('sendMessage').at(-1).body;
  assert.match(warn.text, /Diqqat: chakana 90 000 so'm tannarxdan \(100 000 so'm\) past/);
  assert.deepEqual(warn.reply_markup.inline_keyboard.flat().map((b) => b.callback_data), ['ab:ask:retail', 'ab:ask:cost', 'ab:lowok']);
  assert.match(sent('editMessageCaption').at(-1).body.caption, /🔻 Diqqat: chakana 90 000/);
  // «Ha, to'g'ri» → soni so'raladi
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'l1', from: FROM, message: { chat: CHAT, message_id: 6 }, data: 'ab:lowok' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Nechta dona/);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '1' } }), cfg);
  assert.match(tgCalls.at(-1).body.caption, /\(siz tasdiqladingiz\)/);
  // chakana o'zgartirilsa — yana so'raladi, tasdiqsiz saqlanmaydi
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'l2', from: FROM, message: { chat: CHAT }, data: 'ab:ask:retail' } }), cfg);
  await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '80000' } }), cfg);
  assert.match(sent('sendMessage').at(-1).body.text, /Diqqat: chakana 80 000/);
  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'l3', from: FROM, message: { chat: CHAT }, data: 'ab:save' } }), cfg);
  assert.equal(bitoCalls.filter((c) => c.path === '/product/create').length, 0);
});

test('❌ xatolar tushunarli yoziladi: BITO kodlari, Claude, tarmoq', async () => {
  const { BitoError } = await import('../lib/bito.js');
  const be = (d) => new BitoError(502, 'BITO error', d);
  assert.match(ab.errText(be({ code: 26001 })), /^BITO: bunday mahsulot allaqachon bor .* \(kod 26001\)$/);
  assert.match(ab.errText(be({ code: 25000 })), /kategoriyani qayta tanlang/);
  assert.match(ab.errText(be({ code: 10001, data: 'category_id' })), /maydonni qabul qilmadi: «category_id»/);
  assert.match(ab.errText(be({ code: 10003, data: 'product.create' })), /ruxsat: product\.create/);
  assert.equal(ab.errText(be({ code: 99999, message: 'X', message_uz: "Noma'lum narsa" })), "BITO xatosi: Noma'lum narsa (kod 99999)");
  assert.match(ab.errText(be({ path: '/product/create', message: 'timed out' })), /^BITO javob bermadi/);
  const api = (status, message) => Object.assign(new Error(message), { status, headers: {}, error: {} });
  assert.match(ab.errText(api(401, 'invalid x-api-key')), /Claude API kaliti noto'g'ri/);
  assert.match(ab.errText(api(400, 'Your credit balance is too low')), /pul tugagan/);
  assert.match(ab.errText(api(529, 'Overloaded')), /band/);
  assert.match(ab.errText(new Error('This operation was aborted')), /^Javob kelmadi/);
  assert.equal(ab.errText(new Error('oddiy')), 'oddiy');
});
