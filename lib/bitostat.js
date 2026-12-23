// Dashboard "📦 Ombor": BITO'dagi mahsulotlar soni, qoldiq (dona), tannarx va sotuv narxidagi qiymati,
// kategoriyalar, eng qimmat qoldiqlar, ABC tahlil (90 kunlik sotuv) va yotib qolgan tovar.
import { getProductsPage, imageUrl, productImage, productStock } from './bito.js';
import { costMap, kirimCostMap, priceMap, RETAIL_PRICE_ID } from './costs.js';
import { igImageUrl } from './ig.js';
import { salesRange } from './sales.js';
import { isTradable } from './stock.js';
import * as db from './store.js';
import { errText } from './util.js';

const DAY = 86400000;
const TTL = 26 * 3600; // avtomatik 12:00 va 21:00 da yangilanadi (lib/srvops.js), qo'lda — 🔄
const ABC_DAYS = 90;
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const day = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const KEY = () => `${db.K.flag('bitostat')}:v1`;

// BITO sahifa hajmini cheklashi mumkin — shuning uchun total bo'yicha, 5 tadan parallel
export async function allProducts() {
  const LIM = 100;
  const first = await getProductsPage({ page: 1, limit: LIM });
  const size = first.list.length || 1;
  const pages = Math.min(400, Math.ceil((first.total || size) / size));
  const out = [...first.list];
  for (let p = 2; p <= pages; p += 5) {
    const batch = [];
    for (let q = p; q < p + 5 && q <= pages; q++) batch.push(getProductsPage({ page: q, limit: LIM }).then((r) => r.list));
    for (const list of await Promise.all(batch)) out.push(...list);
  }
  const seen = new Set();
  return out.filter((x) => !seen.has(String(x._id)) && seen.add(String(x._id)));
}

// Narxlar ro'yxatisiz hisob noto'g'ri (hammasi 0 so'm) — bunday natija saqlanmaydi, avvalgisi qoladi
export const needPrices = async (what, load) => {
  let map = null;
  let why = "ro'yxat bo'sh keldi";
  try {
    map = await load;
  } catch (e) {
    why = Number(e.details?.code) === 10021 ? 'BITO tezlik chegarasi, 10021' : errText(e).slice(0, 200);
  }
  if (map && Object.keys(map).length) return map;
  throw new Error(`BITO'dan ${what} ro'yxati olinmadi (${why}). Oldingi hisob o'zgarmadi — 1–2 daqiqadan keyin 🔄 bosing.`);
};
// eski xatodan qolgan «sotsa bo'ladi: 0 so'm» natijasi ko'rsatilmaydi, qayta hisoblanadi
const usable = (c) => Boolean(c?.ok && !(c.units > 0 && !(c.retail > 0)));

export async function bitoStatView({ fresh = false, by = 'manual' } = {}) {
  if (!fresh) {
    const c = await db.redis().get(KEY()).catch(() => null);
    if (usable(c)) return c;
  }
  const now = Date.now();
  const [products, cost, kirim, retail, sales] = await Promise.all([
    allProducts(),
    needPrices("tannarx («Tanarx (so'm)»)", costMap({ fresh, strict: true })),
    kirimCostMap({ fresh }).catch((e) => ({ map: {}, error: errText(e) })),
    needPrices('sotuv narxlari', priceMap(RETAIL_PRICE_ID(), { fresh, strict: true })),
    salesRange(day(now - (ABC_DAYS - 1) * DAY), day(now)).catch((e) => ({ error: errText(e).slice(0, 200), rows: [] })),
  ]);

  const soldBy = new Map((sales.rows || []).map((r) => [r.pid, r]));
  // tannarx: 1) «Tanarx (so'm)» 2) kirim narxi (ombor hisoboti) 3) kirim narxi oxirgi 90 kunlik sotuvlardan
  const saleKirim = {};
  for (const r of sales.rows || []) if (r.src === 'kirim' && n(r.sold) > 0 && n(r.cost) > 0) saleKirim[r.pid] = n(r.cost) / n(r.sold);
  const unitCost = (pid) => {
    if (n(cost[pid]) > 0) return [n(cost[pid]), 'tanarx'];
    if (n(kirim.map?.[pid]) > 0) return [n(kirim.map[pid]), 'kirim'];
    if (n(saleKirim[pid]) > 0) return [n(saleKirim[pid]), 'sotuv'];
    return [0, null];
  };
  const src = { tanarx: 0, kirim: 0, sotuv: 0 };
  const outSelling = [];
  const t = { all: 0, in_stock: 0, out: 0, negative: 0, units: 0, cost: 0, retail: 0, no_cost: 0, no_cost_retail: 0, no_price: 0, no_price_units: 0 };
  const cats = new Map();
  const items = [];
  for (const p of products) {
    if (!isTradable(p) || p.is_parent) continue;
    t.all++;
    const pid = String(p._id);
    const qty = n(productStock(p));
    if (qty < 0) t.negative++;
    if (qty <= 0) {
      t.out++;
      const s0 = soldBy.get(pid);
      if (s0 && n(s0.sold) > 0) outSelling.push({ pid, img: productImage(p) ? igImageUrl(imageUrl(productImage(p)), 'thumb') : '', name: p.name, sku: p.sku, cat: p.category?.name || 'Boshqa', qty, sold: n(s0.sold), net: n(s0.net) });
      continue;
    }
    t.in_stock++;
    t.units += qty;
    const [c1, cs] = unitCost(pid);
    if (cs) src[cs]++;
    const r1 = n(retail[pid]);
    const cv = c1 * qty;
    const rv = r1 * qty;
    t.cost += cv;
    t.retail += rv;
    if (!c1) {
      t.no_cost++;
      t.no_cost_retail += rv;
    }
    if (!r1) {
      t.no_price++;
      t.no_price_units += qty;
    }
    const cat = p.category?.name || 'Boshqa';
    const c = cats.get(cat) || { name: cat, kinds: 0, units: 0, cost: 0, retail: 0 };
    c.kinds++;
    c.units += qty;
    c.cost += cv;
    c.retail += rv;
    cats.set(cat, c);
    const s = soldBy.get(pid);
    items.push({ pid, img: productImage(p) ? igImageUrl(imageUrl(productImage(p)), 'thumb') : '', name: p.name, sku: p.sku, cat, qty, c1, cs, r1, cost: cv, retail: rv, sold: n(s?.sold), net: n(s?.net), created: p.created_at });
  }

  // ABC: 90 kunlik sotuv summasi bo'yicha — A: tushumning 80%, B: keyingi 15%, C: qolgan 5%
  const rows = (sales.rows || []).filter((r) => n(r.net) > 0).sort((a, b) => n(b.net) - n(a.net));
  const totalNet = rows.reduce((a, r) => a + n(r.net), 0);
  const abc = { A: { kinds: 0, net: 0, profit: 0, sold: 0 }, B: { kinds: 0, net: 0, profit: 0, sold: 0 }, C: { kinds: 0, net: 0, profit: 0, sold: 0 } };
  const topA = [];
  let run = 0;
  for (const r of rows) {
    const share = totalNet ? run / totalNet : 1;
    const g = share < 0.8 ? 'A' : share < 0.95 ? 'B' : 'C';
    run += n(r.net);
    abc[g].kinds++;
    abc[g].net += n(r.net);
    abc[g].profit += n(r.profit);
    abc[g].sold += n(r.sold);
    if (g === 'A' && topA.length < 30) topA.push({ name: r.name, sold: n(r.sold), net: n(r.net), profit: n(r.profit), share: pct(n(r.net), totalNet) });
  }
  for (const g of Object.values(abc)) g.share = pct(g.net, totalNet);
  const groupOf = {};
  {
    let r2 = 0;
    for (const r of rows) {
      const sh = totalNet ? r2 / totalNet : 1;
      groupOf[r.pid] = sh < 0.8 ? 'A' : sh < 0.95 ? 'B' : 'C';
      r2 += n(r.net);
    }
  }
  // 🛒 buyurtma: 90 kunlik sotuv tezligi bo'yicha necha kunda tugaydi
  const REORDER_DAYS = Number(process.env.REORDER_DAYS) || 21;
  const reorder = items
    .filter((x) => x.sold > 0)
    .map((x) => {
      const perDay = x.sold / ABC_DAYS;
      return { img: x.img, name: x.name, sku: x.sku, cat: x.cat, qty: x.qty, sold: x.sold, per_month: Math.round(perDay * 30 * 10) / 10, days_left: Math.floor(x.qty / perDay), need: Math.max(0, Math.ceil(perDay * 30 - x.qty)), g: groupOf[x.pid] || 'C' };
    })
    .filter((x) => x.days_left < REORDER_DAYS)
    .sort((a, b) => (a.g > b.g ? 1 : a.g < b.g ? -1 : a.days_left - b.days_left))
    .slice(0, 150);
  const outList = outSelling
    .map((x) => ({ ...x, g: groupOf[x.pid] || 'C', per_month: Math.round((x.sold / ABC_DAYS) * 30 * 10) / 10 }))
    .sort((a, b) => (a.g > b.g ? 1 : a.g < b.g ? -1 : b.net - a.net))
    .slice(0, 150)
    .map(({ pid, ...x }) => x);

  // yotib qolgan: omborda bor, 90 kunda sotilmagan va 30 kundan oldin qo'shilgan
  const dead = items.filter((x) => !x.sold && !(Date.parse(x.created) > now - 30 * DAY));
  const deadSum = { kinds: dead.length, units: dead.reduce((a, x) => a + x.qty, 0), cost: dead.reduce((a, x) => a + x.cost, 0), retail: dead.reduce((a, x) => a + x.retail, 0) };

  const pick = (x) => ({ pid: x.pid, img: x.img, name: x.name, sku: x.sku, cat: x.cat, qty: x.qty, c1: x.c1, cs: x.cs, r1: x.r1, cost: x.cost, retail: x.retail, sold: x.sold });
  const out = {
    ok: true,
    at: now,
    by,
    abc_days: ABC_DAYS,
    cost_src: src,
    kirim_path: kirim.path || null,
    kirim_error: kirim.error || null,
    ...t,
    profit: t.retail - t.cost,
    markup: pct(t.retail - t.cost, t.cost),
    avg_cost: t.units ? t.cost / t.units : 0,
    avg_price: t.units ? t.retail / t.units : 0,
    cats: [...cats.values()].sort((a, b) => b.retail - a.retail).map((c) => ({ ...c, share: pct(c.retail, t.retail) })),
    top_value: [...items].sort((a, b) => b.retail - a.retail).slice(0, 20).map(pick),
    top_qty: [...items].sort((a, b) => b.qty - a.qty).slice(0, 20).map(pick),
    abc,
    abc_total: totalNet,
    abc_error: sales.error || null,
    top_a: topA,
    dead: { ...deadSum, list: dead.sort((a, b) => b.cost - a.cost || b.retail - a.retail).slice(0, 300).map(pick) },
    reorder,
    reorder_days: Number(process.env.REORDER_DAYS) || 21,
    out_selling: outList,
    no_cost_list: items.filter((x) => !x.c1).sort((a, b) => b.retail - a.retail).map((x) => ({ img: x.img, name: x.name, sku: x.sku, cat: x.cat, qty: x.qty, r1: x.r1, retail: x.retail })),
    // «Tanarx (so'm)» to'ldirilmaganlar (kirim narxidan olinganlar ham) — dashboard'da alohida tugma bilan
    no_tanarx_list: items.filter((x) => x.c1 && x.cs !== 'tanarx').sort((a, b) => b.retail - a.retail).map((x) => ({ img: x.img, name: x.name, sku: x.sku, cat: x.cat, qty: x.qty, r1: x.r1, retail: x.retail, c1: x.c1, cs: x.cs })),
    no_price_list: items.filter((x) => !x.r1).sort((a, b) => b.qty - a.qty).slice(0, 30).map(pick),
  };
  await db.redis().set(KEY(), out, { ex: TTL }).catch(() => {});
  return out;
}

// Dashboard uchun: hisob orqa fonda — so'rov darhol qaytadi, sahifa natijani kutib turadi (telefon uzoq so'rovni uzadi).
let running = null;
let lastErr = null;
let untold = 0; // fonda tugagan xato vaqti: kutib turgan sahifaga bir marta aytiladi
export async function bitoStatPoll({ fresh = false, by = 'manual' } = {}) {
  if (!fresh && !running) {
    const told = untold;
    untold = 0;
    if (lastErr && Date.now() - told < 60000) return { ok: false, error: lastErr };
    const c = await db.redis().get(KEY()).catch(() => null);
    if (usable(c)) return c;
  }
  if (!running) {
    lastErr = null;
    untold = 0;
    const t0 = Date.now();
    running = bitoStatView({ fresh: true, by })
      .then(() => console.log(`bitostat: ${Math.round((Date.now() - t0) / 1000)}s`))
      .catch((e) => {
        lastErr = errText(e).slice(0, 300);
        untold = Date.now();
        console.error(`bitostat: ${lastErr}`);
      })
      .finally(() => {
        running = null;
      });
    running.started = t0;
    // tez tugasa — darhol qaytaramiz
    await Promise.race([running, new Promise((r) => setTimeout(r, 8000))]);
    if (!running) {
      if (lastErr) {
        untold = 0;
        return { ok: false, error: lastErr };
      }
      const c = await db.redis().get(KEY()).catch(() => null);
      if (usable(c)) return c;
    }
  }
  return { ok: false, pending: true, secs: running ? Math.round((Date.now() - running.started) / 1000) : 0 };
}

export const bitoStatLastError = () => lastErr;
