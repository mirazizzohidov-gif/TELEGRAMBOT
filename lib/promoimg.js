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

const SERIF = "DejaVu Serif, Georgia, serif";
const ts = (x, y, size, fill, text, { weight = 700, ls = 0, font = FONT, anchor = 'middle' } = {}) =>
  `<text x="${x}" y="${Math.round(y + size * 0.36)}" font-family="${font}" font-weight="${weight}" font-size="${size}" letter-spacing="${ls}" fill="${fill}" text-anchor="${anchor}">${esc(text)}</text>`;
const SHADOW = '<filter id="sh" x="-10%" y="-10%" width="120%" height="140%"><feGaussianBlur in="SourceAlpha" stdDeviation="14"/><feOffset dy="8"/><feComponentTransfer><feFuncA type="linear" slope="0.28"/></feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>';

// mahsulot rasmi joylashadigan maydon (har dizaynda yozuvlar uni yopmasin)
export const BOX = { 1: { w: 900, h: 700, top: 70 }, 2: { w: 960, h: 740, top: 40 }, 3: { w: 1000, h: 820, top: 30 } };

function overlay(style, { dates, badge, days, brand }) {
  if (style === 1) {
    // ✨ Qora-oltin: ingichka oltin ramka, pastda qora panel
    const G = '#d4af37';
    return `<svg width="${S}" height="${S}" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="gd" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#b8892b"/><stop offset=".5" stop-color="#f3d27a"/><stop offset="1" stop-color="#b8892b"/></linearGradient></defs>
      <rect x="22" y="22" width="${S - 44}" height="${S - 44}" fill="none" stroke="url(#gd)" stroke-width="3"/>
      <rect x="34" y="34" width="${S - 68}" height="${S - 68}" fill="none" stroke="url(#gd)" stroke-width="1"/>
      <rect x="34" y="${S - 290}" width="${S - 68}" height="256" fill="#0d0d0d"/>
      ${ts(S / 2, S - 205, 96, 'url(#gd)', 'AKSIYA', { ls: 22 })}
      <line x1="${S / 2 - 220}" y1="${S - 138}" x2="${S / 2 + 220}" y2="${S - 138}" stroke="#e2c271" stroke-width="2"/>
      ${ts(S / 2, S - 92, fit(dates, S - 200, 46), '#ffffff', dates, { weight: 400, ls: 6 })}
      ${badge ? `<circle cx="${S - 160}" cy="170" r="108" fill="#0d0d0d"/><circle cx="${S - 160}" cy="170" r="96" fill="none" stroke="url(#gd)" stroke-width="3"/>${ts(S - 160, 170, fit(badge, 130, 54), G, badge)}` : ''}
    </svg>`;
  }
  if (style === 2) {
    // 🤍 Oq karta: pastda soyali oq karta, qizil aksent
    return `<svg width="${S}" height="${S}" xmlns="http://www.w3.org/2000/svg">
      <defs>${SHADOW}</defs>
      <rect x="70" y="790" width="${S - 140}" height="230" rx="34" fill="#ffffff" filter="url(#sh)"/>
      <rect x="70" y="790" width="14" height="230" rx="7" fill="#c8102e"/>
      ${ts(130, 860, 78, '#c8102e', 'AKSIYA', { ls: 14, anchor: 'start' })}
      ${ts(130, 950, fit(dates, 620, 42), '#3a3a3a', dates, { weight: 400, ls: 3, anchor: 'start' })}
      ${badge ? `<circle cx="${S - 210}" cy="905" r="84" fill="#c8102e"/>${ts(S - 210, 905, fit(badge, 130, 54), '#ffffff', badge)}` : ''}
      <rect x="${S - 330}" y="60" width="270" height="64" rx="32" fill="#ffffff" filter="url(#sh)"/>${ts(S - 195, 92, fit(brand, 230, 28), '#c8102e', brand, { ls: 3 })}
    </svg>`;
  }
  // 🍷 Bordo lyuks: pastga bordo soya, oltin serif yozuv
  return `<svg width="${S}" height="${S}" xmlns="http://www.w3.org/2000/svg">
    <defs><linearGradient id="g" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#4a0018" stop-opacity="0"/><stop offset=".45" stop-color="#4a0018" stop-opacity=".75"/><stop offset="1" stop-color="#2a000d" stop-opacity=".97"/></linearGradient>
    <linearGradient id="gd" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#c9a24a"/><stop offset=".5" stop-color="#f6dc93"/><stop offset="1" stop-color="#c9a24a"/></linearGradient></defs>
    <rect x="0" y="560" width="${S}" height="${S - 560}" fill="url(#g)"/>
    <line x1="170" y1="770" x2="330" y2="770" stroke="#e2c271" stroke-width="2"/><line x1="${S - 330}" y1="770" x2="${S - 170}" y2="770" stroke="#e2c271" stroke-width="2"/>
    ${ts(S / 2, 770, 30, '#f6dc93', brand, { ls: 6 })}
    ${ts(S / 2, 870, 128, 'url(#gd)', 'AKSIYA', { font: SERIF, ls: 10 })}
    ${ts(S / 2, 975, fit(dates, S - 200, 46), '#ffffff', dates, { weight: 400, ls: 5 })}
    ${badge ? `<g transform="translate(${S - 175},150)"><circle r="112" fill="url(#gd)"/><circle r="98" fill="none" stroke="#4a0018" stroke-width="2"/>${ts(0, 0, fit(badge, 140, 56), '#4a0018', badge, { font: SERIF })}</g>` : ''}
  </svg>`;
}

// imageUrl → aksiya rasmi URL (yoki xato bo'lsa null — post asl rasm bilan chiqadi)
export async function makePromoImage(imageUrl, { from = Date.now(), till, badge = '', style = 0, brand = 'MIX PODAROK', name = 'promo' } = {}) {
  if (!selfHosted() || !imageUrl) return null;
  const sharp = (await import('sharp')).default;
  const st = PROMO_STYLES.includes(Number(style)) ? Number(style) : PROMO_STYLES[Math.floor(Math.random() * PROMO_STYLES.length)];
  const raw = await downloadImage(imageUrl);
  // 1-dizaynda tepa/past lentalar rasmni yopmasin — mahsulot o'rtadagi maydonga joylanadi
  const box = BOX[st];
  const prod = await sharp(raw).rotate().resize(box.w, box.h, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).toBuffer();
  // 2-dizayn: och kulrang fon (oq karta ajralib tursin)
  const days = Math.max(1, Math.round((till - from) / 86400000));
  const svg = overlay(st, { dates: promoDates(from, till), badge, days, brand });
  const out = await sharp({ create: { width: S, height: S, channels: 3, background: st === 2 ? '#f3f1ee' : '#ffffff' } })
    .composite([{ input: prod, top: box.top, left: Math.round((S - box.w) / 2) }, { input: Buffer.from(svg), top: 0, left: 0 }])
    .jpeg({ quality: 88 })
    .toBuffer();
  try {
    cleanMedia('promo', 30 * 86400000);
  } catch {}
  return { url: putMedia(`promo/${name}-${Date.now().toString(36)}.jpg`, out), style: st };
}
