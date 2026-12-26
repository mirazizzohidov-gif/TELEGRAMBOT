// Dashboard "🧪 Probniy Reels": Instagram "trial reels" — avval faqat obuna bo'lmaganlarga ko'rsatiladi.
// Alohida navbat va jadval: «📸 Instagram»dagi oddiy Reels'ga tegmaydi, boshqa tarmoqlarga ham ketmaydi.
// Manba: 1) dashboarddan yuklangan videolar; 2) (yoqilsa) navbat bo'sh paytda bot o'zi mahsulotdan video yasaydi;
// 3) nusxa (cfg.mirror = qabul qiluvchi akkaunt): bot ikkinchi akkauntga oddiy Reels chiqarsa, o'sha video shu
// akkauntga probniy bo'lib ham chiqadi — jadvalsiz, keyingi 5 daqiqalik nazoratda, kuniga ko'pi bilan mirror_max ta.
// Konteynerga trial_params qo'shiladi, share_to_feed yuborilmaydi:
// https://developers.facebook.com/docs/instagram-platform/content-publishing/ (Trial reels)
// server.js har 5 daqiqada (lib/srvops.js srvTick) trialTick'ni chaqiradi.
import { getProductById, priceFor, productImage, productStock, toItem } from './bito.js';
import { igCall, igCaption, igCfg, igMusicPick, igVideoUrl, SLOTS, tokenOf, waitReady, withDesc } from './ig.js';
import { delMediaUrl, mediaRel, selfHosted } from './media.js';
import { notifyAdmins } from './report.js';
import { socLog } from './socsales.js';
import * as db from './store.js';
import { errText, fetchWithTimeout } from './util.js';

export const TRIAL_MAX = 300 * 1024 * 1024; // Instagram: 300 MB gacha
const QUEUE_MAX = 100;
const MAX_TRIES = 3;
const LOCK_SEC = 1200;
const MIRROR_MS = 24 * 3600000; // nusxa shu vaqtda chiqmasa tashlanadi (videodagi narx eskiradi)
const REUSE_DAYS = 60; // bitta mahsulot shu muddatda qayta probniy qilinmaydi
const GRADS = { auto: 'SS_PERFORMANCE', manual: 'MANUAL' };
const DEFAULTS = { on: false, slots: ['a'], per_day: 2, from: '10:00', to: '22:00', grad: 'auto', bot: false, mirror: '', mirror_max: 3 };

const JOBS = () => db.K.flag('igtrial:jobs'); // hash id -> { id, url, size, name, caption, at, slots: { a: { st, tries, msg } } }
const LOG = () => db.K.flag('igtrial:log'); // oxirgi 30 ta: { slot, src, name, sku, link, at }
const STATE = () => db.K.flag('igtrial:st'); // hash slot -> { last_at, retry_at, error }
const USED = () => db.K.flag('igtrial:used'); // hash product_id -> vaqt
const r = () => db.redis();

export const trialCfg = (s) => ({ ...DEFAULTS, ...(s?.ig_trial || {}) });

// ---- jadval ----

const mins = (t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
// oraliq kunlik songa teng bo'linadi: 10:00–22:00 da 2 ta -> 10:00 va 16:00
export const gapMs = (cfg) => ((mins(cfg.to) - mins(cfg.from)) / cfg.per_day) * 60000;
export function isDue(cfg, st, doneToday, now = Date.now()) {
  const local = new Date(now + 5 * 3600000); // Toshkent
  const m = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (m < mins(cfg.from) || m >= mins(cfg.to) || doneToday >= cfg.per_day) return false;
  if (Number(st?.retry_at) > now) return false;
  return now - (Number(st?.last_at) || 0) >= gapMs(cfg) - 5 * 60000; // nazorat 5 daqiqada bir marta
}

// ---- xatolar ----

// Hisobning o'ziga tegishli xato: video aybdor emas, navbatda qoladi. Rad etilgan probniyga Meta alohida kod
// bermagan: "trial" so'zi, ruxsat xatosi (10, 200–299) yoki video kodisiz (2207…) "noto'g'ri parametr" (100).
export function accountError(e) {
  const code = Number(e?.code);
  const msg = e?.message || '';
  if (code === 190 || code === 102) return { wait: 6, text: "Instagram tokeni ishlamayapti — «📸 Instagram» bo'limida yangi token kiriting" };
  if ([4, 9, 17, 32, 613].includes(code) || /publishing limit|rate limit|request limit|too many/i.test(msg)) return { wait: 1, text: 'Instagram limiti — bot keyinroq qayta urinadi' };
  if (/trial/i.test(msg) || code === 10 || (code >= 200 && code <= 299) || (code === 100 && !/^2207/.test(String(e?.subcode || '')))) {
    return { wait: 6, text: "Instagram bu akkauntda probniy Reels'ni qabul qilmadi. Akkaunt ochiq (public) va professional bo'lishi, Instagram ilovasida Reels joylashda «Probniy» (Trial) tugmasi chiqishi kerak" };
  }
  return null;
}

// ---- chiqarish ----

async function publishTrial(slot, cfg, videoUrl, caption) {
  const t = await tokenOf(slot);
  const trial_params = JSON.stringify({ graduation_strategy: GRADS[cfg.grad] || GRADS.auto });
  const c = await igCall('POST', `/${t.user_id}/media`, { media_type: 'REELS', video_url: videoUrl, caption: caption.slice(0, 2200), trial_params, access_token: t.token }, 60000);
  await waitReady(c.id, t.token, { tries: 40, every: 6000 });
  const p = await igCall('POST', `/${t.user_id}/media_publish`, { creation_id: c.id, access_token: t.token }, 40000);
  const m = await igCall('GET', `/${p.id}`, { fields: 'permalink', access_token: t.token }).catch(() => null);
  return { id: p.id, link: m?.permalink || '' };
}

// omborda bor, rasmli, narxli, 60 kunda probniy qilinmagan tasodifiy mahsulot
async function pickProduct() {
  const [stock, used] = await Promise.all([r().hgetall(db.K.stock), r().hgetall(USED())]);
  const old = Date.now() - REUSE_DAYS * 86400000;
  const pids = Object.entries(stock || {}).filter(([pid, x]) => x?.stock > 0 && x.img && !(Number(used?.[pid]) > old)).map(([pid]) => pid);
  for (let i = 0; i < 10 && pids.length; i++) {
    const [pid] = pids.splice(Math.floor(Math.random() * pids.length), 1);
    const p = await getProductById(pid).catch(() => null);
    if (!p || !(productStock(p) > 0) || !productImage(p)) continue;
    const pr = await priceFor(p);
    if (pr.price > 0) return toItem(p, pr, pr.old_price > pr.price ? 'discount' : 'other');
  }
  return null;
}

// readyUrl: nusxa — video tayyor, mahsulot tavsifi va heshteglari ham bor
async function publishProduct(slot, cfg, s, item, readyUrl = null) {
  const ig = igCfg(s, slot);
  if (!readyUrl) {
    await withDesc(item, s, Date.now() + 120000);
    await import('./hashtags.js').then((h) => h.addTags([item], s)).catch(() => {});
  }
  const url = readyUrl || igVideoUrl(item, ig, s, ig.music ? await igMusicPick() : null);
  const warm = await fetchWithTimeout(`${url}&warm=1`, {}, 100000);
  if (!warm.ok) throw new Error(`Video tayyorlanmadi: HTTP ${warm.status}`);
  const out = await publishTrial(slot, cfg, url, igCaption(item, s, ig));
  // avto-javob: izoh / Direct'da shu mahsulot narxi (lib/igdm.js), Post → sotuv
  await r().set(db.K.flag(`igm:${out.id}`), { slot, kind: 'reel', items: [{ pid: item.product_id, sku: item.sku, name: item.name }] }, { ex: 90 * 86400 }).catch(() => {});
  await socLog('igr', [item]).catch(() => {});
  return out;
}

const allJobs = async () => Object.values((await r().hgetall(JOBS())) || {}).sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));

// bitta akkaunt holati yoziladi; hamma akkauntda chiqib bo'lgan video navbatdan va diskdan o'chadi
async function saveSlot(id, slot, patch) {
  const j = await r().hget(JOBS(), id);
  if (!j) return; // shu orada dashboarddan o'chirilgan
  j.slots[slot] = { ...j.slots[slot], ...patch };
  if (Object.values(j.slots).every((x) => x.st === 'ok')) await dropJob(j);
  else await r().hset(JOBS(), { [id]: j });
}
async function dropJob(j) {
  await r().hdel(JOBS(), j.id);
  try {
    delMediaUrl(j.url);
  } catch (e) {
    console.error(`igtrial del: ${errText(e)}`);
  }
}

const setState = async (slot, patch) => r().hset(STATE(), { [slot]: { ...((await r().hget(STATE(), slot)) || {}), ...patch } });

// lib/ig.js: `from` akkauntida oddiy Reels chiqdi — o'sha video qabul qiluvchi akkaunt navbatiga
export async function trialMirror(from, item, url, s) {
  const { mirror: to, mirror_max: max } = trialCfg(s);
  if (!SLOTS.includes(to) || to === from || !(await tokenOf(to))?.token) return null;
  const [jobs, stats] = await Promise.all([allJobs(), db.getStats()]);
  const queued = jobs.filter((j) => j.src === 'mirror' && j.slots[to]?.st === 'wait').length;
  if ((Number(stats[`ig_trial_copy:${to}`]) || 0) + queued >= max) return null; // bugungi son to'ldi
  const id = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await r().hset(JOBS(), { [id]: { id, src: 'mirror', url, item, name: String(item.name || '').slice(0, 120), at: Date.now(), slots: { [to]: { st: 'wait' } } } });
  return id;
}

const nextJob = (jobs, slot) => {
  const mine = jobs.filter((j) => j.slots[slot]?.st === 'wait');
  return mine.find((j) => j.src === 'mirror') || mine[0];
};

// navbatdagi keyingi video: avval nusxa, keyin yuklangan (bo'lmasa va yoqilgan bo'lsa — mahsulotdan)
async function publishNext(slot, cfg, s) {
  const job = nextJob(await allJobs(), slot);
  const mirror = job?.src === 'mirror';
  let item = null;
  try {
    if (!job) {
      item = cfg.bot ? await pickProduct() : null;
      if (!item) return { empty: true };
    }
    const out = mirror ? await publishProduct(slot, cfg, s, job.item, job.url) : job ? await publishTrial(slot, cfg, job.url, job.caption) : await publishProduct(slot, cfg, s, item);
    if (item) await r().hset(USED(), { [item.product_id]: Date.now() });
    // nusxa kunlik son va jadvalga kirmaydi
    await setState(slot, { ...(mirror ? {} : { last_at: Date.now() }), retry_at: 0, error: null });
    await db.incrStat(`ig_trial${mirror ? '_copy' : ''}:${slot}`);
    await r().lpush(LOG(), { slot, src: mirror ? 'mirror' : job ? 'video' : 'bot', name: String(job ? job.name : item.name).slice(0, 120), sku: (item || job.item)?.sku || '', link: out.link, at: Date.now() });
    await r().ltrim(LOG(), 0, 29);
    if (job) await saveSlot(job.id, slot, { st: 'ok', msg: '' });
    console.log(`igtrial ${slot}: ok ${job ? job.name : `sku=${item.sku}`}`);
    return { ok: true };
  } catch (e) {
    const msg = errText(e).slice(0, 300);
    console.error(`igtrial ${slot}: ${msg}`);
    const acc = accountError(e);
    const text = acc ? `${acc.text} (${msg})` : msg;
    await setState(slot, { retry_at: Date.now() + (acc ? acc.wait * 60 : 30) * 60000, error: text });
    if (acc) {
      if (acc.wait > 1 && (await db.once(`igtrialalert:${slot}`, 86400))) {
        await notifyAdmins({ text: `⚠️ 🧪 Probniy Reels (${igCfg(s, slot).label}): ${text}` }).catch(() => {});
      }
    } else if (job) {
      const tries = (job.slots[slot].tries || 0) + 1;
      await saveSlot(job.id, slot, { tries, msg, st: tries >= MAX_TRIES ? 'err' : 'wait' });
    } else if (item) await r().hset(USED(), { [item.product_id]: Date.now() }); // yaroqsiz mahsulotda aylanib qolmasin
    return { ok: false };
  }
}

// force: «▶️ Hozir bitta chiqarish» — jadval va kunlik songa qaramaydi
export async function trialTick(s, { force = false } = {}) {
  if (!db.hasRedis()) return null;
  s ||= await db.getSettings();
  const cfg = trialCfg(s);
  const jobs = [];
  for (const j of await allJobs()) {
    if (j.src !== 'mirror') jobs.push(j);
    else if (Date.now() - j.at > MIRROR_MS || (await r().hget(db.K.stockOut, String(j.item.product_id)))) await dropJob(j); // eskirgan yoki tugagan mahsulot
    else jobs.push(j);
  }
  const due = [];
  for (const slot of SLOTS) {
    if (!(await tokenOf(slot))?.token) continue;
    const mine = cfg.slots.includes(slot);
    const st = await r().hget(STATE(), slot);
    const copy = nextJob(jobs, slot)?.src === 'mirror' && !(Number(st?.retry_at) > Date.now());
    if ((force && mine) || copy || (cfg.on && mine && isDue(cfg, st, Number((await db.getStats())[`ig_trial:${slot}`]) || 0))) due.push(slot);
  }
  if (!due.length || !(await db.lock('igtrial', LOCK_SEC))) return null;
  try {
    const out = {};
    for (const slot of due) out[slot] = await publishNext(slot, cfg, s);
    return out;
  } finally {
    await db.unlock('igtrial');
  }
}

// ---- dashboard ----

export async function trialView() {
  const s = await db.getSettings();
  const [jobs, log, state, stats, running] = await Promise.all([allJobs(), r().lrange(LOG(), 0, 29), r().hgetall(STATE()), db.getStats(), r().get(db.K.flag('lock:igtrial'))]);
  const accounts = [];
  for (const slot of SLOTS) {
    const t = await tokenOf(slot);
    const st = state?.[slot] || {};
    accounts.push({
      slot,
      name: t?.username ? `@${t.username}` : igCfg(s, slot).label,
      connected: Boolean(t?.token),
      today: Number(stats[`ig_trial:${slot}`]) || 0,
      copies: Number(stats[`ig_trial_copy:${slot}`]) || 0,
      error: st.error || null,
      retry_at: Number(st.retry_at) > Date.now() ? st.retry_at : null,
    });
  }
  return { ok: true, cfg: trialCfg(s), accounts, jobs: jobs.map(({ url, item, ...j }) => j), log: log || [], running: Boolean(running), max_mb: TRIAL_MAX / 1048576, can_upload: selfHosted() };
}

export async function trialSetCfg(body = {}) {
  const time = (v, d) => (/^([01]\d|2[0-3]):[0-5]\d$/.test(v) ? v : d);
  const slots = SLOTS.filter((x) => Array.isArray(body.slots) && body.slots.includes(x));
  const cur = trialCfg(await db.getSettings());
  const next = {
    on: Boolean(body.on),
    slots,
    per_day: Math.min(10, Math.max(1, Math.round(Number(body.per_day)) || DEFAULTS.per_day)),
    from: time(body.from, DEFAULTS.from),
    to: time(body.to, DEFAULTS.to),
    grad: body.grad === 'manual' ? 'manual' : 'auto',
    bot: Boolean(body.bot),
    mirror: body.mirror === undefined ? cur.mirror : SLOTS.includes(body.mirror) ? body.mirror : '',
    mirror_max: Math.min(20, Math.max(1, Math.round(Number(body.mirror_max)) || cur.mirror_max)),
  };
  if (!slots.length) return { ok: false, message: 'Kamida bitta akkauntni belgilang' };
  if (next.from >= next.to) return { ok: false, message: "Vaqt noto'g'ri: boshlanishi tugashidan oldin bo'lsin" };
  await db.updateSettings({ ig_trial: next });
  for (const slot of SLOTS) await setState(slot, { retry_at: 0, error: null }); // saqlash — kutmasdan yana urinib ko'rish
  return { ok: true, message: next.on ? `✅ Yoqildi: har kuni ${next.per_day} tadan, ${next.from}–${next.to}` : "✅ Saqlandi. Jadval bo'yicha chiqarish o'chiq" };
}

export async function trialAdd(body = {}) {
  const url = String(body.url || '');
  if (!selfHosted() || !mediaRel(url)?.startsWith('trial/')) return { ok: false, message: 'Video yuklanmadi' };
  const cfg = trialCfg(await db.getSettings());
  if ((await allJobs()).length >= QUEUE_MAX) {
    delMediaUrl(url);
    return { ok: false, message: `Navbatda ${QUEUE_MAX} ta video bor, avval ular chiqsin` };
  }
  const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const job = { id, url, size: Number(body.size) || 0, name: String(body.name || 'video.mp4').slice(0, 120), caption: String(body.caption || '').slice(0, 2200), at: Date.now(), slots: Object.fromEntries(cfg.slots.map((x) => [x, { st: 'wait' }])) };
  await r().hset(JOBS(), { [id]: job });
  return { ok: true, message: "✅ Navbatga qo'yildi" };
}

export async function trialJob(id, op) {
  const j = await r().hget(JOBS(), String(id || ''));
  if (!j) return { ok: false, message: "Navbatda yo'q" };
  if (op === 'del') {
    await dropJob(j);
    return { ok: true, message: "🗑 O'chirildi" };
  }
  for (const x of Object.values(j.slots)) if (x.st === 'err') Object.assign(x, { st: 'wait', tries: 0, msg: '' });
  await r().hset(JOBS(), { [j.id]: j });
  return { ok: true, message: '🔁 Qayta navbatga qo\'yildi' };
}

export async function trialNow() {
  const s = await db.getSettings();
  const cfg = trialCfg(s);
  if (await r().get(db.K.flag('lock:igtrial'))) return { ok: false, message: '⏳ Hozir bittasi chiqarilyapti' };
  const live = await Promise.all(cfg.slots.map(tokenOf));
  if (!live.some((t) => t?.token)) return { ok: false, message: 'Tanlangan akkaunt ulanmagan' };
  if (!cfg.bot && !(await allJobs()).some((j) => cfg.slots.some((x) => j.slots[x]?.st === 'wait'))) return { ok: false, message: "Navbat bo'sh: avval video yuklang" };
  trialTick(s, { force: true }).catch((e) => console.error(`igtrial now: ${errText(e)}`)); // 1–4 daqiqa, sahifa kutmaydi
  return { ok: true, message: '🚀 Chiqarilyapti, 1–4 daqiqa. Natija pastda ko\'rinadi' };
}
