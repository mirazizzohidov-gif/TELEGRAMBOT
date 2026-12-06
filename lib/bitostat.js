// Dashboard "📦 Ombor": BITO'dagi mahsulotlar soni, qoldiq (dona), tannarx va sotuv narxidagi qiymati,
// kategoriyalar, eng qimmat qoldiqlar, ABC tahlil (90 kunlik sotuv) va yotib qolgan tovar.
import { getProductsPage, imageUrl, productImage, productStock } from './bito.js';
import { costMap, kirimCostMap, priceMap, RETAIL_PRICE_ID } from './costs.js';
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
async function allProducts() {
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

export async function bitoStatView({ fresh = false, by = 'manual' } = {}) {
  if (!fresh) {
    const c = await db.redis().get(KEY()).catch(() => null);
    if (c?.ok) return c;
  }
  const now = Date.now();
  const [products, cost, kirim, retail, sales] = await Promise.all([
    allProducts(),
    costMap({ fresh }).catch(() => ({})),
    kirimCostMap({ fresh }).catch((e) => ({ map: {}, error: errText(e) })),
    priceMap(RETAIL_PRICE_ID(), { fresh }).catch(() => ({})),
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
    items.push({ pid, img: productImage(p) ? imageUrl(productImage(p)) : '', name: p.name, sku: p.sku, cat, qty, c1, cs, r1, cost: cv, retail: rv, sold: n(s?.sold), net: n(s?.net), created: p.created_at });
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

  // yotib qolgan: omborda bor, 90 kunda sotilmagan va 30 kundan oldin qo'shilgan
  const dead = items.filter((x) => !x.sold && !(Date.parse(x.created) > now - 30 * DAY));
  const deadSum = { kinds: dead.length, units: dead.reduce((a, x) => a + x.qty, 0), cost: dead.reduce((a, x) => a + x.cost, 0), retail: dead.reduce((a, x) => a + x.retail, 0) };

  const pick = (x) => ({ name: x.name, sku: x.sku, cat: x.cat, qty: x.qty, c1: x.c1, cs: x.cs, r1: x.r1, cost: x.cost, retail: x.retail, sold: x.sold });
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
    dead: { ...deadSum, list: dead.sort((a, b) => b.cost - a.cost || b.retail - a.retail).slice(0, 30).map(pick) },
    no_cost_list: items.filter((x) => !x.c1).sort((a, b) => b.retail - a.retail).map((x) => ({ img: x.img, name: x.name, sku: x.sku, cat: x.cat, qty: x.qty, r1: x.r1, retail: x.retail })),
    no_price_list: items.filter((x) => !x.r1).sort((a, b) => b.qty - a.qty).slice(0, 30).map(pick),
  };
  await db.redis().set(KEY(), out, { ex: TTL }).catch(() => {});
  return out;
}

// Dashboard uchun: hisob orqa fonda — so'rov darhol qaytadi, sahifa natijani kutib turadi (telefon uzoq so'rovni uzadi).
let running = null;
let lastErr = null;
export async function bitoStatPoll({ fresh = false, by = 'manual' } = {}) {
  if (!fresh && !running) {
    const c = await db.redis().get(KEY()).catch(() => null);
    if (c?.ok) return c;
  }
  if (!running) {
    lastErr = null;
    const t0 = Date.now();
    running = bitoStatView({ fresh: true, by })
      .then(() => console.log(`bitostat: ${Math.round((Date.now() - t0) / 1000)}s`))
      .catch((e) => {
        lastErr = errText(e).slice(0, 300);
        console.error(`bitostat: ${lastErr}`);
      })
      .finally(() => {
        running = null;
      });
    running.started = t0;
    // tez tugasa — darhol qaytaramiz
    await Promise.race([running, new Promise((r) => setTimeout(r, 8000))]);
    if (!running) {
      if (lastErr) return { ok: false, error: lastErr };
      const c = await db.redis().get(KEY()).catch(() => null);
      if (c?.ok) return c;
    }
  }
  return { ok: false, pending: true, secs: running ? Math.round((Date.now() - running.started) / 1000) : 0 };
}

export const bitoStatLastError = () => lastErr;
