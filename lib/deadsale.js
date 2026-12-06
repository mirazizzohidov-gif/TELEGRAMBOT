// 💤 Yotib qolgan tovarga aksiya: har kuni (DEADSALE_AT, standart 12:30 — 📦 Ombor 12:00 da yangilangandan keyin) egasiga D guruhdan (omborda bor,
// 90 kunda sotilmagan) bir nechta mahsulot taklif qilinadi. Egasi tanlaydi: 5/10/15/20/30%, 1+1, 2+1,
// o'z narxi yoki o'z foizi. Tanlangach — BITO'da chegirma ochiladi va kanal, istoriya, Instagram'ga
// «aksiya» posti navbatga qo'yiladi. Muddat tugagach (DEADSALE_DAYS, standart 7) chegirma BITO'dan o'chiriladi.
import { bitoPost, findPrice, getProductById, imageUrl, productImage, productStock, toItem } from './bito.js';
import { channel2Owner } from './channel2.js';
import { igFromSource } from './ig.js';
import * as db from './store.js';
import { tg } from './telegram.js';
import { errText } from './util.js';

const TZ = 5 * 3600000;
const DAY = 86400000;
const ORG = () => process.env.BITO_ORG_ID || '6a326b64864f8e1866f45167';
const SOM = '6a326b61864f8e1866f44dc5';
const DAYS = () => Number(process.env.DEADSALE_DAYS) || 7;
const COUNT = () => Number(process.env.DEADSALE_COUNT) || 3;
export const DEADSALE_AT = () => process.env.DEADSALE_AT || '12:30';
const ACTIVE = () => `${db.K.flag('deadsale')}:active`; // hash pid -> { discount_id, until, kind, value, name }
const SEEN = (pid) => `${db.K.flag('deadsale')}:seen:${pid}`;
const fmt = (v) => Math.round(Number(v) || 0).toLocaleString('ru-RU').replace(/,/g, ' ');
const dmy = (ms) => new Date(ms + TZ).toISOString().slice(0, 10).split('-').reverse().slice(0, 2).join('.');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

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
      { text: "🚫 Bunga taklif qilma", callback_data: `dz:x:${pid}` },
    ],
  ],
});

// D guruhdan taklif qilinmaganlar (📦 Ombor hisobidan)
async function candidates() {
  const stat = await db.redis().get(`${db.K.flag('bitostat')}:v1`).catch(() => null);
  const list = stat?.dead?.list || [];
  const active = (await db.redis().hgetall(ACTIVE()).catch(() => null)) || {};
  const out = [];
  for (const x of list) {
    if (!x.pid || active[x.pid]) continue;
    if (await db.redis().get(SEEN(x.pid)).catch(() => null)) continue;
    out.push(x);
  }
  return out;
}

export async function sendOffer(x, chat = channel2Owner()) {
  const p = await getProductById(x.pid);
  const price = await findPrice(x.pid).catch(() => 0);
  if (!p || !productImage(p) || !(price > 0) || productStock(p) <= 0) {
    await db.redis().set(SEEN(x.pid), 1, { ex: 30 * DAY / 1000 }).catch(() => {});
    return false;
  }
  const cost = Number(x.c1) || 0;
  const caption = [
    '💤 <b>Yotib qolgan tovar — aksiya qilamizmi?</b>',
    '',
    `🛍 ${esc(p.name)}`,
    `🔢 SKU: ${esc(p.sku)} · ${esc(x.cat || '')}`,
    `💰 Narxi: ${fmt(price)} so'm${cost ? ` · tannarx ${fmt(cost)}` : ''}`,
    `📦 Omborda: ${fmt(productStock(p))} dona — ${cost ? `${fmt(cost * productStock(p))} so'm qotib turibdi` : ''}`,
    '⏳ 90 kunda bitta ham sotilmagan',
    '',
    `Tanlang — BITO'da chegirma ochiladi va kanal, istoriya, Instagram'ga ${DAYS()} kunlik aksiya posti chiqadi.`,
    cost ? `ℹ️ Tannarxgacha: −${Math.max(0, Math.floor((1 - cost / price) * 100))}% gacha zararsiz.` : '',
  ].filter((l) => l !== '').join('\n');
  await tg('sendPhoto', { chat_id: chat, photo: imageUrl(productImage(p)), caption, parse_mode: 'HTML', reply_markup: kb(x.pid) });
  await db.redis().set(SEEN(x.pid), 1, { ex: (30 * DAY) / 1000 }).catch(() => {});
  return true;
}

export async function sendOffers(n = COUNT()) {
  const list = await candidates();
  if (!list.length) return 0;
  let sent = 0;
  for (const x of list) {
    if (sent >= n) break;
    try {
      if (await sendOffer(x)) sent++;
    } catch (e) {
      console.error(`deadsale offer ${x.pid}: ${errText(e)}`);
    }
  }
  console.log(`deadsale: ${sent} offers`);
  return sent;
}

// BITO chegirmasi: percent | cash (summa) | manual (1+1, 2+1 — kassir qo'lda qo'llaydi)
async function createDiscount(p, { kind, value }) {
  const now = Date.now();
  const promo = kind === 'promo';
  const body = {
    name: `Aksiya: ${promo ? (value === 11 ? '1+1' : '2+1') : kind === 'percent' ? `-${value}%` : `-${fmt(value)}`} ${p.name}`.slice(0, 120),
    organization_ids: [ORG()],
    target_type: 'product',
    is_manual: promo,
    auto_attach: !promo,
    apply_type: promo || kind === 'percent' ? 'percent' : 'cash',
    value: promo ? (value === 11 ? 50 : 33.33) : value,
    live_type: 'forever',
    assign_type: 'specific',
    currency_id: SOM,
    starting_date: new Date(now).toISOString(),
    ending_date: new Date(now + DAYS() * DAY).toISOString(),
    is_all_categories: false,
    category_ids: [],
    nested_category_ids: [],
    item_added_ids: [String(p._id)],
    customer_ids: [],
    customer_category_ids: [],
    nested_customer_category_ids: [],
    state: 'active',
  };
  const d = await bitoPost('/discount/create', body);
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

// Tanlov qabul qilindi: chegirma + postlar
export async function applyOffer(pid, choice) {
  const p = await getProductById(pid);
  const base = await findPrice(pid);
  if (!p || !(base > 0)) throw new Error("mahsulot yoki narxi topilmadi");
  let price = base;
  let promo = null;
  if (choice.kind === 'percent') price = Math.round((base * (1 - choice.value / 100)) / 1000) * 1000 || Math.round(base * (1 - choice.value / 100));
  if (choice.kind === 'cash') price = base - choice.value;
  if (choice.kind === 'promo') promo = choice.value === 11 ? '1+1' : '2+1';
  if (!(price > 0)) throw new Error("narx 0 dan kichik bo'lib qoldi");
  // BITO'da foizni aniq narxga aylantirib — summa chegirmasi (kassada aynan shu narx)
  const disc = choice.kind === 'percent' ? { kind: 'cash', value: base - price } : choice;
  let discountId = '';
  let bitoError = null;
  try {
    discountId = await createDiscount(p, disc);
  } catch (e) {
    bitoError = e.details?.message || errText(e);
  }
  const until = Date.now() + DAYS() * DAY;
  const item = toItem(p, promo ? { price: base, old_price: null } : { price, old_price: base }, 'discount', { promo, until, discount_key: `dz:${pid}:${Date.now()}` });
  const s = await db.getSettingsSafe();
  await db.enqueue([item]);
  await db.enqueueStories([item]);
  await igFromSource([item], s).catch((e) => console.error(`deadsale ig: ${errText(e)}`));
  await db.redis().hset(ACTIVE(), { [pid]: { discount_id: discountId, until, kind: choice.kind, value: choice.value, name: p.name, price, base } });
  console.log(`deadsale: ${p.sku} ${choice.kind} ${choice.value} -> ${price} (bito ${discountId || 'xato: ' + bitoError})`);
  return { p, base, price, promo, until, discountId, bitoError };
}

// muddati tugaganlarni BITO'dan olib tashlash (har tick'da)
export async function expireOffers() {
  const all = (await db.redis().hgetall(ACTIVE()).catch(() => null)) || {};
  for (const [pid, v] of Object.entries(all)) {
    if (!v || Date.now() < Number(v.until)) continue;
    try {
      if (v.discount_id) await removeDiscount(v.discount_id);
      await db.redis().hdel(ACTIVE(), pid);
      await tg('sendMessage', { chat_id: channel2Owner(), text: `⌛ Aksiya tugadi: ${v.name}\nBITO'dagi chegirma olib tashlandi, narx yana ${fmt(v.base)} so'm.` }).catch(() => {});
    } catch (e) {
      if (!v.warned) {
        await db.redis().hset(ACTIVE(), { [pid]: { ...v, warned: true } });
        await tg('sendMessage', { chat_id: channel2Owner(), text: `⚠️ Aksiya muddati tugadi, lekin BITO'dagi chegirmani o'chira olmadim: ${v.name}\nBITO → Chegirmalar'dan qo'lda o'chiring («Aksiya: …»).\n${errText(e).slice(0, 200)}` }).catch(() => {});
      }
    }
  }
}

const choiceText = (c) => (c.kind === 'promo' ? (c.value === 11 ? '1+1' : '2+1') : c.kind === 'percent' ? `−${c.value}%` : `−${fmt(c.value)} so'm`);

async function done(cb, r, c) {
  const lines = [
    `✅ <b>Aksiya qo'yildi: ${choiceText(c)}</b>`,
    `🛍 ${esc(r.p.name)}`,
    r.promo ? `🎁 ${r.promo}: ${r.promo === '1+1' ? '2 ta olsa — 1 tasi sovg\'a' : '3 ta olsa — 1 tasi sovg\'a'} (kassada «Aksiya: ${r.promo}» chegirmasini qo'lda tanlaysiz)` : `💰 ${fmt(r.base)} → <b>${fmt(r.price)}</b> so'm`,
    `⏳ ${dmy(r.until)} gacha`,
    r.bitoError ? `⚠️ BITO'da chegirma ochilmadi: ${esc(r.bitoError).slice(0, 200)} — BITO'da qo'lda qo'ying.` : "✅ BITO'da chegirma ochildi",
    '📣 Kanal, istoriya va Instagram navbatiga qo\'yildi.',
  ];
  await tg('editMessageCaption', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, caption: lines.join('\n'), parse_mode: 'HTML' }).catch(() => {});
}

// "dz:..." tugmalari
export async function deadsaleCallback(cb) {
  const [, act, pid, v] = String(cb.data).split(':');
  const ans = (text, alert = false) => tg('answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: alert }).catch(() => {});
  const chat = cb.message?.chat.id;
  try {
    if (act === 'n' || act === 'x') {
      if (act === 'x') await db.redis().set(SEEN(pid), 1, { ex: 365 * 86400 }).catch(() => {});
      await tg('editMessageReplyMarkup', { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      await ans(act === 'x' ? "Bu mahsulot boshqa taklif qilinmaydi" : 'Keyingisi');
      const [next] = await candidates();
      if (next) await sendOffer(next, chat);
      else await tg('sendMessage', { chat_id: chat, text: "Hozircha boshqa taklif yo'q (📦 Ombor → 🔄 yangilansa, ro'yxat yangilanadi)." });
      return;
    }
    if (act === 'c') {
      await db.setPending(cb.from.id, { type: 'deadsale', pid, msg: cb.message.message_id, chat });
      await ans();
      await tg('sendMessage', { chat_id: chat, text: "✍️ Yozing:\n• foiz — masalan 25% \n• yoki yangi narx — masalan 99000\n\nBekor qilish: /cancel" });
      return;
    }
    const c = act === 'p' ? { kind: 'percent', value: Number(v) } : { kind: 'promo', value: Number(v) };
    await ans('⏳ BITO va postlar…');
    await tg('editMessageReplyMarkup', { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    await done(cb, await applyOffer(pid, c), c);
  } catch (e) {
    await ans(`Xato: ${errText(e)}`.slice(0, 190), true);
  }
}

// "✍️ Boshqa narx/foiz" javobi
export async function deadsaleText(msg, pend) {
  await db.clearPending(msg.from.id);
  const t = String(msg.text || '').replace(/\s/g, '');
  if (/^\/cancel/.test(t)) return tg('sendMessage', { chat_id: msg.chat.id, text: 'Bekor qilindi.' });
  const pctm = /^(\d{1,2}(?:[.,]\d+)?)%$/.exec(t);
  const num = Number(t.replace(/[^\d]/g, ''));
  const base = await findPrice(pend.pid);
  let c;
  if (pctm) c = { kind: 'percent', value: Number(pctm[1].replace(',', '.')) };
  else if (num > 0 && num < base) c = { kind: 'cash', value: base - num };
  else return tg('sendMessage', { chat_id: msg.chat.id, text: `❌ Tushunmadim. Foiz (25%) yoki ${fmt(base)} dan kichik narx yozing. Qaytadan «✍️ Boshqa narx/foiz» ni bosing.` });
  try {
    const r = await applyOffer(pend.pid, c);
    await done({ message: { chat: { id: pend.chat }, message_id: pend.msg } }, r, c);
    await tg('sendMessage', { chat_id: msg.chat.id, text: `✅ ${fmt(r.base)} → ${fmt(r.price)} so'm, ${dmy(r.until)} gacha.` });
  } catch (e) {
    await tg('sendMessage', { chat_id: msg.chat.id, text: `❌ ${errText(e)}` });
  }
}
