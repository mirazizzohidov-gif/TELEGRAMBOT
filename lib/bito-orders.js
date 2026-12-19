// "📥 BITO buyurtma xabari": a new BITO sale order is sent to the Telegram chats an admin picked.
// Destinations live in settings (bito_order_chats / bito_order_admins), the same store as the rest of
// the admin panel. This does not touch the in-bot "🛒 Buyurtma" flow.

import { bitoGet, bitoPost, formatPrice, getProductById, imageUrl } from './bito.js';
import * as db from './store.js';
import { downloadImage } from './story.js';
import { tg } from './telegram.js';
import { errText, fetchWithTimeout } from './util.js';
import { channel2Owner } from './channel2.js';
import { SOURCES, orderSource } from './ordersweb.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';

const esc = (t) => String(t ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const SECRET_RE = /token|secret|password|api[_-]?key|private/i;

export function parseBitoChatId(text) {
  const t = String(text || '').trim();
  if (/^@[A-Za-z0-9_]{4,}$/.test(t)) return t;
  if (/^-\d{5,}$/.test(t)) return t;
  return '';
}

export function parseBitoAdminId(text) {
  const t = String(text || '').trim();
  return /^\d{4,15}$/.test(t) ? t : '';
}

const asList = (v) => (Array.isArray(v) ? v : []);

export function bitoOrderChats(s) {
  return [...new Set(asList(s?.bito_order_chats).map((x) => String(x?.id || x || '').trim()).filter(Boolean))];
}

export function bitoOrderAdmins(s) {
  return [...new Set(asList(s?.bito_order_admins).map((x) => String(x || '').trim()).filter(Boolean))];
}

export function bitoOrderId(order) {
  const id = order?._id || order?.id || order?.number || order?.uuid || order?.code;
  return id === undefined || id === null || id === '' ? '' : String(id);
}

function customerName(order) {
  const c = order?.customer;
  if (c && typeof c === 'object') {
    return String(c.name || [c.first_name, c.last_name].filter(Boolean).join(' ') || '').trim();
  }
  if (typeof c === 'string') return c.trim();
  return String(order?.customer_name || '').trim();
}

function phoneOf(order) {
  const c = order?.customer && typeof order.customer === 'object' ? order.customer : {};
  const raw = c.phone_number || asList(c.phone_numbers).find(Boolean) || order?.phone || order?.phone_number || '';
  const s = String(raw || '').trim();
  if (!s || SECRET_RE.test(s)) return '';
  return s;
}

function linkOf(order) {
  const c = order?.customer && typeof order.customer === 'object' ? order.customer : {};
  for (const v of [order?.url, order?.link, order?.order_url, c.url, c.link]) {
    const s = String(v || '').trim();
    if (!s || SECRET_RE.test(s)) continue;
    if (/^https?:\/\/\S+$/i.test(s)) return s;
    if (/^t\.me\/\S+$/i.test(s)) return `https://${s}`;
  }
  return '';
}

function sumOf(order) {
  for (const k of ['total_to_pay', 'total_price', 'total_sale', 'total']) {
    const v = order?.[k];
    if (v !== undefined && v !== null && v !== '' && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

function fmtTime(ms) {
  const p = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Tashkent',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(ms);
  const g = (t) => p.find((x) => x.type === t)?.value || '';
  return `${g('day')}.${g('month')}.${g('year')} ${g('hour') === '24' ? '00' : g('hour')}:${g('minute')}`;
}

function timeOf(order) {
  const ms = Date.parse(order?.date || order?.created_at || '');
  return Number.isFinite(ms) ? fmtTime(ms) : '';
}

function itemRows(order) {
  const list = asList(order?.products).length ? order.products : asList(order?.items);
  const rows = [];
  for (const it of list) {
    if (!it || typeof it !== 'object') continue;
    const name = String(it.product?.name || it.name || it.product_name || '').trim();
    const sku = String(it.product?.sku ?? it.sku ?? it.product_sku ?? '').trim();
    const qty = it.amount ?? it.quantity ?? it.qty;
    const hasQty = qty !== undefined && qty !== null && qty !== '' && Number.isFinite(Number(qty));
    if (!name && !hasQty) continue;
    rows.push([name, hasQty ? Number(qty) : null, sku]);
  }
  return rows;
}

// Uzbek HTML message. Missing fields are left out. Only the fields below are read, so tokens and
// other secrets on the payload are never copied in.
export function formatBitoOrder(order) {
  const id = bitoOrderId(order);
  const lines = [`🛒 <b>Yangi BITO buyurtma${id ? ` #${esc(id)}` : ''}</b>`];
  if (typeof order?.note === 'string' && order.note.trim()) {
    const src = orderSource(order.note);
    lines.push(`📍 Qayerdan: <b>${esc(SOURCES[src.src])}</b>${src.ext ? ` #${esc(src.ext)}` : ''}${src.delivery ? ` · ${esc(src.delivery)}` : ''}${src.pay ? ` · 💳 ${esc(src.pay)}` : ''}`);
  }
  const name = customerName(order);
  const phone = phoneOf(order);
  const link = linkOf(order);
  if (name) lines.push('', `👤 Mijoz: ${esc(name)}`);
  else if (phone || link) lines.push('');
  if (phone) lines.push(`📞 ${esc(phone)}`);
  if (link) lines.push(`🔗 ${esc(link)}`);
  const items = itemRows(order);
  if (items.length) {
    lines.push('', '📦 Mahsulotlar:');
    for (const [name, qty, sku] of items) {
      const bit = [name ? esc(name) : '', qty !== null ? `${qty} dona` : ''].filter(Boolean).join(' — ');
      lines.push(`• ${sku ? `[<code>${esc(sku)}</code>] ` : ''}${bit}`);
    }
  }
  const sum = sumOf(order);
  const time = timeOf(order);
  if (sum !== null || time) lines.push('');
  if (sum !== null) lines.push(`💰 Jami: ${formatPrice(sum)} so'm`);
  if (time) lines.push(`🕘 Vaqt: ${time}`);
  return lines.join('\n');
}

export function bitoOrderTargets(s) {
  return [...bitoOrderChats(s), ...bitoOrderAdmins(s)];
}

// Telegram albums hold at most 10 photos. The full order text always goes in sendMessage (caption max is 1024).
export const PHOTO_MAX = 10;
const IMAGE_KEYS = ['image', 'images', 'image_url', 'photo', 'photos', 'file', 'files'];

function orderLines(order) {
  return asList(order?.products).length ? order.products : asList(order?.items);
}

function pushImage(raw, urls, seen, depth = 0) {
  if (urls.length >= PHOTO_MAX || depth > 5 || raw == null || typeof raw === 'boolean' || typeof raw === 'number') return;
  if (Array.isArray(raw)) {
    for (const item of raw) pushImage(item, urls, seen, depth + 1);
    return;
  }
  if (typeof raw === 'object') {
    for (const key of ['url', 'path', 'src', 'file']) {
      if (raw[key] != null) pushImage(raw[key], urls, seen, depth + 1);
    }
    return;
  }
  if (typeof raw !== 'string') return;
  const s = raw.trim();
  if (!s || SECRET_RE.test(s)) return;
  const url = imageUrl(s);
  if (!url || !/^https?:\/\//i.test(url) || SECRET_RE.test(url) || seen.has(url)) return;
  seen.add(url);
  urls.push(url);
}

function walkImages(node, urls, seen, depth = 0) {
  if (!node || typeof node !== 'object' || Array.isArray(node) || depth > 3 || urls.length >= PHOTO_MAX) return;
  for (const key of IMAGE_KEYS) {
    if (node[key] != null) pushImage(node[key], urls, seen);
  }
  if (Array.isArray(node.variants)) {
    for (const variant of node.variants) walkImages(variant, urls, seen, depth + 1);
  }
}

function lineProductId(it) {
  const nested = it?.product && typeof it.product === 'object' ? it.product : {};
  const id = it?.product_id || nested._id || nested.id || nested.product_id || '';
  return String(id || '').trim();
}

// Public BITO file URLs already on the order. Every image on a line counts, not only the first.
// Query strings that look like secrets are skipped and never logged.
export function orderImageUrls(order) {
  const urls = [];
  const seen = new Set();
  for (const it of orderLines(order)) {
    if (!it || typeof it !== 'object') continue;
    walkImages(it, urls, seen);
    if (it.product && typeof it.product === 'object') walkImages(it.product, urls, seen);
    if (urls.length >= PHOTO_MAX) break;
  }
  return urls;
}

// Sale-order lines usually have product_id and no photo. Those photos are loaded from the product.
// A line that already has image URLs is not fetched again.
export async function collectOrderImageUrls(order, loadProduct = getProductById) {
  const urls = [];
  const seen = new Set();
  const loaded = new Map();
  for (const it of orderLines(order)) {
    if (!it || typeof it !== 'object' || urls.length >= PHOTO_MAX) break;
    const before = urls.length;
    walkImages(it, urls, seen);
    if (it.product && typeof it.product === 'object') walkImages(it.product, urls, seen);
    if (urls.length !== before) continue;
    const pid = lineProductId(it);
    if (!pid) continue;
    if (!loaded.has(pid)) {
      try {
        const product = await loadProduct(pid);
        loaded.set(pid, product && typeof product === 'object' ? product : null);
      } catch (e) {
        loaded.set(pid, null);
        console.error(`BITO order photo skipped: ${errText(e)}`);
      }
    }
    const product = loaded.get(pid);
    if (product) walkImages(product, urls, seen);
  }
  return urls.slice(0, PHOTO_MAX);
}

// Buyurtma qatorlarida odatda faqat product_id bo'ladi — SKU (artikul) mahsulotdan olinadi (keshlangan).
export async function addSkus(order, loadProduct = getProductById) {
  for (const it of orderLines(order)) {
    if (!it || typeof it !== 'object') continue;
    if (String(it.product?.sku ?? it.sku ?? '').trim()) continue;
    const pid = lineProductId(it);
    if (!pid) continue;
    try {
      const p = await loadProduct(pid);
      if (p?.sku !== undefined && p.sku !== null && String(p.sku).trim()) {
        it.sku = String(p.sku).trim();
        if (!it.name && !it.product?.name && p.name) it.name = p.name;
      }
    } catch (e) {
      console.error(`BITO order sku skipped: ${errText(e)}`);
    }
  }
  return order;
}

function shortCaption(text) {
  const line = String(text || '').split('\n').find((row) => row.trim()) || '';
  return line.length > 200 ? `${line.slice(0, 197)}…` : line;
}

async function orderPhotos(order) {
  const urls = await collectOrderImageUrls(order);
  const bufs = [];
  for (const url of urls) {
    try {
      const b = await downloadImage(url);
      if (b?.length) bufs.push(b);
    } catch (e) {
      console.error(`BITO order photo skipped: ${errText(e)}`);
    }
  }
  return { urls, bufs: bufs.slice(0, PHOTO_MAX) };
}

async function sendOrderPhotos(chatId, text, buffers) {
  const caption = shortCaption(text);
  if (buffers.length === 1) {
    const form = new FormData();
    form.append('chat_id', String(chatId));
    form.append('photo', new Blob([buffers[0]], { type: 'image/jpeg' }), 'buyurtma.jpg');
    if (caption) {
      form.append('caption', caption);
      form.append('parse_mode', 'HTML');
    }
    await tg('sendPhoto', form);
    return;
  }
  const form = new FormData();
  form.append('chat_id', String(chatId));
  const media = buffers.map((_, i) => {
    const item = { type: 'photo', media: `attach://p${i}` };
    if (i === 0 && caption) {
      item.caption = caption;
      item.parse_mode = 'HTML';
    }
    return item;
  });
  form.append('media', JSON.stringify(media));
  buffers.forEach((buf, i) => form.append(`p${i}`, new Blob([buf], { type: 'image/jpeg' }), `p${i}.jpg`));
  await tg('sendMediaGroup', form);
}

async function deliverOrder(chatId, text, buffers, id = null) {
  if (buffers.length) {
    try {
      await sendOrderPhotos(chatId, text, buffers);
    } catch (e) {
      console.error(`BITO order photo -> ${chatId}: ${errText(e)}`);
    }
  }
  await tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', disable_web_page_preview: true, ...(id ? { reply_markup: ackKb(id) } : {}) });
}

// Every chat gets the full HTML text. Photos, when any downloaded, go with it:
// one photo via sendPhoto, two to ten as one album. A failed album falls back to text for that chat only.
export async function notifyBitoOrder(order, settings) {
  const s = settings || (await db.getSettings());
  await addSkus(order).catch((e) => console.error(`BITO order sku: ${errText(e)}`));
  const text = formatBitoOrder(order);
  const id = bitoOrderId(order);
  const sent = [];
  const failed = [];
  if (s?.bito_order_notify !== true) return { id, text, sent, failed, skipped: 'off' };
  let buffers = [];
  let photoUrls = [];
  try {
    ({ urls: photoUrls, bufs: buffers } = await orderPhotos(order));
  } catch (e) {
    console.error(`BITO order photo ${id || '?'}: ${errText(e)}`);
  }
  for (const chatId of bitoOrderTargets(s)) {
    try {
      await deliverOrder(chatId, text, buffers, ackOn(s) ? id : null);
      sent.push(String(chatId));
    } catch (e) {
      const error = errText(e);
      console.error(`BITO order ${id || '?'} -> ${chatId}: ${error}`);
      failed.push({ chat_id: String(chatId), error });
      await db.logError(`BITO buyurtma ${id || '?'} -> ${chatId}: ${error}`).catch(() => {});
    }
  }
  if (sent.length && id && ackOn(s)) await watchAck(id, text, sent, photoUrls).catch((e) => console.error(`BITO order ack ${id}: ${errText(e)}`));
  const photo = buffers.length > 1 ? 'album' : buffers.length === 1 ? 'one' : 'none';
  return { id, text, sent, failed, photo };
}

async function remember(id, value) {
  if (!id || !db.hasRedis()) return;
  await db.redis().hset(db.K.bitoOrderSeen, { [id]: value });
}

const claimKey = (id) => db.K.flag(`bito-order:${id}`);

// One claim per order, shared by the 15-minute tick and GET /api/bito-orders.
async function claimOrder(id) {
  if (!id || !db.hasRedis()) return true;
  return (await db.redis().set(claimKey(id), 1, { nx: true, ex: 60 * 60 * 24 * 7 })) === 'OK';
}

async function releaseOrder(id) {
  if (!id || !db.hasRedis()) return;
  await db.redis().del(claimKey(id));
}

// Notify unless this order was already delivered. A failed send is not marked, so a later poll retries.
export async function acceptBitoOrder(order, settings) {
  const s = settings || (await db.getSettings());
  const id = bitoOrderId(order);
  if (s?.bito_order_notify !== true) return { id, sent: [], failed: [], skipped: 'off' };
  let tries = 0;
  if (id && db.hasRedis()) {
    const prev = await db.redis().hget(db.K.bitoOrderSeen, id);
    tries = Number(prev?.tries) || 0;
    if (prev?.sent || prev?.silent || tries >= 3) return { id, sent: [], failed: [], skipped: prev?.sent ? 'duplicate' : 'seen' };
  }
  if (!(await claimOrder(id))) return { id, sent: [], failed: [], skipped: 'duplicate' };
  const result = await notifyBitoOrder(order, s);
  if (id && result.sent.length) await remember(id, { at: Date.now(), sent: true });
  else if (id && result.failed.length) {
    await remember(id, { at: Date.now(), sent: false, tries: tries + 1 });
    await releaseOrder(id);
  } else if (id) await releaseOrder(id);
  return result;
}

const pageList = (data) => (Array.isArray(data?.data) ? data.data : Array.isArray(data) ? data : []);

async function orderDetail(row) {
  if (orderImageUrls(row).length) return row;
  const id = row?._id || row?.id;
  if (!id) return row;
  try {
    const full = await bitoGet(`/sale-order/get-by-id/${encodeURIComponent(id)}`);
    if (full && typeof full === 'object') return { ...row, ...full };
  } catch (e) {
    console.error(`BITO order detail ${bitoOrderId(row) || id}: ${errText(e)}`);
  }
  return row;
}

// First look only remembers the orders already in BITO, so old ones are not announced.
export async function pollBitoOrders(settings) {
  // "🔔 Hali qabul qilinmadi" reminders for orders nobody pressed "✅ Qabul qildim" on
  await remindBitoOrders(settings).catch((e) => console.error(`BITO order remind: ${errText(e)}`));
  const s = settings || (await db.getSettings());
  if (s?.bito_order_notify !== true) return { skipped: 'off' };
  if (!bitoOrderTargets(s).length) return { skipped: 'no destinations' };
  if (!db.hasRedis()) return { skipped: 'no redis' };
  const seen = (await db.redis().hgetall(db.K.bitoOrderSeen)) || {};
  const data = await bitoPost('/sale-order/get-paging', { page: 1, limit: 30 });
  const list = pageList(data).filter((o) => o && typeof o === 'object');
  if (!seen.__primed) {
    const mark = { __primed: { at: Date.now() } };
    for (const row of list) {
      const id = bitoOrderId(row);
      if (id && !seen[id]) mark[id] = { at: Date.now(), sent: false, silent: true };
    }
    await db.redis().hset(db.K.bitoOrderSeen, mark);
    return { primed: true, seen: Object.keys(mark).length - 1, notified: 0 };
  }
  const fresh = list
    .filter((row) => {
      const id = bitoOrderId(row);
      return id && !seen[id]?.sent && !seen[id]?.silent;
    })
    .sort((a, b) => (Date.parse(a.created_at || a.date || 0) || 0) - (Date.parse(b.created_at || b.date || 0) || 0))
    .slice(0, 8);
  const results = [];
  for (const row of fresh) {
    results.push(await acceptBitoOrder(await orderDetail(row), s));
  }
  return { notified: results.filter((r) => r.sent?.length).length, failed: results.reduce((n, r) => n + (r.failed?.length || 0), 0), results };
}

const LOOP = 'bito-order-loop';
// Yangi buyurtma BITO'dan tezroq kelishi uchun har 15 soniyada tekshiriladi (bitta yengil so'rov)
const POLL_MS = Math.max(5_000, Number(process.env.BITO_ORDER_POLL_MS) || 15_000);
const LOOP_BUDGET = 240_000;

export function bitoOrdersUrl() {
  const host = process.env.VERCEL_PROJECT_PRODUCTION_URL || process.env.VERCEL_URL || '';
  if (!host) return '';
  const base = /^https?:\/\//i.test(host) ? host : `https://${host}`;
  return `${base.replace(/\/$/, '')}/api/bito-orders`;
}

// Starts the next minute-loop. The route answers immediately, so this does not wait for the polls.
export async function kickBitoOrderLoop() {
  const url = bitoOrdersUrl();
  const cron = process.env.CRON_SECRET || '';
  const secret = process.env.SECRET || '';
  if (!url || (!cron && !secret)) return { skipped: 'no kick' };
  const headers = {};
  if (cron) headers.Authorization = `Bearer ${cron}`;
  if (secret) headers['x-secret'] = secret;
  const res = await fetch(url, { method: 'GET', headers, signal: AbortSignal.timeout(20_000) });
  return { status: res.status };
}

// Hobby Vercel cron cannot run every minute, so one invocation polls once a minute for a few
// minutes, then asks the same route to continue. A Redis lock keeps a second copy from starting.
export async function keepBitoOrdersFresh(opts = {}) {
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const now = opts.now || Date.now;
  const kick = opts.kick || kickBitoOrderLoop;
  const interval = opts.interval || POLL_MS;
  const budget = opts.budget || LOOP_BUDGET;
  const ready = async (s) => s?.bito_order_notify === true && bitoOrderTargets(s).length > 0;
  const first = await db.getSettings();
  if (!(await ready(first))) return { skipped: first?.bito_order_notify === true ? 'no destinations' : 'off', polls: 0 };
  if (!db.hasRedis()) return { skipped: 'no redis', polls: 0 };
  const held = await db.lock(LOOP, 150);
  if (!held) return { skipped: 'running', polls: 0 };
  const start = now();
  let polls = 0;
  let again = true;
  try {
    while (now() - start < budget) {
      const s = polls === 0 ? first : await db.getSettings();
      if (!(await ready(s))) {
        again = false;
        break;
      }
      const began = now();
      await pollBitoOrders(s).catch((err) => {
        console.error('bito order poll', err?.message || err);
      });
      polls++;
      await db.redis().set(db.K.flag(`lock:${LOOP}`), 1, { ex: 150 }).catch(() => {});
      const wait = interval - (now() - began);
      if (now() + Math.max(0, wait) - start >= budget) break;
      if (wait > 0) await sleep(wait);
    }
  } finally {
    await db.unlock(LOOP).catch(() => {});
  }
  const next = again ? await kick().catch((err) => ({ error: err?.message || String(err) })) : null;
  return { polls, next };
}

// ---- "✅ Qabul qildim": an order message is repeated every few minutes until someone presses the button ----
// settings.bito_order_ack (on by default). Hash id -> { id, at, last, n, text, chats }.
const ACK = () => db.K.flag('bito-order:ack');
// dashboard «🔔 Buyurtma signali»: bito_order_remind_min (3), bito_order_remind_max (10),
// bito_order_esc_min (5) — shuncha daqiqa qabul qilinmasa bito_order_urgent (bo'sh = egasi) ga shoshilinch xabar
const remindMs = (s) => Math.max(1, Math.min(60, Number(s?.bito_order_remind_min) || 3)) * 60_000;
const remindMax = (s) => Math.max(1, Math.min(50, Number(s?.bito_order_remind_max) || 10));
const escMin = (s) => (s?.bito_order_esc_min === 0 ? 0 : Math.max(1, Math.min(120, Number(s?.bito_order_esc_min) || 5)));
export const urgentTargets = (s) => {
  const l = [...new Set(asList(s?.bito_order_urgent).map((x) => String(x || '').trim()).filter((x) => /^-?\d{4,20}$/.test(x)))];
  return l.length ? l : [channel2Owner()];
};
const ackKey = (id) => String(id).slice(0, 56);
function ackOn(s) {
  return s?.bito_order_ack !== false;
}
function ackKb(id) {
  return { inline_keyboard: [[{ text: '✅ Qabul qildim', callback_data: `boa:${ackKey(id)}` }]] };
}

// ---- 📞 Pushover: telefon ovozsiz bo'lsa ham jiringlaydi, qabul qilinmaguncha takrorlaydi (priority 2) ----
// settings.bito_order_po = { on, token, user, when: 'new' | 'esc', sound }
const poCfg = (s) => ({ on: false, token: '', user: '', when: 'esc', sound: 'persistent', ...(s?.bito_order_po || {}) });
const poReady = (c) => c.on && /^[A-Za-z0-9]{30}$/.test(c.token) && /^[A-Za-z0-9]{30}$/.test(c.user);
async function poSend(s, title, message) {
  const c = poCfg(s);
  if (!poReady(c)) return null;
  const body = new URLSearchParams({ token: c.token, user: c.user, title: title.slice(0, 250), message: message.slice(0, 1000), priority: '2', retry: '30', expire: '1800', sound: c.sound || 'persistent' });
  const res = await fetchWithTimeout('https://api.pushover.net/1/messages.json', { method: 'POST', body }, 15000);
  const j = await res.json().catch(() => ({}));
  if (!res.ok || j.status !== 1) throw new Error(`Pushover: ${(j.errors || []).join('; ') || res.status}`);
  return j.receipt || null;
}
async function poCancel(s, receipt) {
  const c = poCfg(s);
  if (!receipt || !c.token) return;
  await fetchWithTimeout(`https://api.pushover.net/1/receipts/${receipt}/cancel.json`, { method: 'POST', body: new URLSearchParams({ token: c.token }) }, 10000).catch(() => {});
}
async function poAcked(s, receipt) {
  const c = poCfg(s);
  if (!receipt || !c.token) return false;
  const res = await fetchWithTimeout(`https://api.pushover.net/1/receipts/${receipt}.json?token=${encodeURIComponent(c.token)}`, {}, 10000).catch(() => null);
  const j = res ? await res.json().catch(() => ({})) : {};
  return j.acknowledged === 1;
}
const plain = (t) => String(t || '').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// ---- 📱 Mixpodarok Alarm ilovasi: Pushover'ning bepul o'rnini bosuvchi o'z APK'miz ----
// settings.bito_order_app = { on, key, when: 'new' | 'esc' }. Telefon har 10 soniyada
// GET /api/bito-orders?alarm=<key> so'raydi; ro'yxat bo'sh bo'lmasa budilnik ovozida jiringlaydi.
// «QABUL QILDIM» — POST /api/bito-orders?alarm=<key>&ack=<id> → Telegram'da ham qabul qilinadi.
const appCfg = (s) => ({ on: false, key: '', when: 'esc', ...(s?.bito_order_app || {}) });
const APP_TEST = () => db.K.flag('bito-order:app-test');
const APP_SEEN = () => db.K.flag('bito-order:app-seen');
// 📜 Tarix: qabul qilingan (yoki javobsiz qolgan) buyurtmalar — oxirgi 100 tasi
const HIST = () => db.K.flag('bito-order:history');
const HIST_MAX = 100;
async function logDone(e, by, ok = true) {
  if (!db.hasRedis() || !e) return;
  const item = { id: String(e.id || ''), text: String(e.text || '').slice(0, 3000), imgs: asList(e.imgs).slice(0, 4), at: e.at || 0, done: Date.now(), by: String(by || ''), ok };
  await db.redis().lpush(HIST(), item).catch(() => {});
  await db.redis().ltrim(HIST(), 0, HIST_MAX - 1).catch(() => {});
}
export async function appHistory(limit = 50) {
  if (!db.hasRedis()) return [];
  const list = (await db.redis().lrange(HIST(), 0, limit - 1).catch(() => [])) || [];
  return list
    .map((h) => (typeof h === 'string' ? JSON.parse(h) : h))
    .filter(Boolean)
    .map((h) => ({ id: h.id, title: `🛒 Buyurtma ${h.id}`, text: plain(h.text).slice(0, 1500), imgs: asList(h.imgs), at: h.at || 0, done: h.done || 0, by: h.by || '', ok: h.ok !== false }));
}
export const newAppKey = () => randomBytes(18).toString('base64url');
const sameKey = (a, b) => {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length > 0 && x.length === y.length && timingSafeEqual(x, y);
};
// 'esc' bo'lsa-yu, shoshilinch o'chiq (0) bo'lsa — darrov jiringlaydi, aks holda hech qachon jiringlamasdi
const appRingsNow = (s, e) => appCfg(s).when === 'new' || !escMin(s) || Boolean(e.esc);

export async function appPending(s) {
  if (!db.hasRedis()) return [];
  const all = (await db.redis().hgetall(ACK())) || {};
  const list = Object.entries(all)
    .filter(([, e]) => e)
    .sort((a, b) => (a[1].at || 0) - (b[1].at || 0))
    .map(([key, e]) => ({ id: key, title: `🛒 Buyurtma ${e.id}`, text: plain(e.text).slice(0, 1500), at: e.at || 0, ring: appRingsNow(s, e), imgs: asList(e.imgs).slice(0, 4) }));
  const t = await db.redis().get(APP_TEST());
  if (t && t.id && Date.now() < (t.until || 0)) list.unshift({ id: t.id, title: t.title, text: t.text, at: t.until - 10 * 60_000, ring: true, imgs: [] });
  return list;
}

// Route: kalit to'g'ri bo'lmasa null (403). ack berilsa — avval qabul qiladi, keyin qolganini qaytaradi.
export async function boAppAlarm(key, ack = '', who = 'telefon (ilova)') {
  const s = await db.getSettings();
  const c = appCfg(s);
  if (!c.key || !sameKey(key, c.key)) return null;
  if (db.hasRedis()) await db.redis().set(APP_SEEN(), Date.now(), { ex: 60 * 60 * 24 * 30 }).catch(() => {});
  if (!c.on) return { ok: true, on: false, ring: false, orders: [], history: await appHistory() };
  let acked = null;
  if (ack) {
    const t = await db.redis().get(APP_TEST());
    if (t && t.id === ack) {
      await db.redis().del(APP_TEST());
      acked = true;
    } else acked = (await ackOrderKey(String(ack), who)).ok;
  }
  const orders = await appPending(s);
  return { ok: true, on: true, acked, ring: orders.some((o) => o.ring), orders, history: await appHistory() };
}

export async function boAppTest() {
  const c = appCfg(await db.getSettings());
  if (!c.key || !c.on) return { ok: false, message: '❌ «📱 Mixpodarok Alarm ilovasi» o\'chiq — avval «Yoqilgan» ni belgilab 💾 Saqlang' };
  const id = `SINOV-${Date.now().toString(36).toUpperCase()}`;
  await db.redis().set(APP_TEST(), { id, title: '🧪 Sinov qo\'ng\'irog\'i', text: 'Bu sinov — telefonda «QABUL QILDIM» ni bosing.', until: Date.now() + 10 * 60_000 }, { ex: 600 });
  return { ok: true, message: '📱 Sinov yuborildi — telefon 10 soniya ichida jiringlashi kerak (10 daqiqa kutadi)' };
}

export async function boAppNewKey() {
  const s = await db.getSettings();
  await db.updateSettings({ bito_order_app: { ...appCfg(s), key: newAppKey() } });
  return { ok: true, message: '🔑 Yangi kalit yaratildi — telefondagi URL\'ni yangisiga almashtiring (eskisi endi ishlamaydi)' };
}

async function watchAck(id, text, chats, imgs = []) {
  if (!db.hasRedis()) return;
  const now = Date.now();
  const e = { id: String(id), at: now, last: now, n: 0, text: String(text).slice(0, 3000), chats, imgs: asList(imgs).slice(0, 4) };
  const s = await db.getSettings();
  if (poCfg(s).when === 'new') e.po = await poSend(s, `🛒 Yangi buyurtma ${id}`, plain(text)).catch((err) => (console.error(`pushover: ${errText(err)}`), null));
  await db.redis().hset(ACK(), { [ackKey(id)]: e });
}

export async function remindBitoOrders(settings) {
  if (!db.hasRedis()) return { reminded: 0 };
  const s = settings || (await db.getSettings());
  const all = (await db.redis().hgetall(ACK())) || {};
  const now = Date.now();
  let reminded = 0;
  for (const [key, e] of Object.entries(all)) {
    // 📞 Pushover'da «Acknowledge» bosilgan bo'lsa — buyurtma qabul qilingan
    if (e.po && (await poAcked(s, e.po))) {
      await db.redis().hdel(ACK(), key);
      await logDone(e, 'telefon (Pushover)');
      for (const chatId of e.chats || []) await tg('sendMessage', { chat_id: chatId, text: `✅ Buyurtma ${esc(e.id)} qabul qilindi — telefon (Pushover)`, parse_mode: 'HTML' }).catch(() => {});
      continue;
    }
    // 🚨 shoshilinch: N daqiqa qabul qilinmadi — egasiga (yoki tanlanganlarga) shaxsan, bir marta
    const em = escMin(s);
    if (ackOn(s) && em && !e.esc && now - (e.at || now) >= em * 60000) {
      if (!e.po && poCfg(s).when === 'esc') e.po = await poSend(s, '🚨 Buyurtma qabul qilinmadi!', plain(e.text)).catch((err) => (console.error(`pushover: ${errText(err)}`), null));
      await db.redis().hset(ACK(), { [key]: { ...e, esc: now } });
      e.esc = now;
      const mins = Math.max(1, Math.round((now - (e.at || now)) / 60000));
      for (const uid of urgentTargets(s)) {
        await tg('sendMessage', {
          chat_id: uid,
          text: `🚨 <b>SHOSHILINCH: buyurtma ${mins} daqiqadan beri qabul qilinmadi!</b>\n\n${e.text}`.slice(0, 4000),
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: ackKb(key),
        }).catch((err) => console.error(`BITO order urgent ${uid}: ${errText(err)}`));
      }
    }
    if (!ackOn(s) || (e.n || 0) >= remindMax(s)) {
      await db.redis().hdel(ACK(), key);
      await logDone(e, ackOn(s) ? 'hech kim qabul qilmadi (eslatmalar tugadi)' : 'signal o\'chirildi', false);
      continue;
    }
    if (now - (e.last || 0) < remindMs(s)) continue;
    const n = (e.n || 0) + 1;
    await db.redis().hset(ACK(), { [key]: { ...e, last: now, n } });
    const mins = Math.max(1, Math.round((now - (e.at || now)) / 60000));
    for (const chatId of e.chats || []) {
      await tg('sendMessage', {
        chat_id: chatId,
        text: `🔔 <b>Buyurtma hali qabul qilinmadi!</b> (${mins} daqiqa · ${n}/${remindMax(s)}-eslatma)\n\n${e.text}`.slice(0, 4000),
        parse_mode: 'HTML',
        disable_web_page_preview: true,
        reply_markup: ackKb(key),
      }).catch((err) => console.error(`BITO order remind ${chatId}: ${errText(err)}`));
    }
    reminded++;
  }
  return { reminded, waiting: Object.keys(all).length };
}

// "boa:<id>" — anyone in the chat that got the order.
export async function ackBitoOrder(cb) {
  const key = String(cb.data || '').slice(4);
  const e = db.hasRedis() ? await db.redis().hget(ACK(), key) : null;
  const who = [cb.from?.first_name, cb.from?.last_name].filter(Boolean).join(' ') || (cb.from?.username ? `@${cb.from.username}` : String(cb.from?.id || ''));
  const time = new Date().toLocaleTimeString('en-GB', { timeZone: 'Asia/Tashkent', hour: '2-digit', minute: '2-digit' });
  await tg('answerCallbackQuery', { callback_query_id: cb.id, text: e ? '✅ Qabul qilindi' : 'Bu buyurtma allaqachon qabul qilingan' }).catch(() => {});
  if (cb.message) {
    await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  }
  if (!e) return null;
  await db.redis().hdel(ACK(), key);
  await logDone(e, `${who} (Telegram)`);
  if (e.po) await poCancel(await db.getSettings(), e.po);
  for (const chatId of e.chats || []) {
    await tg('sendMessage', { chat_id: chatId, text: `✅ Buyurtma ${esc(e.id)} qabul qilindi — ${esc(who)}, ${time}`, parse_mode: 'HTML' }).catch(() => {});
  }
  return null;
}

// ---- dashboard «🔔 Buyurtma signali» ----
export async function boView(s) {
  const all = db.hasRedis() ? (await db.redis().hgetall(ACK())) || {} : {};
  const pending = Object.entries(all).map(([key, e]) => ({ key, id: e.id, at: e.at, n: e.n || 0, esc: Boolean(e.esc), text: String(e.text || '').replace(/<[^>]+>/g, '').slice(0, 400) })).sort((a, b) => a.at - b.at);
  return {
    ok: true,
    cfg: {
      chats: bitoOrderChats(s),
      admins: bitoOrderAdmins(s),
      ack: ackOn(s),
      remind_min: remindMs(s) / 60000,
      remind_max: remindMax(s),
      esc_min: escMin(s),
      urgent: asList(s?.bito_order_urgent).map(String),
      owner: channel2Owner(),
      po: { on: poCfg(s).on, when: poCfg(s).when, sound: poCfg(s).sound, token_set: Boolean(poCfg(s).token), user_set: Boolean(poCfg(s).user), ready: poReady(poCfg(s)) },
      app: { on: appCfg(s).on, when: appCfg(s).when, key: appCfg(s).key, seen: db.hasRedis() ? Number(await db.redis().get(APP_SEEN()).catch(() => 0)) || 0 : 0 },
    },
    pending,
  };
}

export async function boSetCfg(body = {}) {
  const before = await db.getSettings();
  const cur = poCfg(before);
  const app = appCfg(before);
  const appOn = 'app_on' in body ? Boolean(body.app_on) : app.on;
  const lines = (v) => String(Array.isArray(v) ? v.join('\n') : v || '').split(/[\n,]+/).map((x) => x.trim()).filter(Boolean);
  const chats = lines(body.chats).map(parseBitoChatId).filter(Boolean);
  const admins = lines(body.admins).map(parseBitoAdminId).filter(Boolean);
  const urgent = lines(body.urgent).filter((x) => /^-?\d{4,20}$/.test(x));
  const n = (v, lo, hi, d) => (Number.isFinite(Number(v)) ? Math.max(lo, Math.min(hi, Math.round(Number(v)))) : d);
  await db.updateSettings({
    bito_order_chats: [...new Set(chats)],
    bito_order_admins: [...new Set(admins)],
    bito_order_ack: body.ack !== false,
    bito_order_remind_min: n(body.remind_min, 1, 60, 3),
    bito_order_remind_max: n(body.remind_max, 1, 50, 10),
    bito_order_esc_min: n(body.esc_min, 0, 120, 5),
    bito_order_urgent: [...new Set(urgent)],
    bito_order_po: {
      ...cur,
      on: Boolean(body.po_on),
      when: body.po_when === 'new' ? 'new' : 'esc',
      sound: /^[a-z]{3,20}$/.test(String(body.po_sound || '')) ? body.po_sound : cur.sound || 'persistent',
      ...(String(body.po_token || '').trim() ? { token: String(body.po_token).trim() } : {}),
      ...(String(body.po_user || '').trim() ? { user: String(body.po_user).trim() } : {}),
    },
    bito_order_app: { ...app, on: appOn, when: 'app_when' in body ? (body.app_when === 'new' ? 'new' : 'esc') : app.when, key: app.key || (appOn ? newAppKey() : '') },
  });
  const bad = lines(body.chats).length - chats.length + lines(body.admins).length - admins.length;
  return { ok: true, message: `💾 Saqlandi · ${chats.length} chat, ${admins.length} admin${bad ? ` · ⚠️ ${bad} ta noto'g'ri ID tashlab yuborildi` : ''}` };
}

async function ackOrderKey(key, who) {
  const e = db.hasRedis() ? await db.redis().hget(ACK(), String(key)) : null;
  if (!e) return { ok: false, message: 'Allaqachon qabul qilingan' };
  await db.redis().hdel(ACK(), String(key));
  await logDone(e, who);
  if (e.po) await poCancel(await db.getSettings(), e.po);
  for (const chatId of e.chats || []) await tg('sendMessage', { chat_id: chatId, text: `✅ Buyurtma ${esc(e.id)} qabul qilindi — ${esc(who)}`, parse_mode: 'HTML' }).catch(() => {});
  return { ok: true, message: '✅ Qabul qilindi' };
}

export async function boAckFromDash(key) {
  return ackOrderKey(key, 'dashboard');
}

export async function boTest(s) {
  const targets = bitoOrderTargets(s);
  if (!targets.length) return { ok: false, message: "❌ Avval chat yoki admin qo'shing" };
  const id = `SINOV-${Date.now().toString(36).toUpperCase()}`;
  const text = `🧪 <b>SINOV buyurtma</b> ${id}\nBu sinov xabari — «✅ Qabul qildim» ni bosing.`;
  const sent = [];
  for (const chatId of targets) {
    const ok = await tg('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', ...(ackOn(s) ? { reply_markup: ackKb(id) } : {}) }).then(() => true).catch((e) => { console.error(`BITO order test ${chatId}: ${errText(e)}`); return false; });
    if (ok) sent.push(chatId);
  }
  if (sent.length && ackOn(s)) await watchAck(id, text, sent);
  return { ok: sent.length > 0, message: sent.length ? `🧪 Sinov yuborildi: ${sent.length}/${targets.length} chat` : '❌ Hech qaysi chatga yuborilmadi (bot guruhda yo\'qmi?)' };
}

export async function boPoTest(s) {
  const c = poCfg(s);
  if (!poReady({ ...c, on: true })) return { ok: false, message: '❌ Pushover kalitlari kiritilmagan yoki noto\'g\'ri (30 belgili)' };
  try {
    const receipt = await poSend({ ...s, bito_order_po: { ...c, on: true } }, '🧪 Sinov qo\'ng\'irog\'i', "Bu sinov — telefonda «Acknowledge» ni bosing.");
    return { ok: true, message: `📞 Sinov yuborildi — telefon jiringlashi kerak${receipt ? '' : ''}` };
  } catch (e) {
    return { ok: false, message: `❌ ${errText(e)}` };
  }
}
