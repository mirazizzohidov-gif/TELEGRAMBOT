// node --test — "📋 Istoriya navbati": sold-out products leave the story queue once a day.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MemRedis } from './_mem.js';

const store = await import('../lib/store.js');
const redis = new MemRedis();
store.setRedis(redis);
const { dropSoldOutStories } = await import('../lib/storyweb.js');

const DAY = 24 * 60 * 60 * 1000;
const now = Date.parse('2026-12-21T07:00:00Z'); // 12:00 Tashkent
const item = (id, extra = {}) => ({ type: 'new', sku: `S${id}`, product_id: id, name: id, stock: 5, ...extra });
const queue = async () => (await store.readStoryQueue()).map((e) => e.product_id);
const scanned = (at) => redis.set(store.K.stockScan, { rv: 2, last_full_at: at });

test('sold-out stories are removed once a day, after a full catalog pass of that day', async () => {
  await redis.hset(store.K.stock, { A: { stock: 0 }, B: { stock: 3 }, C: { stock: -1 }, D: { stock: 0 } });
  await store.enqueueStories([item('A'), item('B'), item('C', { bc: 'p1', force: true }), item('X')]);

  // no full pass yet, then only yesterday's: nothing is touched and the day is not used up
  assert.equal(await dropSoldOutStories(now), null);
  await scanned(now - DAY);
  assert.equal(await dropSoldOutStories(now), null);
  assert.deepEqual(await queue(), ['A', 'B', 'C', 'X']);

  // B is in stock, X has no record: both stay, in order
  await scanned(now - 60000);
  assert.deepEqual(await dropSoldOutStories(now), { checked: 4, removed: 2 });
  assert.deepEqual(await queue(), ['B', 'X']);

  // same day: not again; next day: again
  await store.enqueueStories([item('D')]);
  assert.equal(await dropSoldOutStories(now + 60000), null);
  assert.deepEqual(await queue(), ['B', 'X', 'D']);
  await scanned(now + DAY);
  assert.deepEqual(await dropSoldOutStories(now + DAY), { checked: 3, removed: 1 });
  assert.deepEqual(await queue(), ['B', 'X']);
});
