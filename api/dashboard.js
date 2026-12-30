import { collectDashboard, dashboardKey, dashboardUrl } from '../lib/dashboard.js';
import { createHash } from 'node:crypto';
import { DASHBOARD_HTML, LOCKED_HTML, SENT_HTML } from '../lib/dashboard-page.js';
import { notifyAdmins } from '../lib/report.js';
import { hasRedis, once } from '../lib/store.js';
import { ROLES, TABS, addUser, can, canTab, listUsers, removeUser, renewUser, roleOf, setUserRole, setUserTabs } from '../lib/access.js';
import { auditSetAlerts, auditSetGroup, auditTest, auditToggle, auditView } from '../lib/audit.js';
import { soldDelete, soldItemsCached, soldPrepare } from '../lib/soldweb.js';
import { whState, whSync } from '../lib/whstock.js';
import { startWhMove, whMoveSetCfg, whMoveView } from '../lib/whmove.js';
import { fbClear, fbDisconnect, fbRemoveKeys, fbSetCfg, fbSetKeys, fbView } from '../lib/facebook.js';
import { socStats } from '../lib/socstats.js';
import { weeklySendNow } from '../lib/weekly.js';
import { aiKeysView, loadAiKeys, setAiKeys } from '../lib/aikeys.js';
import { bitoCheck, bitoSet, bitoView } from '../lib/chatbito.js';
import { chatProfilesView, chatStats, chatSetCfg, chatSetProfile, chatView } from '../lib/chatai.js';
import { igdmCheck, igdmSetCfg, igdmView } from '../lib/igdm.js';
import { lowBackfillRestart, outBackfillRestart, reportNow, rescanNow, pauseBf, restartAll, resumeBf, stopAll, stockCfgSet, stockCfgView, warnListView } from '../lib/stockcfg.js';
import { vpostCancel, vpostCaption, vpostRetry, vpostStart, vpostView } from '../lib/vpost.js';
import { socSales } from '../lib/socsales.js';
import { lastNow, lastSetCfg, lastView } from '../lib/lastunits.js';
import { blPost, blSetCfg, blView } from '../lib/backlog.js';
import { boAckFromDash, boAppNewKey, boAppTest, boPoTest, boSetCfg, boTest, boView } from '../lib/bito-orders.js';
import { srvBackupNow, srvSetCfg, srvView } from '../lib/srvops.js';
import { salesView } from '../lib/salesweb.js';
import { lossView, setGoal, setLossReason, tahlilList, tahlilView } from '../lib/tahlil.js';
import { ordersView } from '../lib/ordersweb.js';
import { bitoStatPoll, bitoStatLastError } from '../lib/bitostat.js';
import { finPoll } from '../lib/bitofin.js';
import { mfCardSend, mfCfg, mfSetCfg, mfTest, mfView } from '../lib/feedback.js';
import { trialAdd, trialJob, trialNow, trialSetCfg, trialView } from '../lib/igtrial.js';
import { reviewsSetCfg, reviewsTest, reviewsView } from '../lib/reviews.js';
import { rivalsAdd, rivalsCheck, rivalsDel, rivalsView } from '../lib/rivals.js';
import { channel2Owner } from '../lib/channel2.js';
import { thClear, thDisconnect, thRemoveKeys, thSetCfg, thSetKeys, thView } from '../lib/threads.js';
import { pinClear, pinDisconnect, pinRemoveKeys, pinSetCfg, pinSetKeys, pinView } from '../lib/pinterest.js';
import { ttClear, ttComposer, ttPostManual, ttTryNow, ttDisconnect, ttRemoveKeys, ttSetCfg, ttSetKeys, ttView } from '../lib/tiktok.js';
import { ytClear, ytDisconnect, ytRemoveKeys, ytSetCfg, ytSetKeys, ytView } from '../lib/youtube.js';
import { getSettingsSafe, updateSettings } from '../lib/store.js';
import { storyFind, storyOffList, storyOffSet, storyPostPid } from '../lib/storyoff.js';
import { storyNow, storyQueueItems } from '../lib/storyweb.js';
import { igCarouselNow, igQueue, igQueueAction, igStats, igCheckAccount, igClearQueue, igManual, igMusicAdd, igMusicDel, igPreview, igRemoveToken, igSearch, igSetCfg, igSetToken, igView } from '../lib/ig.js';

// the key-less page is the same until the next deploy: the browser keeps it and only asks "changed?" (304)
const PAGE_ETAG = `"${createHash('sha1').update(DASHBOARD_HTML).digest('hex').slice(0, 20)}"`;

// "📊 Dashboard": GET /api/dashboard?k=<key> -> the page; &format=json -> its data.
// GET /api/dashboard?send=1 -> the secret link goes to the admins in Telegram (at most once a minute).
export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const isPost = req.method === 'POST';
  if (req.method !== 'GET' && !isPost) {
    return res.status(405).json({ ok: false, error: 'Use GET' });
  }
  if (!hasRedis()) {
    return res.status(500).json({ ok: false, error: 'Missing environment variables (Redis)' });
  }
  const html = (code, body) => {
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    return res.status(code).send(body);
  };
  if (req.query?.send === '1') {
    try {
      if (await once('dashboard:send', 60)) {
        const url = dashboardUrl(await dashboardKey());
        await notifyAdmins({
          text: `📊 <b>Dashboard</b>\n\nBot qilayotgan hamma ish: postlar, istoriyalar, navbatlar, grafiklar va xatolar.\n\n${url}\n\n🔒 Havola maxfiy — hech kimga bermang.`,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
        });
      }
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
    return html(200, SENT_HTML);
  }
  const k = String(req.query?.k || '');
  const json = req.query?.format === 'json';
  // kalit manzil satridan olib tashlangan (sahifa uni brauzerda saqlaydi): statik sahifa, ma'lumot kalit bilan so'raladi
  if (!k && !json && !isPost && req.query?.app === '1') {
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('ETag', PAGE_ETAG);
    if (String(req.headers?.['if-none-match'] || '') === PAGE_ETAG) return res.status(304).end();
    return html(200, DASHBOARD_HTML);
  }
  // 👑 admin (owner link) · 🛠 manage · 👁 view (lib/access.js)
  const me = await roleOf(k).catch(() => null);
  if (!me) {
    if (json || isPost) return res.status(401).json({ ok: false, error: 'Unauthorized', message: 'Havola eskirgan yoki o\'chirilgan' });
    return html(401, LOCKED_HTML);
  }
  const denyTab = () => res.status(403).json({ ok: false, error: 'Forbidden', message: "Bu bo'limga ruxsatingiz yo'q" });
  const deny = () => res.status(403).json({ ok: false, error: 'Forbidden', message: "Sizda bu amal uchun huquq yo'q (faqat ko'rish)" });
  // POST actions: story_now (📋 Istoriya navbati), sold_prepare + sold_delete (❌ Tugaganlar, 2 steps)
  if (isPost) {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        body = {};
      }
    }
    const action = req.query?.action;
    const adminOnly = String(action || '').startsWith('user_') || action === 'ig_token' || action === 'ig_remove' || action === 'yt_disconnect' || action === 'yt_keys' || action === 'yt_keys_del' || action === 'fb_keys' || action === 'fb_keys_del' || action === 'fb_disconnect' || action === 'tt_keys' || action === 'tt_keys_del' || action === 'tt_disconnect' || action === 'pin_keys' || action === 'pin_keys_del' || action === 'pin_disconnect' || action === 'th_keys' || action === 'th_keys_del' || action === 'th_disconnect' || action === 'stats_weekly_now' || String(action || '').startsWith('rival_') || String(action || '').startsWith('savdo_') || action === 'rev_test';
    if (!can(me.role, adminOnly ? 'admin' : 'manage')) return deny();
    const a = String(action || '');
    const tab = a.startsWith('story_') ? 'story' : a.startsWith('sold_') || a.startsWith('wh_move') ? 'sold' : a.startsWith('audit_') ? 'audit' : a.startsWith('ig_') ? 'ig' : a.startsWith('yt_') ? 'yt' : a.startsWith('fb_') ? 'fb' : a.startsWith('tt_') ? 'tt' : a.startsWith('pin_') ? 'pin' : a.startsWith('th_') ? 'th' : a.startsWith('warn_') ? 'warn' : a.startsWith('igdm_') ? 'igdm' : a.startsWith('stats_') ? 'stats' : a.startsWith('vpost_') ? 'vpost' : a.startsWith('last_') ? 'story' : a.startsWith('rev_') || a.startsWith('rival_') ? 'stats' : a.startsWith('mf_') ? 'mfb' : a.startsWith('bl_') ? 'back' : a.startsWith('bo_') ? 'border' : a.startsWith('srv_') ? 'srv' : a.startsWith('savdo_') ? 'savdo' : a.startsWith('trial_') ? 'trial' : a.startsWith('sanash_') ? 'sanash' : null;
    if (tab && !canTab(me, tab)) return denyTab();
    try {
      if (action === 'user_add') return res.status(200).json(await addUser(body?.name, body?.role, body?.tabs));
      if (action === 'user_tabs') return res.status(200).json(await setUserTabs(body?.id, body?.tabs));
      if (action === 'user_role') return res.status(200).json(await setUserRole(body?.id, body?.role));
      if (action === 'user_renew') return res.status(200).json(await renewUser(body?.id));
      if (action === 'user_remove') return res.status(200).json(await removeUser(body?.id));
      if (a.startsWith('sanash_')) return res.status(200).json(await (await import('../lib/sanash/index.js')).dashAction(a, body || {}, can(me.role, 'admin')));
      if (action === 'trial_cfg') return res.status(200).json(await trialSetCfg(body || {}));
      if (action === 'trial_add') return res.status(200).json(await trialAdd(body || {}));
      if (action === 'trial_job') return res.status(200).json(await trialJob(body?.id, String(body?.op || '')));
      if (action === 'trial_now') return res.status(200).json(await trialNow());
      if (action === 'savdo_reja') return res.status(200).json(await setGoal(body?.amount));
      if (action === 'savdo_sabab') return res.status(200).json(await setLossReason(body?.name, Boolean(body?.loss)));
      if (action === 'story_off') return res.status(200).json(await storyOffSet(body || {}));
      if (action === 'story_post') return res.status(200).json(await storyPostPid(body?.pid));
      if (action === 'story_now') return res.status(200).json(await storyNow(body?.id));
      if (action === 'sold_prepare') return res.status(200).json(await soldPrepare(body?.pids));
      if (action === 'wh_move_send') return res.status(200).json(await startWhMove(await getSettingsSafe(), { deadline: Date.now() + 50000 }));
      if (action === 'wh_move_cfg') return res.status(200).json(await whMoveSetCfg(body || {}));
      if (action === 'sold_delete') return res.status(200).json(await soldDelete(body?.token, body?.confirm));
      if (action === 'audit_group') return res.status(200).json(await auditSetGroup(body?.id || null));
      if (action === 'audit_toggle') return res.status(200).json(await auditToggle(String(body?.type || ''), Boolean(body?.on)));
      if (action === 'audit_test') return res.status(200).json(await auditTest());
      if (action === 'audit_alerts') return res.status(200).json(await auditSetAlerts(body?.cfg || {}));
      if (action === 'ig_token') return res.status(200).json(await igSetToken(String(body?.slot || ''), body?.token, body?.ig_id));
      if (action === 'ig_remove') return res.status(200).json(await igRemoveToken(String(body?.slot || '')));
      if (action === 'ig_cfg') return res.status(200).json(await igSetCfg(String(body?.slot || ''), body?.cfg || {}));
      if (action === 'ig_check') return res.status(200).json(await igCheckAccount(String(body?.slot || '')));
      if (action === 'ig_search') return res.status(200).json(await igSearch(body?.q));
      if (action === 'ig_manual') return res.status(200).json(await igManual(body || {}));
      if (action === 'ig_preview') return res.status(200).json(await igPreview(body || {}));
      if (action === 'ig_carousel_now') return res.status(200).json(await igCarouselNow(String(body?.slot || '')));
      if (action === 'ig_music_add') return res.status(200).json(await igMusicAdd(body?.name, body?.data));
      if (action === 'ig_music_del') return res.status(200).json(await igMusicDel(body?.id));
      if (action === 'ig_queue_op') return res.status(200).json(await igQueueAction(body?.id, String(body?.op || '')));
      if (action === 'ig_stats') return res.status(200).json(await igStats(String(body?.slot || '')).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'fb_cfg') return res.status(200).json(await fbSetCfg(body || {}));
      if (action === 'fb_clear') return res.status(200).json(await fbClear());
      if (action === 'fb_keys') return res.status(200).json(await fbSetKeys(body || {}));
      if (action === 'fb_keys_del') return res.status(200).json(await fbRemoveKeys());
      if (action === 'fb_disconnect') return res.status(200).json(await fbDisconnect());
      if (action === 'stats_weekly_now') return res.status(200).json(await weeklySendNow().catch((e) => ({ ok: false, message: e.message })));
      if (action === 'stats_weekly_cfg') {
        await updateSettings({ weekly_social: Boolean(body?.on) });
        return res.status(200).json({ ok: true, message: body?.on ? '✅ Har dushanba 10:00 da yuboriladi' : "⏸ Haftalik hisobot o'chirildi" });
      }
      if (action === 'vpost_caption') return res.status(200).json(await vpostCaption(body || {}, await getSettingsSafe()).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'last_cfg') return res.status(200).json(await lastSetCfg(body || {}));
      if (action === 'last_now') return res.status(200).json(await lastNow().catch((e) => ({ ok: false, message: e.message })));
      if (action === 'deadsale_cfg') {
        if (!can(me.role, 'admin')) return deny();
        return res.status(200).json(await (await import('../lib/deadsale.js')).dsSetCfg(body || {}));
      }
      if (/^dz_[a-z]+$/.test(String(action))) {
        if (!can(me.role, 'admin')) return deny();
        try {
          return res.status(200).json(await (await import('../lib/deadsale.js')).dsAction(action, body || {}));
        } catch (e) {
          return res.status(200).json({ ok: false, message: e.message });
        }
      }
      if (action === 'promo_sample') {
        if (!can(me.role, 'admin')) return deny();
        try {
          return res.status(200).json(await (await import('../lib/deadsale.js')).promoSample(Number(body?.style) || 0, { pid: String(body?.pid || '') }));
        } catch (e) {
          return res.status(200).json({ ok: false, message: e.message });
        }
      }
      if (action === 'album_test' || action === 'album_now') {
        if (!can(me.role, 'admin')) return deny();
        try {
          return res.status(200).json(await (await import('../lib/deadsale.js')).promoAlbum(await getSettingsSafe(), { test: action === 'album_test' }));
        } catch (e) {
          return res.status(200).json({ ok: false, message: e.message });
        }
      }
      if (action === 'deadsale_now' || action === 'top10_test' || action === 'top10_now') {
        if (!can(me.role, 'admin')) return deny();
        try {
          if (action === 'deadsale_now') {
            const n = await (await import('../lib/deadsale.js')).sendOffers(Number(body?.n) || 3);
            return res.status(200).json({ ok: n > 0, message: n ? `✅ Telegram'ga ${n} ta aksiya taklifi yuborildi` : "Taklif yo'q — avval 📦 Ombor → 🔄 Hozir yangilash" });
          }
          const r = await (await import('../lib/top10.js')).postTop10({ test: action === 'top10_test' });
          return res.status(200).json({ ok: true, message: action === 'top10_test' ? `✅ TOP-${r.count} namunasi sizga Telegram'da yuborildi` : `✅ TOP-${r.count} ${r.ok} ta kanalga joylandi` });
        } catch (e) {
          return res.status(200).json({ ok: false, message: e.message });
        }
      }
      if (action === 'srv_cfg' || action === 'srv_backup') {
        if (!can(me.role, 'admin')) return deny();
        if (action === 'srv_cfg') return res.status(200).json(await srvSetCfg(body || {}));
        return res.status(200).json(await srvBackupNow().catch((e) => ({ ok: false, message: e.message })));
      }
      if (action === 'bo_cfg') return res.status(200).json(await boSetCfg(body || {}));
      if (action === 'bo_test') return res.status(200).json(await boTest(await getSettingsSafe()).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'bo_potest') return res.status(200).json(await boPoTest(await getSettingsSafe()));
      if (action === 'bo_apptest') return res.status(200).json(await boAppTest().catch((e) => ({ ok: false, message: e.message })));
      if (action === 'bo_appkey') return res.status(200).json(await boAppNewKey());
      if (action === 'bo_ack') return res.status(200).json(await boAckFromDash(String(body?.key || '')));
      if (action === 'bl_cfg') return res.status(200).json(await blSetCfg(body || {}));
      if (action === 'bl_post') return res.status(200).json(await blPost(String(body?.pid || ''), await getSettingsSafe()).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'mf_card') { const st = await getSettingsSafe(); return res.status(200).json(await mfCardSend(String(body?.id || ''), st, mfCfg(st)).catch((e) => ({ ok: false, message: e.message }))); }
      if (action === 'mf_test') return res.status(200).json(await mfTest(channel2Owner()).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'mf_cfg') return res.status(200).json(await mfSetCfg(body || {}));
      if (action === 'rev_cfg') return res.status(200).json(await reviewsSetCfg(body || {}));
      if (action === 'rev_test') return res.status(200).json(await reviewsTest(channel2Owner()).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'rival_add') return res.status(200).json(await rivalsAdd(body || {}));
      if (action === 'rival_del') return res.status(200).json(await rivalsDel(body?.id));
      if (action === 'rival_check') return res.status(200).json(await rivalsCheck({ notify: true }).then((r) => ({ ok: true, message: `🔄 ${r.checked} ta havola tekshirildi${r.cheaper.length ? ` — ${r.cheaper.length} tasida arzonroq (Telegram'ga yuborildi)` : ' — hech kim arzon emas'}` })).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'vpost_start') return res.status(200).json(await vpostStart(body || {}, await getSettingsSafe()));
      if (action === 'vpost_cancel') return res.status(200).json(await vpostCancel(body?.id));
      if (action === 'vpost_retry') return res.status(200).json(await vpostRetry(body?.id, String(body?.target || '')));
      if (action === 'warn_outbf') return res.status(200).json(await outBackfillRestart());
      if (action === 'warn_stop') return res.status(200).json(await stopAll());
      if (action === 'warn_restart') return res.status(200).json(await restartAll());
      if (action === 'warn_lowbf') return res.status(200).json(await lowBackfillRestart());
      if (action === 'warn_pause') return res.status(200).json(await pauseBf(body?.kind));
      if (action === 'warn_resume') return res.status(200).json(await resumeBf(body?.kind));
      if (action === 'warn_report') return res.status(200).json(await reportNow());
      if (action === 'warn_rescan') return res.status(200).json(await rescanNow());
      if (action === 'warn_stockcfg') return res.status(200).json(await stockCfgSet(body || {}));
      if (action === 'igdm_cfg') return res.status(200).json(await igdmSetCfg(body || {}));
      if (action === 'igdm_keys') return res.status(200).json(await setAiKeys(body || {}));
      if (action === 'addbot_cfg') {
        if (!can(me.role, 'admin')) return deny();
        return res.status(200).json(await (await import('../lib/addbot.js')).setCfg(body || {}, String(req.headers['x-forwarded-host'] || req.headers.host || '')).catch((e) => ({ ok: false, message: e.message })));
      }
      if (action === 'igdm_bito') return res.status(200).json(await bitoSet(body || {}));
      if (action === 'igdm_bito_check') return res.status(200).json(await bitoCheck());
      if (action === 'igdm_prof') return res.status(200).json(await chatSetProfile(body || {}));
      if (action === 'igdm_chat') return res.status(200).json(await chatSetCfg(body || {}));
      if (action === 'igdm_check') return res.status(200).json(await igdmCheck(String(body?.slot || 'a')).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'th_cfg') return res.status(200).json(await thSetCfg(body || {}));
      if (action === 'th_clear') return res.status(200).json(await thClear());
      if (action === 'th_keys') return res.status(200).json(await thSetKeys(body || {}));
      if (action === 'th_keys_del') return res.status(200).json(await thRemoveKeys());
      if (action === 'th_disconnect') return res.status(200).json(await thDisconnect());
      if (action === 'pin_cfg') return res.status(200).json(await pinSetCfg(body || {}));
      if (action === 'pin_clear') return res.status(200).json(await pinClear());
      if (action === 'pin_keys') return res.status(200).json(await pinSetKeys(body || {}));
      if (action === 'pin_keys_del') return res.status(200).json(await pinRemoveKeys());
      if (action === 'pin_disconnect') return res.status(200).json(await pinDisconnect());
      if (action === 'tt_cfg') return res.status(200).json(await ttSetCfg(body || {}));
      if (action === 'tt_composer') return res.status(200).json(await ttComposer(await getSettingsSafe()).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'tt_post') return res.status(200).json(await ttPostManual(body || {}, await getSettingsSafe()).catch((e) => ({ ok: false, message: e.message })));
      if (action === 'tt_try') return res.status(200).json(await ttTryNow(await getSettingsSafe()));
      if (action === 'tt_clear') return res.status(200).json(await ttClear());
      if (action === 'tt_keys') return res.status(200).json(await ttSetKeys(body || {}));
      if (action === 'tt_keys_del') return res.status(200).json(await ttRemoveKeys());
      if (action === 'tt_disconnect') return res.status(200).json(await ttDisconnect());
      if (action === 'yt_cfg') return res.status(200).json(await ytSetCfg(body || {}));
      if (action === 'yt_clear') return res.status(200).json(await ytClear());
      if (action === 'yt_keys') return res.status(200).json(await ytSetKeys(body || {}));
      if (action === 'yt_keys_del') return res.status(200).json(await ytRemoveKeys());
      if (action === 'yt_disconnect') return res.status(200).json(await ytDisconnect());
      if (action === 'ig_clear') return res.status(200).json(await igClearQueue(String(body?.slot || '')));
      return res.status(400).json({ ok: false, error: 'Unknown action' });
    } catch (err) {
      return res.status(500).json({ ok: false, message: err.message });
    }
  }
  if (json && req.query?.part === 'me') {
    return res.status(200).json({ ok: true, role: me.role, name: me.name, role_title: ROLES[me.role], tabs: Object.keys(TABS).filter((t) => canTab(me, t)) });
  }
  if (json) {
    const part = String(req.query?.part || '');
    const tab = { '': 'report', story: 'story', storyoff: 'story', storyfind: 'story', sold: 'sold', whmove: 'sold', audit: 'audit', ig: 'ig', igqueue: 'ig', yt: 'yt', fb: 'fb', tt: 'tt', pin: 'pin', th: 'th', igdm: 'igdm', stockcfg: 'warn', warnlist: 'warn', socstats: 'stats', vpost: 'vpost', socsales: 'stats', lastunits: 'story', reviews: 'stats', rivals: 'stats', mfeedback: 'mfb', backlog: 'back', border: 'border', srv: 'srv', savdo: 'savdo', tahlil: 'savdo', yoqotish: 'savdo', ombor: 'ombor', moliya: 'moliya', deadsale: 'aksiya', aksiya: 'aksiya', orders: 'orders', trial: 'trial', sanash: 'sanash' }[part];
    if (tab && !canTab(me, tab)) return denyTab();
  }
  if (json && req.query?.part === 'users') {
    if (!can(me.role, 'admin')) return deny();
    return res.status(200).json({ ok: true, users: await listUsers(), roles: ROLES, tabs: TABS });
  }
  if (json && req.query?.part === 'audit') {
    try {
      return res.status(200).json({ ok: true, ...(await auditView()) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'sold') {
    try {
      // per-warehouse table not read fully yet: read some more now (the tick reads the rest)
      if (!(await whState().catch(() => ({}))).last_full_at) await whSync({ deadline: Date.now() + 20000 }).catch(() => null);
      return res.status(200).json({ ok: true, ...(await soldItemsCached(String(req.query?.wh || 'shop'))) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'orders') {
    try {
      return res.status(200).json(await ordersView({ days: Number(req.query?.days) || 3, fresh: req.query?.refresh === '1' }));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'warnlist') {
    try {
      return res.status(200).json(await warnListView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'stockcfg') {
    try {
      return res.status(200).json(await stockCfgView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'whmove') {
    try {
      return res.status(200).json(await whMoveView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'fb') {
    try {
      return res.status(200).json(await fbView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'socstats') {
    try {
      return res.status(200).json(await socStats({ refresh: req.query?.refresh === '1' }));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && ['socsales', 'lastunits', 'reviews', 'rivals', 'mfeedback', 'backlog', 'border', 'srv', 'savdo', 'tahlil', 'yoqotish', 'ombor', 'moliya', 'deadsale', 'aksiya'].includes(String(req.query?.part))) {
    const part = String(req.query.part);
    // sales sums and rival prices: the owner (admin) only
    if ((part === 'socsales' || part === 'rivals' || part === 'srv' || part === 'savdo' || part === 'tahlil' || part === 'yoqotish' || part === 'ombor' || part === 'moliya' || part === 'deadsale' || part === 'aksiya') && !can(me.role, 'admin')) return deny();
    try {
      const s = await getSettingsSafe();
      if (part === 'socsales') return res.status(200).json(await socSales({ days: Number(req.query?.days) || 7 }));
      if (part === 'lastunits') return res.status(200).json(await lastView(s));
      if (part === 'reviews') return res.status(200).json(await reviewsView(s));
      if (part === 'mfeedback') return res.status(200).json(await mfView(s));
      if (part === 'backlog') return res.status(200).json(await blView(s));
      if (part === 'border') return res.status(200).json(await boView(s));
      if (part === 'srv') return res.status(200).json(await srvView(s));
      if (part === 'deadsale' || part === 'aksiya') return res.status(200).json(await (await import('../lib/deadsale.js')).dsView(s, { offset: Number(req.query?.off) || 0, limit: 30, q: String(req.query?.q || '').slice(0, 60), mode: String(req.query?.mode || '') }));
      if (part === 'moliya') return res.status(200).json(await finPoll(String(req.query?.p || '7'), { fresh: req.query?.refresh === '1' }));
      if (part === 'ombor') {
        const d = await bitoStatPoll({ fresh: req.query?.refresh === '1' });
        if (!d.ok && !d.pending && !d.error && bitoStatLastError()) d.error = bitoStatLastError();
        return res.status(200).json(d);
      }
      if (part === 'savdo') return res.status(200).json(await salesView(String(req.query?.p || '7'), { fresh: req.query?.refresh === '1' }));
      if (part === 'tahlil') {
        const p = String(req.query?.p || '7');
        if (req.query?.g) return res.status(200).json(await tahlilList(p, { g: String(req.query.g), sold: req.query?.sold !== '0', offset: Number(req.query?.off) || 0 }));
        return res.status(200).json(await tahlilView(p, { fresh: req.query?.refresh === '1' }));
      }
      if (part === 'yoqotish') return res.status(200).json(await lossView(String(req.query?.p || '7'), { fresh: req.query?.refresh === '1' }));
      return res.status(200).json(await rivalsView());
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'sanash') {
    try {
      return res.status(200).json(await (await import('../lib/sanash/index.js')).dashView(req.query, can(me.role, 'admin')));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'trial') {
    try {
      return res.status(200).json(await trialView());
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'vpost') {
    try {
      return res.status(200).json(await vpostView(await getSettingsSafe(), { nets: req.query?.nets !== '0' }));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'igdm') {
    try {
      const s = await getSettingsSafe();
      await loadAiKeys({ force: true }).catch(() => {});
      return res.status(200).json({ ...(await igdmView(s)), chat: { ...chatView(s), profiles: await chatProfilesView(s), stats: await chatStats() }, keys: await aiKeysView(), bito: await bitoView() });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'addbot') {
    if (!can(me.role, 'admin')) return deny();
    try {
      return res.status(200).json(await (await import('../lib/addbot.js')).cfgView());
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'th') {
    try {
      return res.status(200).json(await thView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'pin') {
    try {
      return res.status(200).json(await pinView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'tt') {
    try {
      return res.status(200).json(await ttView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'yt') {
    try {
      return res.status(200).json(await ytView(await getSettingsSafe()));
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'igqueue') {
    try {
      return res.status(200).json(await igQueue());
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && req.query?.part === 'ig') {
    try {
      return res.status(200).json({ ok: true, ...(await igView()) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json && (req.query?.part === 'storyoff' || req.query?.part === 'storyfind')) {
    try {
      return res.status(200).json(req.query.part === 'storyoff' ? await storyOffList() : await storyFind(req.query?.q));
    } catch (err) {
      return res.status(500).json({ ok: false, message: err.message });
    }
  }
  if (json && req.query?.part === 'story') {
    try {
      return res.status(200).json({ ok: true, ...(await storyQueueItems()) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  if (json) {
    try {
      return res.status(200).json({ ok: true, ...(await collectDashboard()) });
    } catch (err) {
      return res.status(500).json({ ok: false, error: err.message });
    }
  }
  return html(200, DASHBOARD_HTML);
}
