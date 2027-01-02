// node --test — 📋 Sanash: xodim logini, internetsiz yozuvlar, farq hisobi, BITO'ni to'g'rilash va qaytarish (lib/sanash/).
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { beforeEach, test } from 'node:test';
import { MemRedis } from './_mem.js';
import { fakeBito, pid } from './_bito-sanash.js';

Object.assign(process.env, { BITO_API_KEY: 'k', BITO_API_URL: 'https://bito.test/v2', BITO_MIN_GAP_MS: '1', BITO_METHOD_GAP_MS: '1', SANASH_REFRESH_MS: '0', PUBLIC_HOST: 'x.test', MEDIA_DIR: mkdtempSync(join(tmpdir(), 'sanash-')) });
const { setRedis } = await import('../lib/store.js');
const { clock } = await import('../lib/util.js');
const S = await import('../lib/sanash/store.js');
const C = await import('../lib/sanash/catalog.js');
const A = await import('../lib/sanash/apply.js');
const I = await import('../lib/sanash/index.js');
const { computeRows, reportRows } = await import('../lib/sanash/report.js');
const handler = (await import('../api/sanash.js')).default;
clock.sleep = async () => {};

let bito;
let user;
let n = 0;
const op = (x) => ({ id: `op${String(++n).padStart(12, '0')}`, v: 1, t: 'n', at: Date.now(), ...x });
const send = (sess, ...ops) => S.saveOps(user, { now: Date.now(), ops: ops.map((o) => ({ sess: sess.id, ...o })) });
const start = async (kind = 'toliq', shelves = 3) => {
  const { sess } = await S.sessStart({ name: 'T', kind, shelves });
  await C.build(sess.id);
  const s = await S.getSess(sess.id);
  assert.equal(s.state, 'open', s.error);
  return s;
};
const rows = async (s) => Object.fromEntries((await reportRows(await S.getSess(s.id))).rows.map((x) => [parseInt(x.pid, 16), x]));
const qty = (i) => bito.products.find((p) => p.id === pid(i)).qty;
const later = () => new Promise((r) => setTimeout(r, 5));

beforeEach(async () => {
  setRedis(new MemRedis());
  C.forget();
  bito = fakeBito([1, 2, 3, 4, 5].map((i) => ({ id: pid(i), sku: `10${i}`, name: `Mahsulot ${i}`, price: 1000 * i, cost: 500 * i, qty: [7, 5, 3, 4, 0][i - 1], bars: i === 1 ? [{ barcode: '4780001' }] : [] })));
  globalThis.fetch = bito.fetch;
  assert.equal((await S.userAdd({ name: 'Aziz', login: 'Aziz', pass: '4821' })).ok, true);
  const l = await S.login({ login: 'AZIZ', pass: '4821' });
  user = await S.userByToken(l.token);
  user.token = l.token;
});

test("login: noto'g'ri parol, o'chirilgan xodim, yangi parol eski kalitni bekor qiladi, ko'p urinish", async () => {
  assert.equal((await S.login({ login: 'aziz', pass: 'xxxx' })).ok, false);
  assert.equal((await S.userAdd({ name: 'B', login: 'aziz', pass: '1111' })).ok, false);
  await S.userSet({ id: user.id, on: false });
  assert.equal(await S.userByToken(user.token), null);
  await S.userSet({ id: user.id, on: true });
  assert.ok(await S.userByToken(user.token));
  await S.userSet({ id: user.id, pass: '9999' });
  assert.equal(await S.userByToken(user.token), null);
  for (let i = 0; i < 12; i++) await S.login({ login: 'aziz', pass: 'no' });
  assert.match((await S.login({ login: 'aziz', pass: '9999' })).message, /urinish/);
  assert.ok(!JSON.stringify(await I.dashView({}, true)).includes('salt'));
});

test("bir xil yozuv qayta yuborilsa ikki marta sanalmaydi; tuzatish oxirgisi; ikki javon qo'shiladi", async () => {
  const s = await start();
  const a = op({ pid: pid(1), qty: 3, shelf: 1 });
  await send(s, a);
  assert.equal((await send(s, a, a)).length, 2);
  await send(s, op({ pid: pid(1), qty: 4, shelf: 2 }));
  let r = await rows(s);
  assert.deepEqual([r[1].counted, r[1].exp, r[1].group], [7, 7, 'togri']);
  await send(s, { ...a, v: 2, qty: 1 });
  await send(s, a); // eski nusxa kechikib keldi
  r = await rows(s);
  assert.deepEqual([r[1].counted, r[1].diff, r[1].group], [5, -2, 'kam']);
  await send(s, { ...a, v: 3, del: 1 });
  assert.equal((await rows(s))[1].counted, 4);
  // boshqa xodim birovning yozuvini o'zgartira olmaydi
  await S.saveOps({ id: 'boshqa', name: 'X' }, { now: Date.now(), ops: [{ ...a, sess: s.id, v: 9, qty: 100 }] });
  assert.equal((await rows(s))[1].counted, 4);
  // buzuq yozuvlar telefonda tiqilib qolmasin
  assert.equal((await send(s, op({ pid: 'x', qty: 1 }), op({ pid: pid(1), qty: -5 }), { id: '!!' })).length, 3);
});

test('sanash paytida sotilsa: son sanalgan paytdagi qoldiq bilan solishtiriladi, internetsiz kechikib kelsa ham', async () => {
  const s = await start();
  const before = op({ pid: pid(1), qty: 7 }); // 7 ta sanaldi, telefonda internet yo'q
  await later();
  bito.sell(pid(1), 2);
  await C.refresh(s.id, { force: true });
  await later();
  await send(s, before);
  await send(s, op({ pid: pid(2), qty: 5 }));
  let r = await rows(s);
  assert.deepEqual([r[1].exp, r[1].diff, r[1].now], [7, 0, 5]);
  // sotilgandan keyin sanalsa — 5 bilan
  await send(s, { ...before, v: 2, del: 1 }, op({ pid: pid(1), qty: 5 }));
  r = await rows(s);
  assert.deepEqual([r[1].exp, r[1].diff], [5, 0]);
  // telefon soati 1 soat oldinda
  await S.saveOps(user, { now: Date.now() + 3600000, ops: [op({ sess: s.id, pid: pid(3), qty: 3, at: Date.now() + 3600000 })] });
  assert.ok((await S.opsOf(s.id)).every((o) => o.at <= Date.now()));
});

test("kam va ortiqni to'g'rilash, 0 qilish, bittasini qaytarish", async () => {
  const s = await start();
  await send(s, op({ pid: pid(1), qty: 5 }), op({ pid: pid(2), qty: 8 }));
  assert.equal((await A.applyStart(s.id, 'kam', [pid(1)])).ok, false, 'ochiq sanashda mumkin emas');
  await S.sessState(s.id, 'closed');
  await later();
  bito.sell(pid(1), 1); // yakunlangandan keyin sotildi: farq o'zgarmaydi
  await A.applyStart(s.id, 'kam', [pid(1), pid(2)], { wait: true });
  assert.equal(qty(1), 4);
  assert.equal(qty(2), 5, "«kam» ro'yxatida yo'q mahsulotga tegilmaydi");
  assert.equal(bito.reasons.at(-1).name, 'Sanash');
  await A.applyStart(s.id, 'kam', [pid(1)], { wait: true });
  assert.equal(qty(1), 4, 'ikkinchi bosish hech narsa qilmaydi');
  await A.applyStart(s.id, 'ortiq', [pid(2)], { wait: true });
  assert.equal(qty(2), 8);
  assert.equal(bito.purchases[0].orders[0].products[0].cost, 1000);
  let r = await rows(s);
  assert.deepEqual([r[1].group, r[2].group, r[3].group, r[4].group, r[5]], ['togri', 'togri', 'topilmadi', 'topilmadi', undefined]);

  await A.applyStart(s.id, 'topilmadi', [pid(3), pid(4)], { wait: true });
  assert.deepEqual([qty(3), qty(4)], [0, 0]);
  const v = await I.dashView({ g: 'fix' }, true);
  const doc = v.fixes.find((d) => d.group === 'topilmadi');
  assert.equal(doc.items.length, 2);
  const u = await A.undo(s.id, doc.key, [pid(3)]);
  assert.equal(u.ok, true, u.message);
  assert.deepEqual([qty(3), qty(4)], [3, 0]);
  r = await rows(s);
  assert.equal(r[3].group, 'topilmadi');
  assert.equal(r[3].fresh, false);
  assert.equal(r[4], undefined);
  // topilib qoldi: sanash qayta ochilib, 3 ta deb yozilsa — to'g'ri
  await S.sessState(s.id, 'open');
  await later();
  await send(s, op({ pid: pid(3), qty: 3 }), op({ pid: pid(4), qty: 4 }));
  r = await rows(s);
  assert.deepEqual([r[3].diff, r[4].diff, r[4].group], [0, 4, 'ortiq']);
});

test("BITO javobi yo'qolsa hujjat ikki marta yaratilmaydi", async () => {
  const s = await start();
  await send(s, op({ pid: pid(1), qty: 5 }));
  await S.sessState(s.id, 'closed');
  bito.lost = true;
  await A.applyStart(s.id, 'kam', [pid(1)], { wait: true });
  assert.equal(bito.writeOffs.length, 1);
  assert.equal(qty(1), 5);
  assert.equal((await rows(s))[1].group, 'togri');
  // umuman javob yo'q va BITO'da ham topilmadi: mahsulot band turadi, ikkinchi bosishda ham yuborilmaydi
  bito.lost = false;
  await S.sessState(s.id, 'open');
  await send(s, op({ pid: pid(2), qty: 1 }));
  await S.sessState(s.id, 'closed');
  bito.fail = (m, p) => (p === '/write-off/create' ? { status: 503, json: {} } : null);
  await A.applyStart(s.id, 'kam', [pid(2)], { wait: true });
  assert.equal(bito.calls.filter((c) => c[1] === '/write-off/create').length, 2, 'yaratish avtomatik takrorlanmaydi');
  bito.fail = null;
  await A.applyStart(s.id, 'kam', [pid(2)], { wait: true });
  assert.equal(qty(2), 5);
  const [d] = (await (await import('../lib/sanash/report.js')).docsOf(s.id)).filter((x) => x.state === 'unknown');
  await (await import('../lib/store.js')).redis().hset(S.skey(s.id, 'hujjat'), { [d.key]: { ...d, at: Date.now() - 200000 } });
  await A.applyStart(s.id, 'kam', [pid(2)], { wait: true });
  assert.equal(qty(2), 1);
});

test("bitta mahsulot xato bersa qolganlari to'g'rilanadi; tannarxsiz kirim qilinmaydi", async () => {
  bito.products[1].cost = 0;
  const s = await start();
  await send(s, op({ pid: pid(1), qty: 5 }), op({ pid: pid(3), qty: 1 }), op({ pid: pid(2), qty: 9 }), op({ pid: pid(4), qty: 6 }));
  await S.sessState(s.id, 'closed');
  bito.fail = (m, p, q) => (p === '/write-off/create' && q.products.some((x) => x.product_id === pid(3)) ? { status: 400, json: { code: 77, message: 'arxivda' } } : null);
  await A.applyStart(s.id, 'kam', [pid(1), pid(3)], { wait: true });
  assert.deepEqual([qty(1), qty(3)], [5, 3]);
  assert.match((await A.jobOf(s.id)).errors.join(), /Mahsulot 3 .*arxivda/);
  await A.applyStart(s.id, 'ortiq', [pid(2), pid(4)], { wait: true });
  assert.deepEqual([qty(2), qty(4)], [5, 6]);
  assert.match((await A.jobOf(s.id)).errors.join(), /tannarxi yo'q/);
});

test("sinovda topilmaganlar chiqmaydi va 0 qilib bo'lmaydi", async () => {
  const s = await start('sinov', 1);
  await send(s, op({ pid: pid(1), qty: 7 }));
  assert.deepEqual(Object.keys(await rows(s)), ['1']);
  await S.sessState(s.id, 'closed');
  assert.equal((await A.applyStart(s.id, 'topilmadi', [pid(2)], { wait: true })).ok, false);
  assert.equal(qty(2), 5);
});

test("telefon: katalog, yangi mahsulot va qoldiq o'zgarishi, javonlar; tannarx chiqmaydi", async () => {
  const s = await start();
  const cat = await I.staffCatalog(user);
  assert.equal(cat.rows.length, 5);
  assert.deepEqual(cat.rows[0], [pid(1), '101', 'Mahsulot 1', 1000, 7, '', ['4780001']]);
  await later();
  bito.sell(pid(2), 1);
  bito.products.push({ id: pid(9), sku: '109', name: 'Yangi', price: 900, cost: 400, qty: 2, created: Date.now(), at: Date.now() });
  await C.refresh(s.id, { force: true });
  const d = await I.sync(user, { now: Date.now(), cat: s.id, since: cat.at, ops: [op({ sess: s.id, t: 's', shelf: 2, done: true })] });
  assert.equal(d.acks.length, 1);
  assert.equal(d.delta.amt[pid(2)], 4);
  assert.deepEqual(d.delta.rows.map((x) => [x[2], x[4]]), [['Yangi', 2]]);
  assert.equal(d.shelves[2].done, true);
  assert.ok(!JSON.stringify([cat, d]).includes('"cost"'));
  assert.equal((await rows(s))[9].fresh, true);
});

test('umumiy hisob: hamma xodimlar birga, o\'chirilgan yozuv va qoldig\'i yo\'q mahsulot hisobga kirmaydi', async () => {
  const s = await start('sinov', 1);
  const ask = async (ops = []) => (await I.sync(user, { now: Date.now(), ops: ops.map((o) => ({ sess: s.id, ...o })) })).prog;
  assert.deepEqual(await ask(), { done: 0, left: 4 });
  const a = op({ pid: pid(1), qty: 7 });
  assert.deepEqual(await ask([a, op({ pid: pid(1), qty: 1 }), op({ pid: pid(2), qty: 5 })]), { done: 2, left: 2 });
  await S.userAdd({ name: 'B', login: 'bobur', pass: '4821' });
  const b = await S.userByToken((await S.login({ login: 'bobur', pass: '4821' })).token);
  assert.deepEqual((await I.sync(b, { now: Date.now(), ops: [{ sess: s.id, ...op({ pid: pid(3), qty: 3 }) }] })).prog, { done: 3, left: 1 });
  assert.deepEqual((await I.dashView({}, true)).prog, { done: 3, left: 1 });
  assert.deepEqual(await ask([{ ...a, v: 2, del: 1 }]), { done: 3, left: 1 });
});

test("ortiq: kam mahsulotda faqat o'shalarning narxi so'raladi; ish cho'zilsa ham ikkinchi bosish ikki marta qo'shmaydi", async (t) => {
  const s = await start();
  await send(s, op({ pid: pid(2), qty: 6 }));
  await S.sessState(s.id, 'closed');
  bito.calls.length = 0;
  t.mock.timers.enable({ apis: ['setInterval'] });
  let go;
  const wait = new Promise((r) => { go = r; });
  const real = globalThis.fetch;
  globalThis.fetch = async (u, i) => { if (String(u).includes('/price/items/')) await wait; return real(u, i); };
  const kv = (await import('../lib/store.js')).redis();
  const ext = [];
  const expire = kv.expire.bind(kv);
  kv.expire = (k, n) => { ext.push(String(k)); return expire(k, n); };
  const first = A.applyStart(s.id, 'ortiq', [pid(2)], { wait: true });
  for (let i = 0; i < 50 && !bito.calls.some((c) => c[1].includes('product-warehouse') && c[2].product_ids); i++) await later();
  ext.length = 0;
  t.mock.timers.tick(300000); // narxlar 5 daqiqa o'qildi
  assert.ok(ext.length >= 1 && ext.every((k) => k.includes('sanashfix')), 'qulf uzaytirilyapti');
  assert.equal((await A.applyStart(s.id, 'ortiq', [pid(2)], { wait: true })).ok, false);
  go();
  await first;
  const asked = bito.calls.filter((c) => c[1] === '/price/items/get-paging');
  assert.equal(asked.length, 3);
  assert.ok(asked.every((c) => c[2].product_id === pid(2)));
  const p = bito.purchases[0].orders[0].products[0];
  assert.deepEqual([bito.purchases.length, qty(2), p.amount, p.cost, p.prices.length], [1, 6, 1, 1000, 2]);
  assert.equal((await A.jobOf(s.id)).fixed, 1);
  await A.applyStart(s.id, 'ortiq', [pid(2)], { wait: true });
  assert.equal(qty(2), 6);
});

test("bir mahsulot ikki joyda: hamma joy va hamma xodim soni qo'shiladi, telefonga boshqalar sanagani keladi", async () => {
  const s = await start('sinov', 3);
  const ask = (u, oth, ops = []) => I.sync(u, { now: Date.now(), oth, ops: ops.map((o) => ({ sess: s.id, ...o })) });
  await ask(user, null, [op({ pid: pid(2), qty: 5, shelf: 1 }), op({ pid: pid(2), qty: 2, shelf: 2 })]);
  let r = await rows(s);
  assert.deepEqual([r[2].counted, r[2].exp, r[2].diff], [7, 5, 2]);
  await S.userAdd({ name: 'Bobur', login: 'bobur', pass: '4821' });
  const b = await S.userByToken((await S.login({ login: 'bobur', pass: '4821' })).token);
  const mine = op({ pid: pid(2), qty: 3, shelf: 3 });
  const d = await ask(b, null, [mine]);
  assert.deepEqual(d.others.ops.map((o) => [o.name, o.pid, o.qty, o.shelf]).sort((x, y) => x[3] - y[3]), [['Aziz', pid(2), 5, 1], ['Aziz', pid(2), 2, 2]]);
  assert.equal((await rows(s))[2].counted, 10);
  const a = await ask(user, { sid: s.id, at: 0 });
  assert.deepEqual(a.others.ops.map((o) => [o.name, o.qty]), [['Bobur', 3]]);
  assert.deepEqual((await ask(user, { sid: s.id, at: Date.now() + 1000 })).others.ops, []);
  await ask(b, null, [{ ...mine, v: 2, del: 1 }]);
  assert.equal((await ask(user, { sid: s.id, at: 0 })).others.ops[0].del, 1);
  // javonsiz: ikkinchi skaner ham qo'shiladi; orada sotilsa — belgi qo'yiladi, «hammasini belgilash» ga kirmaydi
  await ask(user, null, [op({ pid: pid(1), qty: 7 })]);
  await later();
  bito.sell(pid(1), 1);
  await C.refresh(s.id, { force: true });
  await later();
  await ask(user, null, [op({ pid: pid(1), qty: 2 })]);
  r = await rows(s);
  assert.deepEqual([r[1].counted, r[1].exp, r[1].moved], [9, 6, true]);
  assert.ok(!(await I.dashView({ g: 'ortiq' }, true)).pids.includes(pid(1)));
});

test('bekor qilish: BITO tegilmaydi, sonlar saqlanadi, qayta ochiladi; tayyorlanayotgani ham bekor bo\'ladi', async () => {
  const s = await start('sinov', 1);
  await send(s, op({ pid: pid(1), qty: 6 }));
  assert.equal((await I.dashAction('sanash_cancel', { sid: s.id }, true)).ok, true);
  assert.equal((await I.sync(user, { now: Date.now(), ops: [] })).sess.state, 'arxiv');
  assert.equal((await A.applyStart(s.id, 'kam', [pid(1)], { wait: true })).ok, false);
  assert.equal(qty(1), 7);
  assert.equal((await I.dashAction('sanash_open', { sid: s.id }, true)).ok, true);
  // sinovda «topilmadi» o'rniga hamma sanalganlar chiqadi
  const v = await I.dashView({ g: 'topilmadi' }, true);
  assert.deepEqual([v.g, v.sess.state, v.rows.map((x) => [x.pid, x.group])], ['hammasi', 'open', [[pid(1), 'kam']]]);
  await S.sessState(s.id, 'closed');
  assert.equal((await S.sessState(s.id, 'bekor')).ok, false);
  const { sess } = await S.sessStart({ name: 'B', kind: 'sinov', shelves: 1 });
  const b = C.build(sess.id);
  await S.sessState(sess.id, 'bekor');
  await b;
  assert.equal((await S.getSess(sess.id)).state, 'arxiv');
  assert.equal((await S.sessState(s.id, 'open')).ok, false); // eskisi qayta ochilmaydi
  assert.equal((await S.sessStart({ name: 'C', kind: 'sinov', shelves: 1 })).ok, true);
});

test('kamomat PDF: fonda tayyorlanadi; yozadigan narsa bo\'lmasa bo\'sh fayl emas, sababi chiqadi', async () => {
  const ready = async (sid) => {
    const d = await I.dashAction('sanash_file', { sid, f: 'kamomat' }, true);
    for (let i = 0; i < 200; i++) {
      const r = await I.dashAction('sanash_ready', { t: d.t }, true);
      if (!r.ok || r.ready) return { r, d };
      await new Promise((ok) => setTimeout(ok, 20));
    }
    throw new Error('tayyor bo\'lmadi');
  };
  const s = await start('sinov', 1);
  const none = await ready(s.id);
  assert.match(none.r.message, /kamomat yo'q.*sinov/);
  assert.equal((await I.file(none.d.t)).none, none.r.message);
  await send(s, op({ pid: pid(1), qty: 6 }));
  const ok = await ready(s.id);
  assert.equal(ok.r.ready, true);
  assert.equal((await I.file(ok.d.t)).buf.subarray(0, 4).toString('latin1'), '%PDF');
  await S.sessState(s.id, 'closed');
  await A.applyStart(s.id, 'kam', [pid(1)], { wait: true });
  assert.match((await ready(s.id)).r.message, /1 ta kamomat BITO'da tuzatib bo'lingan/);
  assert.equal((await I.dashAction('sanash_ready', { t: 'yoq' }, true)).stop, true);
});

test('api: kalitsiz 401, sahifa va fayllar, Excel/PDF havolasi', async () => {
  const s = await start();
  await send(s, op({ pid: pid(1), qty: 5 }), op({ t: 'f', code: '555<b>', note: 'Qizil & mashina', qty: 2, shelf: 1 }));
  const call = async (method, query, body, headers = {}) => {
    const h = {};
    let out;
    const res = { setHeader: (k, v) => (h[k.toLowerCase()] = v), status: (c) => ((res.code = c), res), json: (x) => (out = x), send: (x) => (out = x), end: () => {} };
    await handler({ method, query, body, headers }, res);
    return { code: res.code, h, out };
  };
  assert.equal((await call('POST', { a: 'sync' }, {})).code, 401);
  assert.equal((await call('POST', { a: 'sync' }, { now: Date.now() }, { 'x-sanash': user.token })).out.sess.name, 'T');
  assert.match((await call('GET', {})).out, /Mix Sanash/);
  for (const f of ['app.js', 'sw.js', 'dash.js', 'zxing.js', 'zxing.wasm']) assert.equal((await call('GET', { f })).code, 200, f);
  assert.doesNotMatch((await call('GET', { f: 'sw.js' })).out, /__VER__/);
  assert.equal((await call('GET', { f: '../../.env' })).code, 404);
  assert.equal((await call('GET', { dl: 'a'.repeat(40) })).code, 404);
  for (const f of ['xlsx', 'pdf', 'kamomat']) {
    const { url } = await I.dashAction('sanash_file', { sid: s.id, f }, true);
    const r = await call('GET', { dl: new URL(url, 'https://x').searchParams.get('dl') });
    assert.equal(r.code, 200);
    assert.equal(r.out.subarray(0, 4).toString('latin1'), f !== 'xlsx' ? '%PDF' : 'PK\x03\x04');
    if (f === 'xlsx') {
      const len = r.out.readUInt32LE(18);
      const name = r.out.readUInt16LE(26);
      assert.match(inflateRawSync(r.out.subarray(30 + name, 30 + name + len)).toString(), /spreadsheetml/);
    }
  }
  // begona ro'yxatida teglar yo'q
  assert.equal((await I.dashView({ g: 'begona' }, true)).foreign[0].code, '555 b');
  // admin bo'lmagan BITO'ni o'zgartira olmaydi
  for (const a of ['sanash_fix', 'sanash_undo', 'sanash_user_add', 'sanash_user_set']) assert.equal((await I.dashAction(a, { sid: s.id }, false)).ok, false);
});

test("hujjatdan keyin sanalgan son hujjatni ikki marta hisoblamaydi", () => {
  const m = { rows: [], byPid: new Map([['a', ['a', '1', 'A', 10, 7, '', [], 0, '', '']]]), jr: { a: [[100, 0, 100]] }, extra: {} };
  const docs = [{ state: 'done', done_at: 100, items: [['a', -7]] }];
  const at = (t, q) => computeRows({ kind: 'toliq', started_at: 1 }, m, [{ pid: 'a', qty: q, at: t, uid: 'u' }], docs)[0].diff;
  assert.equal(at(50, 5), 5); // 7 edi, 5 topildi (−2), lekin 0 qilingan → +5
  assert.equal(at(150, 5), 5); // 0 qilingandan keyin 5 ta topildi
});
