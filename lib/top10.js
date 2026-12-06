// 🏆 Haftalik TOP-10: har dushanba (TOP10_AT, standart 10:00) o'tgan haftada eng ko'p sotilgan va hozir
// omborda bor 10 ta mahsulot — kanallarga albom (10 ta rasm, birinchisida ro'yxat). TOP10_ON=0 — o'chiq.
import { findPrice, getProductById, imageUrl, productImage, productStock } from './bito.js';
import { contactPhone } from './caption.js';
import { channel2Owner } from './channel2.js';
import { salesRange } from './sales.js';
import * as db from './store.js';
import { tg } from './telegram.js';
import { errText } from './util.js';

const DAY = 86400000;
const TZ = 5 * 3600000;
export const TOP10_AT = () => process.env.TOP10_AT || '10:00';
const NUM = ['1️⃣', '2️⃣', '3️⃣', '4️⃣', '5️⃣', '6️⃣', '7️⃣', '8️⃣', '9️⃣', '🔟'];
const fmt = (v) => Math.round(Number(v) || 0).toLocaleString('ru-RU').replace(/,/g, ' ');
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const day = (ms) => new Date(ms + TZ).toISOString().slice(0, 10);
const dm = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}`;

export async function buildTop10(now = Date.now()) {
  const till = day(now - DAY);
  const from = day(now - 7 * DAY);
  const { rows } = await salesRange(from, till);
  const top = [];
  for (const r of [...rows].filter((x) => x.sold > 0).sort((a, b) => b.sold - a.sold || b.net - a.net)) {
    if (top.length >= 10) break;
    try {
      const p = await getProductById(r.pid);
      if (!p || !productImage(p) || productStock(p) <= 0) continue;
      const price = await findPrice(r.pid);
      if (!(price > 0)) continue;
      top.push({ name: p.name, price, img: imageUrl(productImage(p)), sold: r.sold });
    } catch {}
  }
  const s = await db.getSettingsSafe();
  const caption = [
    "🏆 <b>Haftaning TOP-10 sovg'asi</b>",
    `(${dm(from)} — ${dm(till)})`,
    '',
    ...top.map((x, i) => `${NUM[i]} ${esc(x.name)} — ${fmt(x.price)} so'm`),
    '',
    '🔥 Hammasi omborda bor!',
    `📞 Buyurtma: ${esc(contactPhone(s.phone))}`,
    '#top10 #sovga #mixpodarok',
  ].join('\n');
  return { top, caption, from, till, s };
}

export async function postTop10({ test = false } = {}) {
  const { top, caption, s } = await buildTop10();
  if (top.length < 3) throw new Error(`omborda bor sotilganlar juda kam (${top.length})`);
  const media = top.map((x, i) => ({ type: 'photo', media: x.img, ...(i === 0 ? { caption: caption.slice(0, 1024), parse_mode: 'HTML' } : {}) }));
  const targets = test ? [{ id: channel2Owner() }] : (s.channels || []).filter((c) => c.active);
  let ok = 0;
  for (const ch of targets) {
    try {
      await tg('sendMediaGroup', { chat_id: ch.id, media });
      ok++;
    } catch (e) {
      console.error(`top10 ${ch.id}: ${errText(e)}`);
    }
  }
  console.log(`top10: ${top.length} products -> ${ok} chats`);
  if (!test) await tg('sendMessage', { chat_id: channel2Owner(), text: `🏆 Haftalik TOP-10 kanalga joylandi (${ok} ta kanal).` }).catch(() => {});
  return { ok, count: top.length };
}
