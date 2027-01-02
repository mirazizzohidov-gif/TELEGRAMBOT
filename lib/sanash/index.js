// 📋 Sanash: dashboard bo'limi (sanash_* amallari, part=sanash) va xodimlar sahifasining so'rovlari (api/sanash.js).
import { randomBytes } from 'node:crypto';
import { costMap } from '../costs.js';
import * as db from '../store.js';
import { applyStart, jobOf, resolveDocs, undo } from './apply.js';
import { build, catalog, pdfPics, phoneCatalog, phoneDelta, refresh, warmImages } from './catalog.js';
import { LOSS, lossPdf, reportPdf, reportXlsx } from './files.js';
import { foreignRows, progress, reportRows, totals } from './report.js';
import { allUsers, curSess, getSess, key, listSess, markSeen, opsOf, saveOps, seenOf, sessStart, sessState, shelvesOf, userAdd, userSet } from './store.js';

const bg = (p) => p.catch((e) => console.error(`sanash: ${e.message}`));

// ---- dashboard ----

const PAGE = 50;
export async function dashView(q, admin) {
  const [users, list, cur] = await Promise.all([allUsers(), listSess(), curSess()]);
  const s = q.sid ? await getSess(q.sid) : cur;
  const out = {
    ok: true, admin, now: Date.now(), cur: cur?.id || null, sess: s,
    users: Object.values(users).sort((a, b) => a.created_at - b.created_at).map((u) => ({ id: u.id, name: u.name, login: u.login, on: u.on })),
    list: list.map((x) => ({ id: x.id, name: x.name, kind: x.kind, state: x.state, bekor: Boolean(x.canceled_at), at: x.started_at || x.created_at })),
  };
  if (s?.state === 'prep') bg(build(s.id));
  if (!s?.started_at) return out;
  if (s.id === cur?.id) bg(refresh(s.id));
  const [rep, shelves, seen, job] = await Promise.all([reportRows(s), shelvesOf(s.id), seenOf(s.id), jobOf(s.id)]);
  const costs = admin ? await costMap().catch(() => ({})) : {};
  const foreign = await foreignRows(s, rep.names);
  let g = String(q.g || 'hammasi');
  if (g === 'topilmadi' && s.kind !== 'toliq') g = 'hammasi'; // sinovda «topilmadi» ro'yxati yo'q
  const text = String(q.q || '').trim().toLowerCase();
  let rows = g === 'begona' || g === 'fix' ? [] : rep.rows.filter((x) => (g === 'hammasi' ? x.at : x.group === g));
  if (text) rows = rows.filter((x) => `${x.name} ${x.sku} ${x.cat}`.toLowerCase().includes(text));
  if (g === 'hammasi') rows.sort((a, b) => b.at - a.at);
  else rows.sort((a, b) => Math.abs(b.diff) * b.price - Math.abs(a.diff) * a.price || (b.at || 0) - (a.at || 0) || a.name.localeCompare(b.name));
  const off = Math.max(0, Number(q.off) || 0);
  Object.assign(out, {
    job, shelves, foreign, g,
    totals: totals(rep.rows, costs),
    prog: progress(rep.m, rep.ops),
    staff: staffStat(rep, seen),
    rows: rows.slice(off, off + PAGE), count: rows.length, off, page: PAGE,
    pids: rows.filter((x) => !x.busy && !x.fresh && !x.moved).map((x) => x.pid),
    fixes: rep.docs.filter((d) => ['done', 'unknown', 'pending'].includes(d.state)).sort((a, b) => b.at - a.at).map((d) => ({
      key: d.key, kind: d.kind, group: d.group, state: d.state, number: d.number, at: d.at,
      items: d.items.map(([pid, delta]) => [pid, delta, rep.m.byPid.get(pid)?.[2] || pid, rep.m.byPid.get(pid)?.[1] || '']),
    })),
  });
  return out;
}
function staffStat(rep, seen) {
  const st = {};
  for (const o of rep.ops) {
    if (o.del) continue;
    const x = (st[o.uid] ||= { uid: o.uid, name: rep.names[o.uid] || '?', items: 0, qty: 0 });
    x.items++;
    x.qty += o.qty;
  }
  for (const [uid, s] of Object.entries(seen)) {
    const x = (st[uid] ||= { uid, name: rep.names[uid] || '?', items: 0, qty: 0 });
    Object.assign(x, { seen: s.at, pend: s.pend, shelf: s.shelf });
  }
  return Object.values(st).sort((a, b) => b.items - a.items);
}

export async function dashAction(a, body, admin) {
  const no = { ok: false, message: 'Bu amal faqat admin uchun' };
  if (a === 'sanash_start') {
    const x = await sessStart(body);
    if (x.ok) bg(build(x.sess.id));
    return x.ok ? { ok: true, message: "⏳ Mahsulotlar ro'yxati tayyorlanyapti, 1–3 daqiqa" } : x;
  }
  if (a === 'sanash_close') return sessState(body.sid, 'closed');
  if (a === 'sanash_cancel') return sessState(body.sid, 'bekor');
  if (a === 'sanash_open') return sessState(body.sid, 'open');
  if (a === 'sanash_file') {
    const s = await getSess(body.sid);
    if (!s?.started_at || !['xlsx', 'pdf', 'kamomat'].includes(body.f)) return { ok: false, message: 'Fayl topilmadi' };
    const t = randomBytes(20).toString('hex');
    const ask = { sid: s.id, f: body.f, admin };
    await db.redis().set(key(`dl:${t}`), ask, { ex: FILE_TTL / 1000 });
    const job = { at: Date.now(), n: 0, all: 0 };
    for (const [k, x] of made) if (made.size >= 5 || Date.now() - x.at > FILE_TTL) made.delete(k);
    made.set(t, job);
    job.p = make(ask, job).then((f) => (job.f = f), (e) => { job.err = e; console.error(`sanash fayl ${body.f}: ${e.message}`); });
    return { ok: true, t, url: `/api/sanash?dl=${t}` };
  }
  if (a === 'sanash_ready') {
    const j = made.get(String(body.t || ''));
    if (!j || j.err) return { ok: false, stop: true, message: j ? "Fayl tayyorlanmadi. Birozdan keyin qayta bosing." : 'Bot yangilandi, tugmani qayta bosing.' };
    if (j.f?.none) return { ok: false, stop: true, message: j.f.none };
    return { ok: true, ready: Boolean(j.f), n: j.n, all: j.all };
  }
  if (!admin) return no;
  if (a === 'sanash_user_add') return userAdd(body);
  if (a === 'sanash_user_set') return userSet(body);
  if (a === 'sanash_fix') return applyStart(body.sid, body.group, body.pids);
  if (a === 'sanash_undo') return undo(body.sid, String(body.key || ''), body.pids);
  return { ok: false, message: "Noma'lum amal" };
}

// Rasmli PDF bir necha daqiqa olishi mumkin: fayl fonda tayyorlanadi, havola tayyor bo'lgach ochiladi (aks holda telefonda bo'sh oyna turadi)
const FILE_TTL = 30 * 60000;
const made = new Map(); // token -> { at, n, all, p, f, err }
export async function file(token) {
  if (!/^[0-9a-f]{40}$/.test(String(token || ''))) return null;
  const t = await db.redis().get(key(`dl:${token}`));
  if (!t) return null;
  const job = made.get(token);
  await job?.p;
  return job?.f || make(t, {});
}

// Kamomat PDF'ga yozadigan narsa bo'lmasa, sababi
function noLoss(sess, docs) {
  const fixed = new Set(docs.filter((d) => d.state === 'done').flatMap((d) => d.items.filter((x) => x[1] < 0).map((x) => x[0]))).size;
  return [
    `PDF'ga yozadigan kamomat yo'q: «${sess.name}» sanashida kam chiqqan mahsulot qolmagan.`,
    fixed && `${fixed} ta kamomat BITO'da tuzatib bo'lingan, ular «🛠 Tuzatilgan» ro'yxatida.`,
    sess.kind !== 'toliq' && "Bu «sinov» sanash, shuning uchun sanalmagan mahsulotlar ham chiqmaydi. Ular «Butun do'kon» sanashida chiqadi.",
  ].filter(Boolean).join(' ');
}

async function make(t, job) {
  const sess = await getSess(t.sid);
  if (!sess) return null;
  const rep = await reportRows(sess);
  const costs = t.admin ? await costMap().catch(() => ({})) : {};
  const d = { sess, rows: rep.rows, totals: totals(rep.rows, costs), foreign: await foreignRows(sess, rep.names), staff: staffStat(rep, {}), costs: Boolean(t.admin) };
  const day = new Date(sess.started_at + 5 * 3600000).toISOString().slice(0, 10);
  if (t.f === 'kamomat') {
    const loss = rep.rows.filter((x) => LOSS.includes(x.group));
    if (!loss.length) return { none: noLoss(sess, rep.docs) };
    const pics = await pdfPics(loss.map((x) => rep.m.byPid.get(x.pid)), job);
    return { name: `sanash-kamomat-${day}.pdf`, type: 'application/pdf', buf: await lossPdf({ ...d, cost: costs, pics }) };
  }
  return { name: `sanash-${day}.${t.f}`, type: t.f === 'pdf' ? 'application/pdf' : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', buf: t.f === 'pdf' ? await reportPdf(d) : reportXlsx(d) };
}

// ---- xodim telefoni ----

const forStaff = (s) => (s ? { id: s.id, name: s.name, kind: s.kind, shelves: s.shelves, state: s.state } : null);
// 5–6 telefon har 15 soniyada so'raydi: 3 soniyalik nusxa, yangi son kelganda qayta hisoblanadi
let prog = { sid: '', at: 0 };
async function progressOf(sid, fresh) {
  if (fresh || prog.sid !== sid || Date.now() - prog.at > 3000) {
    const at = Date.now();
    const ops = await opsOf(sid);
    prog = { sid, at, ops, v: progress(await catalog(sid), ops) };
  }
  return prog;
}
// Boshqa xodimlar sanaganlari: bir mahsulot ikki joyda tursa, telefonda jami ko'rinsin. Faqat oxirgi so'rovdan keyingilari.
async function othersOf(p, uid, since) {
  const news = p.ops.filter((o) => o.uid !== uid && (o.got || 0) > since);
  const users = news.length ? await allUsers() : {};
  return { at: p.at - 2000, ops: news.map((o) => ({ id: o.id, pid: o.pid, qty: o.qty, shelf: o.shelf, name: users[o.uid]?.name || '?', del: o.del })) };
}
export async function sync(u, body) {
  const acks = await saveOps(u, body);
  const s = await curSess();
  const out = { ok: true, now: Date.now(), user: { id: u.id, name: u.name }, acks, sess: forStaff(s) };
  if (!s?.started_at) {
    if (s?.state === 'prep') bg(build(s.id));
    return out;
  }
  await markSeen(s.id, u, body);
  if (s.state !== 'arxiv') bg(refresh(s.id));
  out.shelves = await shelvesOf(s.id);
  const p = await progressOf(s.id, body.ops?.length > 0);
  out.prog = p.v;
  out.others = await othersOf(p, u.id, body.oth?.sid === s.id ? Number(body.oth.at) || 0 : 0);
  if (body.cat === s.id) out.delta = await phoneDelta(s.id, Number(body.since) || 0);
  return out;
}
export async function staffCatalog(u) {
  const s = await curSess();
  if (!s?.started_at) return { ok: false, message: 'Sanash hali boshlanmagan' };
  // shu xodimning avvalgi yozuvlari: telefon almashsa yoki ilova qayta o'rnatilsa ham ko'rinib tursin
  const mine = (await opsOf(s.id)).filter((o) => o.uid === u.id).map((o) => ({ id: o.id, v: o.v, t: 'n', sess: s.id, pid: o.pid, qty: o.qty, shelf: o.shelf, at: o.at, del: o.del }));
  return { ...(await phoneCatalog(s.id)), mine };
}
export async function rowOf(pid) {
  const s = await curSess();
  return s ? (await catalog(s.id)).byPid.get(pid) : null;
}

// har 5 daqiqada (lib/srvops.js): server qayta yonsa, yarim qolgan tayyorlash davom etadi
let warmed = null;
export async function sanashTick() {
  const s = await curSess();
  if (!s || s.state === 'arxiv') return;
  if (s.state === 'prep') return build(s.id);
  if (Date.now() - s.started_at > 21 * 86400000) return;
  await refresh(s.id);
  await resolveDocs(s.id);
  if (warmed !== s.id) {
    warmed = s.id;
    await warmImages(s.id);
  }
}
