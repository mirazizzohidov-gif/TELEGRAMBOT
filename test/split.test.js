// node --test — "🎲 Har akkauntga boshqa": each Telegram profile, Instagram account and YouTube gets its own product.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import sharp from 'sharp';
import { MemRedis } from './_mem.js';

process.env.VERCEL_PROJECT_PRODUCTION_URL = 'bot.test';
process.env.SECRET = 's3';
process.env.BOT_TOKEN = '1:x';
process.env.BITO_API_KEY = 'k';
process.env.BITO_PRICE_ID = 'PR';
const store = await import('../lib/store.js');
const { processStoryQueue, postStoriesNow } = await import('../lib/poster.js');
const { igTick, igAfterPost } = await import('../lib/ig.js');
const { ytTick } = await import('../lib/youtube.js');
const { markUse } = await import('../lib/split.js');
const { clock } = await import('../lib/util.js');
clock.sleep = async () => {};

const png = await sharp({ create: { width: 20, height: 20, channels: 3, background: '#f00' } }).png().toBuffer();
const item = (n, extra = {}) => ({ type: 'new', sku: `S${n}`, product_id: `P${n}`, name: `N${n}`, image_url: `https://img.test/${n}.png`, price: 1000, stock: 9, ...extra });
const S = { new_story: true, discount_story: true, ai_story: false, wm_story: false, phone: '1', channels: [] };
const later = () => Date.now() + 600000;

let stories; // [profile, sku]
let ig; // [token, media_type, image]
let yt; // uploaded titles
let failFor = null;
globalThis.fetch = async (url, init) => {
  const u = String(url);
  const ok = (j, headers = {}) => ({ ok: true, status: 200, json: async () => j, headers: new Headers(headers), arrayBuffer: async () => png });
  if (/postStory/.test(u)) {
    const bc = init.body.get('business_connection_id');
    if (bc === failFor) return { ok: false, status: 400, json: async () => ({ ok: false, error_code: 400, description: 'Bad Request: IMAGE_PROCESS_FAILED' }) };
    stories.push([bc, init.body.get('caption').match(/N(\d+)/)[1]]);
    return ok({ ok: true, result: { id: 1 } });
  }
  if (/graph\.instagram.*\/media$/.test(u)) {
    const b = Object.fromEntries(new URLSearchParams(String(init.body)));
    const d = JSON.parse(Buffer.from(new URL(b.image_url).searchParams.get('d'), 'base64url'));
    ig.push([b.access_token, d.k, d.u]);
    return ok({ id: 'C1' });
  }
  const bito = (data) => ({ ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data }) });
  if (/product\/get-by-id/.test(u)) return bito({ _id: 'P7', sku: 'S7', name: 'N7', image: 'x.jpg', organizations: [{ amount: 4 }] });
  if (/price\/items/.test(u)) return bito({ data: [{ amount: 5000, product: { _id: 'P7' } }], total: 1 });
  if (/discount/.test(u)) return bito([]);
  if (/upload\/youtube/.test(u)) {
    yt.push(JSON.parse(init.body).snippet.title);
    return ok({}, { location: 'https://up.test/1' });
  }
  return ok({ ok: true, result: {}, id: 'M1', status_code: 'FINISHED' });
};

async function reset(profiles = ['A', 'B']) {
  stories = [];
  ig = [];
  yt = [];
  failFor = null;
  store.setRedis(new MemRedis());
  for (const id of profiles) await store.redis().hset(store.K.biz, { [id]: { id, is_enabled: true, username: id, rights: { can_manage_stories: true } } });
}

test('telegram: one slot = a different product per profile; every product reaches every profile once', async () => {
  await reset();
  await store.enqueueStories([1, 2, 3, 4].map((n) => item(n)));
  const all = [];
  for (let slot = 0; slot < 8 && (await store.storyQueueLength()); slot++) {
    stories = [];
    await processStoryQueue(S, later(), { maxItems: 1 });
    if (slot === 0) assert.deepEqual(stories.map((x) => x[0]).sort(), ['A', 'B']);
    assert.equal(new Set(stories.map((x) => x[1])).size, stories.length); // never the same one
    all.push(...stories);
  }
  assert.equal(all.length, 8);
  assert.equal(new Set(all.map(String)).size, 8);
  assert.equal(await store.storyQueueLength(), 0);
});

test('telegram: daily limit, a failing profile, a single product, off switch', async () => {
  await reset();
  await store.enqueueStories([item(1), item(2), item(3)]);
  await processStoryQueue({ ...S, story_limit: 1 }, later());
  assert.equal(stories.length, 2); // no cap per run, but 1 a day per profile
  await processStoryQueue({ ...S, story_limit: 1 }, later());
  assert.equal(stories.length, 2);

  await reset();
  failFor = 'A';
  await store.enqueueStories([item(1), item(2)]);
  const r = await processStoryQueue(S, later(), { maxItems: 1 });
  assert.deepEqual(stories.map((x) => x[0]), ['B']);
  assert.ok(r.failed >= 1);

  await reset();
  await store.enqueueStories([item(1)]);
  await processStoryQueue(S, later(), { maxItems: 1 });
  assert.equal(stories.length, 1);
  assert.equal(await store.storyQueueLength(), 1);
  // switched off meanwhile: only the profile that did not have it
  await processStoryQueue({ ...S, story_split: false }, later(), { maxItems: 1 });
  assert.deepEqual(stories.map((x) => x[0]).sort(), ['A', 'B']);
  assert.equal(await store.storyQueueLength(), 0);

  await reset();
  await postStoriesNow([item(1), item(2)], S, { deal: true });
  assert.deepEqual(stories, [['A', '1'], ['B', '2']]);
});

test('instagram: both accounts hold the same products, but publish different ones, not those of Telegram', async () => {
  for (let run = 0; run < 15; run++) {
    await reset();
    const acc = { on: true, types: { new: true, other: true }, stories_posts: true, hours_from: '00:00', hours_to: '23:59', gap_min: 30, story_gap_min: 30 };
    const s = { ...S, ig: { a: acc, b: acc } };
    await store.redis().hset(store.K.flag('ig:tok'), { a: { token: 'TA', user_id: '1', refreshed_at: Date.now() }, b: { token: 'TB', user_id: '2', refreshed_at: Date.now() } });
    for (const n of [1, 2, 3, 4, 5]) await igAfterPost(item(n, { desc: 'd' }), s);
    await markUse('tg:A', item(1));
    await igTick(s, { deadline: later() });
    assert.equal(ig.length, 4, JSON.stringify(ig)); // a post and a story on each
    for (const kind of ['post', 'story']) {
      const [a, b] = ['TA', 'TB'].map((t) => ig.find((x) => x[0] === t && x[1] === kind)[2]);
      assert.notEqual(a, b);
      assert.ok(![a, b].includes('https://img.test/1.png'));
    }
  }
});

test('youtube: a queued video whose product is not on another account today', async () => {
  await reset();
  const s = { ...S, yt: { on: true, hours_from: '00:00', hours_to: '23:59', v2: true } };
  await store.redis().set(store.K.flag('yt:tok'), { refresh_token: 'r' });
  await store.redis().set(store.K.flag('yt:acc'), 'tok');
  await store.redis().set(store.K.flag('yt:keys'), { id: 'x', secret: 'y' });
  await store.redis().rpush(store.K.flag('ytq'), ...[1, 2, 3].map((n) => ({ id: `${n}`, url: 'https://bot.test/v', item: item(n), at: 1, tries: 0 })));
  await markUse('ig:a', item(1));
  await markUse('ig:b', item(3));
  const r = await ytTick(s, { deadline: later() });
  assert.equal(r.uploaded, 1, r.error || r.reason);
  assert.match(yt[0], /^N2 /);
  assert.deepEqual((await store.redis().lrange(store.K.flag('ytq'), 0, -1)).map((j) => j.id), ['1', '3']);

  // only products Instagram just published are left: another random one from the stock goes out instead
  yt = [];
  await store.redis().del(store.K.flag('yt:st'));
  await store.redis().hset(store.K.stock, { P1: { stock: 3, img: 'x' }, P7: { stock: 4, img: 'x' }, P8: { stock: 0, img: 'x' } });
  await ytTick(s, { deadline: later() });
  assert.match(yt[0], /^N7 /);
  assert.deepEqual((await store.redis().lrange(store.K.flag('ytq'), 0, -1)).map((j) => j.id), ['3']);
});
