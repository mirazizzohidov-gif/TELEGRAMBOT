// node --test — 🔤 ABCD sotuvi, reja, o'sish, boy berilgan savdo, yangilar, yo'qotishlar (lib/tahlil.js).
import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { MemRedis } from './_mem.js';

process.env.BITO_API_KEY = 'k';
process.env.BITO_API_URL = 'https://bito.test/v2';
process.env.BITO_MIN_GAP_MS = '1';
process.env.BITO_METHOD_GAP_MS = '1';
const store = await import('../lib/store.js');
const costs = await import('../lib/costs.js');
const { salesRange, weekChunks } = await import('../lib/sales.js');
const { periodRange, prevRange } = await import('../lib/salesweb.js');
const T = await import('../lib/tahlil.js');

const DAY = 86400000;
const day = (k) => new Date(Date.now() - k * DAY).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const prod = (pid, qty, age = 200, extra = {}) => ({ pid, name: pid, sku: pid, cat: 'x', img: '', qty, price: 1000, cost: 500, created: Date.now() - age * DAY, ...extra });
const base = (products, sales) => {
  const days = {};
  for (const [pid, ago, sold, net] of sales) (days[day(ago)] ||= {})[pid] = [sold, net, net / 2];
  return { v: 1, at: Date.now(), till: day(0), days, names: {}, products };
};

test('davrlar: 5 kun bor; oldingi davr bir xil uzunlikda va yonma-yon', () => {
  const r = periodRange('5');
  assert.deepEqual([r.from, r.till, r.label], [day(4), day(0), '5 kun']);
  assert.deepEqual(prevRange('2026-12-01', '2026-12-23'), { from: '2026-11-08', till: '2026-11-30', len: 23 });
});

test("guruh davrdan OLDINGI 90 kun bo'yicha: D sotilsa ham davr ichida D bo'lib qoladi", () => {
  const b = base(
    [prod('a', 5), prod('b', 5), prod('c', 5), prod('d', 5), prod('new', 5, 10), prod('old', 5, 120)],
    [['a', 40, 80, 8000], ['b', 40, 15, 1500], ['c', 40, 5, 500], ['d', 2, 1, 100], ['new', 1, 2, 200], ['old', 99, 9, 90000]],
  );
  const g = T.groupsAt(b, day(6));
  assert.deepEqual(['a', 'b', 'c', 'd', 'new', 'old'].map((p) => g.get(p)), ['A', 'B', 'C', 'D', 'N', 'D']); // old: 90 kundan oldin sotilgan
});

test("o'sish: 1,5 barobar va kamida 3 dona; tushganlar alohida", () => {
  const b = base([prod('up', 5), prod('down', 0), prod('few', 5), prod('same', 5)], [
    ['up', 1, 10, 10000], ['up', 8, 4, 4000], ['down', 9, 9, 9000], ['few', 1, 2, 2000], ['same', 1, 5, 5000], ['same', 9, 5, 5000],
  ]);
  const m = T.movers(b, day(6), day(0));
  assert.deepEqual(m.up.map((x) => [x.name, x.was, x.sold]), [['up', 4, 10]]);
  assert.deepEqual(m.down.map((x) => [x.name, x.qty, x.diff]), [['down', 0, -9000]]);
});

test("boy berilgan savdo: tezlik × bo'sh kunlar; qoldig'i bor, kam sotilgan va eski tugaganlar kirmaydi", () => {
  const b = base([prod('x', 0), prod('has', 3), prod('rare', 0), prod('old', 0), prod('fresh', 0, 12)], [
    ['x', 10, 30, 30000], ['x', 20, 30, 30000], ['has', 10, 50, 50000], ['rare', 10, 2, 2000], ['old', 80, 60, 60000], ['fresh', 5, 14, 14000],
  ]);
  const l = T.lostSales(b, day(6), day(0));
  assert.deepEqual(l.list.map((x) => x.name), ['x', 'fresh']);
  // 60 dona / 60 kun = kuniga 1; davrda 7 kun bo'sh
  assert.equal(l.list[0].units, 7);
  assert.equal(l.list[0].lost, 7000);
  assert.equal(l.list[0].lost_profit, 3500);
  // fresh: 5 kun oldin tugagan, 14 kunlik eng kam oyna bilan kuniga 1
  assert.equal(l.list[1].units, 5);
  // tugagan kun ombor yozuvidan kechroq bo'lsa — o'sha olinadi
  b.products[0].out = day(3);
  assert.equal(T.lostSales(b, day(6), day(0)).list.find((x) => x.name === 'x').empty, 3);
});

test("reja: prognoz va kuniga kerakli savdo", () => {
  const now = Date.parse('2026-12-11T00:00:00+05:00'); // 10 kun to'liq o'tgan
  const b = { till: '2026-12-11', products: [], names: {}, days: { '2026-12-05': { a: [1, 1000, 0] }, '2026-11-30': { a: [1, 700, 0] } } };
  const g = T.goalView(b, { amount: 3100, month: '2026-11' }, now);
  assert.equal(g.net, 1000);
  assert.equal(Math.round(g.forecast), 3100);
  assert.equal(g.prev, 700);
  assert.equal(g.left, 20);
  assert.equal(g.need_day, 100); // 2100 / (20 + bugun)
  assert.equal(g.from_old, true);
});

// ---------- BITO bilan (soxta) ----------
const answer = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data }) });
let calls;
let lines;
let products;
let byItemBroken;
let failBefore; // shu kundan eski hafta so'ralsa BITO xato beradi
const iso = (k) => new Date(Date.parse(`${day(k)}T12:00:00+05:00`)).toISOString();
const line = (pid, k, amount, total, extra = {}) => ({ _id: 't', amount, total_price: total, total_cost: 0, sold_at: iso(k), state: 'done', product: { _id: pid, name: pid }, ...extra });
globalThis.fetch = async (url, opts) => {
  const path = url.replace('https://bito.test/v2', '');
  const b = JSON.parse(opts.body || '{}');
  calls.push({ path, b });
  const page = (l) => answer({ data: l.slice((b.page - 1) * b.limit, b.page * b.limit), total: l.length });
  if (path === '/reports/trade/by-product/pagin' && failBefore && b.date_from < failBefore) return { ok: false, status: 400, text: async () => JSON.stringify({ code: 1, message: 'xato' }) };
  if (path === '/reports/trade/by-product/pagin') return page(lines.filter((x) => Date.parse(x.sold_at) >= Date.parse(b.date_from) && Date.parse(x.sold_at) <= Date.parse(b.date_to)));
  if (path === '/product/get-paging') return page(products);
  if (path === '/price/items/get-paging') return page(products.map((p) => ({ product: { _id: p._id }, amount: b.price_id === costs.RETAIL_PRICE_ID() ? 200 : 100 })));
  if (path === '/reports/write-off/by-reason/get-paging') {
    return page([
      { total_amount: 4, total_cost: 0, product: { _id: 'p2', name: 'p2' }, reason: { name: 'uzum' } },
      { total_amount: 2, total_cost: 0, product: { _id: 'p1', name: 'p1' }, reason: { name: 'Ishxona' } },
      { total_amount: 1, total_cost: 70, product: { _id: 'zz', name: 'zz' }, reason: { name: 'atkaz' } },
    ]);
  }
  if (path === '/sales/by-item-pagin' && !byItemBroken) return page([{ product_id: 'p1', product_name: 'p1', items_sold: 5, items_refunded: 1, refund: 200 }, { product_id: 'p2', items_sold: 1, items_refunded: 0, refund: 0 }]);
  if (path === '/purchase/get-paging') {
    return page([
      { state: 'done', date: iso(1), total_amount: 3, total_cost: 300, supplier: { name: 'test' }, note: 'Uzumdan qaytdi' },
      { state: 'done', date: iso(1), total_amount: 9, total_cost: 900, supplier: { name: 'test' } },
      { state: 'canceled', date: iso(1), total_amount: 9, total_cost: 900, supplier: { name: 'Uzum' } },
    ]);
  }
  return { ok: false, status: 404, text: async () => JSON.stringify({ code: 404, message: 'Route not found' }) };
};
beforeEach(() => {
  store.setRedis(new MemRedis());
  T.resetTahlil();
  calls = [];
  byItemBroken = false;
  failBefore = '';
  products = [
    { _id: 'p1', name: 'p1', sku: '1', organizations: [{ amount: 5 }], created_at: iso(200) },
    { _id: 'p2', name: 'p2', sku: '2', organizations: [{ amount: 5 }], created_at: iso(200) },
    { _id: 'arx', name: 'arx', is_archived: true, organizations: [{ amount: 5 }], created_at: iso(200) },
  ];
  lines = [line('p1', 1, 3, 600), line('p1', 20, 5, 1000), line('gone', 1, 1, 150), line('p1', 1, 9, 9999, { state: 'canceled' })];
});

test("tahlilView: guruhlar, Uzum alohida, o'chirilgan mahsulot summasi yo'qolmaydi; ikkinchi davr sotuvni qayta so'ramaydi", async () => {
  const d = await T.tahlilView('7');
  assert.equal(d.ok, true);
  assert.deepEqual([d.groups.A.kinds, d.groups.A.sold, d.groups.A.net, d.groups.A.profit], [1, 3, 600, 300]);
  assert.deepEqual([d.groups.D.kinds, d.groups.D.sold_kinds, d.groups.D.uzum, d.groups.D.uzum_unsold], [1, 0, 4, 1]);
  assert.equal(d.groups.X.net, 150);
  const before = calls.filter((c) => c.path.includes('trade')).length;
  assert.equal((await T.tahlilView('30')).ok, true);
  assert.equal(calls.filter((c) => c.path.includes('trade')).length, before);
  const l = await T.tahlilList('7', { g: 'D', sold: false });
  assert.deepEqual([l.total, l.list[0].sku, l.list[0].uzum], [1, '2', 4]);
});

test("yo'qotish: Uzum kirmaydi, sababni o'chirib qo'ysa bo'ladi, qaytgani izohdan topiladi", async () => {
  await T.tahlilView('7');
  let d = await T.lossView('7');
  assert.deepEqual([d.loss.units, d.loss.cost], [3, 270]); // Ishxona 2 × 100 + atkaz 70
  assert.deepEqual([d.uzum_back.docs, d.uzum_back.units], [1, 3]);
  assert.deepEqual([d.refunds.units, d.refunds.sum], [1, 200]);
  await T.setLossReason('Ishxona', false);
  d = await T.lossView('7');
  assert.equal(d.loss.cost, 70);
  assert.equal((await T.setLossReason('uzum', true)).ok, false);
});

test("qaytarish hisoboti olinmasa: xato aytiladi, «0» deb ko'rsatilmaydi", async () => {
  byItemBroken = true;
  await T.tahlilView('7');
  const d = await T.lossView('7');
  assert.equal(d.refunds, null);
  assert.ok(d.ref_error);
  assert.equal(d.loss.units, 3);
});

test('reja saqlanadi, noto\'g\'ri summa rad etiladi, bo\'sh — o\'chiradi', async () => {
  assert.equal((await T.setGoal('300 000 000')).ok, true);
  assert.equal((await T.tahlilView('7')).goal.target, 300000000);
  assert.equal((await T.setGoal('5')).ok, false);
  await T.setGoal('');
  assert.equal((await T.tahlilView('7')).goal.target, 0);
});

test("sotuv hisoboti 60 sahifadan uzun bo'lsa ham to'liq o'qiladi", async () => {
  lines = Array.from({ length: 14000 }, () => line('p1', 1, 1, 10));
  const r = await salesRange(day(5), day(0));
  assert.equal(r.rows[0].sold, 14000);
});

const slot = (k, t) => Date.parse(`${day(k)}T${t}:00+05:00`);
test('yangilash vaqti: oxirgi o\'tgan vaqt, ertalabgacha — kechagi 22:00', () => {
  assert.equal(T.lastSlot(slot(0, '13:04')), slot(0, '13:00'));
  assert.equal(T.lastSlot(slot(0, '07:59')), slot(1, '22:00'));
});

test("belgilangan vaqtda tayyorlanadi: keyin ochilganda BITO'ga so'rov ketmaydi, qayta ishga tushganda ham", async () => {
  const done = await T.warmTahlil();
  assert.equal(done[0], 'asos');
  assert.equal(done.length, 15); // asos + 7 yo'qotish + 7 savdo
  assert.deepEqual(await T.warmTahlil(), []); // shu vaqt uchun bajarilgan
  T.resetTahlil(); // server qayta ishga tushdi: xotira bo'sh, Redis bor
  calls = [];
  for (const p of ['1', '3', '5', '7', '15', '30', 'month']) {
    assert.equal((await T.tahlilView(p)).ok, true);
    assert.equal((await T.lossView(p)).ok, true);
  }
  assert.equal(calls.length, 0);
});

test('ertalabki birinchi vaqtda eski kunlar ham qayta o\'qiladi, keyingisida faqat oxirgi kunlar', async () => {
  const oldest = () => Math.min(...calls.filter((c) => c.path.includes('trade')).map((c) => Date.parse(c.b.date_from)));
  await T.tahlilView('7');
  calls = [];
  await T.warmTahlil({ now: slot(-1, '08:01') });
  assert.ok(oldest() < Date.now() - 140 * DAY);
});

test("bir qismi olinmasa ham yo'qotishlar saqlanadi va sahifa qayta yuklamaydi", async () => {
  byItemBroken = true;
  await T.warmTahlil();
  calls = [];
  const d = await T.lossView('7');
  assert.ok(d.ref_error);
  assert.equal(d.loss.units, 3);
  assert.equal(calls.length, 0);
});

const trades = () => calls.filter((c) => c.path.includes('trade'));
test("5 oylik sotuv haftalab so'raladi; uzilsa, keyingi urinish tayyor haftalarni qayta o'qimaydi", async () => {
  failBefore = day(70);
  assert.ok((await T.tahlilView('7')).error);
  assert.ok(trades().every((c) => Date.parse(c.b.date_to) - Date.parse(c.b.date_from) <= 7 * DAY));
  const got = new Set(trades().filter((c) => c.b.date_from >= failBefore && c.b.date_from < day(0)).map((c) => c.b.date_from));
  assert.ok(got.size >= 9);
  T.resetTahlil(); // server qayta ishga tushdi
  failBefore = '';
  calls = [];
  const d = await T.tahlilView('30');
  assert.equal(d.ok, true);
  assert.equal(d.groups.A.sold + d.groups.B.sold + d.groups.C.sold + d.groups.D.sold + d.groups.N.sold + d.groups.X.sold, 9);
  assert.equal(trades().filter((c) => got.has(c.b.date_from)).length, 0);
});

test("haftalarga bo'lish: kun tushib qolmaydi va takrorlanmaydi", async () => {
  const w = weekChunks('2026-10-01', '2026-10-16');
  assert.deepEqual(w, [['2026-10-10', '2026-10-16'], ['2026-10-03', '2026-10-09'], ['2026-10-01', '2026-10-02']]);
  lines = Array.from({ length: 40 }, (_, k) => line('p1', k, 1, 10));
  const r = await salesRange(day(39), day(0));
  assert.deepEqual([r.rows[0].sold, r.days.length], [40, 40]);
});
