import { loadAiKeys } from './aikeys.js';
import { syncNameIndex } from './chatbito.js';
import { backfillDescriptions } from './ai.js';
import { ensureBotUsername } from './orders.js';
import { salesTick } from './sales.js';
import { agentDaily } from './agent.js';
import { holidayTick } from './holiday.js';
import { dayReportTick } from './dayreport.js';
import { auditTick } from './audit.js';
import { igStatsTick, igTick } from './ig.js';
import { checkActiveDiscounts } from './discount-watch.js';
import { runDateJob } from './datesend.js';
import { backupTick } from './backup.js';
import { afterTick, beforeTick, dailyHealth } from './health.js';
import { checkPrices, processEdits } from './postreg.js';
import { processChannel2Queue, processChannelQueue, processStoryQueue } from './poster.js';
import { processRestockQueue, restockQueueLength } from './restock.js';
import { flushPaced, paceOn, storySlotFlag, windowOf } from './pace.js';
import { currentSlot } from './pacetime.js';
import { routeGroup, stockTick } from './stock.js';
import { whSync } from './whstock.js';
async function kickYt() {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || '';
  const headers = {};
  if (process.env.CRON_SECRET) headers.Authorization = `Bearer ${process.env.CRON_SECRET}`;
  if (process.env.SECRET) headers['x-secret'] = process.env.SECRET;
  if (!host || !Object.keys(headers).length) return { skipped: 'no kick' };
  const res = await fetch(`${/^https?:\/\//i.test(host) ? host : `https://${host}`}/api/ytrun`, { headers, signal: AbortSignal.timeout(20000) });
  return { kicked: res.status };
}
import { fbTick } from './facebook.js';
import { ttTick } from './tiktok.js';
import { pinTick } from './pinterest.js';
import { thTick } from './threads.js';
import { weeklyTick } from './weekly.js';
import { vpostTick } from './vpost.js';
import { lastUnitsTick } from './lastunits.js';
import { reviewsTick } from './reviews.js';
import { mfTick } from './feedback.js';
import { blTick } from './backlog.js';
import { rivalsTick } from './rivals.js';
import { whMoveTick } from './whmove.js';
import * as db from './store.js';
import { soldCleanup } from './soldweb.js';
import { dropSoldOutStories } from './storyweb.js';
import { checkDiscounts, detectNew } from './watch.js';

// One run of the 15-minute job: detect new products and discounts, then work the queues.
export async function runTick({ budgetMs = 280000 } = {}) {
  await loadAiKeys().catch(() => {});
  await syncNameIndex({ full: true }).catch((e) => console.error(`nomlar bazasi: ${e.message}`));
  const start = Date.now();
  const deadline = start + budgetMs;
  if (!(await db.lock('tick', 300))) {
    return { skipped: 'another tick is running' };
  }
  let s = null;
  try {
    s = await db.getSettings();
    // "❌ Tugaganlar": products deleted from the dashboard leave the queues (lib/soldweb.js)
    await soldCleanup().catch((e) => console.error(`solddel: ${e.message}`));
    // "🩺 Holat": a 45+ minute gap since the last tick -> "⚠️"; BITO counters from zero
    await beforeTick(s).catch((e) => console.error(`health: ${e.message}`));
    // the bot's @username for the "🛒 Buyurtma berish" links into the bot (once)
    if (!s.bot_username) s.bot_username = (await ensureBotUsername(s).catch(() => null)) || '';
    // Each check gets its own time slice, so a slow BITO in one step does not silently starve the
    // next one; the rest of the budget is for posting. Unfinished checks continue next tick.
    const at = (share) => start + budgetMs * share;
    const detected = await detectNew(s, { deadline: at(0.3) });
    // Channel posts go out at once again: what an earlier version held in its paced list goes back to the queue.
    await flushPaced().catch((e) => console.error('paced flush failed:', e.message));
    // Products on an active BITO discount, also ones the bot never posted.
    const activeDiscounts = await checkActiveDiscounts(s, { deadline: Math.max(at(0.6), Date.now() + 30000) }).catch((e) => {
      console.error('active discount check failed:', e.message, e.details || '');
      return { error: e.message, active: 0, announced: 0, channel: 0, story: 0, skus: [], details: [] };
    });
    const discounts = await checkDiscounts(s, { deadline: Math.max(at(0.7), Date.now() + 10000) });
    // "📝" for posts that went out without it (Gemini busy): written now, the posts are edited.
    const aiBackfill = await backfillDescriptions(s, { deadline: Math.min(deadline, Date.now() + 100000) }).catch((e) => {
      console.error('ai backfill failed:', e.message);
      return { error: e.message };
    });
    // Posting comes before the long stock scan, so the queues (and every story profile) always get time.
    const channel = await processChannelQueue(s, Math.max(at(0.75), Date.now() + 30000));
    // "📢 2-kanal": posts that failed only there are tried again (a few per tick)
    const channel2 = await processChannel2Queue(s, Math.max(at(0.77), Date.now() + 20000)).catch((e) => ({ error: e.message }));
    // "📋 Navbat": stories too — 1 product per slot (09:00–23:00, every 15 min), none outside the window.
    let stories;
    const storySlot = paceOn(s) ? currentSlot(windowOf(s), Date.now()) : null;
    const storyFlag = storySlot ? storySlotFlag(storySlot) : null;
    if (paceOn(s) && (!storySlot || !(await db.once(storyFlag, 60 * 60 * 26)))) {
      stories = { new: 0, discount: 0, skus: [], waiting: await db.storyQueueLength(), failed: 0, dropped: 0, errors: [], lines: [], reason: 'navbat: keyingi slot' };
    } else {
      stories = await processStoryQueue(s, Math.min(deadline, Math.max(at(0.85), Date.now() + 60000)), { maxItems: paceOn(s) ? 1 : 0 });
      if (storyFlag && !(stories.new + stories.discount)) await db.clearFlag(storyFlag); // nothing went out: slot stays free
    }
    // "📸 Instagram": queued posts / stories, a few per tick (lib/ig.js)
    const instagram = await igTick(s, { deadline: Math.min(deadline - 60000, Math.max(at(0.8), Date.now() + 60000)) }).catch((e) => ({ error: e.message }));
    // "▶️ YouTube Shorts": one Reel video per tick to the YouTube channel (lib/youtube.js)
    // "📘 Facebook sahifa": one Instagram post / Reel / story per tick to the Page (lib/facebook.js)
    const facebook = await fbTick(s, { deadline: Math.min(deadline - 40000, Date.now() + 130000) }).catch((e) => ({ error: e.message }));
    // ▶️ YouTube alohida funksiyada (api/ytrun.js) — o'z 250 soniyasi bilan
    const youtube = await kickYt().catch((e) => ({ error: e.message }));
    // "🎵 TikTok": one Reel video per tick (lib/tiktok.js)
    const tiktok = await ttTick(s, { deadline: Math.min(deadline - 40000, Date.now() + 130000) }).catch((e) => ({ error: e.message }));
    // "🧵 Threads": one post / Reel per tick (lib/threads.js)
    const threads = await thTick(s, { deadline: Math.min(deadline - 40000, Date.now() + 160000) }).catch((e) => ({ error: e.message }));
    // "📌 Pinterest": one Pin per tick (lib/pinterest.js)
    const pinterest = await pinTick(s, { deadline: Math.min(deadline - 40000, Date.now() + 60000) }).catch((e) => ({ error: e.message }));
    // Stock group: watch stock, daily catalog pass, out / back alerts, daily list.
    // the stock scan stops at 80 %: "🔄 Qayta keldi" posts (with AI descriptions) need the rest
    const stock = await stockTick(s, { deadline: Math.max(at(0.8), Date.now() + 20000) }).catch((e) => {
      console.error('stock tick failed:', e.message);
      return { error: e.message };
    });
    // "📋 Istoriya navbati": once a day, products with 0 left in BITO leave the queue (lib/storyweb.js)
    const storyStock = await dropSoldOutStories().catch((e) => {
      console.error(`story stock: ${e.message}`);
      return { error: e.message };
    });
    // "❌ Tugaganlar" by warehouse (do'kon / sklad): BITO's product-warehouse table, a few pages per tick
    const whstock = await whSync({ deadline: Math.min(deadline - 30000, Date.now() + 25000) }).catch((e) => ({ error: e.message }));
    // "📦 Skladdan olib chiqish": the morning list to the stock report group (lib/whmove.js)
    const whmove = await whMoveTick(s, { deadline: Math.min(deadline - 30000, Date.now() + 45000) }).catch((e) => ({ error: e.message }));
    // "🔄 Qayta keldi": a few back-in-stock products per tick (held at night); their stories wait in the
    // story queue ("📋 Istoriya navbati").
    const restock = await processRestockQueue(s, { deadline }).catch((e) => {
      console.error('restock auto-post failed:', e.message);
      return { error: e.message };
    });
    // "📅 Sana bo'yicha yuborish": what did not fit in the admin's run goes on here
    const dateSend = await runDateJob(s, { deadline }).catch((e) => ({ error: e.message }));
    // "💲 Narx yangilash" (a few posted products per tick) and the "❌ SOTILDI" / price edits (30 per tick)
    const prices = await checkPrices(s, { deadline }).catch((e) => ({ error: e.message }));
    const postEdits = await processEdits(s, { deadline }).catch((e) => ({ error: e.message }));
    // "🛒 Buyurtma qilish kerak" (daily) and "📈 Haftalik hisobot" (Mondays)
    const sales = await salesTick(s, { reportChat: routeGroup(s, 'report') || null }).catch((e) => ({ error: e.message }));
    // "📈 Kunlik AI tahlil": once a day after 21:00 Tashkent (lib/agent.js)
    await agentDaily(s).catch((e) => console.error(`agent daily: ${e.message}`));
    // "🎁 Bayram rejimi": a draft a week before each gift holiday (lib/holiday.js)
    await holidayTick(s).catch((e) => console.error(`holiday: ${e.message}`));
    // "📊 Instagram statistikasi": once a day after 21:30, to the owner (lib/ig.js)
    await igStatsTick(s).catch((e) => console.error(`ig stats: ${e.message}`));
    // "📈 Haftalik ijtimoiy tarmoqlar hisoboti": Mondays after 10:00, to the owner (lib/weekly.js)
    await weeklyTick(s).catch((e) => console.error(`weekly social: ${e.message}`));
    await vpostTick().catch((e) => console.error(`vpost tick: ${e.message}`));
    // "⏳ Oxirgi dona": a story for products with 1–2 left (lib/lastunits.js)
    await lastUnitsTick(s).catch((e) => console.error(`lastunits: ${e.message}`));
    // "⭐ Sharh yig'ish": a rating request a few days after an accepted bot order (lib/reviews.js)
    await reviewsTick(s).catch((e) => console.error(`reviews: ${e.message}`));
    await mfTick(s).catch((e) => console.error(`feedback: ${e.message}`));
    await blTick(s).catch((e) => console.error(`backlog: ${e.message}`));
    // "🏷 Raqobatchilar narxi": once a day, cheaper rivals -> the owner (lib/rivals.js)
    await rivalsTick(s).catch((e) => console.error(`rivals: ${e.message}`));
    // "🧾 Kunlik savdo hisoboti": the finished day, at ~00:00 (lib/dayreport.js)
    await dayReportTick(s).catch((e) => console.error(`day report: ${e.message}`));
    // "📜 BITO jurnali": prices, documents, deleted products -> dashboard + Telegram topics (lib/audit.js)
    await auditTick(s, { deadline: Math.min(deadline - 20000, Date.now() + 30000) }).catch((e) => console.error(`audit: ${e.message}`));
    for (const e of [...channel.errors, ...stories.errors]) {
      await db.logError(e);
    }
    await afterTick(s, { ok: true }).catch((e) => console.error(`health: ${e.message}`));
    // "🩺 Kunlik holat" after 08:55 (once a day)
    const health = await dailyHealth(s).catch((e) => ({ error: e.message }));
    // "💾 Zaxira" after 03:00 (once a day)
    const backup = await backupTick(s).catch((e) => ({ error: e.message }));
    return {
      detected,
      discounts,
      active_discounts: activeDiscounts,
      stock,
      story_stock: storyStock,
      whstock,
      whmove,
      restock,
      restock_queue: await restockQueueLength(),
      ai_backfill: aiBackfill,
      sales,
      channel,
      channel2,
      date_send: dateSend,
      prices,
      post_edits: postEdits,
      health,
      backup,
      stories,
      instagram,
      youtube,
      tiktok,
      pinterest,
      threads,
      facebook,
      queue: await db.queueLength(),
      story_queue: await db.storyQueueLength(),
    };
  } catch (e) {
    if (s) await afterTick(s, { ok: false, error: e.message }).catch(() => {});
    throw e;
  } finally {
    await db.unlock('tick');
  }
}

// Admin "🔥 Chegirmalarni hozir tekshirish": active BITO discounts + price drops, then post the queues.
export async function runDiscountCheck({ budgetMs = 240000 } = {}) {
  const start = Date.now();
  const deadline = start + budgetMs;
  if (!(await db.lock('tick', 300))) {
    return { skipped: 'another tick is running' };
  }
  try {
    const s = await db.getSettings();
    const active = await checkActiveDiscounts(s, { deadline: start + budgetMs * 0.6 });
    const drops = await checkDiscounts(s, { deadline: Math.max(start + budgetMs * 0.7, Date.now() + 10000) });
    const channel = await processChannelQueue(s, deadline);
    const stories = await processStoryQueue(s, deadline);
    return { active, drops, channel, stories, queue: await db.queueLength(), story_queue: await db.storyQueueLength() };
  } finally {
    await db.unlock('tick');
  }
}
