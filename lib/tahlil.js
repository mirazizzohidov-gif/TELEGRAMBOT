// Dashboard "💰 Savdo" ichidagi tahlillar: 🔤 ABCD sotuvi, 🎯 oylik reja, 🚀 o'sayotgan / tushayotgan,
// 💸 boy berilgan savdo, 🆕 yangi mahsulotlar, 🗑 yo'qotishlar (Uzumga yuborilgani alohida).
//
// Asos bitta: kun × mahsulot sotuvi (HISTORY kun) + mahsulotlar (qoldiq, narx). U orqa fonda yig'iladi va
// Redis'da turadi, shuning uchun davrni almashtirish BITO'ga sotuv so'rovini yubormaydi.
//
// Guruh DAVRDAN OLDINGI 90 kun bo'yicha: aks holda bitta sotilgan D mahsulot o'sha zahoti D'dan chiqib ketadi.
// O'tgan davr ham o'zidan oldingi 90 kunlik guruhlar bilan hisoblanadi — solishtirish teng bo'ladi.
import { bitoPost, imageUrl, productImage, productStock } from './bito.js';
import { allProducts, needPrices } from './bitostat.js';
import { costMap, priceMap, RETAIL_PRICE_ID } from './costs.js';
import { igImageUrl } from './ig.js';
import { inParallel, reportList, salesByDay, weekChunks, withCosts } from './sales.js';
import { periodRange, prevRange, warmSales } from './salesweb.js';
import { isTradable } from './stock.js';
import * as db from './store.js';
import { errText } from './util.js';

const DAY = 86400000;
const TZ = 5 * 3600000;
const ABC_DAYS = 90;
const HISTORY = 31 + 31 + ABC_DAYS; // eng uzun davr (oy) + oldingi davr + 90 kun
const NEW_DAYS = 30;
// Belgilangan vaqtlarda (Toshkent) yangilanadi; sahifa ochilganda tayyor natija ko'rsatiladi, darhol yangilash — 🔄.
// Ombor'ning 12:00 / 21:00 yangilanishiga to'g'ri kelmasin.
export const TAHLIL_AT = (process.env.TAHLIL_AT || '08:00,13:00,18:00,22:00').split(',').map((x) => x.trim()).filter((x) => /^\d{2}:\d{2}$/.test(x)).sort();
const FULL_MS = 36 * 3600000; // eski kunlar kuniga bir marta (birinchi vaqtda) qayta o'qiladi, boshqa payt faqat oxirgi 3 kun
const STALE_MS = 48 * 3600000; // bundan eski asos ko'rsatilmaydi, yangisi kutiladi
const LIST = 50;
const UZUM = /uzum/i;
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const day = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const noon = (d) => Date.parse(`${d}T12:00:00+05:00`);
const addDays = (d, k) => day(noon(d) + k * DAY);
const daysBetween = (a, b) => Math.round((noon(b) - noon(a)) / DAY);
const iso = (d, end) => `${d}T${end ? '23:59:59' : '00:00:00'}+05:00`;

// ---------- hisob (sof funksiyalar, test/tahlil.test.js) ----------

// [from, till] oralig'idagi sotuv: Map pid -> { sold, net, cost }
export function sumDays(days, from, till) {
  const out = new Map();
  for (const [d, items] of Object.entries(days)) {
    if (d < from || d > till) continue;
    for (const [pid, [sold, net, cost]] of Object.entries(items)) {
      const c = out.get(pid) || { sold: 0, net: 0, cost: 0 };
      c.sold += sold;
      c.net += net;
      c.cost += cost;
      out.set(pid, c);
    }
  }
  return out;
}

// Davr boshidagi guruhlar: A — tushumning 80%, B — keyingi 15%, C — qolgan 5%, D — sotilmagan, N — yangi
// (davr boshidan ko'pi bilan 30 kun oldin qo'shilgan va hali sotilmagan). Map pid -> 'A'…'N'
export function groupsAt(base, from) {
  const hist = sumDays(base.days, addDays(from, -ABC_DAYS), addDays(from, -1));
  const rows = [...hist].filter(([, r]) => r.net > 0).sort((a, b) => b[1].net - a[1].net);
  const total = rows.reduce((a, [, r]) => a + r.net, 0);
  const g = new Map();
  let run = 0;
  for (const [pid, r] of rows) {
    const share = run / total;
    g.set(pid, share < 0.8 ? 'A' : share < 0.95 ? 'B' : 'C');
    run += r.net;
  }
  const newFrom = noon(from) - NEW_DAYS * DAY;
  for (const p of base.products) if (!g.has(p.pid)) g.set(p.pid, p.created && p.created > newFrom ? 'N' : 'D');
  return g;
}

// Davrdagi holat: har guruhda sotuvda bo'lgan (qoldig'i bor yoki shu davrda sotilgan) mahsulotlar.
// Davr boshidagi qoldiq BITO'da yo'q, shuning uchun hozirgi qoldiq + keyingi sotuvdan bilinadi.
function groupRows(base, from, till) {
  const g = groupsAt(base, from);
  const cur = sumDays(base.days, from, till);
  const after = till < base.till ? sumDays(base.days, from, base.till) : cur;
  const start = noon(till) + DAY / 2;
  const rows = [];
  const known = new Set();
  const gone = {};
  for (const p of base.products) {
    known.add(p.pid);
    if (p.created && p.created > start) continue; // o'sha davrda hali yo'q edi
    const s = cur.get(p.pid);
    const key = g.get(p.pid);
    if (!(p.qty > 0) && !(n(after.get(p.pid)?.sold) > 0)) {
      gone[key] = (gone[key] || 0) + 1;
      continue;
    }
    rows.push({ ...p, g: key, sold: n(s?.sold), net: n(s?.net), profit: n(s?.net) - n(s?.cost) });
  }
  // sotilgan, lekin mahsulotlar ro'yxatida yo'q (BITO'dan o'chirilgan): summa yo'qolmasin
  for (const [pid, s] of cur) {
    if (known.has(pid) || !(s.sold > 0 || s.net)) continue;
    const [name, cat] = base.names[pid] || ['—', ''];
    rows.push({ pid, name, sku: '', cat, img: '', qty: 0, price: 0, cost: 0, created: 0, g: g.get(pid) || 'X', sold: s.sold, net: s.net, profit: s.net - s.cost });
  }
  return { rows, gone };
}

function groupTotals({ rows, gone }) {
  const out = {};
  for (const g of ['A', 'B', 'C', 'D', 'N', 'X']) out[g] = { kinds: 0, sold_kinds: 0, sold: 0, net: 0, profit: 0, out: gone[g] || 0 };
  for (const r of rows) {
    const t = out[r.g];
    t.kinds++;
    if (r.sold > 0) t.sold_kinds++;
    t.sold += r.sold;
    t.net += r.net;
    t.profit += r.profit;
  }
  for (const t of Object.values(out)) t.rate = pct(t.sold_kinds, t.kinds);
  return out;
}

const pick = (p) => ({ name: p.name, sku: p.sku, cat: p.cat, img: p.img, qty: p.qty });

// 🚀 O'sayotgan / tushayotgan: oldingi shunday davrga nisbatan kamida 1,5 barobar o'zgargan, pul farqi kattalari
export function movers(base, from, till, limit = 10) {
  const pr = prevRange(from, till);
  const cur = sumDays(base.days, from, till);
  const prev = sumDays(base.days, pr.from, pr.till);
  const up = [];
  const down = [];
  for (const p of base.products) {
    if (p.created && p.created > noon(pr.from)) continue; // yangilar o'z blokida
    const a = n(cur.get(p.pid)?.sold);
    const b = n(prev.get(p.pid)?.sold);
    const an = n(cur.get(p.pid)?.net);
    const bn = n(prev.get(p.pid)?.net);
    if (Math.max(a, b) < 3) continue;
    const x = { ...pick(p), sold: a, was: b, net: an, was_net: bn, diff: an - bn };
    if (a >= b * 1.5 && an > bn) up.push(x);
    else if (a * 1.5 <= b && an < bn) down.push(x);
  }
  return {
    up: up.sort((x, y) => y.diff - x.diff).slice(0, limit),
    down: down.sort((x, y) => x.diff - y.diff).slice(0, limit),
    up_total: up.length,
    down_total: down.length,
  };
}

// 💸 Boy berilgan savdo: hozir qoldig'i yo'q mahsulot tugaguncha qanday tezlikda sotilgan bo'lsa,
// shu davrdagi bo'sh kunlarda ham shunday sotilardi deb olinadi (taxmin). 60 kundan oldin tugagani hisoblanmaydi.
const LOST_WINDOW = 60;
const LOST_MIN_SOLD = 3;
export function lostSales(base, from, till, limit = 100) {
  const last = new Map();
  for (const [d, items] of Object.entries(base.days)) for (const [pid, [sold]] of Object.entries(items)) if (sold > 0 && !(last.get(pid) >= d)) last.set(pid, d);
  const list = [];
  for (const p of base.products) {
    if (p.qty > 0 || !last.has(p.pid)) continue;
    const lastSale = last.get(p.pid);
    const outDay = p.out && p.out > lastSale ? p.out : lastSale;
    if (daysBetween(outDay, till) > LOST_WINDOW) continue;
    const start = outDay >= from ? addDays(outDay, 1) : from;
    const empty = daysBetween(start, till) + 1;
    if (empty <= 0) continue;
    const wFrom = addDays(outDay, -(LOST_WINDOW - 1));
    let sold = 0;
    let net = 0;
    let cost = 0;
    for (const [d, items] of Object.entries(base.days)) {
      if (d < wFrom || d > outDay || !items[p.pid]) continue;
      sold += items[p.pid][0];
      net += items[p.pid][1];
      cost += items[p.pid][2];
    }
    if (sold < LOST_MIN_SOLD || net <= 0) continue;
    const lived = p.created ? daysBetween(day(p.created), outDay) + 1 : LOST_WINDOW;
    const perDay = sold / Math.min(LOST_WINDOW, Math.max(14, lived));
    const units = perDay * empty;
    list.push({ ...pick(p), out: outDay, empty, per_month: Math.round(perDay * 300) / 10, units: Math.round(units * 10) / 10, lost: (units * net) / sold, lost_profit: (units * (net - cost)) / sold });
  }
  list.sort((a, b) => b.lost - a.lost);
  const sum = (f) => list.reduce((a, x) => a + x[f], 0);
  return { total: list.length, lost: sum('lost'), lost_profit: sum('lost_profit'), units: Math.round(sum('units')), list: list.slice(0, limit) };
}

// 🆕 Oxirgi 30 kunda qo'shilganlar (tanlangan davrga bog'liq emas)
export function newProducts(base, now, limit = 100) {
  const all = sumDays(base.days, addDays(base.till, -NEW_DAYS), base.till);
  const list = base.products
    .filter((p) => p.created && p.created > now - NEW_DAYS * DAY)
    .map((p) => ({ ...pick(p), age: Math.max(0, daysBetween(day(p.created), day(now))), sold: n(all.get(p.pid)?.sold), net: n(all.get(p.pid)?.net), profit: n(all.get(p.pid)?.net) - n(all.get(p.pid)?.cost) }));
  const sold = list.filter((x) => x.sold > 0).sort((a, b) => b.net - a.net);
  const unsold = list.filter((x) => !(x.sold > 0) && x.qty > 0).sort((a, b) => b.age - a.age);
  return {
    total: list.length,
    sold_kinds: sold.length,
    unsold_kinds: unsold.length,
    empty: list.length - sold.length - unsold.length,
    units: sold.reduce((a, x) => a + x.sold, 0),
    net: sold.reduce((a, x) => a + x.net, 0),
    profit: sold.reduce((a, x) => a + x.profit, 0),
    sold: sold.slice(0, limit),
    unsold: unsold.slice(0, limit),
  };
}

// 🎯 Oylik reja: bajarilgani, oy oxiri prognozi (bugungi kunning o'tgan qismi bilan) va qolgan kunlarga kerakli savdo
export function goalView(base, goal, now) {
  const today = day(now);
  const first = `${today.slice(0, 8)}01`;
  const d = Number(today.slice(8, 10));
  const daysIn = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)), 0)).getUTCDate();
  const net = (a, b) => [...sumDays(base.days, a, b).values()].reduce((s, x) => s + x.net, 0);
  const cur = net(first, today);
  const done = Math.max(1, d - 1 + ((now + TZ) % DAY) / DAY);
  const pTill = addDays(first, -1);
  const left = daysIn - d; // bugundan keyingi kunlar
  const target = n(goal?.amount);
  return {
    month: today.slice(0, 7),
    target,
    from_old: Boolean(target && goal.month && goal.month !== today.slice(0, 7)),
    net: cur,
    today: net(today, today),
    day: d,
    days_in: daysIn,
    left,
    pct: pct(cur, target),
    time_pct: pct(Math.min(done, daysIn), daysIn),
    forecast: (cur / done) * daysIn,
    avg_day: cur / done,
    need_day: target > cur ? (target - cur) / (left + 1) : 0,
    prev: net(`${pTill.slice(0, 8)}01`, pTill),
  };
}

// ---------- asos: sotuv + mahsulotlar ----------
const KEY = () => `${db.K.flag('tahlil')}:v1`;
let mem = null;
let job = null;
let lastErr = null;

// Eski kunlar haftalab o'qiladi va har hafta darrov Redis'ga yoziladi: server qayta ishga tushsa yoki BITO xato
// bersa, keyingi urinish qolgan haftalardan davom etadi. Hammasi tugagach bo'laklar o'chiriladi.
const PART_TTL = 3 * 3600;
const PART = (a, b) => `${KEY()}:part:${a}:${b}`;
let progress = null; // { done, total } — sahifadagi foiz uchun
async function loadPast(from, till) {
  const chunks = weekChunks(from, till);
  const out = { days: {}, names: {} };
  const mine = { done: 0, total: chunks.length };
  progress = mine;
  await inParallel(chunks, async ([a, b]) => {
    let part = await db.redis().get(PART(a, b)).catch(() => null);
    if (!part) {
      part = await salesByDay(a, b);
      await db.redis().set(PART(a, b), part, { ex: PART_TTL }).catch((e) => console.error(`tahlil: bo'lak saqlanmadi: ${errText(e)}`));
    }
    Object.assign(out.days, part.days);
    Object.assign(out.names, part.names);
    mine.done++;
  });
  return out;
}
const dropParts = (from, till) => Promise.all(weekChunks(from, till).map(([a, b]) => db.redis().del(PART(a, b)).catch(() => {})));

async function loadBase(old, now, forceFull) {
  const till = day(now);
  const start = addDays(till, -(HISTORY - 1));
  const full = forceFull || !old?.full_at || now - old.full_at > FULL_MS;
  const from = full ? start : addDays(till, -2);
  // bugungi savdo alohida: yig'ish paytida tushgan chek eski kunlar sahifalarini surib yubormaydi
  const [past, today, products, price, cost, stock] = await Promise.all([
    full ? loadPast(from, addDays(till, -1)) : salesByDay(from, addDays(till, -1)),
    salesByDay(till, till),
    allProducts(),
    needPrices('sotuv narxlari', priceMap(RETAIL_PRICE_ID(), { strict: true })),
    costMap().catch(() => ({})),
    db.redis().hgetall(db.K.stock).catch(() => null),
  ]);
  const days = {};
  if (!full) for (const [d, v] of Object.entries(old.days)) if (d >= start && d < from) days[d] = v;
  for (const [d, v] of Object.entries(withCosts({ ...past.days, ...today.days }, cost))) if (d >= from && d <= till) days[d] = v;
  return {
    v: 1,
    at: now,
    full_at: full ? now : old.full_at,
    till,
    days,
    names: { ...(full ? {} : old.names), ...past.names, ...today.names },
    products: products
      .filter((p) => isTradable(p) && !p.is_parent)
      .map((p) => {
        const pid = String(p._id);
        const st = stock?.[pid];
        return {
          pid,
          name: p.name,
          sku: String(p.sku ?? ''),
          cat: p.category?.name || 'Boshqa',
          img: productImage(p) ? igImageUrl(imageUrl(productImage(p)), 'thumb') : '',
          qty: n(productStock(p)),
          price: n(price[pid]),
          cost: n(cost[pid]),
          created: Date.parse(p.created_at) || 0,
          ...(st?.out_at && !st.out_approx ? { out: day(st.out_at) } : {}),
        };
      }),
  };
}

function refresh({ full = false } = {}) {
  if (job) return job;
  const started = Date.now();
  lastErr = null;
  progress = null;
  const p = (async () => {
    const old = mem || (await db.redis().get(KEY()).catch(() => null));
    const b = await loadBase(old?.v === 1 ? old : null, started, full);
    mem = b;
    const saved = await db.redis().set(KEY(), b, { ex: 3 * 86400 }).then(() => true).catch((e) => console.error(`tahlil: saqlanmadi: ${errText(e)}`));
    if (saved && b.full_at === started) await dropParts(addDays(b.till, -(HISTORY - 1)), addDays(b.till, -1));
    console.log(`tahlil: ${b.full_at === started ? "to'liq" : 'yangilandi'}, ${Math.round((Date.now() - started) / 1000)}s`);
  })()
    .catch((e) => {
      lastErr = { at: Date.now(), text: errText(e).slice(0, 300) };
      console.error(`tahlil: ${lastErr.text}`);
    })
    .finally(() => {
      job = null;
    });
  p.started = started;
  job = p;
  return p;
}

// Tayyor asos darhol qaytadi (🔄 bosilgan bo'lsa yangisi fonda yig'iladi). Umuman yo'q bo'lsa — { pending } yoki { error }.
async function getBase({ fresh = false } = {}) {
  if (!mem) {
    const c = await db.redis().get(KEY()).catch(() => null);
    if (c?.v === 1) mem ||= c;
  }
  const usable = () => mem && Date.now() - mem.at < STALE_MS && mem.till >= addDays(day(Date.now()), -1);
  const failed = lastErr && Date.now() - lastErr.at < 60000 && !fresh;
  if (!job && !failed && (fresh || !usable())) refresh();
  if (usable()) return { base: mem, updating: Boolean(job), error: failed ? lastErr.text : null };
  if (job) await Promise.race([job, new Promise((r) => setTimeout(r, 8000))]);
  if (usable()) return { base: mem, updating: false, error: null };
  if (lastErr && !job) return { error: lastErr.text };
  return { pending: true, secs: job ? Math.round((Date.now() - job.started) / 1000) : 0, ...progress };
}
export const resetTahlil = () => {
  mem = null;
  job = null;
  lastErr = null;
  progress = null;
  writeOffMem.clear();
  lossCache.clear();
  refundPath = null;
};

// asosdagi oxirgi kun bo'yicha davr (yarim tunda asos hali kechagi bo'lsa ham davr va ma'lumot mos turadi)
const rangeOf = (period, base) => periodRange(period, base.till === day(Date.now()) ? Date.now() : noon(base.till));

// ---------- hisobdan chiqarish ----------
const writeOffMem = new Map(); // from:till -> { p }
export async function writeOffs(from, till, { fresh = false } = {}) {
  const key = `${from}:${till}`;
  const c = writeOffMem.get(key);
  if (!fresh && c) return c.p;
  const saved = fresh ? null : (await lossCached(key))?.wo;
  if (Array.isArray(saved)) return saved;
  const p = (async () => {
    const rows = [];
    for (let page = 1; page <= 50; page++) {
      const { list, total } = reportList(await bitoPost('/reports/write-off/by-reason/get-paging', { page, limit: 200, date_from: iso(from), date_to: iso(till, true), from_date: iso(from), to_date: iso(till, true) }));
      for (const r of list) {
        rows.push({ pid: String(r.product?._id || r._id?.product_id || ''), name: r.product?.name || '—', reason: String(r.reason?.name || 'Sababsiz').trim(), units: n(r.total_amount), cost: n(r.total_cost) });
      }
      if (!list.length || (total ? rows.length >= total : list.length < 200)) break;
    }
    return rows;
  })();
  if (writeOffMem.size > 20) writeOffMem.clear();
  writeOffMem.set(key, { p });
  p.catch(() => writeOffMem.delete(key));
  return p;
}
const uzumMap = (rows) => {
  const m = new Map();
  for (const r of rows) if (UZUM.test(r.reason)) m.set(r.pid, (m.get(r.pid) || 0) + r.units);
  return m;
};

// ---------- dashboard ----------
const GOAL = () => db.K.flag('savdoreja');
const NOT_LOSS = () => db.K.flag('savdosabab');

const wait = (b) => (b.pending ? { ok: false, pending: true, secs: b.secs, done: b.done, total: b.total } : { ok: false, error: b.error });

export async function tahlilView(period = '7', { fresh = false } = {}) {
  const b = await getBase({ fresh });
  if (!b.base) return wait(b);
  const { base } = b;
  const { from, till, label } = rangeOf(period, base);
  const pr = prevRange(from, till);
  const now = Date.now();
  const cur = groupRows(base, from, till);
  const uz = await writeOffs(from, till, { fresh }).then(uzumMap).catch(() => null);
  const groups = groupTotals(cur);
  if (uz) {
    for (const g of Object.values(groups)) Object.assign(g, { uzum: 0, uzum_kinds: 0, uzum_unsold: 0 });
    for (const r of cur.rows) {
      const u = n(uz.get(r.pid));
      if (!u) continue;
      groups[r.g].uzum += u;
      groups[r.g].uzum_kinds++;
      if (!(r.sold > 0)) groups[r.g].uzum_unsold++;
    }
  }
  const goal = await db.redis().get(GOAL()).catch(() => null);
  return {
    ok: true,
    at: base.at,
    times: TAHLIL_AT,
    updating: b.updating,
    warn: b.error,
    period: String(period),
    label,
    from,
    till,
    prev: { from: pr.from, till: pr.till },
    groups,
    prev_groups: groupTotals(groupRows(base, pr.from, pr.till)),
    uzum_ok: Boolean(uz),
    movers: movers(base, from, till),
    lost: lostSales(base, from, till),
    fresh: newProducts(base, now),
    goal: goalView(base, goal, base.till === day(now) ? now : noon(base.till) + DAY / 2 - 1000),
  };
}

// Guruh ro'yxati: sotilgan (summa bo'yicha) yoki sotilmagan (qoldiq qiymati bo'yicha), 50 tadan
export async function tahlilList(period, { g = 'A', sold = true, offset = 0 } = {}) {
  const b = await getBase();
  if (!b.base) return wait(b);
  const { from, till } = rangeOf(period, b.base);
  const uz = await writeOffs(from, till).then(uzumMap).catch(() => new Map());
  const days = daysBetween(from, till) + 1;
  const hist = sumDays(b.base.days, addDays(till, -(ABC_DAYS - 1)), till);
  const rows = groupRows(b.base, from, till).rows.filter((r) => r.g === g && r.sold > 0 === sold);
  rows.sort((x, y) => (sold ? y.net - x.net : y.qty * y.price - x.qty * x.price));
  const off = Math.max(0, Math.floor(n(offset)));
  return {
    ok: true,
    g,
    sold,
    days,
    total: rows.length,
    offset: off,
    list: rows.slice(off, off + LIST).map((r) => {
      const speed = n(hist.get(r.pid)?.sold) / ABC_DAYS;
      return { ...pick(r), price: r.price, sold: r.sold, net: r.net, profit: r.profit, uzum: n(uz.get(r.pid)), days_left: speed > 0 && r.qty > 0 ? Math.floor(r.qty / speed) : null };
    }),
  };
}

export async function setGoal(amount) {
  const v = Math.round(n(String(amount ?? '').replace(/[^\d]/g, '')));
  if (v && (v < 100000 || v > 1e12)) return { ok: false, message: "Summa noto'g'ri: kamida 100 000 so'm kiriting" };
  if (!v) await db.redis().del(GOAL());
  else await db.redis().set(GOAL(), { amount: v, month: day(Date.now()).slice(0, 7) });
  return { ok: true, message: v ? '✅ Reja saqlandi' : "🗑 Reja o'chirildi" };
}

// Sababni «yo'qotish» yoki «yo'qotish emas» deb belgilash (Uzum hech qachon yo'qotish emas)
export async function setLossReason(name, loss) {
  const key = String(name || '').trim().slice(0, 80);
  if (!key) return { ok: false, message: "Sabab ko'rsatilmadi" };
  if (UZUM.test(key)) return { ok: false, message: "Uzum yo'qotish hisoblanmaydi" };
  const off = new Set((await db.redis().get(NOT_LOSS())) || []);
  if (loss) off.delete(key);
  else off.add(key);
  await db.redis().set(NOT_LOSS(), [...off]);
  return { ok: true, message: '✅ Saqlandi' };
}

// Mijoz qaytargan mollar: mahsulot bo'yicha sotuv hisobotidagi items_refunded / refund
const REFUND_PATHS = ['/sales/by-item-pagin', '/reports/sales/by-item-pagin', '/reports/sales/by-item/pagin'];
let refundPath = null;
async function refunds(from, till) {
  let err = null;
  for (const path of refundPath ? [refundPath] : REFUND_PATHS) {
    try {
      const out = [];
      let seen = 0;
      for (let page = 1; page <= 60; page++) {
        const { list, total } = reportList(await bitoPost(path, { page, limit: 200, from_date: iso(from), to_date: iso(till, true) }));
        // maydon yo'q bo'lsa «qaytarish yo'q» deb emas, xato deb ko'rsatiladi
        if (list.length && list[0].items_refunded === undefined && list[0].refund === undefined) throw new Error("hisobotda qaytarish maydoni yo'q");
        seen += list.length;
        for (const r of list) if (n(r.items_refunded) > 0 || n(r.refund) > 0) out.push({ pid: String(r.product_id || r._id || ''), name: r.product_name || '—', units: n(r.items_refunded), sum: n(r.refund) });
        if (!list.length || (total ? seen >= total : list.length < 200)) break;
      }
      refundPath = path;
      return out.sort((a, b) => b.sum - a.sum);
    } catch (e) {
      err = e;
    }
  }
  refundPath = null;
  throw err;
}

// Uzumdan qaytgan mol: yetkazib beruvchisi yoki izohida «uzum» bor kirim
async function uzumBack(from, till) {
  const out = { docs: 0, units: 0, cost: 0 };
  for (let page = 1; page <= 20; page++) {
    const { list, total } = reportList(await bitoPost('/purchase/get-paging', { page, limit: 200, date_from: iso(from), date_to: iso(till, true) }));
    for (const d of list) {
      if (d.is_deleted || (d.state && d.state !== 'done') || !UZUM.test(`${d.supplier?.name || ''} ${d.note || ''}`)) continue;
      const on = day(Date.parse(d.date || d.created_at));
      if (on < from || on > till) continue;
      out.docs++;
      out.units += n(d.total_amount);
      out.cost += n(d.total_cost);
    }
    if (!list.length || (total ? page * 200 >= total : list.length < 200)) break;
  }
  return out;
}

const lossCache = new Map(); // davr -> { at, data }
const lossJobs = new Map();
const LOSS_KEY = (key) => `${KEY()}:loss:${key}`;
async function lossCached(key) {
  const c = lossCache.get(key) || (await db.redis().get(LOSS_KEY(key)).catch(() => null));
  if (c && !lossCache.has(key)) lossCache.set(key, c);
  return c;
}
async function loadLoss(from, till, fresh) {
  const err = (e) => ({ error: e.details?.message || errText(e).slice(0, 200) });
  const [wo, ref, back] = await Promise.all([writeOffs(from, till, { fresh }).catch(err), refunds(from, till).catch(err), uzumBack(from, till).catch(err)]);
  return { at: Date.now(), wo, ref, back };
}

// Bir davr bir vaqtda bir marta o'qiladi. Bir qismi olinmasa, o'sha qismning oldingi natijasi qoladi (bo'lmasa xatosi
// ko'rsatiladi); hammasi olinmasa — hech narsa saqlanmaydi.
function readLoss(from, till, fresh) {
  const key = `${from}:${till}`;
  let j = lossJobs.get(key);
  if (!j) {
    j = loadLoss(from, till, fresh)
      .then(async (x) => {
        const old = await lossCached(key);
        const parts = ['wo', 'ref', 'back'];
        if (parts.every((k) => x[k].error)) return old || x;
        for (const k of parts) if (x[k].error && old && !old[k].error) x[k] = old[k];
        if (lossCache.size > 20) lossCache.clear();
        lossCache.set(key, x);
        await db.redis().set(LOSS_KEY(key), x, { ex: 2 * 86400 }).catch(() => {});
        return x;
      })
      .finally(() => lossJobs.delete(key));
    lossJobs.set(key, j);
  }
  return j;
}

export async function lossView(period = '7', { fresh = false } = {}) {
  const b = await getBase();
  if (!b.base) return wait(b);
  const { from, till, label } = rangeOf(period, b.base);
  const key = `${from}:${till}`;
  let d = fresh ? null : await lossCached(key);
  if (!d) d = await readLoss(from, till, fresh);
  const off = new Set((await db.redis().get(NOT_LOSS()).catch(() => null)) || []);
  const byPid = new Map(b.base.products.map((p) => [p.pid, p]));
  const reasons = new Map();
  for (const r of d.wo.error ? [] : d.wo) {
    const p = byPid.get(r.pid);
    // BITO kirimsiz mahsulotga 0 tannarx beradi — «Tanarx (so'm)» × dona olinadi
    const cost = r.cost > 0 ? r.cost : n(p?.cost) * r.units;
    const x = reasons.get(r.reason) || { name: r.reason, uzum: UZUM.test(r.reason), loss: !UZUM.test(r.reason) && !off.has(r.reason), kinds: 0, units: 0, cost: 0, retail: 0, no_cost: 0, list: [] };
    x.kinds++;
    x.units += r.units;
    x.cost += cost;
    x.retail += n(p?.price) * r.units;
    if (!cost) x.no_cost += r.units;
    x.list.push({ ...(p ? pick(p) : { name: r.name, sku: '', cat: '', img: '', qty: 0 }), units: r.units, cost, retail: n(p?.price) * r.units });
    reasons.set(r.reason, x);
  }
  const all = [...reasons.values()].sort((x, y) => y.cost - x.cost || y.units - x.units);
  for (const x of all) x.list = x.list.sort((p, q) => q.cost - p.cost || q.units - p.units).slice(0, 100);
  const loss = all.filter((x) => x.loss);
  const sum = (l, f) => l.reduce((a, x) => a + x[f], 0);
  return {
    ok: true,
    at: d.at,
    times: TAHLIL_AT,
    label,
    from,
    till,
    loss: { units: sum(loss, 'units'), cost: sum(loss, 'cost'), retail: sum(loss, 'retail'), no_cost: sum(loss, 'no_cost') },
    reasons: all,
    wo_error: d.wo.error || null,
    refunds: d.ref.error ? null : { kinds: d.ref.length, units: sum(d.ref, 'units'), sum: sum(d.ref, 'sum'), list: d.ref.slice(0, 100).map((r) => ({ ...(byPid.has(r.pid) ? pick(byPid.get(r.pid)) : { name: r.name, sku: '', img: '' }), units: r.units, sum: r.sum })) },
    ref_error: d.ref.error || null,
    uzum_back: d.back.error ? null : d.back,
    back_error: d.back.error || null,
  };
}

// ---------- belgilangan vaqtda yangilash (lib/srvops.js, har 5 daqiqada tekshiradi) ----------
// Oxirgi o'tgan vaqtdan keyin yangilanmagan bo'lsa, yangilanadi: server o'chiq turgan yoki BITO javob bermagan
// bo'lsa ham o'tkazib yuborilmaydi. Ishlar ketma-ket — BITO navbati band bo'lib qolmaydi.
const PERIODS = ['1', '3', '5', '7', '15', '30', 'month'];
const slotAt = (d, t) => Date.parse(`${d}T${t}:00+05:00`);
export function lastSlot(now) {
  const today = day(now);
  const passed = TAHLIL_AT.filter((t) => slotAt(today, t) <= now);
  return passed.length ? slotAt(today, passed.at(-1)) : slotAt(addDays(today, -1), TAHLIL_AT.at(-1));
}

let warming = false;
export async function warmTahlil({ now = Date.now() } = {}) {
  if (warming || !TAHLIL_AT.length) return null;
  warming = true;
  const done = [];
  try {
    const due = lastSlot(now);
    if (!mem) {
      const c = await db.redis().get(KEY()).catch(() => null);
      if (c?.v === 1) mem ||= c;
    }
    if (!mem || mem.at < due) {
      if (job) await job; // sahifa boshlagan yangilash tugasin
      const first = slotAt(day(now), TAHLIL_AT[0]);
      if (!mem || mem.at < due) await refresh({ full: now >= first && !(mem?.full_at >= first) });
      if (lastErr) return done; // BITO javob bermadi — 5 daqiqadan keyin yana
      done.push('asos');
    }
    for (const p of PERIODS) {
      const { from, till } = rangeOf(p, mem);
      if ((await lossCached(`${from}:${till}`))?.at >= due) continue;
      await readLoss(from, till, true);
      done.push(`yo'qotish ${p}`);
    }
    for (const p of PERIODS) if (await warmSales(p, now - due).catch(() => false)) done.push(`savdo ${p}`);
    return done;
  } finally {
    warming = false;
    if (done.length) console.log(`tahlil tayyorlandi: ${done.join(', ')}`);
  }
}
