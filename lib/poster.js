import { rememberForDesc, withDescriptions } from './ai.js';
import { buildPostCaption } from './caption.js';
import { CH2_MAX_TRIES, ch2AlreadySent, ch2Item, ch2MarkSent, ch2Settings, channel2Target, enqueueCh2, popCh2Queue } from './channel2.js';
import { addTags, withTags } from './hashtags.js';
import { recordStoryResult } from './health.js';
import { orderKb } from './orders.js';
import { recordPost } from './postreg.js';
import { socLog } from './socsales.js';
import { markUse, noteUse, productKey, recentUses, splitOn, splitOrder } from './split.js';
import { markStoryBytes, sendPhotoMarked } from './watermark.js';
import { notifyAdmins } from './report.js';
import * as db from './store.js';
import { downloadImage, postStory, toStoryJpeg } from './story.js';
import { tg } from './telegram.js';
import { clock, errText, shuffle } from './util.js';

// Every product is its own post (photo + caption + "🛒 Buyurtma berish"), never an album; 3 s between
// posts keeps a channel under Telegram's ~20 messages a minute (a 429 waits retry_after in tg()).
const ITEM_DELAY_MS = 3000;
const protect = () => process.env.PROTECT_CONTENT !== 'false';

// "⏳ Istoriya muddati" (admin "📋 Istoriya navbati"): how long a story stays — 24 or 48 hours.
export const storyPeriod = (s) => (Number(s?.story_period) === 172800 ? 172800 : 86400);

export const orderKeyboard = (url) => ({ inline_keyboard: [[{ text: '🛒 Buyurtma berish', url }]] });

// Sends one photo post (with the order button) to every channel. Returns { ok, rateLimited, errors }.
// opts.record: remember the post for "❌ SOTILDI" / "💲 Narx yangilash" (not for tests); opts.base: the
// item before the 2nd channel's markup (opts.ch2).
async function sendSingle(item, settings, channels, deadline, opts = {}) {
  const errors = [];
  let ok = false;
  let rateLimited = false;
  for (const ch of channels) {
    try {
      const msg = await sendPhotoMarked(
        {
          chat_id: ch.id,
          photo: item.image_url,
          caption: withTags(buildPostCaption(item, settings.phone, { lowAt: db.limit(settings, 'low_stock_threshold'), desc: settings.ai_channel !== false }), item.tags),
          parse_mode: 'HTML',
          reply_markup: orderKb(settings, item),
          protect_content: protect(),
        },
        settings,
        { deadline },
      );
      await rememberForDesc(settings, item, msg, ch.id, { show: settings.ai_channel !== false }).catch(() => {});
      if (opts.record && msg?.message_id) {
        await recordPost(item.product_id, { chat: ch.id, mid: msg.message_id, kind: 'post', ch2: Boolean(opts.ch2), item: opts.base || item }, settings);
        await socLog('tg', opts.base || item).catch(() => {});
      }
      ok = true;
    } catch (e) {
      rateLimited ||= e.code === 429;
      errors.push(`${ch.id}: ${item.sku}: ${errText(e)}`);
    }
  }
  return { ok, rateLimited, errors };
}

// "📢 2-kanal": the same posts with the marked-up price (channel2.js). Items already there (item.ch2_done,
// or the same automatic post within 12 h) are skipped; failures are collected in c2 for the retry queue.
// Never throws — the main channels and the stories do not depend on it.
async function sendToChannel2(items, settings, t, deadline, c2, opts) {
  const todo = [];
  for (const i of items) {
    if (i.ch2_done) continue;
    // random posts repeat on purpose (the 1st channel posts them again too): no 12 h dedupe for them
    if (!opts.manual && !opts.test && !i.random && (await ch2AlreadySent(t, i))) {
      i.ch2_done = true;
      c2.skipped++;
      continue;
    }
    todo.push(i);
  }
  if (!todo.length) return;
  const chan = [{ id: t.id }];
  settings = ch2Settings(settings); // its own phone and order button (or the main channel's)
  const done = async (i) => {
    i.ch2_done = true;
    c2.posted++;
    c2.ok.add(i);
    if (!opts.test) {
      if (!i.random) await ch2MarkSent(t, i);
      if (db.hasRedis()) await db.incrStat('ch2_posted').catch(() => {});
    }
  };
  const fail = (i, err) => {
    c2.failed.push(i);
    c2.errors.push(err);
  };
  try {
    for (const i of todo) {
      if (Date.now() + 5000 > deadline) {
        fail(i, 'vaqt yetmadi');
        continue;
      }
      const r = await sendSingle(ch2Item(i, t.markup), settings, chan, deadline, { record: !opts.test, ch2: true, base: i });
      if (r.ok) await done(i);
      else fail(i, stripChat(r.errors[0] || 'xato'));
    }
  } catch (e) {
    for (const i of todo.filter((x) => !x.ch2_done)) fail(i, errText(e));
  }
}

// "-100123: 1001: Bad Request: ..." -> "Bad Request: ..." (the 2nd channel report names the channel itself)
const stripChat = (e) => String(e).replace(/^-?\w+: (?:\d[\d-]*: )?/, '');

// Sends items to channels one by one (3 s apart), each as its own photo post with the order button.
// After each post the same goes to the "📢 2-kanal" (when switched on) with the marked-up price;
// its errors only go to result.ch2 (and its retry queue).
// opts: ch2 (target; undefined = from the settings, null = none), manual (admin asked: no 12 h dedupe,
// no admin notice — the caller reports), test (to the admin's chat: nothing recorded or queued).
// Returns { posted: Set<item>, leftover: item[] (to requeue), errors, ch2: { target, posted, skipped, queued, dropped, errors } }.
export async function postToChannels(items, settings, channels, deadline, opts = {}) {
  if (settings.ai_channel !== false) await withDescriptions(items, settings, { deadline }); // "📝" AI description (same objects, filled in)
  await addTags(items, settings); // "#️⃣ Heshteglar" (item.tags)
  const posted = new Set();
  const errors = [];
  const leftover = [];
  const skipped = new Set();
  const ch2 = opts.ch2 === undefined ? channel2Target(settings) : opts.ch2;
  const c2 = { target: ch2, posted: 0, skipped: 0, queued: 0, dropped: 0, errors: [], failed: [], ok: new Set() };

  for (let n = 0; n < items.length; n++) {
    const item = items[n];
    if (Date.now() + 15000 > deadline) {
      leftover.push(...items.slice(n));
      break;
    }
    // Bitta SKU kanalga 1 kunda 1 marta: "🆕 Yangi" yoki "🔄 Yana sotuvda" — qaysi biri birinchi bo'lsa
    const daySku = String(item.sku || '').trim();
    const daily = Boolean(!opts.test && !opts.manual && daySku && (item.type === 'new' || item.type === 'restock') && channels.length);
    const dayKey = `chday:${daySku}:${db.today()}`;
    if (daily && !(await db.once(dayKey, 60 * 60 * 26))) {
      skipped.add(item);
      continue;
    }
    if (channels.length) {
      const r = await sendSingle(item, settings, channels, deadline, { record: !opts.test });
      if (daily && !r.ok) await db.clearFlag(dayKey).catch(() => {}); // yuborilmadi: keyinroq qayta urinsin
      errors.push(...r.errors);
      if (r.ok) posted.add(item);
      else if (r.rateLimited) leftover.push(item);
    }
    // An item going back to the main queue (429) gets its 2nd-channel post with that retry.
    if (ch2 && !leftover.includes(item)) await sendToChannel2([item], settings, ch2, deadline, c2, opts);
    if (n < items.length - 1) {
      await clock.sleep(ITEM_DELAY_MS);
    }
  }
  if (!channels.length) for (const i of c2.ok) posted.add(i); // the 2nd channel is the only one
  if (ch2 && c2.failed.length && !opts.test) {
    const again = c2.failed.filter((i) => !leftover.includes(i) && (i.ch2_tries || 0) + 1 < CH2_MAX_TRIES);
    c2.dropped = c2.failed.length - again.length - c2.failed.filter((i) => leftover.includes(i)).length;
    await enqueueCh2(again).catch(() => {});
    c2.queued = again.length;
    if (db.hasRedis()) await db.incrStat('ch2_failed').catch(() => {});
    if (!opts.manual && opts.notify !== false) await notifyCh2Error(ch2, c2);
  }
  const { failed, ok, ...ch2Result } = c2;
  return { posted, leftover, errors, skipped, ch2: ch2Result };
}

// Automatic posts: admins hear about a 2nd-channel error (the same one at most once an hour).
async function notifyCh2Error(t, c2) {
  const why = String(c2.errors[0] || 'xato').slice(0, 200);
  if (!(await db.once(`ch2err:${t.id}:${why.slice(0, 100)}`, 60 * 60).catch(() => true))) return;
  const skus = c2.failed.map((i) => i.sku).join(', ');
  await notifyAdmins({
    text: `📢 2-kanal (${esc(t.title)}) ❌ ${esc(why)}
SKU: ${esc(skus)}${c2.queued ? `
⏳ ${c2.queued} tasi keyingi tekshiruvda qayta yuboriladi.` : ''}
1-kanal va istoriyalar bunga bog'liq emas.`,
    parse_mode: 'HTML',
  }).catch(() => {});
}

// The 2nd channel's retry queue (posts that failed only there): every tick, a few at a time.
export async function processChannel2Queue(s, deadline, max = 5) {
  const t = channel2Target(s);
  const result = { posted: 0, waiting: 0, dropped: 0, errors: [] };
  const items = await popCh2Queue(max);
  if (!items.length) return result;
  if (!t) {
    result.dropped = items.length; // switched off or disconnected meanwhile
    return result;
  }
  const r = await postToChannels(items, { ...s, ai_channel: false }, [], deadline, { ch2: t, retry: true });
  result.posted = r.ch2.posted;
  result.dropped = r.ch2.dropped;
  result.errors = r.ch2.errors;
  result.waiting = r.ch2.queued;
  return result;
}

const postedStat = (item) => (item.type === 'new' ? 'posted' : `${item.type}_posted`);
// item.force: queued by the admin / random job — not tied to the auto-post toggles.
const channelAllowed = (s, item) => item.force || (item.type === 'new' ? s.new_channel : s.discount_channel);

// item.force: story the admin asked for (manual / random) — not tied to the auto-story toggles.
const storyAllowed = (s, item) => item.force || (item.type === 'discount' ? s.discount_story : s.new_story);

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// Telegram's own error text (e.g. "Bad Request: BUSINESS_CONNECTION_INVALID").
const tgDescription = (e) => e?.data?.description || e?.message || String(e);

export function storyErrorHint(e) {
  const t = tgDescription(e);
  if (/STORIES_TOO_MUCH|too many stories/i.test(t)) return "Telegram akkauntidagi story limiti tugagan — keyinroq davom etadi.";
  if (/PREMIUM/i.test(t)) return "Story uchun biznes akkauntda Telegram Premium kerak bo'lishi mumkin.";
  if (/BUSINESS_CONNECTION|connection.*(not found|invalid)/i.test(t))
    return "Biznes ulanish topilmadi yoki o'chirilgan — botni Telegram Business → Chatbots'ga qayta ulang.";
  if (/right|not enough|forbidden|not allowed|BOT_BUSINESS|can_manage_stories/i.test(t))
    return "Botda story ruxsati yo'q — Telegram Business → Chatbots → bot ruxsatlarida story'larni boshqarishni yoqing.";
  return '';
}

// Errors that will hit every following story too (rights, connection, account limit): stop and keep the rest.
const isBlockingStoryError = (e) =>
  e?.code === 429 || /STORIES_TOO_MUCH|too many|PREMIUM|BUSINESS|right|not enough|forbidden|not allowed/i.test(tgDescription(e));

export const storyErrorText = (item, e, profile) => {
  const hint = storyErrorHint(e);
  return (
    `❗ Story yuborilmadi${profile ? ` — ${esc(profile.label)}` : ''} (SKU ${esc(item.sku)})\n` +
    `Telegram: <code>${esc(tgDescription(e))}</code>${hint ? `\n💡 ${hint}` : ''}`
  );
};

// Tells admins about a story error from an automatic job; the same error for the same profile at most
// once per hour (the job runs every 15 minutes).
async function notifyStoryError(item, e, profile) {
  if (await db.once(`storyerr:${profile.id}:${tgDescription(e).slice(0, 120)}`, 60 * 60)) {
    await notifyAdmins({ text: storyErrorText(item, e, profile), parse_mode: 'HTML' });
  }
}

const NO_PROFILE = "Istoriya uchun profil yo'q — botni Telegram Business'ga ulang yoki \"📸 Istoriya profillari\"da profilni belgilang.";

const RETRY_PAUSE_MS = 2000;
const STORY_TIME_MS = 15000; // a story is not started with less time left before the deadline

// The one place every story goes through (new product, discount, random, SKU, "🔄 Qayta keldi", test,
// /api/story): the item is posted to EVERY selected profile (enabled, story rights, not unticked), each
// in its own try/catch with one retry, each result logged as "story -> @label: ok / xato <description>".
// A profile over its daily limit, out of time, or with an error that will repeat (rights, connection,
// account limit, 429) gets the item back as `later` ({ ...item, bc }) — the caller queues it.
// opts: kind 'new' | 'discount' (which daily limit), only (one profile id), profiles, stats (shared
// counters for a batch), stopped (Set of profile ids that already hit a repeating error), caption,
// activePeriod, ignoreLimit, notify (send admins the error with a hint).
// Returns { profiles: [{ id, label, ok, queued, error, story_id }], posted, later }.
export async function postStoryToAll(item, s, opts = {}) {
  const deadline = opts.deadline ?? Date.now() + 120000;
  const kind = opts.kind || (item.type === 'discount' ? 'discount' : 'new');
  const all = opts.profiles || db.storyProfiles(s, await db.listBiz());
  const targets = opts.only ? all.filter((p) => p.id === opts.only) : all;
  const redisOn = db.hasRedis(); // /api/story also works without Redis (no counters then)
  const st = opts.stats || (redisOn ? await db.getStats() : {});
  const stopped = opts.stopped || new Set();
  const statBase = kind === 'discount' ? 'discount_stories' : 'stories';
  const dayLimit = kind === 'discount' ? db.discountStoryLimit(s) : db.storyDailyLimit(s);
  if (!opts.caption && s.ai_story !== false) await withDescriptions([item], s, { deadline });
  const caption = opts.caption ?? buildPostCaption(item, s.phone, { lowAt: db.limit(s, 'low_stock_threshold'), desc: s.ai_story !== false });
  const out = [];
  const later = [];
  let photo = null;
  for (const p of targets) {
    const r = { id: p.id, label: p.label, ok: false, queued: false, error: null };
    out.push(r);
    const requeue = (why) => {
      r.queued = true;
      r.error = why;
      later.push({ ...item, bc: p.id });
      console.log(`story -> ${p.label}: navbatda (${why}) sku=${item.sku}`);
      return db.setStoryLast(p.id, { sku: item.sku, ok: false, queued: true, error: why }).catch(() => {});
    };
    if (stopped.has(p.id)) {
      await requeue(stopped.reason?.get(p.id) || 'oldingi xato');
      continue;
    }
    if (!opts.ignoreLimit && (st[`${statBase}:${p.id}`] || 0) >= dayLimit) {
      await requeue(`kunlik limit ${dayLimit}`);
      continue;
    }
    if (Date.now() + STORY_TIME_MS > deadline) {
      await requeue('vaqt yetmadi');
      continue;
    }
    let err = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        photo ||= await toStoryJpeg(await markStoryBytes(await downloadImage(item.image_url), s));
        const story = await postStory({
          businessConnectionId: p.id,
          photo,
          caption,
          parseMode: 'HTML',
          activePeriod: opts.activePeriod || storyPeriod(s),
          deadline,
        });
        r.story_id = story?.id;
        err = null;
        break;
      } catch (e) {
        err = e;
        console.error(`story -> ${p.label}: xato ${tgDescription(e)} (urinish ${attempt}/2, sku=${item.sku}, id=${p.id})`);
        if (attempt === 1 && Date.now() + STORY_TIME_MS + RETRY_PAUSE_MS < deadline) await clock.sleep(RETRY_PAUSE_MS);
        else break;
      }
    }
    if (!err) {
      r.ok = true;
      st[`${statBase}:${p.id}`] = (st[`${statBase}:${p.id}`] || 0) + 1;
      if (redisOn) {
        await db.incrStat(statBase);
        await db.incrStat(`${statBase}:${p.id}`);
      }
      console.log(`story -> ${p.label}: ok sku=${item.sku}`);
      await socLog('tgs', item).catch(() => {});
      await markUse(`tg:${p.id}`, item);
      if (redisOn) await recordStoryResult(p, true, null, s).catch(() => {});
      await db.setStoryLast(p.id, { sku: item.sku, ok: true }).catch(() => {});
      continue;
    }
    r.error = tgDescription(err);
    await db.setStoryLast(p.id, { sku: item.sku, ok: false, error: r.error }).catch(() => {});
    if (redisOn) {
      await db.incrStat(`${statBase}_failed:${p.id}`).catch(() => {});
      await recordStoryResult(p, false, r.error, s).catch(() => {}); // "⚠️" after 3 failures in a row
    }
    if (opts.notify) await notifyStoryError(item, err, p);
    if (isBlockingStoryError(err) && !opts.noQueue) {
      // The same error would hit this profile's next stories too: keep them for later.
      stopped.add(p.id);
      (stopped.reason ||= new Map()).set(p.id, r.error);
      r.queued = true;
      r.blocked = true;
      later.push({ ...item, bc: p.id });
    } else if (redisOn) {
      await db.incrStat('failed');
    }
  }
  return { profiles: out, posted: out.filter((r) => r.ok).length, later };
}

// "📸 Istoriya: @Mixpodarok0307 ✅, @Shtabfoto ❌ BUSINESS_PEER_INVALID" (one item).
export function storyLine(r) {
  if (!r.profiles.length) return `📸 Istoriya: ❌ ${NO_PROFILE}`;
  return `📸 Istoriya: ${r.profiles
    .map((p) => `${esc(p.label)} ${p.ok ? '✅' : p.blocked ? `❌ ${esc(p.error)} (navbatda, keyinroq qayta)` : p.queued ? `⏳ ${esc(p.error || 'navbatda')}` : `❌ ${esc(p.error || '')}`}`)
    .join(', ')}`;
}

// Posts each item as a story to EVERY selected business profile (postStoryToAll); what does not go
// now (limit, time, repeating error) is queued per profile for later.
// Returns { profiles: [{ id, label, posted, queued, stopped, errors: [description] }], posted, queued, reason, items }.
// only: these profile ids (the SKU multi-select); default every selected profile.
// deal: the items are dealt out, each to one profile ("🎲 Har akkauntga boshqa").
// auto: the bot's own story, not asked for by the admin (matters for "🚫 Istoriyaga chiqmasin", lib/storyoff.js).
export async function postStoriesNow(items, s, { deadline = Date.now() + 120000, notify = false, only = null, deal = false, auto = false } = {}) {
  const profiles = db.storyProfiles(s, await db.listBiz()).filter((p) => !only || only.includes(p.id));
  if (!profiles.length) {
    return { profiles: [], posted: 0, queued: 0, reason: NO_PROFILE, items: [] };
  }
  const st = await db.getStats();
  const stopped = new Set();
  const later = [];
  const per = new Map(profiles.map((p) => [p.id, { ...p, posted: 0, queued: 0, stopped: false, errors: [] }]));
  const each = [];
  for (const [i, item] of items.entries()) {
    const r = await postStoryToAll(item, s, { deadline, notify, profiles, only: deal ? profiles[i % profiles.length].id : null, stats: st, stopped, kind: 'new' });
    each.push({ sku: item.sku, ...r });
    later.push(...r.later.map((x) => ({ ...x, force: true, ...(auto ? {} : { manual: Date.now() }) })));
    for (const x of r.profiles) {
      const agg = per.get(x.id);
      if (x.ok) agg.posted++;
      else if (x.queued) agg.queued++;
      if (!x.ok && x.error && !(x.queued && /^kunlik limit|^vaqt yetmadi/.test(x.error))) agg.errors.push(x.error);
      if (stopped.has(x.id)) agg.stopped = true;
    }
  }
  await db.enqueueStories(later);
  const out = [...per.values()];
  return { profiles: out, posted: out.reduce((n, p) => n + p.posted, 0), queued: later.length, items: each };
}

// Admin summary, e.g. "📸 Istoriya: @a ✅, @b ❌ Bad Request: ..." plus what is waiting per profile.
export function storySummary(r, total, s) {
  if (r.reason) {
    return [`📸 Istoriya: ❌ ${r.reason}`];
  }
  const count = (p) => (total > 1 ? ` ${p.posted}/${total}` : '');
  const parts = r.profiles.map((p) => {
    const ok = p.posted > 0 || (!p.errors.length && !p.queued);
    const err = p.errors.length ? ` ${esc(p.errors[0])}` : '';
    return `${esc(p.label)} ${ok ? '✅' : '❌'}${count(p)}${err}`;
  });
  const lines = [`📸 Istoriya: ${parts.join(', ')}`];
  for (const p of r.profiles.filter((x) => x.queued)) {
    lines.push(
      p.stopped
        ? `⏳ ${esc(p.label)}: ${p.queued} tasi xato tufayli navbatda — keyinroq qayta uriniladi.`
        : `⏳ ${esc(p.label)}: ${p.queued} tasi kunlik limit (${db.storyDailyLimit(s)}) yoki vaqt tufayli navbatda — keyinroq chiqadi.`,
    );
  }
  for (const p of r.profiles) {
    for (const e of p.errors.slice(1, 4)) lines.push(`❗ ${esc(p.label)}: ${esc(e)}`);
    const hint = p.errors.length && storyErrorHint(p.errors[0]);
    if (hint) lines.push(`💡 ${esc(p.label)}: ${hint}`);
  }
  return lines;
}

// Posts up to maxItems from the channel queue to all active channels.
export async function processChannelQueue(s, deadline, maxItems = db.limit(s, 'tick_max_posts')) {
  const result = { posted: 0, skus: [], failed: 0, requeued: 0, dropped: 0, errors: [] };
  const channels = s.channels.filter((c) => c.active);
  if (!channels.length && !channel2Target(s)) {
    result.reason = 'no active channels';
    return result;
  }
  const popped = await db.popQueue(maxItems);
  const items = popped.filter((i) => channelAllowed(s, i));
  result.dropped = popped.length - items.length; // switched off in the admin panel meanwhile
  if (!items.length) {
    return result;
  }
  const r = await postToChannels(items, s, channels, deadline);
  result.errors.push(...r.errors);
  result.ch2 = r.ch2;
  for (const item of items) {
    if (r.posted.has(item)) {
      await db.upsertProduct(item, { posted_at: Date.now() });
      await db.incrStat(postedStat(item));
      result.posted++;
      result.skus.push(item.sku);
    } else if (r.skipped?.has(item)) {
      result.dropped++; // shu SKU bugun kanalga chiqqan
    } else if (!r.leftover.includes(item)) {
      await db.incrStat('failed');
      result.failed++;
    }
  }
  await db.requeueFront(r.leftover);
  result.requeued = r.leftover.length;
  return result;
}

// Posts stories from the story queue (automatic new-product / discount stories and leftovers) to every
// selected profile through postStoryToAll — all profiles of one item together, so a short time budget
// cannot post it on one profile and silently leave the others. What does not go now stays queued per
// profile. Admins get one "📸 Istoriya: @a ✅, @b ❌ sabab" line per item.
// maxItems: at most that many products get their story in this run ("📋 Navbat": 1 per slot); 0 = no cap.
// "🎲 Har akkauntga boshqa" (story_split, default on): each profile gets its own random product, maxItems is
// per profile; entry.done = the profiles that already had it, the product leaves the queue after the last one.
export async function processStoryQueue(s, deadline, { maxItems = 0, pick = null } = {}) {
  const result = { new: 0, discount: 0, skus: [], waiting: 0, failed: 0, dropped: 0, errors: [], lines: [] };
  const all = await db.readStoryQueue();
  if (!all.length) {
    return result;
  }
  // "📋 Istoriya navbati" order: discounts first, then "kam qoldi" (low stock), then the rest — oldest first in each
  const lowAt = db.limit(s, 'low_stock_threshold');
  const prio = (e) => (e.type === 'discount' || Number(e.old_price) > Number(e.price) ? 0 : Number(e.stock) > 0 && Number(e.stock) <= lowAt ? 1 : 2);
  // "🔀 Aralash tartib": the whole queue in random order (no discount / low-stock priority), so old and
  // new stories mix; off: discounts, then low stock, then the rest — oldest first in each
  if (s.story_random) {
    for (let i = all.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [all[i], all[j]] = [all[j], all[i]];
    }
  } else {
    all.sort((a, b) => prio(a) - prio(b));
  }
  // dashboard "🚀 Hozir chiqarish": only the picked story is tried, the rest keep their place
  const picked = pick ? all.find(pick) || null : null;
  if (pick && !picked) {
    result.reason = 'not found';
    result.waiting = all.length;
    return result;
  }
  const profiles = db.storyProfiles(s, await db.listBiz());
  if (!profiles.length) {
    result.reason = 'no business profile';
    result.waiting = all.length;
    return result;
  }
  const st = await db.getStats();
  const stopped = new Set();
  const stoppedBefore = new Set(); // profiles stopped by an earlier item of this run
  const hints = new Set();
  const keep = [];
  // Admin lines and errors of one posted entry
  const report = async (entry, r) => {
    for (const x of r.profiles.filter((x) => !x.ok && !x.queued)) {
      result.failed++;
      result.errors.push(`story ${x.label} ${entry.sku}: ${x.error}`);
    }
    // Reported: every success; an error only the first time per profile + error within an hour
    // (a broken profile is retried every tick); waiting for the limit / time is not news.
    const tried = r.profiles.filter((x) => x.ok || (x.error && !/^kunlik limit|^vaqt yetmadi/.test(x.error) && !stoppedBefore.has(x.id)));
    let news = tried.some((x) => x.ok);
    // A profile left waiting (limit / time) is told once per item, so nothing waits silently.
    for (const x of r.profiles.filter((y) => y.queued && !y.blocked)) {
      if (await db.once(`storywait:${x.id}:${entry.sku}`, 60 * 60 * 24)) news = true;
    }
    for (const x of tried.filter((y) => !y.ok)) {
      if (await db.once(`storyrep:${x.id}:${String(x.error).slice(0, 120)}`, 60 * 60)) {
        news = true;
        const hint = storyErrorHint(x.error);
        if (hint) hints.add(`💡 ${esc(x.label)}: ${hint}`);
      }
    }
    if (news) result.lines.push(`SKU ${esc(entry.sku)} — ${storyLine(r)}`);
    for (const id of stopped) stoppedBefore.add(id);
  };
  if (splitOn(s) && !picked) {
    const uses = await recentUses();
    const kindOf = (e) => (e.type === 'discount' ? 'discount' : 'new');
    const wants = (e, p) => (e.bc ? e.bc === p.id : !e.done?.includes(p.id));
    const full = (e, p) => (kindOf(e) === 'discount' ? (st[`discount_stories:${p.id}`] || 0) >= db.discountStoryLimit(s) : (st[`stories:${p.id}`] || 0) >= db.storyDailyLimit(s));
    const waiting = new Set(all.filter((e) => storyAllowed(s, e) && profiles.some((p) => wants(e, p))));
    result.dropped = all.length - waiting.size;
    const taken = new Set(); // products of this run: never the same one on two profiles
    for (let round = 0, any = true; any && (!maxItems || round < maxItems); round++) {
      any = false;
      for (const p of shuffle(profiles)) {
        const mine = splitOrder([...waiting].filter((e) => wants(e, p)), `tg:${p.id}`, uses);
        for (const entry of mine) {
          if (stopped.has(p.id) || Date.now() + STORY_TIME_MS > deadline) break;
          if (taken.has(productKey(entry)) || full(entry, p)) continue;
          const kind = kindOf(entry);
          const r = await postStoryToAll(entry, s, { deadline, kind, only: p.id, profiles, stats: st, stopped });
          await report(entry, r);
          if (r.profiles[0].queued) break; // stays in the queue for this profile
          entry.done = [...(entry.done || []), p.id]; // posted, or an error that is not worth a retry
          if (entry.bc || !profiles.some((x) => wants(entry, x))) waiting.delete(entry);
          if (!r.posted) continue; // the next product for this profile
          taken.add(productKey(entry));
          noteUse(uses, `tg:${p.id}`, productKey(entry));
          result[kind] += r.posted;
          if (!result.skus.includes(entry.sku)) result.skus.push(entry.sku);
          any = true;
          break;
        }
      }
    }
    keep.push(...all.filter((e) => waiting.has(e)));
    all.length = 0; // handled
  }
  let done = 0;
  for (const entry of all) {
    if (picked && entry !== picked) {
      keep.push(entry);
      continue;
    }
    if (maxItems && done >= maxItems) {
      keep.push(entry); // "📋 Navbat": the next slot
      continue;
    }
    if (!storyAllowed(s, entry)) {
      result.dropped++;
      continue;
    }
    if (entry.bc && !profiles.some((p) => p.id === entry.bc)) {
      result.dropped++; // that profile was unticked or disconnected
      continue;
    }
    // Not enough time for every profile of this item: the whole item waits for the next tick.
    const to = profiles.filter((p) => entry.bc || !entry.done?.includes(p.id));
    if (!to.length) continue; // every profile already had it
    const need = (entry.bc ? 1 : to.length) * STORY_TIME_MS;
    if (Date.now() + need > deadline) {
      keep.push(entry);
      continue;
    }
    const kind = entry.type === 'discount' ? 'discount' : 'new';
    const r = await postStoryToAll(entry, s, { deadline, kind, only: entry.bc, profiles: to, stats: st, stopped });
    keep.push(...r.later);
    if (r.posted) {
      done++;
      result[kind] += r.posted;
      if (!result.skus.includes(entry.sku)) result.skus.push(entry.sku);
    }
    await report(entry, r);
  }
  await db.writeStoryQueue(keep);
  result.waiting = keep.length;
  if (result.lines.length) {
    await notifyAdmins({ text: [...result.lines, ...hints].join('\n'), parse_mode: 'HTML' });
  }
  return result;
}

// Admin manual posting: posts items right now to the active channels, bypassing toggles and the
// duplicate check. Every product is its own post.
// Items that did not fit before the deadline (or hit 429) are queued and returned in `queued`.
// manual: the admin asked (no 12 h 2nd-channel dedupe; the caller shows the "📢 2-kanal" line).
// queue: false — what did not fit is not queued (returned in `left`; the multi-select posts only to the
// chosen chats, the queue would post to every active channel). count: false — no posted stats (the same
// items to another chat of the same run).
export async function postItemsNow(items, settings, { deadline = Date.now() + 120000, stat, manual = false, queue = true, count = true } = {}) {
  const channels = settings.channels.filter((c) => c.active);
  if (!channels.length && !channel2Target(settings)) {
    return { posted: [], queued: [], channels: 0, errors: ["Faol kanal yo'q"] };
  }
  const r = await postToChannels(items, settings, channels, deadline, { manual });
  const posted = items.filter((i) => r.posted.has(i));
  for (const item of posted) {
    await db.upsertProduct(item, { posted_at: Date.now() });
    if (count) await db.incrStat(stat || postedStat(item));
  }
  if (!queue) return { posted, queued: [], left: r.leftover, channels: channels.length, errors: r.errors, ch2: r.ch2 };
  const queued = r.leftover.map((i) => ({ ...i, force: true }));
  await db.enqueue(queued);
  return { posted, queued, channels: channels.length, errors: r.errors, ch2: r.ch2 };
}

// "🧪 Test": the same posts as in the channel, sent only to the admin's chat. Nothing is recorded.
// With the "📢 2-kanal" on, the same posts follow with its marked-up price.
export async function postItemsTest(items, settings, chatId) {
  const s = settings;
  const r = await postToChannels(items, s, [{ id: chatId }], Date.now() + 120000, { ch2: null, test: true });
  const out = { posted: items.filter((i) => r.posted.has(i)).length, errors: r.errors };
  const t = channel2Target(settings);
  if (t) {
    await tg('sendMessage', { chat_id: chatId, text: `👇 2-kanal (${t.title}) ko'rinishi — narx +${t.markup}%:` }).catch(() => {});
    const copies = items.map((i) => ({ ...i, ch2_done: false }));
    const r2 = await postToChannels(copies, s, [], Date.now() + 120000, { ch2: { ...t, id: String(chatId) }, test: true, manual: true });
    out.ch2 = { ...r2.ch2, target: t };
  }
  return out;
}
