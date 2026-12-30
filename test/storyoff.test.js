// node --test — "🚫 Istoriyaga chiqmasin": a switched-off product never becomes an automatic story.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemRedis } from './_mem.js';

const store = await import('../lib/store.js');
const { storyOffSet } = await import('../lib/storyoff.js');
const { storyQueueItems } = await import('../lib/storyweb.js');
const { igAfterPost } = await import('../lib/ig.js');

const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const item = (id, extra = {}) => ({ type: 'new', sku: id[0], product_id: id, name: id[0], price: 1000, stock: 5, image_url: 'https://x/1.jpg', ...extra });
const queue = async () => (await store.readStoryQueue()).map((e) => e.product_id);
globalThis.fetch = async () => ({ ok: false, status: 500, text: async () => '', json: async () => ({}) }); // BITO down

test('off: leaves the queue, cannot come back; on: allowed again', async () => {
  store.setRedis(new MemRedis());
  await store.enqueueStories([item(A), item(B)]);
  assert.equal((await storyOffSet({ pids: [A], on: true })).ok, true);
  assert.deepEqual(await queue(), [B]);
  assert.equal(await store.storyQueueLength(), 1);
  assert.deepEqual((await storyQueueItems()).items.map((x) => x.pid), [B]);
  await store.writeStoryQueue(await store.readStoryQueue());
  await store.enqueueStories([item(A)]);
  assert.deepEqual(Object.values(await store.getStoryOff()).map((x) => [x.pid, x.name]), [[A, 'a']]);

  await storyOffSet({ pids: [A], on: false });
  assert.deepEqual(await queue(), [B]);
  await store.enqueueStories([item(A)]);
  assert.deepEqual(await queue(), [B, A]);
});

test('a story asked for by hand after the switch-off waits in the queue; switching off again removes it', async () => {
  store.setRedis(new MemRedis());
  const at = Date.now();
  await store.redis().hset(store.K.storyOff, { [A]: { pid: A, at } });
  await store.enqueueStories([item(A, { manual: at + 1 })]);
  assert.deepEqual(await queue(), [A]);
  await store.redis().hset(store.K.storyOff, { [A]: { pid: A, at: at + 2 } });
  assert.deepEqual(await queue(), []);
});

test('Instagram: the post goes out, its story does not', async () => {
  store.setRedis(new MemRedis());
  const r = store.redis();
  await r.hset(store.K.flag('ig:tok'), { a: { token: 'T', user_id: '1' } });
  await r.hset(store.K.storyOff, { [A]: { pid: A, at: Date.now() } });
  const s = { ig: { a: { on: true, stories_posts: true } } };
  await igAfterPost(item(A), s, ['a']);
  await igAfterPost(item(B), s, ['a']);
  const jobs = (await r.lrange(store.K.flag('igq'), 0, -1)).map((j) => `${j.item.product_id[0]}:${j.kind}`);
  assert.ok(jobs.includes('a:post') && !jobs.includes('a:story') && jobs.includes('b:story'), jobs.join());
});

test('bad id is refused', async () => {
  assert.equal((await storyOffSet({ pids: ['x'], on: true })).ok, false);
});

test("belgilab o'chirish: several at once", async () => {
  store.setRedis(new MemRedis());
  const C = 'c'.repeat(24);
  await store.enqueueStories([item(A), item(B), item(C)]);
  const r = await storyOffSet({ pids: [A, C, C, 'bad'], on: true });
  assert.match(r.message, /^🗑 2 ta/);
  assert.deepEqual(await queue(), [B]);
});
