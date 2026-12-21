// node --test — 📦 Mahsulot qo'shish boti: matndan narxlar, kartochka, rasm → AI → tugmalar → BITO (mahsulot + kirim).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemRedis } from './_mem.js';

process.env.BOT_TOKEN = 'MAIN';
process.env.BITO_API_KEY = 'k';
process.env.GEMINI_API_KEY = 'g'.repeat(30);
process.env.BITO_MIN_GAP_MS = '1';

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
const products = [{ _id: 'p0', sku: '678330', created_at: '2026-12-20T00:00:00Z' }];

globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  const body = typeof opts.body === 'string' ? JSON.parse(opts.body) : opts.body instanceof FormData ? Object.fromEntries([...opts.body.entries()].filter(([, v]) => typeof v === 'string')) : {};
  const ok = (data) => new Response(JSON.stringify(data), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (url.startsWith('https://api.telegram.org/file/')) return new Response(JPEG);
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
    if (path === '/file/upload') return ok({ code: 0, data: '/uploads/acc/integration/file-abc.jpg' });
    if (path === '/product/create') return ok({ code: 0, data: { _id: 'new1', sku: body.sku } });
    if (path === '/purchase/create') return ok({ code: 0, data: { _id: 'pu1', number: '10147' } });
  }
  throw new Error(`unexpected fetch ${url}`);
};

const CHAT = { id: 555, type: 'private' };
const FROM = { id: 555 };
const upd = (x) => ({ update_id: Math.random(), ...x });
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

  await ab.handleAddbotUpdate(upd({ callback_query: { id: 'q3', from: FROM, message: { chat: CHAT }, data: 'ab:save' } }), cfg);
  const create = bitoCalls.find((c) => c.path === '/product/create').body;
  assert.equal(create.sku, '678331');
  assert.equal(create.category_id, 'cat-lego');
  assert.equal(create.image, '/uploads/acc/integration/file-abc.jpg');
  assert.deepEqual(create.organizations[0].prices.map((x) => x.amount), [155000, 193750, 77000]);
  const pu = bitoCalls.find((c) => c.path === '/purchase/create').body;
  assert.equal(pu.orders[0].products[0].product_id, 'new1');
  assert.equal(pu.orders[0].products[0].amount, 2);
  const done = sent('editMessageText').at(-1).body.text;
  assert.match(done, /BITO'ga qo'shildi/);
  assert.match(done, /SKU: <code>678331<\/code>/);
  assert.match(done, /Kirim №10147: 2 dona → Do'kon/);
  assert.match(done, /1 ta rasm qo'shildi/);
  assert.equal(sent('sendMessage').at(-1).body.text, '<code>678331</code>'); // SKU alohida, nusxalash uchun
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

test('📥 Kirim: bor mahsulotni topib, soni va tannarx bilan kirim qiladi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  const cfg = await ab.getCfg();
  const add = [
    { _id: 'kp1', sku: '700001', name: 'Mashina X7 qizil', organizations: [{ amount: 3 }], _warehouses: { '6a33f0e2e83e793020f386ed': { amount: 2 } } },
    { _id: 'kp2', sku: '700003', name: 'Mashina X7 ko\'k', organizations: [], _warehouses: {} },
  ];
  products.push(...add);
  try {
    tgCalls = [];
    bitoCalls = [];
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '/start' } }), cfg);
    assert.equal(sent('sendMessage').at(-1).body.reply_markup.keyboard[0][0].text, ab.KIRIM_BTN);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: ab.KIRIM_BTN } }), cfg);
    assert.match(sent('sendMessage').at(-1).body.text, /SKU, model kodi yoki nomidan/);
    // ikkitasi topiladi → tugmalar
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: 'x7' } }), cfg);
    const kb = sent('sendMessage').at(-1).body.reply_markup.inline_keyboard;
    assert.equal(kb.length, 2);
    assert.equal(kb[0][0].callback_data, 'ab:kp:kp1');
    await ab.handleAddbotUpdate(upd({ callback_query: { id: 'k1', from: FROM, message: { chat: CHAT, message_id: 5 }, data: 'ab:kp:kp1' } }), cfg);
    const info = sent('sendMessage').at(-2).body.text;
    assert.match(info, /Mashina X7 qizil[\s\S]*SKU: <code>700001<\/code> · qoldiq: 3 dona \(Do'kon: 2\)/);
    assert.match(info, /Chakana: 155 000 so'm · 📦 Ulgurji: 193 750 so'm/);
    assert.match(sent('sendMessage').at(-1).body.text, /Nechta dona keldi/);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '5 dona' } }), cfg);
    const q = sent('sendMessage').at(-1).body;
    assert.match(q.text, /Keldi: 5 dona → Do'kon[\s\S]*Tannarx to'g'rimi\?/);
    assert.equal(q.reply_markup.inline_keyboard[0][0].callback_data, 'ab:kok');
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '80000' } }), cfg);
    assert.match(sent('sendMessage').at(-1).body.text, /Tannarx: 80 000 so'm \(avval 77 000 so'm\)[\s\S]*Keldi: 5 dona → Do'kon[\s\S]*To'g'rimi/);
    assert.equal(bitoCalls.filter((c) => c.path === '/purchase/create').length, 0);
    await ab.handleAddbotUpdate(upd({ callback_query: { id: 'k2', from: FROM, message: { chat: CHAT, message_id: 6 }, data: 'ab:kok' } }), cfg);
    const pu = bitoCalls.find((c) => c.path === '/purchase/create').body;
    const item = pu.orders[0].products[0];
    assert.deepEqual([item.product_id, item.amount, item.cost], ['kp1', 5, 80000]);
    assert.deepEqual(item.prices.map((x) => x.amount), [155000, 193750]);
    assert.equal(bitoCalls.filter((c) => c.path === '/product/create').length, 0);
    assert.match(sent('sendMessage').at(-1).body.text, /Kirim №10147[\s\S]*\+5 dona → Do'kon/);
    assert.equal(await redis.get(store.K.flag('addbot:kirim:555')), null);
    // SKU aniq yozilsa darhol tanlanadi; «-» eski tannarx; bekor
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '/kirim' } }), cfg);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '700001' } }), cfg);
    assert.match(sent('sendMessage').at(-1).body.text, /Nechta dona keldi/);
    assert.equal(sent('sendMessage').at(-1).body.reply_markup.inline_keyboard[0][1].callback_data, 'ab:kq:2');
    // tez yo'l: «2» tugmasi → «✅ To'g'ri — kirim qilish» (tannarx o'zgarmaydi)
    await ab.handleAddbotUpdate(upd({ callback_query: { id: 'k3', from: FROM, message: { chat: CHAT, message_id: 7 }, data: 'ab:kq:2' } }), cfg);
    assert.match(sent('sendMessage').at(-1).body.text, /Tannarx: 77 000 so'm\n🔢 Keldi: 2 dona/);
    await ab.handleAddbotUpdate(upd({ callback_query: { id: 'k4', from: FROM, message: { chat: CHAT, message_id: 8 }, data: 'ab:kok' } }), cfg);
    const pu2 = bitoCalls.filter((c) => c.path === '/purchase/create').at(-1).body.orders[0].products[0];
    assert.deepEqual([pu2.amount, pu2.cost], [2, 77000]);
    // bekor
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '/kirim' } }), cfg);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '700001' } }), cfg);
    await ab.handleAddbotUpdate(upd({ callback_query: { id: 'k5', from: FROM, message: { chat: CHAT, message_id: 9 }, data: 'ab:kno' } }), cfg);
    assert.match(sent('sendMessage').at(-1).body.text, /Kirim bekor qilindi/);
    assert.equal(bitoCalls.filter((c) => c.path === '/purchase/create').length, 2);
  } finally {
    products.splice(products.length - add.length, add.length);
    await redis.del(store.K.flag('addbot:kirim:555'));
  }
});

test('📥 Kirim → 🖼 Rasmni almashtirish: BITO\'da asosiy rasm almashadi, narxlar va maydonlar saqlanadi', async () => {
  await redis.set(store.K.flag('addbot:cfg'), { ...ab.DEFAULTS, on: true, token: 'ADD', secret: 's', users: ['555'] });
  const cfg = await ab.getCfg();
  products.push({ _id: 'kp1', sku: '700001', name: 'Mashina X7 qizil', organizations: [{ amount: 3 }], _warehouses: {} });
  try {
    tgCalls = [];
    bitoCalls = [];
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '/kirim' } }), cfg);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, text: '700001' } }), cfg);
    assert.equal(sent('sendMessage').at(-2).body.reply_markup.inline_keyboard[0][0].callback_data, 'ab:kimg');
    await ab.handleAddbotUpdate(upd({ callback_query: { id: 'i1', from: FROM, message: { chat: CHAT, message_id: 3 }, data: 'ab:kimg' } }), cfg);
    assert.match(sent('sendMessage').at(-1).body.text, /yangi rasmni yuboring/);
    await ab.handleAddbotUpdate(upd({ message: { chat: CHAT, from: FROM, photo: [{ file_id: 'newimg' }] } }), cfg);
    const u = bitoCalls.find((c) => c.path === '/product/update').body;
    assert.equal(u._id, 'kp1');
    assert.equal(u.image, '/uploads/acc/integration/file-abc.jpg');
    assert.deepEqual(u.images, ['/uploads/acc/integration/file-abc.jpg', '/old2.jpg']);
    assert.equal(u.measure_id, 'm1');
    assert.equal(u.category_id, 'c1');
    assert.deepEqual(u.custom_fields, [{ _id: 'f1', value: 'x' }]);
    assert.ok(!('barcode' in u));
    assert.deepEqual(u.organizations[0].prices.map((x) => x.amount), [155000, 193750, 77000]);
    assert.match(sent('editMessageText').at(-1).body.text, /Rasm almashtirildi[\s\S]*Kirimni davom ettiring/);
    assert.equal(bitoCalls.filter((c) => c.path === '/product/create').length, 0);
    // kirim davom etadi (rasm yangi mahsulot ochmadi)
    const k = await redis.get(store.K.flag('addbot:kirim:555'));
    assert.equal(k.wait, 'qty');
    assert.equal(await redis.get(store.K.flag('addbot:draft:555')) ?.photo === 'newimg', false);
  } finally {
    products.splice(products.length - 1, 1);
    await redis.del(store.K.flag('addbot:kirim:555'));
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
