// 📋 Sanash natijasi: sanalgan son bilan BITO qoldig'ining farqi.
// Son o'sha mahsulot sanalgan PAYTDAGI qoldiq bilan solishtiriladi, shuning uchun keyin sotilganlar farqqa aralashmaydi.
import * as db from '../store.js';
import { amountAt, amountNow, catalog } from './catalog.js';
import { allUsers, foreignOf, opsOf, skey } from './store.js';

export const docsOf = async (sid) => Object.values((await db.redis().hgetall(skey(sid, 'hujjat'))) || {});

// Hujjatlarning qoldiqqa ta'siri: yaratilganda +delta, bekor qilinganda −delta
export function docEvents(docs) {
  const ev = {};
  for (const d of docs) {
    if (d.state !== 'done' && d.state !== 'canceled') continue;
    for (const [pid, delta] of d.items) {
      (ev[pid] ||= []).push([d.done_at, delta]);
      if (d.state === 'canceled') ev[pid].push([d.canceled_at, -delta]);
    }
  }
  return ev;
}

export function computeRows(sess, m, ops, docs, names = {}) {
  const ev = docEvents(docs);
  const busy = new Set(docs.filter((d) => d.state === 'pending' || d.state === 'unknown').flatMap((d) => d.items.map((x) => x[0])));
  const by = new Map();
  for (const o of ops) {
    if (o.del) continue;
    if (!by.has(o.pid)) by.set(o.pid, []);
    by.get(o.pid).push(o);
  }
  const rows = [];
  const base = (pid, x) => ({ pid, sku: x?.[1] || '', name: x?.[2] || "(BITO'da o'chirilgan mahsulot)", price: x?.[3] || 0, img: x?.[5] || '', cat: x?.[8] || '', busy: busy.has(pid) });
  for (const [pid, list] of by) {
    const times = list.map((o) => o.at);
    const last = Math.max(...times);
    const counted = list.reduce((a, o) => a + o.qty, 0);
    const exp = amountAt(m, pid, last);
    const fixed = (ev[pid] || []).reduce((a, [t, d]) => a + (t > last ? d : 0), 0);
    const diff = counted - exp - fixed;
    rows.push({
      ...base(pid, m.byPid.get(pid)),
      group: diff === 0 ? 'togri' : diff < 0 ? 'kam' : 'ortiq',
      exp, counted, diff, fixed, now: amountNow(m, pid), at: last,
      moved: amountAt(m, pid, Math.min(...times)) !== exp, // ikki sanash orasida sotilgan/kelgan: qayta ko'rish kerak
      by: list.sort((a, b) => a.at - b.at).map((o) => ({ u: names[o.uid] || '?', q: o.qty, j: o.shelf })),
    });
  }
  if (sess.kind === 'toliq') {
    for (const [pid, x] of m.byPid) {
      if (by.has(pid)) continue;
      const now = amountNow(m, pid);
      if (now === 0) continue;
      rows.push({ ...base(pid, x), group: 'topilmadi', exp: now, counted: 0, diff: -now, fixed: 0, now, at: null, fresh: x[7] > sess.started_at || (m.jr[pid] || []).some((e, i, l) => e[1] > (i ? l[i - 1][1] : x[4]) && !(ev[pid] || []).some(([t]) => t === e[0])), by: [] });
    }
  }
  return rows;
}

// Butun sanash bo'yicha: nechta mahsulot sanaldi, nechtasi qoldi (qoldig'i bor, hali hech kim sanamagan)
export function progress(m, ops) {
  const seen = new Set(ops.filter((o) => !o.del).map((o) => o.pid));
  let left = 0;
  for (const pid of m.byPid.keys()) if (!seen.has(pid) && amountNow(m, pid) !== 0) left++;
  return { done: seen.size, left };
}

export const GROUPS = { togri: "To'g'ri", kam: 'Kam', ortiq: 'Ortiq', topilmadi: 'Topilmadi' };

export function totals(rows, costs = {}) {
  const t = {};
  for (const g of Object.keys(GROUPS)) t[g] = { n: 0, qty: 0, sum: 0, cost: 0 };
  for (const x of rows) {
    const g = t[x.group];
    g.n++;
    g.qty += Math.abs(x.diff);
    g.sum += Math.abs(x.diff) * x.price;
    g.cost += Math.abs(x.diff) * (Number(costs[x.pid]) || 0);
  }
  return t;
}

export async function reportRows(sess) {
  const [m, ops, docs, users] = await Promise.all([catalog(sess.id), opsOf(sess.id), docsOf(sess.id), allUsers()]);
  const names = Object.fromEntries(Object.values(users).map((u) => [u.id, u.name]));
  return { rows: computeRows(sess, m, ops, docs, names), ops, docs, users, names, m };
}
export const foreignRows = async (sess, names) => (await foreignOf(sess.id)).sort((a, b) => b.at - a.at).map((x) => ({ id: x.id, code: x.code, note: x.note, qty: x.qty, shelf: x.shelf, img: x.img, u: names[x.uid] || '?', at: x.at }));
