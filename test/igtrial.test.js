// node --test — "🧪 Probniy Reels": jadval, trial_params, navbat, rad etilganda video yo'qolmasligi.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MemRedis } from './_mem.js';

process.env.SELF_HOSTED = '1';
process.env.PUBLIC_HOST = 'bot.test';
process.env.MEDIA_DIR = mkdtempSync(join(tmpdir(), 'trial-'));
const store = await import('../lib/store.js');
const tr = await import('../lib/igtrial.js');
const { clock } = await import('../lib/util.js');
clock.sleep = async () => {};
mkdirSync(join(process.env.MEDIA_DIR, 'trial'));

const calls = [];
let fail = null; // /media javobidagi xato
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const body = init?.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : {};
  calls.push({ url: u.replace(/\?.*/, ''), body });
  if (/\/media$/.test(u) && fail) return { ok: false, status: 400, json: async () => ({ error: fail }) };
  if (/\/media$/.test(u)) return { ok: true, status: 200, json: async () => ({ id: 'C1' }) };
  if (/\/media_publish$/.test(u)) return { ok: true, status: 200, json: async () => ({ id: 'M1' }) };
  return { ok: true, status: 200, json: async () => ({ status_code: 'FINISHED', permalink: 'https://instagram.com/reel/x' }) };
};
const media = () => calls.filter((c) => /\/media$/.test(c.url));

async function setup(cfg = {}) {
  store.setRedis(new MemRedis());
  calls.length = 0;
  fail = null;
  await store.redis().hset(store.K.flag('ig:tok'), { a: { token: 'TA', user_id: '11', username: 'mix', refreshed_at: Date.now() } });
  await tr.trialSetCfg({ on: true, slots: ['a'], per_day: 1, from: '00:00', to: '23:59', ...cfg });
}
async function add(name) {
  const file = join(process.env.MEDIA_DIR, 'trial', name);
  writeFileSync(file, 'x');
  const d = await tr.trialAdd({ url: `https://bot.test/media/trial/${name}`, name, caption: '#a', size: 1 });
  assert.equal(d.ok, true, d.message);
  return file;
}

test('jadval: oraliq teng bo\'linadi, vaqtdan tashqarida va kunlik sondan keyin chiqmaydi', () => {
  const cfg = { from: '10:00', to: '22:00', per_day: 2 };
  const at = (t) => Date.parse(`2026-12-26T${t}:00+05:00`);
  assert.equal(tr.isDue(cfg, null, 0, at('09:59')), false);
  assert.equal(tr.isDue(cfg, null, 0, at('10:00')), true);
  assert.equal(tr.isDue(cfg, { last_at: at('10:00') }, 1, at('15:00')), false);
  assert.equal(tr.isDue(cfg, { last_at: at('10:00') }, 1, at('16:00')), true);
  assert.equal(tr.isDue(cfg, { last_at: at('10:00') }, 2, at('21:00')), false);
  assert.equal(tr.isDue(cfg, { retry_at: at('12:00') }, 0, at('11:00')), false);
  assert.equal(tr.isDue(cfg, null, 0, at('22:00')), false);
});

test('yuklangan video probniy bo\'lib chiqadi, keyin fayl o\'chadi; kuniga 1 ta', async () => {
  await setup({ grad: 'manual' });
  const file = await add('v1.mp4');
  await add('v2.mp4');
  await tr.trialTick();
  await tr.trialTick();
  assert.equal(media().length, 1);
  const b = media()[0].body;
  assert.equal(b.media_type, 'REELS');
  assert.equal(b.video_url, 'https://bot.test/media/trial/v1.mp4');
  assert.deepEqual(JSON.parse(b.trial_params), { graduation_strategy: 'MANUAL' });
  assert.equal('share_to_feed' in b, false);
  assert.equal(existsSync(file), false);
  const v = await tr.trialView();
  assert.deepEqual(v.jobs.map((j) => j.name), ['v2.mp4']);
  assert.equal(v.log[0].link, 'https://instagram.com/reel/x');
  assert.equal(v.accounts[0].today, 1);
  assert.equal(v.running, false);
});

test('o\'chiq bo\'lsa hech narsa chiqmaydi', async () => {
  await setup({ on: false });
  await add('off.mp4');
  await tr.trialTick();
  assert.equal(calls.length, 0);
});

test('akkauntga ruxsat yo\'q: video navbatda qoladi, urinish kutadi', async () => {
  await setup();
  const file = await add('v3.mp4');
  fail = { code: 100, message: 'Invalid parameter' };
  await tr.trialTick();
  await tr.trialTick();
  assert.equal(media().length, 1);
  const v = await tr.trialView();
  assert.equal(v.jobs[0].slots.a.st, 'wait');
  assert.equal(existsSync(file), true);
  assert.match(v.accounts[0].error, /probniy Reels'ni qabul qilmadi/);
  assert.ok(v.accounts[0].retry_at > Date.now());
});

test('video yaroqsiz: 3 urinishdan keyin xato, qo\'lda qayta qo\'yiladi', async () => {
  await setup();
  await add('v4.mp4');
  fail = { code: 100, error_subcode: 2207026, message: 'Unsupported video format' };
  for (let i = 0; i < 4; i++) await tr.trialTick(null, { force: true });
  assert.equal(media().length, 3);
  let v = await tr.trialView();
  assert.equal(v.jobs[0].slots.a.st, 'err');
  await tr.trialJob(v.jobs[0].id, 'retry');
  v = await tr.trialView();
  assert.equal(v.jobs[0].slots.a.st, 'wait');
});

test('begona manzil navbatga olinmaydi', async () => {
  await setup();
  assert.equal((await tr.trialAdd({ url: 'https://evil.test/media/trial/a.mp4' })).ok, false);
  assert.equal((await tr.trialAdd({ url: 'https://bot.test/media/vpost/a.mp4' })).ok, false);
});

test('nusxa: 2-akkaunt Reels\'i asosiyga probniy bo\'lib chiqadi; jadval o\'chiq bo\'lsa ham', async () => {
  const ig = await import('../lib/ig.js');
  await setup({ on: false, mirror: 'a', mirror_max: 1 });
  await store.redis().hset(store.K.flag('ig:tok'), { b: { token: 'TB', user_id: '22', username: 'mix2', refreshed_at: Date.now() } });
  const slot = { on: true, types: { new: true }, stories_posts: false, hours_from: '00:00', hours_to: '23:59', gap_min: 0 };
  await store.updateSettings({ ig: { a: { ...slot, on: false }, b: { ...slot, formats: { photo: false, reels: true, carousel: false } } } });
  const s = await store.getSettings();
  await ig.igAfterPost({ product_id: 'P1', sku: '1001', name: 'Hamyon', image_url: 'https://img.test/1.png', price: 90000, type: 'new', fresh: true, stock: 5, desc: 'Charm', tags: '#t' }, s);
  assert.equal((await ig.igTick(s, { deadline: Date.now() + 900000 })).reels, 1);
  await tr.trialTick();
  await tr.trialTick();
  assert.deepEqual(media().map((c) => c.body.access_token), ['TB', 'TA']);
  const [plain, trial] = media().map((c) => c.body);
  assert.equal(plain.share_to_feed, 'true'); // 2-akkaunt avvalgidek
  assert.equal('trial_params' in plain, false);
  assert.equal(trial.video_url, plain.video_url);
  assert.ok(trial.trial_params);
  assert.match(trial.caption, /Hamyon/);
  const v = await tr.trialView();
  assert.equal(v.jobs.length, 0);
  assert.equal(v.accounts[0].copies, 1);
  assert.equal(v.accounts[0].today, 0);
  // kunlik son to'ldi
  assert.equal(await tr.trialMirror('b', { product_id: 'P2', name: 'Y' }, 'https://bot.test/api/igvid?d=2', await store.getSettings()), null);
});

test('nusxa: o\'chirilgan, teskari yo\'nalish, 24 soatdan eski yoki tugagan mahsulot chiqmaydi', async () => {
  await setup({ on: false }); // o'zi yoqilmaguncha o'chiq
  const item = { product_id: 'P1', name: 'X', sku: '1', price: 1 };
  const go = async (from) => tr.trialMirror(from, item, 'https://bot.test/api/igvid?d=1', await store.getSettings());
  assert.equal(await go('b'), null);
  await tr.trialSetCfg({ slots: ['a'], from: '00:00', to: '23:59', mirror: 'a' });
  assert.equal(await go('a'), null);
  const id = await go('b');
  const key = store.K.flag('igtrial:jobs');
  await store.redis().hset(key, { [id]: { ...(await store.redis().hget(key, id)), at: Date.now() - 25 * 3600000 } });
  await go('b');
  await store.redis().hset(store.K.stockOut, { P1: 1 });
  await tr.trialTick();
  assert.equal(media().length, 0);
  assert.equal((await tr.trialView()).jobs.length, 0);
});
