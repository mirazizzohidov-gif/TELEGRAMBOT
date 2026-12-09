// 🔥 Aksiya (yotib qolgan tovar): 📦 Ombor'dagi D guruh — omborda bor, 90 kunda sotilmagan.
// Dashboard "🔥 Aksiya" bo'limida egasi tanlaydi: −5…30%, 1+1, 2+1, o'z narxi → aksiya NAVBATIGA tushadi.
// Navbatdan kuniga per_day ta (from–to oralig'ida teng) chiqadi: AYNAN chiqish paytida BITO'da chegirma ochiladi
// va Telegram kanal, istoriya, Instagram, YouTube'ga post ketadi. Muddat (days) postdan boshlab sanaladi,
// tugagach chegirma BITO'dan o'chiriladi. Yangi kelgan mahsulotlar navbatiga aralashmaydi.
// Botga kunlik taklif (bot_offers) — ixtiyoriy, standart o'chiq.
import { bitoPost, findPrice, getProductById, imageUrl, productImage, productStock, toItem } from './bito.js';
import { channel2Owner } from './channel2.js';
import { igCfg, igImageUrl, igPublishNow, igVideoUrl } from './ig.js';
import { postItemsNow, postStoryToAll } from './poster.js';
import { ytUploadNow } from './youtube.js';
import * as db from './store.js';
import { tg } from './telegram.js';
import { errText } from './util.js';
import { makePromoImage, lastAiError } from './promoimg.js';
import { costMap } from './costs.js';

const TZ = 5 * 3600000;
const DAY = 86400000;
const ORG = () => process.env.BITO_ORG_ID || '6a326b64864f8e1866f45167';
const SOM = '6a326b61864f8e1866f44dc5';
// nets: qaysi joyga chiqadi (✈️ kanal posti, 📸 Telegram istoriya, 📷 Instagram post, 📷 Instagram istoriya, ▶️ YouTube)
export const DS_NETS = { tg_post: true, tg_story: true, ig_post: true, ig_story: true, yt: true };
export const DS_DEFAULTS = { days: 3, per_day: 4, from: '10:00', to: '21:00', offers: 3, bot_offers: false, img_on: true, img_style: 5, nets: DS_NETS, album_on: true, album_day: 5, album_at: '11:00', top10_on: true, notify_chat: '', ai_prompt: '' };
let cfgCache = { ...DS_DEFAULTS };
export const dsCfg = (s) => ({ ...DS_DEFAULTS, ...(s?.deadsale || {}), nets: { ...DS_NETS, ...(s?.deadsale?.nets || {}) } });
const DAYS = () => Number(cfgCache.days) || 7;
const F = () => db.K.flag('deadsale');
const Q = () => `${F()}:q`; // navbat: [{ pid, choice, name, sku, img, base, price, at }]
const LAST = () => `${F()}:last`;
const ACTIVE = () => `${F()}:active`; // hash pid -> { discount_id, until, kind, value, name, price, base, img, posted_at }
const HIST = () => `${F()}:hist`; // tugaganlar (oxirgi 100)
const SEEN = (pid) => `${F()}:seen:${pid}`;
export const DEADSALE_AT = () => process.env.DEADSALE_AT || '12:30';
const fmt = (v) => Math.round(Number(v) || 0).toLocaleString('ru-RU').replace(/,/g, ' ');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const hm = (t) => {
  const [h, m] = String(t).split(':').map(Number);
  return h * 60 + (m || 0);
};
export const choiceText = (c) => (c.kind === 'promo' ? (c.value === 11 ? '1+1' : '2+1') : c.kind === 'percent' ? `−${c.value}%` : `−${fmt(c.value)} so'm`);
const loadCfg = async () => (cfgCache = dsCfg(await db.getSettingsSafe()));
const queue = async () => (await db.redis().lrange(Q(), 0, -1).catch(() => [])) || [];
const active = async () => (await db.redis().hgetall(ACTIVE()).catch(() => null)) || {};
const jobPid = (j) => String(j?.pid || j?.product_id || '');
// navbatdan bitta mahsulotni olib tashlash (ro'yxatni qayta yozib — JSON ko'rinishiga bog'liq emas)
async function dropJob(pid) {
  const q = await queue();
  const rest = q.filter((j) => jobPid(j) !== pid);
  if (rest.length === q.length) return false;
  await db.redis().del(Q());
  if (rest.length) await db.redis().rpush(Q(), ...rest);
  return true;
}

function priceFor(base, c) {
  if (c.kind === 'percent') return Math.round((base * (1 - c.value / 100)) / 1000) * 1000 || Math.round(base * (1 - c.value / 100));
  if (c.kind === 'cash') return base - c.value;
  return base;
}

// ---------- nomzodlar (D guruh, 📦 Ombor hisobidan) ----------
const stat = () => db.redis().get(`${db.K.flag('bitostat')}:v1`).catch(() => null);

export async function candidates(limit = 1000) {
  const st = await stat();
  const list = st?.dead?.list || [];
  const act = await active();
  const inQ = new Set((await queue()).map(jobPid));
  const out = [];
  for (const x of list) {
    if (out.length >= limit) break;
    if (!x.pid || act[x.pid] || inQ.has(x.pid)) continue;
    if (await db.redis().get(SEEN(x.pid)).catch(() => null)) continue;
    out.push(x);
  }
  return out;
}

// ---------- tanlash → navbat ----------
export async function choose(pid, c) {
  await loadCfg();
  if ((await queue()).some((x) => jobPid(x) === pid)) return { ok: false, message: 'Bu mahsulot allaqachon navbatda' };
  if ((await active())[pid]) return { ok: false, message: 'Bu mahsulotda aksiya hozir ham bor' };
  const p = await getProductById(pid);
  const base = await findPrice(pid).catch(() => 0);
  if (!p || !(base > 0)) return { ok: false, message: 'Mahsulot yoki narxi topilmadi' };
  if (productStock(p) <= 0) return { ok: false, message: 'Omborda qolmagan' };
  const price = priceFor(base, c);
  if (!(price > 0)) return { ok: false, message: "Narx 0 dan kichik bo'lib qoldi" };
  await db.redis().rpush(Q(), { pid, choice: c, name: p.name, sku: p.sku, img: productImage(p) ? imageUrl(productImage(p)) : '', base, price, at: Date.now() });
  await db.redis().set(SEEN(pid), 1, { ex: (90 * DAY) / 1000 }).catch(() => {});
  const n = (await queue()).length;
  return { ok: true, message: `✅ Navbatga qo'shildi (${n}-o'rin): ${choiceText(c)}`, n };
}

export async function unqueue(pid) {
  if (!(await dropJob(pid))) return { ok: false, message: "Navbatda yo'q" };
  await db.redis().del(SEEN(pid)).catch(() => {});
  return { ok: true, message: '↩️ Navbatdan olindi' };
}

export async function moveUp(pid) {
  const q = await queue();
  const i = q.findIndex((j) => jobPid(j) === pid);
  if (i <= 0) return { ok: true, message: 'Birinchi turibdi' };
  const [x] = q.splice(i, 1);
  q.unshift(x);
  await db.redis().del(Q());
  await db.redis().rpush(Q(), ...q);
  return { ok: true, message: "⬆️ Birinchiga qo'yildi" };
}

export async function skip(pid, days = 365) {
  await db.redis().set(SEEN(pid), 1, { ex: days * 86400 });
  return { ok: true, message: days >= 365 ? '🚫 Boshqa taklif qilinmaydi' : "⏭ O'tkazib yuborildi" };
}

// ---------- BITO chegirmasi ----------
async function createDiscount(p, c, days) {
  const now = Date.now();
  const promo = c.kind === 'promo';
  const d = await bitoPost('/discount/create', {
    name: `Aksiya: ${choiceText(c)} ${p.name}`.slice(0, 120),
    organization_ids: [ORG()],
    target_type: 'product',
    is_manual: promo, // 1+1, 2+1 — kassir qo'lda tanlaydi
    auto_attach: !promo,
    apply_type: promo ? 'percent' : 'cash',
    value: promo ? (c.value === 11 ? 50 : 33.33) : c.value,
    live_type: 'forever',
    assign_type: 'specific',
    currency_id: SOM,
    starting_date: new Date(now).toISOString(),
    ending_date: new Date(now + days * DAY).toISOString(),
    is_all_categories: false,
    category_ids: [],
    nested_category_ids: [],
    item_added_ids: [String(p._id)],
    customer_ids: [],
    customer_category_ids: [],
    nested_customer_category_ids: [],
    state: 'active',
  });
  return String(d?._id || d?.id || d?.data?._id || '');
}

async function removeDiscount(id) {
  const tried = [];
  for (const [path, b] of [['/discount/delete', { _id: id, id }], ['/discount/delete-by-id', { _id: id, id }]]) {
    try {
      await bitoPost(path, b);
      return true;
    } catch (e) {
      tried.push(`${path}: ${e.details?.message || errText(e)}`);
    }
  }
  throw new Error(tried.join('; '));
}

// ---------- chiqarish: BITO chegirma (shu paytda) + 4 tarmoq ----------
async function postEverywhere(item, s, storyItem = item) {
  const n = dsCfg(s).nets;
  const res = [];
  if (n.tg_post) {
    try {
      const r = await postItemsNow([item], s, { queue: false, count: false });
      res.push(`Telegram ${r.posted.length ? '✅' : '❌ ' + (r.errors?.[0] || '')}`);
    } catch (e) {
      res.push(`Telegram ❌ ${errText(e)}`);
    }
  }
  if (n.tg_story) {
    try {
      await postStoryToAll(storyItem, s);
      res.push('istoriya ✅');
    } catch (e) {
      res.push(`istoriya ❌ ${errText(e)}`);
    }
  }
  // navbatsiz — darhol (Instagram post/istoriya, keyin YouTube video)
  if (n.ig_post || n.ig_story) {
    try {
      res.push(...(await igPublishNow(item, s, { post: n.ig_post, story: n.ig_story, storyItem })));
    } catch (e) {
      res.push(`Instagram ❌ ${errText(e)}`);
    }
  }
  if (n.yt) res.push(await ytUploadNow(item, igVideoUrl(item, igCfg(s, 'a'), s), s).catch((e) => `YouTube ❌ ${errText(e)}`));
  return res.length ? res : ["⚠️ Hech qaysi joy belgilanmagan (⚙️ Sozlash)"];
}

async function launch(job, s) {
  const days = DAYS();
  // eski format (chegirma tanlanganda ochilgan, navbatda tayyor post) — shunchaki chiqaramiz
  if (!job.choice && job.product_id) {
    const res = await postEverywhere(job, s);
    console.log(`deadsale post (eski) ${job.sku}: ${res.join(', ')}`);
    return { ok: true, res };
  }
  const p = await getProductById(job.pid);
  if (!p || productStock(p) <= 0) {
    console.log(`deadsale skip ${job.sku}: omborda yo'q`);
    return { skipped: true };
  }
  const base = await findPrice(job.pid).catch(() => job.base);
  const c = job.choice;
  const price = priceFor(base, c);
  // foiz → aniq narxga aylantirib, summa chegirmasi (kassada aynan shu narx chiqadi)
  const disc = c.kind === 'percent' ? { kind: 'cash', value: base - price } : c;
  let discountId = '';
  let bitoError = null;
  try {
    discountId = await createDiscount(p, disc, days);
  } catch (e) {
    bitoError = e.details?.message || errText(e);
  }
  const until = Date.now() + days * DAY;
  const promo = c.kind === 'promo' ? choiceText(c) : null;
  const item = toItem(p, promo ? { price: base, old_price: null } : { price, old_price: base }, 'discount', { promo, until, discount_key: `dz:${job.pid}:${Date.now()}` });
  // 🖼 aksiya dizayni: post 1:1 va istoriya 9:16 (4 lyuks dizayn; avto — dekabrda yangi yil)
  let storyUrl = null;
  if (cfgCache.img_on !== false) {
    try {
      const badge = promo || `−${Math.round((1 - price / base) * 100)}%`;
      const pi = await makePromoImage(item.image_url, { till: until, badge, style: Number(cfgCache.img_style) || 0, aiPrompt: cfgCache.ai_prompt, price: fmt(price), old: promo ? '' : fmt(base), name: p.sku || job.pid });
      if (pi?.url) item.image_url = pi.url;
      storyUrl = pi?.story || null;
      if (pi && pi.style !== 5 && lastAiError) await tg('sendMessage', { chat_id: channel2Owner(), text: `⚠️ AI dizayn chiqmadi (${p.name}), oddiy dizayn bilan joylandi.\nSabab: ${lastAiError}` }).catch(() => {});
    } catch (e) {
      console.error(`promo img ${p.sku}: ${errText(e)}`);
    }
  }
  const res = await postEverywhere(item, s, storyUrl ? { ...item, image_url: storyUrl } : item);
  await db.redis().hset(ACTIVE(), {
    [job.pid]: { discount_id: discountId, bito_error: bitoError, promo_img: item.image_url, promo, until, kind: c.kind, value: c.value, name: p.name, sku: p.sku, img: job.img, price, base, posted_at: Date.now(), res: res.join(' · ') },
  });
  console.log(`deadsale post ${p.sku} ${choiceText(c)}: ${res.join(', ')}; bito ${discountId || 'xato: ' + bitoError}`);
  await notifyKassa(
    promo
      ? `🔥 <b>Yangi aksiya: ${promo}</b>\n🛍 ${esc(p.name)} (SKU ${esc(p.sku)})\n💰 ${fmt(base)} so'm — ${promo === '1+1' ? "2 ta olsa 1 tasi sovg'a" : "3 ta olsa 1 tasi sovg'a"}\n🧾 Kassada chegirmani qo'lda tanlang: «Aksiya: ${promo}»\n⏳ ${new Date(until + TZ).toISOString().slice(0, 10).split('-').reverse().join('.')} gacha\n\n🔄 <b>Kassada YANGILASH tugmasini bosing!</b>`
      : `🔥 <b>Yangi aksiya</b>\n🛍 ${esc(p.name)} (SKU ${esc(p.sku)})\n💰 <s>${fmt(base)}</s> → <b>${fmt(price)} so'm</b> (−${Math.round((1 - price / base) * 100)}%)\n⏳ ${new Date(until + TZ).toISOString().slice(0, 10).split('-').reverse().join('.')} gacha\n\n🔄 <b>Kassada YANGILASH tugmasini bosing!</b>`,
  );
  if (bitoError) {
    await tg('sendMessage', { chat_id: channel2Owner(), text: `⚠️ Aksiya posti chiqdi, lekin BITO'da chegirma ochilmadi: ${p.name}\nBITO'da qo'lda qo'ying (${promo || fmt(price) + " so'm"}).\n${String(bitoError).slice(0, 200)}` }).catch(() => {});
  }
  return { ok: true, res, bitoError };
}

// navbat: [from, to] oralig'ida kuniga per_day ta, teng oraliq bilan (srvTick har 5 daqiqada)
export async function promoTick(s) {
  const c = (cfgCache = dsCfg(s));
  const local = new Date(Date.now() + TZ);
  const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (mins < hm(c.from) || mins >= hm(c.to)) return;
  if (!(await db.redis().llen(Q()).catch(() => 0))) return;
  const day = local.toISOString().slice(0, 10);
  const last = (await db.redis().get(LAST()).catch(() => null)) || {};
  const done = last.day === day ? Number(last.n) || 0 : 0;
  if (done >= Number(c.per_day)) return;
  const gap = ((hm(c.to) - hm(c.from)) / Math.max(1, Number(c.per_day))) * 60000;
  if (last.at && Date.now() - last.at < gap) return;
  const job = await db.redis().lpop(Q());
  if (!job) return;
  await db.redis().set(LAST(), { day, n: done + 1, at: Date.now() });
  await launch(job, s);
}

// "🚀 Hozir chiqarish" (kunlik songa kiradi)
export async function postNow(pid) {
  const s = await db.getSettingsSafe();
  cfgCache = dsCfg(s);
  const job = (await queue()).find((j) => jobPid(j) === pid);
  if (!job) return { ok: false, message: 'Navbatda topilmadi' };
  await dropJob(pid);
  const day = new Date(Date.now() + TZ).toISOString().slice(0, 10);
  const last = (await db.redis().get(LAST()).catch(() => null)) || {};
  await db.redis().set(LAST(), { day, n: (last.day === day ? Number(last.n) || 0 : 0) + 1, at: Date.now() });
  // fonda: Telegram tez, Instagram 20–60 s, YouTube video 1–2 daqiqa — telefon so'rovni uzmasin
  launch(job, s).catch((e) => console.error(`deadsale now: ${errText(e)}`));
  return { ok: true, message: "🚀 Chiqarilmoqda: BITO chegirma, Telegram kanal va istoriya, Instagram, YouTube — 1–2 daqiqada «🔥 Faol»da natija ko'rinadi" };
}

// 🔔 kassa guruhiga xabar (POS yangi chegirmani faqat 🔄 yangilagandan keyin oladi)
async function notifyKassa(text) {
  const chat = cfgCache.notify_chat;
  if (!chat) return;
  await tg('sendMessage', { chat_id: chat, text, parse_mode: 'HTML' }).catch((e) => console.error(`kassa notify: ${errText(e)}`));
}

// ---------- tugatish ----------
async function finish(pid, v, why) {
  if (v.discount_id) await removeDiscount(v.discount_id);
  await db.redis().hdel(ACTIVE(), pid);
  await db.redis().lpush(HIST(), { ...v, pid, ended_at: Date.now(), why });
  await db.redis().ltrim(HIST(), 0, 99);
}

export async function stopNow(pid) {
  const v = (await active())[pid];
  if (!v) return { ok: false, message: 'Faol aksiya topilmadi' };
  try {
    await finish(pid, v, "to'xtatildi");
    await loadCfg();
    await notifyKassa(`⏹ <b>Aksiya to'xtatildi</b>\n🛍 ${esc(v.name)}\n💰 Narx yana ${fmt(v.base)} so'm\n\n🔄 <b>Kassada YANGILASH tugmasini bosing!</b>`);
    return { ok: true, message: "⏹ To'xtatildi, BITO'dagi chegirma olib tashlandi" };
  } catch (e) {
    return { ok: false, message: `BITO'dagi chegirmani o'chira olmadim — BITO → Chegirmalar'dan «Aksiya: …» ni qo'lda o'chiring. ${errText(e).slice(0, 150)}` };
  }
}

export async function expireOffers() {
  await loadCfg();
  for (const [pid, v] of Object.entries(await active())) {
    if (!v || Date.now() < Number(v.until)) continue;
    try {
      await finish(pid, v, 'muddat tugadi');
      await notifyKassa(`⌛ <b>Aksiya tugadi</b>\n🛍 ${esc(v.name)}\n💰 Narx yana ${fmt(v.base)} so'm\n\n🔄 <b>Kassada YANGILASH tugmasini bosing!</b>`);
      await tg('sendMessage', { chat_id: channel2Owner(), text: `⌛ Aksiya tugadi: ${v.name}\nBITO'dagi chegirma olib tashlandi, narx yana ${fmt(v.base)} so'm.` }).catch(() => {});
    } catch (e) {
      if (!v.warned) {
        await db.redis().hset(ACTIVE(), { [pid]: { ...v, warned: true } });
        await tg('sendMessage', { chat_id: channel2Owner(), text: `⚠️ Aksiya muddati tugadi, lekin BITO'dagi chegirmani o'chira olmadim: ${v.name}\nBITO → Chegirmalar'dan «Aksiya: …» ni qo'lda o'chiring.\n${errText(e).slice(0, 200)}` }).catch(() => {});
      }
    }
  }
}

// 🎁 1+1 / 2+1 hisob-kitobi: mijoz 2 (3) ta oladi, 1 (2) tasi uchun to'laydi.
// Foyda = to'lov − tannarx; faqat foyda MIN_PROMO_MARGIN (to'lovning %) dan katta bo'lsa ruxsat.
const MIN_PROMO_MARGIN = () => Number(process.env.MIN_PROMO_MARGIN ?? 10);
export function promoCalc(price, cost, qty) {
  const r = Number(price) || 0;
  const c1 = Number(cost) || 0;
  const out = {};
  for (const [v, take, pay] of [[11, 2, 1], [21, 3, 2]]) {
    const revenue = r * pay;
    const profit = c1 > 0 ? revenue - c1 * take : null;
    const margin = profit != null && revenue > 0 ? Math.round((profit / revenue) * 100) : null;
    out[v] = { take, pay, revenue, profit, margin, ok: profit != null && margin >= MIN_PROMO_MARGIN() && Number(qty) >= take };
  }
  return out;
}

// ---------- dashboard ----------
const thumb = (u) => (u && /^https?:\/\//.test(u) && !/\/api\/igimg\?/.test(u) ? igImageUrl(u, 'thumb') : u || '');
const IMG = () => `${F()}:img`; // hash pid -> rasm (📦 Ombor hisobida rasm bo'lmagan eski keshlar uchun)
async function fillImages(list) {
  const need = list.filter((x) => !x.img && x.pid);
  if (need.length) {
    const known = (await db.redis().hgetall(IMG()).catch(() => null)) || {};
    const miss = [];
    for (const x of need) known[x.pid] ? (x.img = known[x.pid]) : miss.push(x);
    await Promise.all(
      miss.slice(0, 30).map(async (x) => {
        const p = await getProductById(x.pid).catch(() => null);
        x.img = p && productImage(p) ? imageUrl(productImage(p)) : '';
        if (x.img) await db.redis().hset(IMG(), { [x.pid]: x.img }).catch(() => {});
      }),
    );
  }
  return list.map((x) => ({ ...x, img: thumb(x.img) }));
}
export async function dsView(s, { offset = 0, limit = 30, q = '', mode = '' } = {}) {
  const c = dsCfg(s);
  const st = await stat();
  let cand = (await candidates()).map((x) => ({ ...x, pc: promoCalc(x.r1, x.c1, x.qty) }));
  // 🎁 bo'limi: faqat 1+1 yoki 2+1 foydali chiqadiganlar, eng foydalisi birinchi
  if (mode === 'promo') cand = cand.filter((x) => x.pc[11].ok || x.pc[21].ok).sort((a, b) => Math.max(b.pc[11].ok ? b.pc[11].margin : -1, b.pc[21].ok ? b.pc[21].margin : -1) - Math.max(a.pc[11].ok ? a.pc[11].margin : -1, a.pc[21].ok ? a.pc[21].margin : -1));
  if (q) {
    const t = String(q).toLowerCase();
    cand = cand.filter((x) => String(x.name).toLowerCase().includes(t) || String(x.sku).includes(t) || String(x.cat).toLowerCase().includes(t));
  }
  const qq = await queue();
  const act = Object.entries(await active()).map(([pid, v]) => ({ pid, ...v, until: Number(v.until) })).sort((a, b) => a.until - b.until);
  const hist = (await db.redis().lrange(HIST(), 0, 19).catch(() => [])) || [];
  const last = (await db.redis().get(LAST()).catch(() => null)) || {};
  const today = new Date(Date.now() + TZ).toISOString().slice(0, 10);
  const posted = last.day === today ? Number(last.n) || 0 : 0;
  const per = Math.max(1, Number(c.per_day));
  return {
    ok: true,
    cfg: c,
    groups: (await db.listGroups().catch(() => [])).filter((g) => ['member', 'administrator', 'creator'].includes(g.status)).map((g) => ({ id: g.id, title: g.title })),
    stat_at: st?.at || null,
    dead: st?.dead ? { kinds: st.dead.kinds, cost: st.dead.cost, units: st.dead.units } : null,
    total: cand.length,
    offset,
    candidates: await fillImages(cand.slice(offset, offset + limit)),
    // navbatdagi har biri qaysi kuni chiqadi: 0 — bugun, 1 — ertaga ...
    queue: qq.map((x, i) => ({
      pid: jobPid(x),
      name: x.name,
      sku: x.sku,
      img: thumb(x.img || x.image_url || ''),
      base: x.base ?? x.old_price,
      price: x.price,
      choice: x.choice || (x.promo ? { kind: 'promo', value: x.promo === '1+1' ? 11 : 21 } : { kind: 'cash', value: (x.old_price || 0) - (x.price || 0) }),
      eta_day: Math.floor((i + posted) / per),
    })),
    active: act.map((x) => ({ ...x, img: thumb(x.img) })),
    hist: hist.map((x) => ({ ...x, img: thumb(x.img) })),
    today_posted: posted,
    gap_min: Math.round((hm(c.to) - hm(c.from)) / per),
  };
}

export async function dsSetCfg(body = {}) {
  const s = await db.getSettings();
  const t = (v, d) => (/^\d{1,2}:\d{2}$/.test(String(v || '')) ? String(v) : d);
  const c = dsCfg(s);
  const next = {
    days: Math.min(60, Math.max(1, Number(body.days) || c.days)),
    per_day: Math.min(20, Math.max(1, Number(body.per_day) || c.per_day)),
    offers: Math.min(10, Math.max(1, Number(body.offers) || c.offers)),
    from: t(body.from, c.from),
    to: t(body.to, c.to),
    bot_offers: body.bot_offers === undefined ? c.bot_offers : body.bot_offers === true || body.bot_offers === 'true',
    img_on: body.img_on === undefined ? c.img_on : body.img_on === true || body.img_on === 'true',
    img_style: [0, 1, 2, 3, 4, 5].includes(Number(body.img_style)) ? Number(body.img_style) : c.img_style,
    nets: Object.fromEntries(Object.keys(DS_NETS).map((k) => [k, body.nets && k in body.nets ? body.nets[k] === true || body.nets[k] === 'true' : c.nets[k]])),
    album_on: body.album_on === undefined ? c.album_on : body.album_on === true || body.album_on === 'true',
    top10_on: body.top10_on === undefined ? c.top10_on : body.top10_on === true || body.top10_on === 'true',
    ai_prompt: body.ai_prompt === undefined ? c.ai_prompt : String(body.ai_prompt).trim().slice(0, 2000),
    notify_chat: body.notify_chat === undefined ? c.notify_chat : /^-?\d{5,20}$/.test(String(body.notify_chat)) ? String(body.notify_chat) : '',
  };
  if (hm(next.to) <= hm(next.from)) return { ok: false, message: "Tugash vaqti boshlanishdan keyin bo'lsin" };
  await db.updateSettings({ deadsale: next });
  return { ok: true, message: `✅ Saqlandi: aksiya ${next.days} kun, kuniga ${next.per_day} ta post (${next.from}–${next.to})` };
}

export async function dsAction(action, b = {}) {
  const pid = String(b.pid || '');
  if (!/^[a-f0-9]{24}$/.test(pid)) return { ok: false, message: 'Mahsulot topilmadi' };
  if (action === 'dz_choose') {
    const kind = String(b.kind || '');
    const value = Number(String(b.value).replace(',', '.'));
    let c = null;
    if (kind === 'percent' && value > 0 && value < 90) c = { kind, value };
    if (kind === 'promo' && (value === 11 || value === 21)) {
      // zararga ketmasin: tannarx bo'yicha tekshiramiz
      const cost = (await costMap().catch(() => ({})))[pid] || 0;
      const base = await findPrice(pid).catch(() => 0);
      const pr = await getProductById(pid).catch(() => null);
      const pc = promoCalc(base, cost, pr ? productStock(pr) : 0)[value];
      if (!cost) return { ok: false, message: "Tannarx noma'lum — 1+1 / 2+1 hisobini qilib bo'lmaydi" };
      if (!pc.ok) return { ok: false, message: `${value === 11 ? '1+1' : '2+1'} foydasiz: ${pc.take} ta tannarxi ${fmt(cost * pc.take)}, tushum ${fmt(pc.revenue)} so'm (marja ${pc.margin}%)${productStock(pr || {}) < pc.take ? ` yoki omborda ${pc.take} ta yo'q` : ''}` };
      c = { kind, value };
    }
    if (kind === 'price' && value > 0) {
      const base = await findPrice(pid).catch(() => 0);
      if (!(value < base)) return { ok: false, message: `Yangi narx ${fmt(base)} dan kichik bo'lsin` };
      c = { kind: 'cash', value: base - value };
    }
    if (!c) return { ok: false, message: 'Tanlov xato' };
    return choose(pid, c);
  }
  if (action === 'dz_unqueue') return unqueue(pid);
  if (action === 'dz_up') return moveUp(pid);
  if (action === 'dz_now') return postNow(pid);
  if (action === 'dz_stop') return stopNow(pid);
  if (action === 'dz_skip') return skip(pid, Number(b.days) || 365);
  return { ok: false, message: "Noma'lum amal" };
}

// ---------- ixtiyoriy: botga kunlik taklif (bot_offers) ----------
const kb = (pid) => ({
  inline_keyboard: [
    [5, 10, 15, 20, 30].map((v) => ({ text: `−${v}%`, callback_data: `dz:p:${pid}:${v}` })),
    [
      { text: '🎁 1+1', callback_data: `dz:o:${pid}:11` },
      { text: '🎁 2+1', callback_data: `dz:o:${pid}:21` },
      { text: '✍️ Boshqa narx/foiz', callback_data: `dz:c:${pid}` },
    ],
    [
      { text: '⏭ Keyingisi', callback_data: `dz:n:${pid}` },
      { text: '🚫 Bunga taklif qilma', callback_data: `dz:x:${pid}` },
    ],
  ],
});

export async function sendOffer(x, chat = channel2Owner()) {
  const p = await getProductById(x.pid);
  const price = await findPrice(x.pid).catch(() => 0);
  if (!p || !productImage(p) || !(price > 0) || productStock(p) <= 0) {
    await skip(x.pid, 30);
    return false;
  }
  const cost = Number(x.c1) || 0;
  const caption = [
    '💤 <b>Yotib qolgan tovar — aksiya qilamizmi?</b>',
    '',
    `🛍 ${esc(p.name)}`,
    `🔢 SKU: ${esc(p.sku)} · ${esc(x.cat || '')}`,
    `💰 Narxi: ${fmt(price)} so'm${cost ? ` · tannarx ${fmt(cost)}` : ''}`,
    `📦 Omborda: ${fmt(productStock(p))} dona${cost ? ` — ${fmt(cost * productStock(p))} so'm qotib turibdi` : ''}`,
    '⏳ 90 kunda bitta ham sotilmagan',
    '',
    "Tanlang — aksiya navbatiga tushadi; post chiqqan paytda BITO'da chegirma ochiladi.",
  ].join('\n');
  await tg('sendPhoto', { chat_id: chat, photo: imageUrl(productImage(p)), caption, parse_mode: 'HTML', reply_markup: kb(x.pid) });
  await skip(x.pid, 30);
  return true;
}

export async function sendOffers(n) {
  await loadCfg();
  n ||= Number(cfgCache.offers) || 3;
  let sent = 0;
  for (const x of await candidates(n * 3)) {
    if (sent >= n) break;
    try {
      if (await sendOffer(x)) sent++;
    } catch (e) {
      console.error(`deadsale offer ${x.pid}: ${errText(e)}`);
    }
  }
  return sent;
}

export async function deadsaleCallback(cb) {
  const [, act, pid, v] = String(cb.data).split(':');
  const ans = (text, alert = false) => tg('answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert }).catch(() => {});
  const chat = cb.message?.chat.id;
  const strip = () => tg('editMessageReplyMarkup', { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  try {
    if (act === 'n' || act === 'x') {
      if (act === 'x') await skip(pid, 365);
      await strip();
      await ans(act === 'x' ? 'Boshqa taklif qilinmaydi' : 'Keyingisi');
      const [next] = await candidates(1);
      if (next) await sendOffer(next, chat);
      return;
    }
    if (act === 'c') {
      await db.setPending(cb.from.id, { type: 'deadsale', pid, chat });
      await ans();
      await tg('sendMessage', { chat_id: chat, text: '✍️ Yozing: foiz (masalan 25%) yoki yangi narx (masalan 99000). Bekor qilish: /cancel' });
      return;
    }
    const r = await dsAction('dz_choose', { pid, kind: act === 'p' ? 'percent' : 'promo', value: Number(v) });
    await ans(r.message, !r.ok);
    if (r.ok) await strip();
  } catch (e) {
    await ans(`Xato: ${errText(e)}`.slice(0, 190), true);
  }
}

export async function deadsaleText(msg, pend) {
  await db.clearPending(msg.from.id);
  const t = String(msg.text || '').replace(/\s/g, '');
  if (/^\/cancel/.test(t)) return tg('sendMessage', { chat_id: msg.chat.id, text: 'Bekor qilindi.' });
  const pctm = /^(\d{1,2}(?:[.,]\d+)?)%$/.exec(t);
  const r = pctm
    ? await dsAction('dz_choose', { pid: pend.pid, kind: 'percent', value: pctm[1] })
    : await dsAction('dz_choose', { pid: pend.pid, kind: 'price', value: Number(t.replace(/[^\d]/g, '')) });
  return tg('sendMessage', { chat_id: msg.chat.id, text: r.message });
}

// 🗂 Haftalik aksiya albomi: har juma (album_day, 5) album_at da faol aksiyalar kanallarga bitta albom bo'lib
export async function promoAlbum(s, { test = false } = {}) {
  const act = Object.values(await active()).filter((v) => v && Number(v.until) > Date.now() && (v.promo_img || v.img)).sort((a, b) => Number(a.until) - Number(b.until)).slice(0, 10);
  if (act.length < 2) return { ok: false, message: `Faol aksiya kam (${act.length}) — albom uchun kamida 2 ta kerak` };
  const lines = ['🔥 <b>Bu hafta AKSIYADA</b>', ''];
  act.forEach((v, i) => lines.push(`${i + 1}. ${esc(v.name)} — ${v.kind === 'promo' ? choiceText(v) : `<s>${fmt(v.base)}</s> → <b>${fmt(v.price)}</b> so'm`}`));
  lines.push('', '⏳ Aksiya tugashidan oldin ulgurib qoling!');
  const media = act.map((v, i) => ({ type: 'photo', media: v.promo_img || v.img, ...(i === 0 ? { caption: lines.join('\n').slice(0, 1024), parse_mode: 'HTML' } : {}) }));
  const targets = test ? [{ id: channel2Owner() }] : (s.channels || []).filter((c) => c.active);
  let ok = 0;
  for (const ch of targets) {
    try {
      await tg('sendMediaGroup', { chat_id: ch.id, media });
      ok++;
    } catch (e) {
      console.error(`promo album ${ch.id}: ${errText(e)}`);
    }
  }
  return { ok: ok > 0, message: test ? `✅ Namuna sizga yuborildi (${act.length} ta)` : `✅ Albom ${ok} ta kanalga chiqdi (${act.length} ta aksiya)` };
}

// 👁 Dizayn namunasi: tanlangan dizaynda (1–4) post va istoriya rasmini egasiga Telegram'da yuboradi
async function promoSampleRun(style, { pid = '' } = {}) {
  await loadCfg();
  let p = pid ? await getProductById(pid).catch(() => null) : null;
  if (!p) {
    for (const x of await candidates(15)) {
      const q = await getProductById(x.pid).catch(() => null);
      if (q && productImage(q)) {
        p = q;
        break;
      }
    }
  }
  if (!p || !productImage(p)) return { ok: false, message: "Namuna uchun rasmli mahsulot topilmadi — avval 📦 Ombor → 🔄 Hozir yangilash" };
  const base = (await findPrice(String(p._id)).catch(() => 0)) || 0;
  const now = Date.now();
  const pi = await makePromoImage(imageUrl(productImage(p)), { from: now, till: now + DAYS() * DAY, badge: '−10%', style: Number(style) || 0, aiPrompt: cfgCache.ai_prompt, name: `namuna${style}` });
  if (!pi) return { ok: false, message: "Rasm tayyorlanmadi (server sozlamasi)" };
  const names = { 1: 'Qizil-oltin', 2: "Yorug'", 3: 'Qora-oltin', 4: 'Yangi yil', 5: '🤖 AI' };
  const chat = channel2Owner();
  await tg('sendMediaGroup', {
    chat_id: chat,
    media: [
      { type: 'photo', media: pi.url, caption: `👁 ${pi.style}-dizayn — ${names[pi.style]} (namuna)\n🛍 ${p.name}${base ? `\n💰 ${fmt(base)} → ${fmt(Math.round(base * 0.9))} so'm (−10%)` : ''}\n\n1-rasm: post (1:1), 2-rasm: istoriya (9:16)` },
      { type: 'photo', media: pi.story },
    ],
  });
  if (Number(style) === 5 && pi.style !== 5) await tg('sendMessage', { chat_id: chat, text: `⚠️ AI rasm chiqmadi, oddiy dizayn yuborildi.\nSabab: ${lastAiError || 'noma\'lum'}\n\nGEMINI_API_KEY (dashboard → AI kalitlari) va Google AI Studio'da to'lov (billing) yoqilganini tekshiring.` }).catch(() => {});
  return { ok: true, message: `✅ ${pi.style}-dizayn namunasi Telegram'ingizga yuborildi` };
}

export async function promoSample(style, opts = {}) {
  if (Number(style) !== 5) return promoSampleRun(style, opts);
  // AI rasm ~20–60 soniya: fonda tayyorlanadi (telefon uzoq so'rovni uzib qo'yadi)
  promoSampleRun(style, opts).catch((e) => console.error(`ai sample: ${e.message}`));
  return { ok: true, message: "🤖 AI namuna tayyorlanmoqda — 30–60 soniyada Telegram'ingizga keladi" };
}
