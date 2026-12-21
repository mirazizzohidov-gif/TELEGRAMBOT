// node --test — BITO tezlik chegarasi (bitta metodga sekundiga bitta so'rov, 10021) va 📦 Ombor narxlari.
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { MemRedis } from './_mem.js';

process.env.BITO_API_KEY = 'k';
process.env.BITO_API_URL = 'https://bito.test/v2';
process.env.BITO_MIN_GAP_MS = '1';
process.env.BITO_METHOD_GAP_MS = '40';
process.env.BITO_PRICE_ID = '6a33e90ff8989c9af7d34d01';
const store = await import('../lib/store.js');
const bito = await import('../lib/bito.js');
const costs = await import('../lib/costs.js');
const { bitoStatPoll } = await import('../lib/bitostat.js');

const LIMIT_MS = 30; // soxta BITO: bitta metodga shu vaqtda bitta so'rov
const N = 450;
const RETAIL = costs.RETAIL_PRICE_ID();
let last = {};
let limited = 0;
let calls = [];
let broken = null; // shu narx ro'yxati doim 10021 qaytaradi
const answer = (o) => ({ ok: true, status: 200, text: async () => JSON.stringify(o) });
globalThis.fetch = async (url, opts) => {
  const path = url.replace('https://bito.test/v2', '');
  const body = JSON.parse(opts.body || '{}');
  calls.push({ path, body });
  const page = (list) => ({ code: 0, data: { data: list.slice((body.page - 1) * body.limit, body.page * body.limit), total: list.length } });
  const ids = Array.from({ length: N }, (_, i) => `p${i}`);
  if (path === '/price/items/get-paging') {
    const now = performance.now();
    const fast = now - (last[path] ?? -1e9) < LIMIT_MS;
    last[path] = now;
    if (fast) limited++;
    if (fast || broken === body.price_id) return answer({ code: 10021, message: 'Too Many Requests' });
    return answer(page(ids.map((id) => ({ product: { _id: id }, amount: body.price_id === RETAIL ? 200 : 100 }))));
  }
  if (path === '/product/get-paging') return answer(page(ids.map((id) => ({ _id: id, name: id, sku: id, organizations: [{ amount: 2, is_available_for_sale: true }] }))));
  return answer({ code: 404, message: 'Route not found' });
};
beforeEach(() => {
  store.setRedis(new MemRedis());
  last = {};
  limited = 0;
  calls = [];
  broken = null;
});

test('parallel narx ro\'yxatlari: metod oralig\'i saqlanadi, 10021 chiqmaydi; bir ro\'yxat bir marta yuklanadi', async () => {
  const [a, b, c] = await Promise.all([costs.priceMap(RETAIL, { fresh: true }), costs.costMap({ fresh: true }), bito.findPrice('p7')]);
  assert.equal(Object.keys(a).length, N);
  assert.equal(Object.keys(b).length, N);
  assert.equal(c, 200);
  assert.equal(limited, 0);
  assert.equal(calls.length, 6); // 3 sahifa × 2 ro'yxat
});

test('Ombor: narx ro\'yxati olinmasa 0 so\'m saqlanmaydi, oldingi hisob qoladi', async () => {
  const good = await bitoStatPoll({ fresh: true });
  assert.equal(good.ok, true);
  assert.equal(good.retail, N * 2 * 200);
  assert.equal(good.cost, N * 2 * 100);
  broken = RETAIL;
  const bad = await bitoStatPoll({ fresh: true });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /sotuv narxlari.*10021/);
  assert.equal((await bitoStatPoll()).retail, good.retail);
});

test('costMap: xatoda chala ro\'yxat saqlanmaydi, oxirgi to\'liq ro\'yxat qaytadi; strict — xato', async () => {
  broken = costs.COST_PRICE_ID();
  assert.equal(Object.keys(await costs.costMap({ fresh: true })).length, N);
  await assert.rejects(costs.costMap({ fresh: true, strict: true }));
});

test('eski «0 so\'m» natijasi ko\'rsatilmaydi — qayta hisoblanadi', async () => {
  await store.redis().set(`${store.K.flag('bitostat')}:v1`, { ok: true, units: 5, retail: 0 });
  assert.equal((await bitoStatPoll()).retail, N * 2 * 200);
});

test('fonda (8 soniyadan keyin) tugagan xato kutib turgan sahifaga bir marta aytiladi', async () => {
  await bitoStatPoll({ fresh: true });
  broken = RETAIL;
  process.env.BITO_METHOD_GAP_MS = '450'; // qayta urinishlar 8 soniyadan uzoq davom etadi
  assert.equal((await bitoStatPoll({ fresh: true })).pending, true);
  let d;
  for (let i = 0; i < 40; i++) {
    d = await bitoStatPoll();
    if (!d.pending) break;
    await new Promise((r) => setTimeout(r, 300));
  }
  process.env.BITO_METHOD_GAP_MS = '40';
  assert.match(d.error, /sotuv narxlari/);
  assert.equal((await bitoStatPoll()).ok, true);
});
