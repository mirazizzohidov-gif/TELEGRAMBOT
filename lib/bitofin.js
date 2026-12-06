// Dashboard "💵 Moliya": kassalar, qarzlar (BITO balansi), xarajatlar va sof foyda, sotuvchilar,
// soat/hafta kunlari bo'yicha savdo, oyni o'tgan oy bilan taqqoslash va oy oxirigacha prognoz.
// Hisob orqa fonda (telefon uzoq so'rovni uzadi) — sahifa natijani kutib turadi. 10 daqiqa keshlanadi.
import { bitoPost } from './bito.js';
import { salesRange } from './sales.js';
import { periodRange } from './salesweb.js';
import * as db from './store.js';
import { errText } from './util.js';

const DAY = 86400000;
const TZ = 5 * 3600000;
const TTL = 10 * 60;
const PAGE = 200;
const n = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const pct = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : 0);
const day = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'Asia/Tashkent' });
const iso = (d, end) => `${d}T${end ? '23:59:59' : '00:00:00'}+05:00`;
const body = (page, from, till) => ({ page, limit: PAGE, sort: '-created_at', date_from: iso(from), date_to: iso(till, true), from_date: iso(from), to_date: iso(till, true) });
const list = (d) => (Array.isArray(d?.data) ? d.data : Array.isArray(d?.list) ? d.list : Array.isArray(d) ? d : []);
const KEY = (from, till) => `${db.K.flag('bitofin')}:${from}:${till}`;

// ---------- BITO balansi: kassalar, qarzlar ----------
const BALANCE_PATHS = ['/reports/finance/balance/get', '/reports/finance/balance', '/report/finance/balance/get', '/finance/balance/get', '/reports/balance/get'];
const amt = (c) => (Array.isArray(c) ? c.reduce((a, x) => a + n(x.amount), 0) : 0);

async function balance() {
  const paths = process.env.BITO_BALANCE_PATH ? [process.env.BITO_BALANCE_PATH] : BALANCE_PATHS;
  const tried = [];
  const org = process.env.BITO_ORG_ID || '6a326b64864f8e1866f45167';
  for (const path of paths) {
    try {
      const d = await bitoPost(path, { organization_id: org, organization_ids: [org] });
      if (!d || (!d.cashbox && !d.debt)) throw new Error("javobda kassa yo'q");
      return {
        path,
        cash: (d.cashbox || []).map((c) => ({ name: c.name, amount: amt(c.currencies) })),
        debt: (d.debt || []).map((c) => ({ type: c.type, name: c.name, amount: amt(c.currencies) })), // bizga qarz
        credit: (d.credit || []).map((c) => ({ type: c.type, name: c.name, amount: amt(c.currencies) })), // biz qarzmiz
        stock: amt((d.active || []).find((a) => a.type === 'product')?.currencies),
      };
    } catch (e) {
      tried.push(`${path}: ${e.details?.message || e.details?.http_status || errText(e)}`.slice(0, 140));
      if (e.details?.http_status && e.details.http_status !== 404 && !/not found|route/i.test(String(e.details.message))) break;
    }
  }
  return { error: tried.join('; ') };
}

// ---------- tranzaksiyalar: xarajatlar, boshqa kirimlar, kassa qoldiqlari (zaxira yo'l) ----------
const TRANSFER_RE = /o.?tkazma|transfer|exchange|almashtir|konvert/i;
const SALE_RE = /savdo|sotish|sale|trade/i;
const REFUND_RE = /qaytar|vozvrat|refund|return/i;
const SUPPLIER_RE = /ta.?minotchi|supplier|postav|kirim uchun/i;

async function transactions(from, till) {
  const t0 = Date.parse(iso(from));
  const t1 = Date.parse(iso(till, true));
  const exp = new Map();
  const inc = new Map();
  const boxes = new Map(); // cashbox -> { at, by method }
  let supplier = 0;
  let refunds = 0;
  let count = 0;
  for (let page = 1; page <= 120; page++) {
    const rows = list(await bitoPost('/transaction/get-paging', body(page, from, till)));
    let older = 0;
    for (const x of rows) {
      const at = Date.parse(x.date || x.created_at);
      if (!Number.isFinite(at)) continue;
      // kassa qoldig'i: har kassaning eng oxirgi amalidan keyingi holati
      if (x.state === 'done' && x.cashbox && Array.isArray(x.cashbox_after_balance) && !boxes.has(String(x.cashbox._id))) {
        boxes.set(String(x.cashbox._id), { name: x.cashbox.name, at, methods: x.cashbox_after_balance.map((b) => ({ id: String(b.payment_method_id), amount: n(b.amount) })) });
      }
      if (at < t0) {
        older++;
        continue;
      }
      if (at > t1 || x.is_deleted || (x.state && x.state !== 'done')) continue;
      const pt = `${x.payment_type?.name || ''} ${x.payment_type?.payment_type || ''}`;
      if (TRANSFER_RE.test(pt) || x.destination_cashbox_id || x.parent?.type) continue;
      const a = n(x.amount_in_main ?? x.amount);
      const name = x.payment_type?.name || 'Boshqa';
      count++;
      if (x.type === 'expense') {
        if (REFUND_RE.test(pt)) refunds += a;
        else if (SUPPLIER_RE.test(pt) || (x.to_supplier && x.to_supplier !== 'nothing')) supplier += a;
        else {
          const c = exp.get(name) || { name, amount: 0, count: 0 };
          c.amount += a;
          c.count++;
          exp.set(name, c);
        }
      } else if (x.type === 'income' && !SALE_RE.test(pt)) {
        const c = inc.get(name) || { name, amount: 0, count: 0 };
        c.amount += a;
        c.count++;
        inc.set(name, c);
      }
    }
    if (rows.length < PAGE || (rows.length && older === rows.length)) break;
  }
  const sort = (m) => [...m.values()].sort((a, b) => b.amount - a.amount);
  return { expenses: sort(exp), incomes: sort(inc), supplier, refunds, count, boxes: [...boxes.values()] };
}

// ---------- cheklar: sotuvchilar, soatlar, hafta kunlari ----------
const WD = ['Yakshanba', 'Dushanba', 'Seshanba', 'Chorshanba', 'Payshanba', 'Juma', 'Shanba'];

async function trades(from, till) {
  const t0 = Date.parse(iso(from));
  const t1 = Date.parse(iso(till, true));
  const sellers = new Map();
  const hours = Array.from({ length: 24 }, (_, h) => ({ h, count: 0, net: 0 }));
  const wdays = WD.map((name, i) => ({ i, name, count: 0, net: 0, days: new Set() }));
  let count = 0;
  let net = 0;
  let items = 0;
  let debt = 0;
  for (let page = 1; page <= 100; page++) {
    const rows = list(await bitoPost('/trade/get-paging', body(page, from, till)));
    let older = 0;
    for (const x of rows) {
      const at = Date.parse(x.sold_at || x.date || x.created_at);
      if (!Number.isFinite(at)) continue;
      if (at < t0) {
        older++;
        continue;
      }
      if (at > t1 || x.is_deleted || (x.state && x.state !== 'done')) continue;
      const sum = n(x.total_price) - n(x.total_discount) - n(x.total_refunded_amount);
      const who = x.responsible?.full_name || x.created_by?.full_name || "Noma'lum";
      const s = sellers.get(who) || { name: who, count: 0, net: 0, cost: 0, items: 0 };
      s.count++;
      s.net += sum;
      s.cost += n(x.total_cost);
      s.items += n(x.total_amount);
      sellers.set(who, s);
      const local = new Date(at + TZ);
      const h = hours[local.getUTCHours()];
      h.count++;
      h.net += sum;
      const w = wdays[local.getUTCDay()];
      w.count++;
      w.net += sum;
      w.days.add(local.toISOString().slice(0, 10));
      count++;
      net += sum;
      items += n(x.total_amount);
      debt += n(x.debt);
    }
    if (rows.length < PAGE || (rows.length && older === rows.length)) break;
  }
  return {
    count,
    net,
    avg: count ? net / count : 0,
    items_per: count ? Math.round((items / count) * 10) / 10 : 0,
    debt,
    sellers: [...sellers.values()].map((s) => ({ ...s, avg: s.count ? s.net / s.count : 0, profit: s.net - s.cost, share: pct(s.net, net) })).sort((a, b) => b.net - a.net),
    hours: hours.filter((h) => h.count),
    wdays: [1, 2, 3, 4, 5, 6, 0].map((i) => wdays[i]).map((w) => ({ name: w.name, count: w.count, net: w.net, avg_day: w.days.size ? w.net / w.days.size : 0 })),
  };
}

// ---------- oyni taqqoslash va prognoz ----------
const sumRows = (r) => {
  const rows = r?.rows || [];
  const net = rows.reduce((a, x) => a + n(x.net), 0);
  const cost = rows.reduce((a, x) => a + n(x.cost), 0);
  return { net, profit: net - cost, sold: rows.reduce((a, x) => a + n(x.sold), 0) };
};

async function compare(now) {
  const today = day(now);
  const y = Number(today.slice(0, 4));
  const m = Number(today.slice(5, 7));
  const d = Number(today.slice(8, 10));
  const mStart = `${today.slice(0, 8)}01`;
  const pm = m === 1 ? 12 : m - 1;
  const py = m === 1 ? y - 1 : y;
  const pDays = new Date(Date.UTC(py, pm, 0)).getUTCDate();
  const pStart = `${py}-${String(pm).padStart(2, '0')}-01`;
  const pSame = `${py}-${String(pm).padStart(2, '0')}-${String(Math.min(d, pDays)).padStart(2, '0')}`;
  const pEnd = `${py}-${String(pm).padStart(2, '0')}-${String(pDays).padStart(2, '0')}`;
  const daysIn = new Date(Date.UTC(y, m, 0)).getUTCDate();
  const [cur, same, full] = await Promise.all([salesRange(mStart, today), salesRange(pStart, pSame), salesRange(pStart, pEnd)]);
  const c = sumRows(cur);
  const s = sumRows(same);
  const f = sumRows(full);
  // bugun hali tugamagan — prognoz kecha bo'yicha (bugungi savdoni ham qo'shib)
  const done = Math.max(1, d - 1 + Math.min(1, ((now + TZ) % DAY) / DAY));
  return {
    month: today.slice(0, 7),
    prev_month: `${py}-${String(pm).padStart(2, '0')}`,
    days: d,
    days_in: daysIn,
    cur: c,
    same: { ...s, till: pSame },
    full: f,
    forecast: { net: (c.net / done) * daysIn, profit: (c.profit / done) * daysIn },
  };
}

// ---------- yig'ish ----------
const safe = (p) => p.catch((e) => ({ error: errText(e).slice(0, 300) }));

export async function finView(period = '7') {
  const { from, till, label } = periodRange(period);
  const now = Date.now();
  const [bal, tx, tr, sales, cmp] = await Promise.all([safe(balance()), safe(transactions(from, till)), safe(trades(from, till)), safe(salesRange(from, till)), safe(compare(now))]);
  const gross = sales.error ? null : sumRows(sales);
  const expTotal = tx.error ? 0 : tx.expenses.reduce((a, x) => a + x.amount, 0);
  // kassa: balans hisoboti bo'lmasa — tranzaksiyalardagi oxirgi qoldiqlar (to'lov turi nomlari bilan)
  let cash = bal.error ? null : bal.cash;
  if (!cash && !tx.error && tx.boxes.length) {
    const names = {};
    for (const b of tx.boxes) for (const m of b.methods) names[m.id] = (names[m.id] || 0) + m.amount;
    cash = Object.entries(names).map(([id, amount]) => ({ name: PM[id] || id.slice(-6), amount }));
  }
  const out = {
    ok: true,
    at: now,
    period: String(period),
    label,
    from,
    till,
    cash: cash ? cash.filter((c) => c.amount).sort((a, b) => b.amount - a.amount) : null,
    cash_total: cash ? cash.reduce((a, c) => a + c.amount, 0) : 0,
    cash_boxes: tx.error ? [] : tx.boxes.map((b) => ({ name: b.name, at: b.at, amount: b.methods.reduce((a, m) => a + m.amount, 0) })).filter((b) => b.amount).sort((a, b) => b.amount - a.amount),
    debt: bal.error ? null : { we_get: bal.debt, we_owe: bal.credit, get_total: bal.debt.reduce((a, x) => a + x.amount, 0), owe_total: bal.credit.reduce((a, x) => a + x.amount, 0) },
    balance_error: bal.error || null,
    gross,
    expenses: tx.error ? null : tx.expenses,
    exp_total: expTotal,
    other_income: tx.error ? null : tx.incomes,
    supplier_paid: tx.error ? 0 : tx.supplier,
    refunds: tx.error ? 0 : tx.refunds,
    net_profit: gross ? gross.profit - expTotal : null,
    tx_error: tx.error || null,
    trades: tr.error ? null : tr,
    trades_error: tr.error || null,
    compare: cmp.error ? null : cmp,
    compare_error: cmp.error || null,
    sales_error: sales.error || null,
  };
  await db.redis().set(KEY(from, till), out, { ex: TTL }).catch(() => {});
  return out;
}

const PM = {
  '6a326b63864f8e1866f450de': 'Naqd',
  '6a33ddefe83e793020e2f5e7': 'Karta',
  '6a33de0be83e793020e30a5b': 'Uzum/Yandex',
  '6a33ddfbf8989c9af7c7342a': 'Click',
  '6a326b63864f8e1866f450f0': "Pul o'tkazish",
  '6aa6887d0cde791c0570317f': 'Bito Pay',
};

const jobs = new Map(); // period -> { started, p, err }
export async function finPoll(period = '7', { fresh = false } = {}) {
  const { from, till } = periodRange(period);
  const job = jobs.get(from + till);
  if (!fresh && !job) {
    const c = await db.redis().get(KEY(from, till)).catch(() => null);
    if (c?.ok) return c;
  }
  if (!job) {
    const j = { started: Date.now(), err: null };
    j.p = finView(period)
      .catch((e) => {
        j.err = errText(e).slice(0, 300);
        console.error(`bitofin: ${j.err}`);
      })
      .finally(() => setTimeout(() => jobs.delete(from + till), 1000));
    jobs.set(from + till, j);
    await Promise.race([j.p, new Promise((r) => setTimeout(r, 8000))]);
    if (j.err) return { ok: false, error: j.err };
    const c = await db.redis().get(KEY(from, till)).catch(() => null);
    if (c?.ok && c.at >= j.started) return c;
    return { ok: false, pending: true, secs: Math.round((Date.now() - j.started) / 1000) };
  }
  if (job.err) return { ok: false, error: job.err };
  return { ok: false, pending: true, secs: Math.round((Date.now() - job.started) / 1000) };
}
