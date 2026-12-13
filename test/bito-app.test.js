// node --test — 📱 Mixpodarok Alarm ilovasi: kalit, ro'yxat, qabul qilish, sinov.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemRedis } from './_mem.js';

process.env.BOT_TOKEN = 'T';
process.env.BITO_API_KEY = 'k';
process.env.ADMIN_IDS = '1';

const store = await import('../lib/store.js');
const redis = new MemRedis();
store.setRedis(redis);

const sent = [];
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).includes('api.telegram.org')) {
    sent.push({ method: url.split('/').pop(), body: JSON.parse(opts.body || '{}') });
    return { json: async () => ({ ok: true, result: { message_id: sent.length } }) };
  }
  return { ok: false, status: 404, text: async () => '{}', json: async () => ({}) };
};

const bo = await import('../lib/bito-orders.js');
const ACK = store.K.flag('bito-order:ack');

test('kalit faqat yoqilganda yaratiladi, noto\'g\'ri kalit rad etiladi', async () => {
  await bo.boSetCfg({ chats: '-1001234567', app_on: false });
  assert.equal((await bo.boView(await store.getSettings())).cfg.app.key, '');
  assert.equal(await bo.boAppAlarm('anything'), null);

  await bo.boSetCfg({ chats: '-1001234567', app_on: true, app_when: 'new' });
  const { app } = (await bo.boView(await store.getSettings())).cfg;
  assert.equal(app.on, true);
  assert.equal(app.when, 'new');
  assert.ok(app.key.length >= 20);
  assert.equal(await bo.boAppAlarm('wrong-key'), null);
  const first = await bo.boAppAlarm(app.key);
  assert.equal(first.ring, false);
  assert.deepEqual(first.orders, []);

  // eski sahifa app_on yubormasa — sozlama o'zgarmaydi, kalit saqlanadi
  await bo.boSetCfg({ chats: '-1001234567' });
  const again = (await bo.boView(await store.getSettings())).cfg.app;
  assert.equal(again.on, true);
  assert.equal(again.key, app.key);
});

test('kutilayotgan buyurtma ro\'yxatda; telefondan qabul qilinsa Telegram\'ga yoziladi', async () => {
  const { key } = (await bo.boView(await store.getSettings())).cfg.app;
  await redis.hset(ACK, { 'B-77': { id: 'B-77', at: Date.now(), last: Date.now(), n: 0, text: '<b>Buyurtma</b> B-77', chats: ['-1001234567'], imgs: ['https://files.bito.uz/a.jpg'] } });
  const r = await bo.boAppAlarm(key);
  assert.equal(r.orders.length, 1);
  assert.equal(r.ring, true);
  assert.equal(r.orders[0].id, 'B-77');
  assert.equal(r.orders[0].text, 'Buyurtma B-77');
  assert.deepEqual(r.orders[0].imgs, ['https://files.bito.uz/a.jpg']);

  sent.length = 0;
  const done = await bo.boAppAlarm(key, 'B-77');
  assert.equal(done.acked, true);
  assert.deepEqual(done.orders, []);
  assert.equal(await redis.hget(ACK, 'B-77'), null);
  assert.ok(sent.some((m) => m.method === 'sendMessage' && /B-77 qabul qilindi — telefon \(ilova\)/.test(m.body.text)));
  // 📜 tarixda qoladi: sana-vaqt, kim qabul qilgani va rasmlari bilan
  const h = done.history[0];
  assert.equal(h.id, 'B-77');
  assert.equal(h.by, 'telefon (ilova)');
  assert.equal(h.ok, true);
  assert.ok(h.done >= h.at && h.at > 0);
  assert.deepEqual(h.imgs, ['https://files.bito.uz/a.jpg']);
});

test('«shoshilinch» rejimida faqat shoshilinchga o\'tganlari jiringlaydi', async () => {
  await bo.boSetCfg({ chats: '-1001234567', esc_min: 5, app_on: true, app_when: 'esc' });
  const { key } = (await bo.boView(await store.getSettings())).cfg.app;
  await redis.hset(ACK, {
    yangi: { id: 'yangi', at: Date.now(), text: 'yangi', chats: [] },
    eski: { id: 'eski', at: Date.now() - 600_000, esc: Date.now(), text: 'eski', chats: [] },
  });
  const r = await bo.boAppAlarm(key);
  // ro'yxatda ikkalasi ham ko'rinadi, lekin faqat shoshilinchga o'tgani jiringlaydi
  assert.deepEqual(r.orders.map((o) => [o.id, o.ring]), [['eski', true], ['yangi', false]]);
  assert.equal(r.ring, true);
  await redis.hdel(ACK, 'yangi', 'eski');
});

test('sinov qo\'ng\'irog\'i ro\'yxatga tushadi va qabul qilinganda o\'chadi', async () => {
  const { key } = (await bo.boView(await store.getSettings())).cfg.app;
  await bo.boSetCfg({ chats: '-1001234567', app_on: false });
  assert.equal((await bo.boAppTest()).ok, false);
  await bo.boSetCfg({ chats: '-1001234567', app_on: true });
  assert.equal((await bo.boAppTest()).ok, true);
  const r = await bo.boAppAlarm(key);
  assert.equal(r.orders.length, 1);
  assert.match(r.orders[0].id, /^SINOV-/);
  const after = await bo.boAppAlarm(key, r.orders[0].id);
  assert.equal(after.acked, true);
  assert.deepEqual(after.orders, []);
});

test('yangi kalit eskisini bekor qiladi', async () => {
  const old = (await bo.boView(await store.getSettings())).cfg.app.key;
  await bo.boAppNewKey();
  const now = (await bo.boView(await store.getSettings())).cfg.app.key;
  assert.notEqual(now, old);
  assert.equal(await bo.boAppAlarm(old), null);
  assert.ok(await bo.boAppAlarm(now));
});

test('Telegram\'da qabul qilingani ham tarixga yoziladi', async () => {
  const { key } = (await bo.boView(await store.getSettings())).cfg.app;
  await redis.hset(ACK, { 'B-88': { id: 'B-88', at: Date.now() - 60_000, text: 'B-88', chats: [] } });
  await bo.ackBitoOrder({ id: 'cb1', data: 'boa:B-88', from: { first_name: 'Ali' } });
  const r = await bo.boAppAlarm(key);
  assert.equal(r.history[0].id, 'B-88');
  assert.equal(r.history[0].by, 'Ali (Telegram)');
});
