// 🔥 Aksiya rasmi: 4 ta lyuks dizayn, ikki o'lchamda — istoriya 1080x1920 (9:16) va post 1080x1080.
// Dizaynlar: 1 qizil-oltin, 2 yorug' (krem-bronza), 3 qora-oltin, 4 yangi yil. style 0 = avto:
// dekabrda yangi yil, boshqa paytda 1–3 tasodifiy. Mahsulot rasmi (BITO) oq kartochkada o'rtaga qo'yiladi.
// Sanalar aksiyaning o'zidan: boshlanish — post kuni, davomiylik — sozlamadagi kunlar.
import { downloadImage } from './story.js';
import { cleanMedia, putMedia, selfHosted } from './media.js';
import { loadAiKeys } from './aikeys.js';

const W = 1080;
const TZ = 5 * 3600000;
const MONTHS = ['YANVAR', 'FEVRAL', 'MART', 'APREL', 'MAY', 'IYUN', 'IYUL', 'AVGUST', 'SENTABR', 'OKTABR', 'NOYABR', 'DEKABR'];
const SER = 'DejaVu Serif, Georgia, serif';
const SAN = 'DejaVu Sans, Arial, sans-serif';
export const PROMO_STYLES = [1, 2, 3, 4, 5]; // 5 = 🤖 AI (Gemini rasm modeli)
export const CONTACT = () => process.env.PROMO_CONTACT || '☎ +998 98 200 03 07  •  mixpodarok.uz  •  @mixpodarok';
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// taxminiy kenglik bo'yicha shriftni kichraytirish
const fit = (text, max, size, k = 0.66) => Math.min(size, Math.floor(max / (Math.max(1, String(text).length) * k)));
const T = (x, y, size, fill, text, { w = 700, ls = 0, f = SAN, a = 'middle', extra = '' } = {}) =>
  `<text x="${x}" y="${Math.round(y)}" font-family="${f}" font-weight="${w}" font-size="${Math.round(size)}" letter-spacing="${ls}" fill="${fill}" text-anchor="${a}" ${extra}>${esc(text)}</text>`;

// "21 • 22 • 23 DEKABR" (≤3 kun) | "21–27 DEKABR" | "30 DEKABR – 1 YANVAR"
export function promoDates(from, till, sep = ' • ') {
  const a = new Date(from + TZ);
  const n = Math.max(1, Math.round((till - from) / 86400000));
  const start = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate());
  const days = Array.from({ length: n }, (_, i) => new Date(start + i * 86400000));
  const first = days[0];
  const last = days[days.length - 1];
  if (first.getUTCMonth() !== last.getUTCMonth()) return `${first.getUTCDate()} ${MONTHS[first.getUTCMonth()]} – ${last.getUTCDate()} ${MONTHS[last.getUTCMonth()]}`;
  if (days.length <= 3) return `${days.map((d) => d.getUTCDate()).join(sep)} ${MONTHS[last.getUTCMonth()]}`;
  return `${first.getUTCDate()}–${last.getUTCDate()} ${MONTHS[last.getUTCMonth()]}`;
}

// "8–10 DEKABR" (AI matni uchun, oraliq ko'rinishida)
export function promoRange(from, till) {
  const n = Math.max(1, Math.round((till - from) / 86400000));
  const a = new Date(from + TZ);
  const start = Date.UTC(a.getUTCFullYear(), a.getUTCMonth(), a.getUTCDate());
  const f = new Date(start);
  const l = new Date(start + (n - 1) * 86400000);
  if (n === 1) return `${f.getUTCDate()} ${MONTHS[f.getUTCMonth()]}`;
  if (f.getUTCMonth() !== l.getUTCMonth()) return `${f.getUTCDate()} ${MONTHS[f.getUTCMonth()]} – ${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]}`;
  return `${f.getUTCDate()}–${l.getUTCDate()} ${MONTHS[l.getUTCMonth()]}`;
}
export const HAS_PH = (s) => /\{(BADGE|FOIZ|SANA|KUN|NARX|ESKI)\}/i.test(String(s || ''));
const fillPh = (s, p) =>
  String(s)
    .replace(/\{BADGE\}/gi, String(p.badge || '').replace('−', '-'))
    .replace(/\{FOIZ\}/gi, String(p.badge || '').replace('−', '').replace('-', ''))
    .replace(/\{SANA\}/gi, p.range || p.dates)
    .replace(/\{KUN\}/gi, String(p.days))
    .replace(/\{NARX\}/gi, p.price ? `${p.price} so'm` : '')
    .replace(/\{ESKI\}/gi, p.old ? `${p.old} so'm` : '');

const DEFS = `<defs>
 <linearGradient id="gold" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#9c7024"/><stop offset=".3" stop-color="#e9c46a"/><stop offset=".5" stop-color="#fff1b8"/><stop offset=".7" stop-color="#e2b957"/><stop offset="1" stop-color="#9c7024"/></linearGradient>
 <linearGradient id="goldv" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff6d0"/><stop offset=".45" stop-color="#f0cd6e"/><stop offset=".55" stop-color="#c99a3a"/><stop offset="1" stop-color="#f3d27a"/></linearGradient>
 <radialGradient id="medal" cx=".38" cy=".3" r=".8"><stop offset="0" stop-color="#fffbe6"/><stop offset=".42" stop-color="#f0cd6e"/><stop offset="1" stop-color="#a1721f"/></radialGradient>
 <linearGradient id="badge" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff3c4"/><stop offset=".45" stop-color="#e2b957"/><stop offset="1" stop-color="#8f6a22"/></linearGradient>
 <linearGradient id="red" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#7a0610"/><stop offset=".5" stop-color="#b3121f"/><stop offset="1" stop-color="#6d0410"/></linearGradient>
 <linearGradient id="rib" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#d0203a"/><stop offset=".5" stop-color="#9e0d22"/><stop offset="1" stop-color="#6d0716"/></linearGradient>
 <linearGradient id="burg" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5c0a1c"/><stop offset=".5" stop-color="#8b1430"/><stop offset="1" stop-color="#55081a"/></linearGradient>
 <linearGradient id="black" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1a1a1a"/><stop offset="1" stop-color="#0b0b0b"/></linearGradient>
 <linearGradient id="cream" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#f7f1e7"/><stop offset=".5" stop-color="#efe5d5"/><stop offset="1" stop-color="#f8f3ea"/></linearGradient>
 <linearGradient id="bronze" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#c79a5b"/><stop offset="1" stop-color="#8a5f2e"/></linearGradient>
 <radialGradient id="dark" cx=".5" cy=".42" r=".75"><stop offset="0" stop-color="#25221d"/><stop offset=".55" stop-color="#0f0e0d"/><stop offset="1" stop-color="#050505"/></radialGradient>
 <radialGradient id="spot" cx=".5" cy=".1" r=".9"><stop offset="0" stop-color="#fff2c9" stop-opacity=".28"/><stop offset="1" stop-color="#000" stop-opacity="0"/></radialGradient>
 <linearGradient id="redstrip" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#3a0008" stop-opacity="0"/><stop offset=".2" stop-color="#7d0a18"/><stop offset=".8" stop-color="#7d0a18"/><stop offset="1" stop-color="#3a0008" stop-opacity="0"/></linearGradient>
 <radialGradient id="nyred" cx=".5" cy=".35" r=".8"><stop offset="0" stop-color="#c4122a"/><stop offset=".6" stop-color="#8e0a1c"/><stop offset="1" stop-color="#5a0510"/></radialGradient>
 <radialGradient id="nybot" cx=".5" cy=".3" r=".9"><stop offset="0" stop-color="#9e0d22"/><stop offset="1" stop-color="#4a040e"/></radialGradient>
 <radialGradient id="warm" cx=".5" cy=".4" r=".8"><stop offset="0" stop-color="#5b2a14"/><stop offset="1" stop-color="#1e0b06"/></radialGradient>
 <radialGradient id="bulb"><stop offset="0" stop-color="#fffbe0"/><stop offset=".35" stop-color="#ffd36b"/><stop offset="1" stop-color="#ffb02e" stop-opacity="0"/></radialGradient>
 <linearGradient id="marble" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#faf7f2"/><stop offset=".5" stop-color="#e6e0d7"/><stop offset="1" stop-color="#f6f2ec"/></linearGradient>
 <filter id="mtex"><feTurbulence type="fractalNoise" baseFrequency="0.006 0.02" numOctaves="3" seed="7"/><feColorMatrix values="0 0 0 0 0.62  0 0 0 0 0.56  0 0 0 0 0.48  0 0 0 0.9 -0.35"/></filter>
 <filter id="sh" x="-20%" y="-20%" width="140%" height="160%"><feGaussianBlur in="SourceAlpha" stdDeviation="9"/><feOffset dy="7"/><feComponentTransfer><feFuncA type="linear" slope=".55"/></feComponentTransfer><feMerge><feMergeNode/><feMergeNode in="SourceGraphic"/></feMerge></filter>
 <filter id="glow" x="-40%" y="-40%" width="180%" height="180%"><feGaussianBlur stdDeviation="12" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
 <filter id="blur"><feGaussianBlur stdDeviation="7"/></filter>
</defs>`;

// --- bezaklar ---
const gl = (y) => `<rect x="0" y="${y}" width="${W}" height="4" fill="url(#gold)"/>`;
const orn = (y) => `${gl(y)}${gl(y + 16)}<g transform="translate(${W / 2},${y + 10})"><rect x="-24" y="-24" width="48" height="48" transform="rotate(45)" fill="#0f0f0f" stroke="url(#gold)" stroke-width="4"/><rect x="-11" y="-11" width="22" height="22" transform="rotate(45)" fill="none" stroke="#e2b957" stroke-width="2"/></g>`;
const star = (x, y, r) => {
  const p = [];
  for (let i = 0; i < 10; i++) {
    const a = (Math.PI / 5) * i - Math.PI / 2;
    const rr = i % 2 ? r * 0.42 : r;
    p.push(`${(x + rr * Math.cos(a)).toFixed(1)},${(y + rr * Math.sin(a)).toFixed(1)}`);
  }
  return `<polygon points="${p.join(' ')}" fill="url(#goldv)"/>`;
};
const flake = (x, y, r, o = 0.8) => {
  let s = `<g transform="translate(${x},${y})" stroke="#f3d27a" stroke-width="${(r / 9).toFixed(1)}" stroke-linecap="round" opacity="${o}">`;
  for (let i = 0; i < 6; i++) s += `<g transform="rotate(${i * 60})"><line x1="0" y1="0" x2="0" y2="${-r}"/><line x1="0" y1="${-r * 0.55}" x2="${r * 0.25}" y2="${-r * 0.8}"/><line x1="0" y1="${-r * 0.55}" x2="${-r * 0.25}" y2="${-r * 0.8}"/></g>`;
  return `${s}</g>`;
};
const fil = (x, y, sx, sy) => `<g transform="translate(${x},${y}) scale(${sx},${sy})" fill="none" stroke="#e2b957" stroke-width="4"><path d="M0 120 Q0 0 120 0"/><path d="M20 120 Q20 20 120 20" stroke-width="2"/><path d="M40 60 q20 -40 60 -30 q-30 10 -25 40 q-15 -20 -35 -10 Z" fill="#e9c46a" stroke="none"/><circle cx="20" cy="20" r="7" fill="#f3d27a" stroke="none"/></g>`;
const lights = (y0, sag) => {
  let s = `<path d="M -20 ${y0} Q ${W / 2} ${y0 + sag * 2} ${W + 20} ${y0}" fill="none" stroke="#3b1a0a" stroke-width="2" opacity=".6"/>`;
  for (let i = 0; i <= 22; i++) {
    const t = i / 22;
    const x = -20 + (W + 40) * t;
    const y = (1 - t) * (1 - t) * y0 + 2 * (1 - t) * t * (y0 + sag * 2) + t * t * y0 + 6;
    s += `<circle cx="${x.toFixed(0)}" cy="${y.toFixed(0)}" r="24" fill="url(#bulb)"/><circle cx="${x.toFixed(0)}" cy="${y.toFixed(0)}" r="5" fill="#fff6cf"/>`;
  }
  return s;
};
let seed = 7;
const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
// 3D oltin matn (pastga qatlam-qatlam soya)
const t3d = (x, y, size, text, f = SER, ls = 2) => [5, 4, 3, 2, 1].map((d) => T(x, y + d, size, '#5c3f0f', text, { f, ls })).join('') + T(x, y, size, 'url(#goldv)', text, { f, ls });
// yoy bo'ylab harflar (textPath o'rniga — librsvg'da ishonchli)
function arcText(text, cx, cy, rx, ry, size) {
  const chars = [...text];
  const adv = chars.map((c) => (c === ' ' ? 0.32 : /[MW]/.test(c) ? 0.9 : /[I]/.test(c) ? 0.42 : 0.72) * size);
  const total = adv.reduce((a, b) => a + b, 0);
  let x = cx - total / 2;
  let out = '';
  chars.forEach((c, i) => {
    const mx = x + adv[i] / 2;
    x += adv[i];
    if (c === ' ') return;
    const u = Math.max(-0.99, Math.min(0.99, (mx - cx) / rx));
    const y = cy - ry * Math.sqrt(1 - u * u);
    const ang = (Math.atan2(ry * u, rx * Math.sqrt(1 - u * u)) * 180) / Math.PI;
    for (const d of [4, 3, 2, 1]) out += `<text x="0" y="0" transform="translate(${mx.toFixed(1)},${(y + d).toFixed(1)}) rotate(${ang.toFixed(1)})" font-family="${SER}" font-weight="700" font-size="${size}" fill="#5c3f0f" text-anchor="middle">${esc(c)}</text>`;
    out += `<text x="0" y="0" transform="translate(${mx.toFixed(1)},${y.toFixed(1)}) rotate(${ang.toFixed(1)})" font-family="${SER}" font-weight="700" font-size="${size}" fill="url(#goldv)" text-anchor="middle">${esc(c)}</text>`;
  });
  return out;
}

// ---------- tartib: istoriya (9:16) va post (1:1) ----------
const LAYOUT = {
  story: { H: 1920, sq: false, hdr: [170, 610], ph: [610, 1370], ft: [1370, 1920], k: 1, card: { x: 110, y: 660, w: 860, h: 640 } },
  square: { H: 1080, sq: true, hdr: [0, 300], ph: [300, 735], ft: [735, 1080], k: 0.72, card: { x: 250, y: 322, w: 580, h: 390 } },
};

function footer(style, L, p) {
  const [f0, f1] = L.ft;
  const { k, sq } = L;
  const dates = p.dates;
  const parts = [];
  const tail = (y, gold = 'url(#gold)', italic = '#ffffff') =>
    (p.line ? T(W / 2, y, fit(p.line, 940, 52 * k, 0.7), gold, p.line, { ls: 3 }) : '') +
    (sq && p.line ? '' : T(W / 2, p.line ? y + 58 : y + 10 * k, (p.line ? 40 : 48) * k, italic, 'Ulgurib qoling!', { w: 400, f: SER, extra: 'font-style="italic"' })) +
    T(W / 2, f1 - (style === 4 ? (sq ? 40 : 48) : sq ? 22 : 26), fit(CONTACT(), style === 4 ? 940 : 1000, 31, 0.58), style === 2 ? '#fffaf0' : '#f5f5f5', CONTACT(), { w: 400 });
  if (style === 1) {
    parts.push(`<rect x="0" y="${f0}" width="${W}" height="${f1 - f0}" fill="url(#black)"/>`, orn(f0 + 20));
    parts.push(T(W / 2, f0 + (sq ? 120 : 170), fit(dates, 980, 110 * k, 0.66), 'url(#goldv)', dates, { extra: 'filter="url(#sh)"' }));
    parts.push(T(W / 2, f0 + (sq ? 175 : 250), 54 * k, '#ffffff', `FAQAT ${p.days} KUN!`, { w: 400, ls: 2 }));
    if (!sq) parts.push(orn(f0 + 290));
    parts.push(tail(f0 + (sq ? 250 : 400)));
  } else if (style === 2) {
    parts.push(`<rect x="0" y="${f0}" width="${W}" height="${f1 - f0}" fill="url(#bronze)"/>`);
    const ry = f0 + 20;
    const rh = sq ? 140 : 200;
    parts.push(`<g filter="url(#sh)"><path d="M60 ${ry} H1020 L985 ${ry + rh / 2} L1020 ${ry + rh} H60 L95 ${ry + rh / 2} Z" fill="url(#burg)" stroke="url(#gold)" stroke-width="5"/></g>`);
    parts.push(T(W / 2, ry + rh * 0.52, fit(dates, 820, 88 * k, 0.66), 'url(#goldv)', dates));
    parts.push(T(W / 2, ry + rh * 0.85, 44 * k, '#ffffff', `FAQAT ${p.days} KUN!`, { w: 400, ls: 3 }));
    parts.push(tail(ry + rh + (sq ? 60 : 110), '#fff7e8', '#fff7e8'));
  } else if (style === 3) {
    parts.push(`<rect x="0" y="${f0}" width="${W}" height="${f1 - f0}" fill="#070707"/>`, `<line x1="0" y1="${f0}" x2="${W}" y2="${f0}" stroke="url(#gold)" stroke-width="3"/>`);
    const sy = f0 + (sq ? 22 : 45);
    const sh = sq ? 110 : 150;
    parts.push(`<rect x="0" y="${sy}" width="${W}" height="${sh}" fill="url(#redstrip)"/>`, T(W / 2, sy + sh * 0.68, fit(dates, 960, 84 * k, 0.66), 'url(#goldv)', dates, { extra: 'filter="url(#sh)"' }));
    const ty = sy + sh + (sq ? 20 : 40);
    const th = sq ? 66 : 100;
    parts.push(`<g filter="url(#sh)"><path d="M300 ${ty} H780 L820 ${ty + th / 2} L780 ${ty + th} H300 L260 ${ty + th / 2} Z" fill="url(#badge)"/></g>`, T(W / 2, ty + th * 0.66, 44 * k, '#1a1a1a', `FAQAT ${p.days} KUN!`, { ls: 3 }));
    parts.push(tail(ty + th + (sq ? 48 : 80)));
  } else {
    parts.push(`<rect x="0" y="${f0}" width="${W}" height="${f1 - f0}" fill="url(#nybot)"/>`, `<rect x="0" y="${f0 - 2}" width="${W}" height="6" fill="url(#gold)"/>`);
    parts.push(`<rect x="30" y="${f0 + 30}" width="${W - 60}" height="${f1 - f0 - 60}" fill="none" stroke="#e2b957" stroke-width="2"/>`, fil(30, f0 + 30, 0.55, 0.55), fil(W - 30, f0 + 30, -0.55, 0.55), fil(30, f1 - 30, 0.55, -0.55), fil(W - 30, f1 - 30, -0.55, -0.55));
    const ry = f0 + (sq ? 50 : 75);
    const rh = sq ? 100 : 140;
    parts.push(`<g filter="url(#sh)"><path d="M70 ${ry} H1010 L970 ${ry + rh / 2} L1010 ${ry + rh} H70 L110 ${ry + rh / 2} Z" fill="url(#rib)" stroke="url(#gold)" stroke-width="5"/></g>`, T(W / 2, ry + rh * 0.68, fit(dates, 820, 68 * k, 0.66), 'url(#goldv)', dates));
    const ty = ry + rh + (sq ? 16 : 30);
    const th = sq ? 60 : 90;
    parts.push(`<g filter="url(#sh)"><path d="M350 ${ty} H730 L770 ${ty + th / 2} L730 ${ty + th} H350 L310 ${ty + th / 2} Z" fill="url(#medal)"/></g>`, T(W / 2, ty + th * 0.66, 42 * k, '#5a0510', `FAQAT ${p.days} KUN!`, { ls: 3 }));
    parts.push(tail(ty + th + (sq ? 46 : 80), 'url(#goldv)'));
  }
  return parts.join('');
}

function header(style, L) {
  const [h0, h1] = L.hdr;
  const { sq } = L;
  const mid = (h0 + h1) / 2;
  if (style === 1) {
    return `<rect x="0" y="${h0}" width="${W}" height="${h1 - h0}" fill="url(#red)"/>${gl(h0 + (sq ? 14 : 0))}${gl(h1 - 18)}${gl(h1 - 6)}
      ${T(W / 2, mid + (sq ? 30 : 30), sq ? 150 : 200, '#ffffff', 'AKSIYA', { f: SER, ls: 4, extra: 'filter="url(#sh)"' })}
      ${T(W / 2, mid + (sq ? 95 : 130), sq ? 38 : 50, 'url(#gold)', '— MAXSUS TAKLIF —', { w: 400, ls: 4 })}`;
  }
  if (style === 2) {
    const bot = h1;
    const ly = bot / 2 + (sq ? 72 : 100);
    return `<rect x="0" y="0" width="${W}" height="${bot}" fill="url(#cream)"/><rect x="0" y="0" width="${W}" height="${bot}" filter="url(#mtex)" opacity=".55"/>
      <rect x="30" y="30" width="${W - 60}" height="${bot - 60}" fill="none" stroke="url(#gold)" stroke-width="4"/><rect x="44" y="44" width="${W - 88}" height="${bot - 88}" fill="none" stroke="#d6b46a" stroke-width="1.5"/>
      ${T(W / 2, bot / 2 + (sq ? 20 : 30), sq ? 92 : 100, '#121212', 'KATTA AKSIYA', { f: SER, ls: 2 })}
      <line x1="110" y1="${ly}" x2="210" y2="${ly}" stroke="#c9a24a" stroke-width="2.5"/><line x1="870" y1="${ly}" x2="970" y2="${ly}" stroke="#c9a24a" stroke-width="2.5"/>
      ${T(W / 2, ly + (sq ? 12 : 16), sq ? 34 : 46, '#b8892b', 'MAXSUS TAKLIF', { w: 400, ls: 6 })}`;
  }
  if (style === 3) {
    const y0 = sq ? 26 : 90;
    const y1 = sq ? h1 - 14 : 470;
    const cy = (y0 + y1) / 2;
    return `<path d="M90 ${y0} H990 L1030 ${y0 + 40} V${y1 - 40} L990 ${y1} H90 L50 ${y1 - 40} V${y0 + 40} Z" fill="#0a0a0a" stroke="url(#gold)" stroke-width="4"/>
      <path d="M115 ${y0 + 25} H965 L1000 ${y0 + 60} V${y1 - 60} L965 ${y1 - 25} H115 L80 ${y1 - 60} V${y0 + 60} Z" fill="none" stroke="#c9a24a" stroke-width="1.5" opacity=".8"/>
      ${t3d(W / 2, cy + (sq ? 15 : 20), sq ? 82 : 88, 'KATTA AKSIYA')}${star(150, cy - 10, 20)}${star(930, cy - 10, 20)}
      ${T(W / 2, cy + (sq ? 78 : 110), sq ? 32 : 42, '#e9c46a', '— MAXSUS TAKLIF —', { w: 400, ls: 6 })}`;
  }
  const hb = sq ? h1 : 600;
  return `<rect x="0" y="0" width="${W}" height="${hb}" fill="url(#nyred)"/>${lights(sq ? 16 : 40, sq ? 24 : 40)}${fil(20, 20, 1, 1)}${fil(W - 20, 20, -1, 1)}
    ${flake(90, hb - (sq ? 55 : 130), sq ? 26 : 34)}${flake(990, hb - (sq ? 55 : 130), sq ? 26 : 34)}${sq ? '' : flake(200, 170, 20, 0.6) + flake(880, 170, 20, 0.6)}
    ${arcText('YANGI YIL AKSIYASI', W / 2, sq ? 200 : 380, 520, sq ? 90 : 200, sq ? 60 : 74)}
    ${T(W / 2, sq ? 250 : 470, sq ? 50 : 72, '#ffffff', 'KATTA CHEGIRMA', { ls: 4, extra: 'filter="url(#sh)"' })}
    <rect x="0" y="${hb - 4}" width="${W}" height="6" fill="url(#gold)"/>`;
}

function scene(style, L) {
  const [p0, p1] = L.ph;
  const c = L.card;
  if (style === 1) return `<rect x="0" y="0" width="${W}" height="${L.H}" fill="#121212"/><rect x="0" y="${p0}" width="${W}" height="${p1 - p0}" fill="url(#black)"/>`;
  if (style === 2) {
    const aw = L.sq ? 170 : 250;
    return `<rect x="0" y="${p0}" width="${W}" height="${p1 - p0}" fill="#f6efe3"/>
      <rect x="50" y="${p0 + 40}" width="${aw}" height="${p1 - p0 - 140}" rx="${aw / 2}" fill="#fbf4e6" stroke="#e7cf9b" stroke-width="3"/>
      <rect x="${W - 50 - aw}" y="${p0 + 40}" width="${aw}" height="${p1 - p0 - 140}" rx="${aw / 2}" fill="#fbf4e6" stroke="#e7cf9b" stroke-width="3"/>
      <rect x="0" y="${p1 - 100}" width="${W}" height="100" fill="url(#marble)"/>`;
  }
  if (style === 3) {
    seed = 7;
    let conf = '';
    for (let i = 0; i < 60; i++) {
      const x = rnd() * W;
      const y = p0 + rnd() * (p1 - p0);
      const s = 4 + rnd() * 10;
      conf += `<rect x="${x.toFixed(0)}" y="${y.toFixed(0)}" width="${s.toFixed(1)}" height="${(s * 0.45).toFixed(1)}" fill="#e9c46a" opacity="${(0.35 + rnd() * 0.6).toFixed(2)}" transform="rotate(${(rnd() * 180).toFixed(0)} ${x.toFixed(0)} ${y.toFixed(0)})"/>`;
    }
    const py = c.y + c.h - 6;
    const rx = c.w / 2 + 60;
    return `<rect x="0" y="0" width="${W}" height="${L.H}" fill="url(#dark)"/><rect width="${W}" height="${L.H * 0.5}" fill="url(#spot)"/>${conf}
      <path d="M${W / 2 - rx} ${py} h${2 * rx} v${L.sq ? 14 : 40} a${rx} ${L.sq ? 22 : 40} 0 0 1 -${2 * rx} 0 Z" fill="#141414"/>
      <ellipse cx="${W / 2}" cy="${py}" rx="${rx}" ry="${L.sq ? 22 : 40}" fill="#1d1d1d" stroke="#f0cd6e" stroke-width="4" filter="url(#glow)"/>`;
  }
  seed = 11;
  let bokeh = '';
  for (let i = 0; i < 40; i++) bokeh += `<circle cx="${(rnd() * W).toFixed(0)}" cy="${(p0 + rnd() * (p1 - p0 - 100)).toFixed(0)}" r="${(12 + rnd() * 40).toFixed(0)}" fill="${rnd() > 0.5 ? '#ffcf6b' : '#ff8a5b'}" opacity="${(0.15 + rnd() * 0.35).toFixed(2)}"/>`;
  const gy = p1 - (L.sq ? 60 : 110);
  return `<rect x="0" y="${p0}" width="${W}" height="${p1 - p0}" fill="url(#warm)"/>
    <polygon points="150,${p0 + 30} 70,${gy} 230,${gy}" fill="#0f3d1f" opacity=".55" filter="url(#blur)"/><g filter="url(#blur)">${bokeh}</g>
    <rect x="0" y="${gy}" width="${W}" height="${p1 - gy}" fill="url(#marble)"/>
    <g><rect x="40" y="${gy - 100}" width="140" height="110" fill="#b3121f"/><rect x="102" y="${gy - 100}" width="18" height="110" fill="#e9c46a"/><rect x="40" y="${gy - 55}" width="140" height="18" fill="#e9c46a"/></g>
    <g><rect x="${W - 170}" y="${gy - 80}" width="130" height="90" fill="#e9c46a"/><rect x="${W - 114}" y="${gy - 80}" width="16" height="90" fill="#b3121f"/><rect x="${W - 170}" y="${gy - 43}" width="130" height="14" fill="#b3121f"/></g>`;
}

function badgeSvg(style, L, badge) {
  if (!badge) return '';
  const c = L.card;
  const cx = c.x + c.w - (L.sq ? 10 : 50);
  const cy = c.y + (L.sq ? 40 : 70);
  const r = L.sq ? 100 : 150;
  const pct = badge.startsWith('−');
  const big = fit(badge, r * 1.45, r * 0.58, 0.62);
  if (style === 3) {
    return `<g transform="translate(${cx},${cy})" filter="url(#sh)"><rect x="${-r}" y="${-r * 0.75}" width="${2 * r}" height="${1.5 * r}" rx="${r * 0.3}" fill="url(#badge)"/><rect x="${-r + 14}" y="${-r * 0.75 + 14}" width="${2 * r - 28}" height="${1.5 * r - 28}" rx="${r * 0.24}" fill="none" stroke="#fff6d0" stroke-opacity=".7" stroke-width="3"/>
      ${T(0, pct ? big * 0.2 : big * 0.36, big, '#141414', badge, { ls: -2 })}${pct ? T(0, r * 0.5, r * 0.24, '#141414', 'CHEGIRMA', { ls: 2 }) : ''}</g>`;
  }
  const ink = style === 4 ? '#3a0a0a' : '#1a1a1a';
  return `<g transform="translate(${cx},${cy})">${style === 4 ? `<circle r="${r + 22}" fill="#ffd36b" opacity=".35" filter="url(#glow)"/>` : ''}<circle r="${r}" fill="url(#medal)" filter="url(#sh)"/><circle r="${r - 15}" fill="none" stroke="#fffbe6" stroke-opacity=".7" stroke-width="3"/>
    ${T(0, pct ? big * 0.2 : big * 0.36, big, ink, badge, { ls: -2 })}${pct ? T(0, r * 0.48, r * 0.25, ink, 'CHEGIRMA', { ls: 1 }) : ''}</g>`;
}

// 0 = avto: dekabrda yangi yil, boshqa oylarda 1–3 tasodifiy
export function autoStyle(now = Date.now()) {
  if (new Date(now + TZ).getUTCMonth() === 11) return 4;
  return 1 + Math.floor(Math.random() * 3);
}

export function promoSvg(style, fmt, p) {
  const L = LAYOUT[fmt];
  const c = L.card;
  const bottom = `<svg width="${W}" height="${L.H}" xmlns="http://www.w3.org/2000/svg">${DEFS}${scene(style, L)}${header(style, L)}${footer(style, L, p)}
    <rect x="${c.x}" y="${c.y}" width="${c.w}" height="${c.h}" rx="14" fill="#ffffff" filter="url(#sh)" ${style === 3 ? 'stroke="#c9a24a" stroke-width="3"' : ''}/></svg>`;
  const top = `<svg width="${W}" height="${L.H}" xmlns="http://www.w3.org/2000/svg">${DEFS}${badgeSvg(style, L, p.badge)}</svg>`;
  return { bottom, top, L };
}

async function render(sharp, prodBuf, style, fmt, p) {
  const { bottom, top, L } = promoSvg(style, fmt, p);
  const c = L.card;
  const pad = 24;
  const prod = await sharp(prodBuf).rotate().resize(c.w - 2 * pad, c.h - 2 * pad, { fit: 'contain', background: '#ffffff' }).flatten({ background: '#ffffff' }).toBuffer();
  const base = await sharp(Buffer.from(bottom)).png().toBuffer();
  return sharp(base)
    .composite([{ input: prod, top: c.y + pad, left: c.x + pad }, { input: Buffer.from(top), top: 0, left: 0 }])
    .flatten({ background: '#000000' })
    .jpeg({ quality: 88 })
    .toBuffer();
}


// ---------- 🤖 AI dizayn (5): Gemini mahsulot atrofiga sahna chizadi, matn/narx/sana — o'zimizniki (xatosiz) ----------
export let lastAiError = '';
const AI_MODEL = () => process.env.GEMINI_IMAGE_MODEL || 'gemini-2.5-flash-image';
const AI_TIMEOUT = () => Number(process.env.GEMINI_IMAGE_TIMEOUT_MS) || 70000;
const THEMES = [
  'ultra-luxury black studio: glossy black marble podium with a thin gold edge, a single warm golden spotlight from above, soft volumetric light rays, fine golden dust particles, deep shadows, cinematic high-end jewelry-campaign look',
  'refined champagne and ivory studio: polished cream marble podium, soft diffused daylight, silk drapery and a satin gold ribbon in the background, elegant minimal luxury perfume-campaign look',
  'opulent deep burgundy and gold: dark red velvet backdrop, brushed gold accents, a few elegant gift boxes with satin ribbons softly blurred in the background, warm glowing bokeh, premium magazine-cover look',
  'midnight navy and gold: dark blue satin backdrop, subtle gold sparkles, reflective glossy dark surface with mirror reflection of the product, soft rim light, luxury watch-campaign look',
];
const NY_THEME = 'luxurious New Year scene: deep burgundy and gold, glossy black-and-gold podium, softly blurred warm string-light bokeh, elegant frosted pine branches, gold and red ornaments and satin-ribboned gift boxes in the background, falling golden snow sparkles, cinematic high-end holiday campaign look';
const aiTheme = (now) => (new Date(now + TZ).getUTCMonth() === 11 ? NY_THEME : THEMES[Math.floor(Math.random() * THEMES.length)]);

async function aiScene(sharp, prodBuf, ratio, theme, custom = '', textMode = false) {
  await loadAiKeys().catch(() => {});
  const key = process.env.GEMINI_API_KEY;
  if (!key) throw new Error('GEMINI_API_KEY yo\'q');
  const jpg = await sharp(prodBuf).rotate().resize(1024, 1024, { fit: 'inside', withoutEnlargement: true }).flatten({ background: '#ffffff' }).jpeg({ quality: 90 }).toBuffer();
  const keep = ' Keep the product from the attached photo EXACTLY as it is (same shape, colors, details). Keep the top-right corner and the bottom 30% calm and uncluttered. Absolutely no text, letters, numbers, logos or watermarks in the image.';
  const keepT = ' Keep the product from the attached photo EXACTLY as it is (same shape, colors, details). Render ALL requested text perfectly readable and EXACTLY as written (correct spelling, no extra words).';
  const prompt = custom && textMode ? `${custom}${keepT}` : custom ? `${custom}${keep}` : `Create a premium advertising poster background for a gift shop. Take the product from the attached photo and place it EXACTLY as it is (do not change its shape, colors, details or branding) in the center of a ${theme}. Premium commercial photography: shallow depth of field with the product perfectly sharp, cinematic lighting with a subtle rim light, realistic soft shadows and a gentle reflection on the surface, rich contrast, 8k, ultra-detailed, award-winning advertising campaign. The whole image must feel expensive, elegant and luxurious — never cheap, cluttered or cartoonish. Composition: product large in the middle; keep the top-right corner and the bottom 30% of the image calm, dark and uncluttered (text will be added there). IMPORTANT: absolutely no text, no letters, no numbers, no logos, no watermarks anywhere in the image.`;
  const body = { contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: 'image/jpeg', data: jpg.toString('base64') } }] }], generationConfig: { responseModalities: ['IMAGE'], imageConfig: { aspectRatio: ratio } } };
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${AI_MODEL()}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(AI_TIMEOUT()),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`Gemini ${r.status}: ${j?.error?.message || ''}`.slice(0, 300));
  const part = (j.candidates?.[0]?.content?.parts || []).find((x) => (x.inlineData || x.inline_data)?.data);
  const d = part && (part.inlineData || part.inline_data).data;
  if (!d) throw new Error(`Gemini rasm qaytarmadi: ${j.candidates?.[0]?.finishReason || j.promptFeedback?.blockReason || 'noma\'lum'}`);
  return Buffer.from(d, 'base64');
}

function aiOverlay(L, p) {
  const { H, sq, k } = L;
  const bh = sq ? 330 : 560;
  const y0 = H - bh;
  const dates = p.dates;
  const f = (...a) => a.join('');
  const body = f(
    `<defs><linearGradient id="aifade" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#000" stop-opacity="0"/><stop offset=".45" stop-color="#050505" stop-opacity=".82"/><stop offset="1" stop-color="#050505" stop-opacity=".96"/></linearGradient></defs>`,
    `<rect x="0" y="${y0}" width="${W}" height="${bh}" fill="url(#aifade)"/>`,
    `<rect x="26" y="26" width="${W - 52}" height="${H - 52}" fill="none" stroke="url(#gold)" stroke-width="3"/><rect x="40" y="40" width="${W - 80}" height="${H - 80}" fill="none" stroke="#c9a24a" stroke-width="1" opacity=".7"/>`,
    `<rect x="120" y="${H - (sq ? 262 : 442)}" width="${W - 240}" height="2" fill="url(#gold)"/><g transform="translate(${W / 2},${H - (sq ? 261 : 441)})"><rect x="-11" y="-11" width="22" height="22" transform="rotate(45)" fill="#0b0b0b" stroke="url(#gold)" stroke-width="3"/></g>`,
    T(W / 2, H - (sq ? 170 : 300), fit(dates, 980, 96 * k, 0.66), 'url(#goldv)', dates, { extra: 'filter="url(#sh)"' }),
    T(W / 2, H - (sq ? 112 : 215), 46 * k, '#ffffff', `FAQAT ${p.days} KUN!`, { w: 400, ls: 3 }),
    p.line ? T(W / 2, H - (sq ? 62 : 150), fit(p.line, 940, 44 * k, 0.7), 'url(#gold)', p.line, { ls: 3 }) : '',
    T(W / 2, H - (sq ? 24 : 70), fit(CONTACT(), 1000, 31, 0.58), '#f5f5f5', CONTACT(), { w: 600 }),
  );
  return `<svg width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg">${DEFS}${body}</svg>`;
}

async function renderAi(sharp, prodBuf, fmt, p, theme, custom = '') {
  const L = LAYOUT[fmt];
  const textMode = HAS_PH(custom);
  const raw = await aiScene(sharp, prodBuf, fmt === 'story' ? '9:16' : '1:1', theme, textMode ? fillPh(custom, p) : custom, textMode);
  const bg = await sharp(raw).resize(W, L.H, { fit: 'cover' }).toBuffer();
  // matnni AI o'zi chizadi (promptda {BADGE}/{SANA} bor) — ustiga hech narsa qo'ymaymiz
  if (textMode) return sharp(bg).jpeg({ quality: 90 }).toBuffer();
  const badgeL = { sq: L.sq, card: L.sq ? { x: 600, y: 90, w: 310, h: 0 } : { x: 600, y: 150, w: 340, h: 0 } };
  const top = `<svg width="${W}" height="${L.H}" xmlns="http://www.w3.org/2000/svg">${DEFS}${badgeSvg(1, badgeL, p.badge)}</svg>`;
  return sharp(bg).composite([{ input: Buffer.from(aiOverlay(L, p)), top: 0, left: 0 }, { input: Buffer.from(top), top: 0, left: 0 }]).flatten({ background: '#000000' }).jpeg({ quality: 88 }).toBuffer();
}

// imageUrl → { url (post 1:1), story (9:16), style } yoki null (xato bo'lsa post asl rasm bilan chiqadi)
export async function makePromoImage(imageUrl, { from = Date.now(), till, badge = '', style = 0, line = '', name = 'promo', aiPrompt = '', price = '', old = '' } = {}) {
  const opts = { price, old };
  if (!selfHosted() || !imageUrl) return null;
  const sharp = (await import('sharp')).default;
  await loadAiKeys().catch(() => {});
  // 0 = avto: Gemini kaliti bo'lsa 🤖 AI, bo'lmasa oddiy dizaynlar
  let st = PROMO_STYLES.includes(Number(style)) ? Number(style) : process.env.GEMINI_API_KEY ? 5 : autoStyle(from);
  lastAiError = '';
  const raw = await downloadImage(imageUrl);
  const days = Math.max(1, Math.round((till - from) / 86400000));
  const p = { dates: promoDates(from, till), range: promoRange(from, till), days, badge, line, price: opts.price, old: opts.old };
  let sq;
  let story;
  if (st === 5) {
    try {
      const theme = aiTheme(from);
      [sq, story] = await Promise.all([renderAi(sharp, raw, 'square', p, theme, aiPrompt), renderAi(sharp, raw, 'story', p, theme, aiPrompt)]);
    } catch (e) {
      console.error(`promo AI rasm: ${e.message} — oddiy dizaynga qaytdim`);
      st = autoStyle(from);
      sq = null;
      if (process.env.PROMO_AI_ERR_THROW === '1') throw e;
      lastAiError = e.message;
    }
  }
  if (!sq) [sq, story] = await Promise.all([render(sharp, raw, st, 'square', p), render(sharp, raw, st, 'story', p)]);
  try {
    cleanMedia('promo', 30 * 86400000);
  } catch {}
  const id = `${String(name).replace(/[^\w-]/g, '')}-${Date.now().toString(36)}`;
  return { url: putMedia(`promo/${id}.jpg`, sq), story: putMedia(`promo/${id}-s.jpg`, story), style: st };
}
