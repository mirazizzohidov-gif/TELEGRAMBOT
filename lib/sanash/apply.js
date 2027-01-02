// 📋 Sanash → BITO: kam chiqqani «hisobdan chiqarish», ortiq chiqqani «kirim» hujjati bo'ladi. Faqat rahbar tasdiqlasa.
// Hujjat yuborishdan OLDIN yozib qo'yiladi va BITO'dagi izohida o'z belgisi bor: javob kelmay qolsa yoki server
// o'chib yonsa, avval BITO'dan shu belgi qidiriladi — bitta farq ikki marta tuzatilmaydi.
import { randomBytes } from 'node:crypto';
import { getCfg } from '../addbot.js';
import { bitoGet, bitoPost, bitoPostOnce, bitoPut } from '../bito.js';
import { COST_PRICE_ID, kirimCostMap, priceMap, RETAIL_PRICE_ID } from '../costs.js';
import * as db from '../store.js';
import { chunk, clock, errText } from '../util.js';
import { amountNow, catalog, liveAmounts, noteAmounts, refresh, SHOP } from './catalog.js';
import { computeRows, docsOf } from './report.js';
import { getSess, opsOf, skey } from './store.js';

const r = () => db.redis();
const ORG = () => process.env.BITO_ORG_ID || '6a326b64864f8e1866f45167';
const CURRENCY = () => process.env.BITO_CURRENCY_ID || '6a326b61864f8e1866f44dc5';
const WHOLESALE = () => process.env.BITO_WHOLESALE_PRICE_ID || '6a33e9037f75460a661a10b4';
const BATCH = 20;
const LOCK_SEC = 180;
const LOCK = 'sanashfix';
const REASON = 'Sanash';
const bitoText = (e) => (e?.details ? `${e.details.message || e.message}${e.details.code ? ` (${e.details.code})` : ''}` : errText(e));
// BITO aniq «yo'q» dedimi? Aks holda (vaqt tugadi, 5xx) hujjat yaratilgan bo'lishi ham mumkin.
const refused = (e) => Boolean(e?.details?.code) && Number(e.details.http_status) < 500;

const saveDoc = (sid, d) => r().hset(skey(sid, 'hujjat'), { [d.key]: d });
const saveJob = (sid, j) => r().set(skey(sid, 'ish'), { ...j, beat: Date.now() });
export const jobOf = async (sid) => {
  const j = await r().get(skey(sid, 'ish'));
  if (j?.running && Date.now() - j.beat > LOCK_SEC * 1000) return { ...j, running: false, errors: [...j.errors, "Ish yarmida uzilgan. Ro'yxatni ko'rib, qolganini qayta bosing"] };
  return j;
};

// Ish uzoq cho'zilsa (ko'p mahsulotda narxlar 2–3 daqiqa o'qiladi) qulf tushib ketmasin: aks holda ikkinchi marta
// bosilganda o'sha farq BITO'ga ikki marta yozilib qolishi mumkin.
function keepLock(job, sid) {
  const t = setInterval(() => {
    r().expire(db.K.flag(`lock:${LOCK}`), LOCK_SEC).catch(() => {});
    if (job) saveJob(sid, job).catch(() => {});
  }, 30000);
  t.unref?.();
  return () => clearInterval(t);
}

// Kam mahsulotda faqat o'shalarning narxi so'raladi: butun ro'yxat 30 dan ortiq sahifa, BITO esa narxga sekundiga 1 ta so'rov beradi.
const FEW = 30;
async function pricesOf(priceId, pids, few) {
  if (!few) return priceMap(priceId, { fresh: true });
  const out = {};
  for (const pid of pids) {
    const data = await bitoPost('/price/items/get-paging', { page: 1, limit: 20, price_id: priceId, product_id: pid });
    const list = Array.isArray(data) ? data : data?.data || [];
    const hit = list.find((i) => String(i.product?._id || i.product_id || '') === pid);
    if (Number(hit?.amount) > 0) out[pid] = Number(hit.amount);
  }
  return out;
}
async function loadPrices(ctx, pids) {
  const few = (ctx.total || pids.length) <= FEW;
  if (few || !ctx.costs) {
    const [costs, retail, wholesale] = await Promise.all([COST_PRICE_ID(), RETAIL_PRICE_ID(), WHOLESALE()].map((id) => pricesOf(id, pids, few)));
    Object.assign(ctx, { costs, retail, wholesale });
  }
  // «Tanarx» ro'yxatida yo'q bo'lsa — oxirgi kirim narxi (og'ir hisobot, faqat kerak bo'lganda; 30 daqiqa keshlanadi)
  const none = pids.filter((p) => !(ctx.costs[p] > 0));
  if (!none.length) return;
  const kirim = await kirimCostMap().then((x) => x.map).catch(() => ({}));
  for (const p of none) if (kirim[p] > 0) ctx.costs = { ...ctx.costs, [p]: kirim[p] };
}

async function reasonId() {
  const data = await bitoPost('/reason/get-paging', { page: 1, limit: 100, type: 'write_off' });
  const list = Array.isArray(data) ? data : data?.data || [];
  const hit = list.find((x) => x.type === 'write_off' && x.is_active !== false && !x.is_deleted && String(x.name).trim().toLowerCase() === REASON.toLowerCase());
  if (hit) return String(hit._id);
  const made = await bitoPostOnce('/reason/create', { name: REASON, type: 'write_off', is_active: true, description: 'Dashboard → Sanash' });
  if (!made?._id) throw new Error("BITO'da «Sanash» sababi yaratilmadi");
  return String(made._id);
}

const PATHS = { chiqim: '/write-off', kirim: '/purchase' };
async function findDoc(d) {
  for (let page = 1; page <= 2; page++) {
    const data = await bitoPost(`${PATHS[d.kind]}/get-paging`, { page, limit: 100 });
    const hit = (data?.data || []).find((x) => String(x.note || '').includes(d.key));
    if (hit) return hit;
  }
  return null;
}
async function docDone(sid, d, bito) {
  Object.assign(d, { state: 'done', bito_id: String(bito?._id || bito?.id || ''), number: String(bito?.number || ''), done_at: Date.now(), error: null });
  const m = await catalog(sid);
  await noteAmounts(sid, d.items.map(([pid, delta]) => [pid, amountNow(m, pid) + delta, d.done_at]));
  await saveDoc(sid, d);
}
// Javobi noma'lum qolgan hujjatlar: BITO'da bor bo'lsa — bajarilgan, bo'lmasa — bo'sh.
export async function resolveDocs(sid) {
  let open = 0;
  for (const d of await docsOf(sid)) {
    if (d.state !== 'pending' && d.state !== 'unknown') continue;
    const hit = await findDoc(d);
    if (hit) {
      // qoldiq allaqachon o'zgargan: jurnalga BITO'dagi hozirgi son yoziladi
      await liveAmounts(sid, d.items.map((x) => x[0]));
      Object.assign(d, { state: 'done', bito_id: String(hit._id), number: String(hit.number || ''), done_at: Date.parse(hit.created_at) || d.at, error: null });
      await saveDoc(sid, d);
    } else if (Date.now() - d.at > 180000) {
      Object.assign(d, { state: 'failed', error: 'BITO qabul qilmagan' });
      await saveDoc(sid, d);
    } else open++;
  }
  return open;
}

async function send(sid, kind, items, ctx) {
  const d = { key: randomBytes(5).toString('hex'), kind, group: ctx.group, items, state: 'pending', at: Date.now() };
  const note = `Dashboard sanash «${ctx.name}» #${d.key}`;
  const now = new Date().toISOString();
  const body =
    kind === 'chiqim'
      ? { organization_id: ORG(), write_date: now, source_warehouse_id: SHOP().id, responsible_id: ctx.cfg.responsible_id, reason_id: ctx.reason, currency_id: CURRENCY(), action: 'remove', note, products: items.map(([pid, delta]) => ({ product_id: pid, amount: -delta })) }
      : {
          organization_id: ORG(), state: 'done', date: now, responsible_id: ctx.cfg.responsible_id, supplier_id: ctx.cfg.supplier_id, warehouse_id: SHOP().id, currency_id: CURRENCY(), is_auto_income: true, note, additional_costs: [],
          orders: [{ products: items.map(([pid, delta]) => ({ product_id: pid, amount: delta, cost: ctx.costs[pid], prices: [{ price_id: RETAIL_PRICE_ID(), amount: ctx.retail[pid] }, { price_id: WHOLESALE(), amount: ctx.wholesale[pid] }].filter((x) => x.amount > 0) })) }],
        };
  await saveDoc(sid, d);
  try {
    await docDone(sid, d, await bitoPostOnce(`${PATHS[kind]}/create`, body));
    return d;
  } catch (e) {
    if (refused(e)) {
      Object.assign(d, { state: 'failed', error: bitoText(e) });
      await saveDoc(sid, d);
      throw Object.assign(new Error(d.error), { refused: true });
    }
    await clock.sleep(5000);
    const hit = await findDoc(d).catch(() => null);
    if (hit) {
      await docDone(sid, d, hit);
      return d;
    }
    Object.assign(d, { state: 'unknown', error: bitoText(e) });
    await saveDoc(sid, d);
    throw new Error("BITO javob bermadi. 3 daqiqadan keyin qayta bosing, dastur avval BITO'dan tekshiradi");
  }
}

// items: [[pid, delta]] — hammasi bir xil ishorali emas bo'lishi mumkin
async function sendAll(sid, items, ctx, job) {
  for (const kind of ['chiqim', 'kirim']) {
    let list = items.filter(([, d]) => (kind === 'chiqim' ? d < 0 : d > 0));
    if (!list.length) continue;
    if (kind === 'chiqim') ctx.reason ||= await reasonId();
    else {
      await loadPrices(ctx, list.map(([pid]) => pid));
      const none = list.filter(([pid]) => !(ctx.costs[pid] > 0));
      for (const [pid] of none) job.errors.push(`${ctx.label(pid)}: tannarxi yo'q. BITO'da tannarx kiritib, qayta bosing`);
      list = list.filter(([pid]) => ctx.costs[pid] > 0);
      if (!list.length) continue;
    }
    try {
      await send(sid, kind, list, ctx);
      job.fixed += list.length;
    } catch (e) {
      if (!e.refused) throw e;
      if (list.length === 1) {
        job.errors.push(`${ctx.label(list[0][0])}: ${e.message}`);
        continue;
      }
      // bittasi xato bo'lsa hammasi to'xtamasin: bittalab yuboriladi
      for (const it of list) {
        try {
          await send(sid, kind, [it], ctx);
          job.fixed++;
        } catch (e2) {
          if (!e2.refused) throw e2;
          job.errors.push(`${ctx.label(it[0])}: ${e2.message}`);
        }
        await saveJob(sid, job);
        await r().expire(db.K.flag(`lock:${LOCK}`), LOCK_SEC);
      }
    }
  }
}

const rowsNow = async (sess) => computeRows(sess, await catalog(sess.id), await opsOf(sess.id), await docsOf(sess.id));
async function context(sess, group) {
  const m = await catalog(sess.id);
  return { group, name: sess.name, cfg: await getCfg(), label: (pid) => `${m.byPid.get(pid)?.[2] || pid} (${m.byPid.get(pid)?.[1] || '?'})` };
}

// group: 'kam' | 'ortiq' | 'topilmadi'; pids — tanlanganlar. Javob darrov, ish fonda ketadi (jobOf).
export async function applyStart(sid, group, pids, { wait = false } = {}) {
  const sess = await getSess(sid);
  if (!sess || sess.state !== 'closed') return { ok: false, message: 'Avval sanashni yakunlang' };
  if (!['kam', 'ortiq', 'topilmadi'].includes(group) || (group === 'topilmadi' && sess.kind !== 'toliq')) return { ok: false, message: "Bunday ro'yxat yo'q" };
  const want = new Set((Array.isArray(pids) ? pids : []).map(String));
  if (!want.size) return { ok: false, message: 'Hech narsa tanlanmagan' };
  if (!(await db.lock(LOCK, LOCK_SEC))) return { ok: false, message: 'Oldingi tuzatish hali tugamagan' };
  const job = { running: true, group, total: want.size, done: 0, fixed: 0, errors: [], at: Date.now() };
  await saveJob(sid, job);
  const stop = keepLock(job, sid);
  const run = (async () => {
    try {
      await resolveDocs(sid);
      await refresh(sid, { force: true });
      const ctx = await context(sess, group);
      const pick = (await rowsNow(sess)).filter((x) => x.group === group && want.has(x.pid) && !x.busy).map((x) => x.pid);
      job.total = ctx.total = pick.length;
      for (const part of chunk(pick, BATCH)) {
        await r().expire(db.K.flag(`lock:${LOCK}`), LOCK_SEC);
        if ((await getSess(sid))?.state !== 'closed') throw new Error("Sanash qayta ochildi, tuzatish to'xtadi");
        const live = await liveAmounts(sid, part);
        const now = new Map((await rowsNow(sess)).filter((x) => x.group === group && !x.busy).map((x) => [x.pid, x]));
        const items = [];
        for (const pid of part) {
          const x = now.get(pid);
          if (!x) continue;
          let d = x.diff;
          if (group === 'kam' && -d > (live[pid] ?? 0)) {
            d = -Math.max(0, live[pid] ?? 0);
            job.errors.push(`${ctx.label(pid)}: ${-x.diff} ta kam, lekin BITO'da hozir ${live[pid] ?? 0} ta`);
          }
          if (d) items.push([pid, d]);
        }
        if (items.length) await sendAll(sid, items, ctx, job);
        job.done += part.length;
        await saveJob(sid, job);
      }
    } catch (e) {
      console.error(`sanash tuzatish: ${bitoText(e)}`);
      job.errors.push(bitoText(e));
    } finally {
      stop();
      job.running = false;
      await saveJob(sid, job).catch(() => {});
      await db.unlock(LOCK).catch(() => {});
    }
  })();
  if (wait) await run;
  return { ok: true, message: `⏳ ${want.size} ta mahsulot BITO'ga yuborilyapti. Qayta bosmang, tugagani shu yerda yoziladi` };
}

// ↩ Qaytarish: hujjat bekor qilinadi; hujjatda boshqa mahsulotlar ham bo'lsa, ular uchun yangisi yaratiladi.
export async function undo(sid, docKey, pids) {
  const sess = await getSess(sid);
  const d = (await docsOf(sid)).find((x) => x.key === docKey);
  if (!sess || !d || d.state !== 'done') return { ok: false, message: 'Bu tuzatish topilmadi yoki allaqachon qaytarilgan' };
  if (!(await db.lock(LOCK, LOCK_SEC))) return { ok: false, message: 'Boshqa tuzatish ketyapti, biroz kuting' };
  const stop = keepLock();
  try {
    const back = new Set((pids || d.items.map((x) => x[0])).map(String));
    const rest = d.items.filter(([pid]) => !back.has(pid));
    if (rest.length === d.items.length) return { ok: false, message: 'Mahsulot topilmadi' };
    try {
      if (d.kind === 'chiqim') await bitoPut(`/write-off/set-status/${encodeURIComponent(d.bito_id)}`, { status: 'canceled', reason: 'Dashboard sanash: qaytarildi' });
      else await bitoPut('/purchase/set-state', { _id: d.bito_id, state: 'canceled' });
    } catch (e) {
      const x = await bitoGet(`${PATHS[d.kind]}/get-by-id/${encodeURIComponent(d.bito_id)}`).catch(() => null);
      if (x?.state !== 'canceled') return { ok: false, message: `❌ BITO qaytarmadi: ${bitoText(e)}` };
    }
    Object.assign(d, { state: 'canceled', canceled_at: Date.now() });
    const m = await catalog(sid);
    await noteAmounts(sid, d.items.map(([pid, delta]) => [pid, amountNow(m, pid) - delta, d.canceled_at]));
    await saveDoc(sid, d);
    if (rest.length) {
      const job = { errors: [], fixed: 0 };
      try {
        await sendAll(sid, rest, await context(sess, d.group), job);
      } catch (e) {
        job.errors.push(bitoText(e));
      }
      if (job.errors.length) return { ok: false, message: `↩ Qaytarildi, lekin shu hujjatdagi boshqa ${rest.length - job.fixed} ta mahsulot qayta tuzatilmadi: ular yana ro'yxatda turibdi. ${job.errors[0]}` };
    }
    return { ok: true, message: `↩ Qaytarildi: ${d.items.length - rest.length} ta mahsulot` };
  } finally {
    stop();
    await db.unlock(LOCK);
  }
}
