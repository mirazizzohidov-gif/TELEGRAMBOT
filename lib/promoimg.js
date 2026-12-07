// 🔥 Aksiya rasmi: mahsulot rasmi ustiga "AKSIYA" va sanalar (3 ta dizayn, tasodifiy tanlanadi).
// Natija 1080x1080 JPEG — serverda /media/promo/ ga saqlanadi va Telegram, istoriya, Instagram, YouTube shu rasmni oladi.
import { downloadImage } from './story.js';
import { cleanMedia, putMedia, selfHosted } from './media.js';

const S = 1080;
const TZ = 5 * 3600000;
const MONTHS = ['YANVAR', 'FEVRAL', 'MART', 'APREL', 'MAY', 'IYUN', 'IYUL', 'AVGUST', 'SENTABR', 'OKTABR', 'NOYABR', 'DEKABR'];
const FONT = "DejaVu Sans, Arial, sans-serif";
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export const PROMO_STYLES = [1, 2, 3];

// "21 · 22 · 23 DEKABR" (≤3 kun) | "21–27 DEKABR" | "30 DEKABR – 5 YANVAR"
export function promoDates(from, till) {
  const a = new Date(from + TZ);
  const n = Math.max(1, Math.round((till - from) / 86400000));
  const start = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate());
  const days = Array.from({ length: n }, (_, i) => new Date(start + i * 86400000));
  const first = days[0];
  const last = days[days.length - 1];
  if (first.getUTCMonth() !== last.getUTCMonth()) return `${first.getUTCDate()} ${MONTHS[first.getUTCMonth()]} – ${last.getUTCDate()} ${MONTHS[last.getUTCMonth()]}`;
  if (days.length <= 3) return `${days.map((d) => d.getUTCDate()).join(' · ')} ${MONTHS[last.getUTCMonth()]}`;
  return `${first.getUTCDate()}–${last.getUTCDate()} ${MONTHS[last.getUTCMonth()]}`;
}

// y — matn o'rtasi (librsvg'da dominant-baseline ishonchsiz, shuning uchun bazaviy chiziqni o'zimiz suramiz)
const t = (x, y, size, fill, text, weight = 700) => `<text x="${x}" y="${Math.round(y + size * 0.36)}" font-family="${FONT}" font-weight="${weight}" font-size="${size}" fill="${fill}" text-anchor="middle">${esc(text)}</text>`;
// uzun matn sig'masa shriftni kichraytiramiz (taxminan 0.62em bir harf)
const fit = (text, max, size) => Math.min(size, Math.floor(max / (String(text).length * 0.62)));

function overlay(style, { dates, badge, days, brand }) {
  if (style === 1) {
    return `<svg width="${S}" height="${S}" xmlns="http://www.w3.org/2000/svg">
      <rect x="0" y="0" width="${S}" height="170" fill="#d50000"/>${t(S / 2, 88, 110, '#fff', 'AKSIYA')}
      <rect x="0" y="${S - 150}" width="${S}" height="150" fill="#111"/>${t(S / 2, S - 75, fit(dates, S - 80, 72), '#ffd600', dates)}
      ${badge ? `<circle cx="${S - 150}" cy="300" r="115" fill="#ffd600"/>${t(S - 150, 300, fit(badge, 175, 66), '#d50000', badge)}` : ''}
    </svg>`;
  }
  if (style === 2) {
    return `<svg width="${S}" height="${S}" xmlns="http://www.w3.org/2000/svg">
      <g transform="translate(${S - 230},230) rotate(45)"><rect x="-460" y="-70" width="920" height="140" fill="#d50000"/>${t(0, 0, 84, '#fff', 'AKSIYA')}</g>
      ${badge ? `<circle cx="195" cy="195" r="135" fill="#ffd600"/>${t(195, badge.startsWith('−') ? 170 : 195, fit(badge, 230, 80), '#d50000', badge)}${badge.startsWith('−') ? t(195, 245, 34, '#d50000', 'chegirma') : ''}` : ''}
      <rect x="140" y="${S - 190}" width="${S - 280}" height="130" rx="40" fill="#d50000"/>${t(S / 2, S - 125, fit(dates, S - 340, 70), '#fff', dates)}
    </svg>`;
  }
  return `<svg width="${S}" height="${S}" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#78001e" stop-opacity="0"/><stop offset="1" stop-color="#78001e" stop-opacity="0.93"/></linearGradient></defs>
    <rect x="0" y="560" width="${S}" height="${S - 560}" fill="url(#g)"/>
    ${t(S / 2, 815, 150, '#fff', 'AKSIYA')}
    ${t(S / 2, 935, fit(dates, S - 120, 62), '#ffd54f', dates)}
    ${t(S / 2, 1015, 40, '#fff', badge ? `${badge} · faqat ${days} kun` : `faqat ${days} kun`, 400)}
    <rect x="60" y="60" width="370" height="90" rx="45" fill="#fff"/>${t(245, 105, fit(brand, 330, 44), '#c62828', brand)}
  </svg>`;
}

// imageUrl → aksiya rasmi URL (yoki xato bo'lsa null — post asl rasm bilan chiqadi)
export async function makePromoImage(imageUrl, { from = Date.now(), till, badge = '', style = 0, brand = 'MIX PODAROK', name = 'promo' } = {}) {
  if (!selfHosted() || !imageUrl) return null;
  const sharp = (await import('sharp')).default;
  const st = PROMO_STYLES.includes(Number(style)) ? Number(style) : PROMO_STYLES[Math.floor(Math.random() * PROMO_STYLES.length)];
  const raw = await downloadImage(imageUrl);
  // 1-dizaynda tepa/past lentalar rasmni yopmasin — mahsulot o'rtadagi maydonga joylanadi
  const box = st === 1 ? { w: S - 120, h: S - 340, top: 180 } : { w: S - 80, h: S - 80, top: 40 };
  const prod = await sharp(raw).rotate().resize(box.w, box.h, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).toBuffer();
  const days = Math.max(1, Math.round((till - from) / 86400000));
  const svg = overlay(st, { dates: promoDates(from, till), badge, days, brand });
  const out = await sharp({ create: { width: S, height: S, channels: 3, background: '#ffffff' } })
    .composite([{ input: prod, top: box.top, left: Math.round((S - box.w) / 2) }, { input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 88 })
    .toBuffer();
  try {
    cleanMedia('promo', 30 * 86400000);
  } catch {}
  return { url: putMedia(`promo/${name}-${Date.now().toString(36)}.jpg`, out), style: st };
}
