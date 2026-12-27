// 📋 Sanash (do'kon qoldig'ini sanash): xodimlar, sanashlar, telefonlardan kelgan sonlar.
// Telefon internetsiz ishlaydi, shuning uchun har yozuv («op») telefonda yaratilgan id bilan keladi: bir xil id
// necha marta yuborilsa ham bitta yozuv, tuzatish — o'sha id ning kattaroq «v» si.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { putMedia } from '../media.js';
import * as db from '../store.js';

const r = () => db.redis();
export const key = (name) => db.K.flag(`sanash:${name}`);
export const skey = (sid, name) => key(`${sid}:${name}`);
const clean = (s, n = 60) => String(s ?? '').replace(/[<>\u0000-\u001f]/g, ' ').trim().slice(0, n);
const newId = (n = 6) => randomBytes(n).toString('hex');
const sha = (s) => createHash('sha256').update(String(s)).digest('hex');

// ---- xodimlar ----

const USERS = () => key('users'); // hash id -> { id, name, login, salt, pass, on, tv, created_at }
const TOKENS = () => key('tokens'); // hash sha256(token) -> { uid, tv, at }
const hashPass = (pass, salt) => scryptSync(String(pass), salt, 32).toString('hex');
const passError = (p) => (String(p ?? '').length < 4 || String(p).length > 60 ? "Parol kamida 4 ta belgi bo'lsin" : null);

export const allUsers = async () => (await r().hgetall(USERS())) || {};

export async function userAdd({ name, login, pass }) {
  const n = clean(name, 40);
  const l = String(login ?? '').trim().toLowerCase();
  if (!n) return { ok: false, message: 'Ismini yozing' };
  if (!/^[a-z0-9._-]{2,30}$/.test(l)) return { ok: false, message: 'Login: lotin harf va raqam, 2–30 belgi (masalan aziz)' };
  const bad = passError(pass);
  if (bad) return { ok: false, message: bad };
  if (Object.values(await allUsers()).some((u) => u.login === l)) return { ok: false, message: `«${l}» logini band, boshqasini yozing` };
  const id = newId();
  const salt = newId(8);
  await r().hset(USERS(), { [id]: { id, name: n, login: l, salt, pass: hashPass(pass, salt), on: true, tv: 1, created_at: Date.now() } });
  return { ok: true, message: `✅ ${n} qo'shildi. Login: ${l}, parol: ${pass}` };
}

export async function userSet({ id, on, pass }) {
  const u = await r().hget(USERS(), String(id || ''));
  if (!u) return { ok: false, message: 'Xodim topilmadi' };
  if (pass !== undefined) {
    const bad = passError(pass);
    if (bad) return { ok: false, message: bad };
    u.salt = newId(8);
    u.pass = hashPass(pass, u.salt);
    u.tv += 1; // eski parol bilan kirilgan telefonlar chiqib ketadi
  }
  if (on !== undefined) u.on = Boolean(on);
  await r().hset(USERS(), { [u.id]: u });
  return { ok: true, message: pass !== undefined ? `✅ ${u.name}: yangi parol ${pass}` : u.on ? `✅ ${u.name} yoqildi` : `⛔️ ${u.name} o'chirildi, endi kira olmaydi` };
}

export async function login({ login: l, pass }, ip = '') {
  const name = String(l ?? '').trim().toLowerCase().slice(0, 40);
  const tries = key(`try:${sha(`${name}|${ip}`).slice(0, 24)}`);
  const n = await r().hincrby(tries, 'n', 1);
  if (n === 1) await r().expire(tries, 600);
  if (n > 10) return { ok: false, message: "Juda ko'p urinish. 10 daqiqadan keyin qayta kiring" };
  const u = Object.values(await allUsers()).find((x) => x.login === name);
  const good = u && timingSafeEqual(Buffer.from(hashPass(String(pass ?? '').slice(0, 60), u.salt), 'hex'), Buffer.from(u.pass, 'hex'));
  if (!good) return { ok: false, message: "Login yoki parol noto'g'ri" };
  if (!u.on) return { ok: false, message: "Bu login o'chirilgan. Rahbaringizga ayting" };
  await r().del(tries);
  const token = newId(24);
  await r().hset(TOKENS(), { [sha(token)]: { uid: u.id, tv: u.tv, at: Date.now() } });
  return { ok: true, token, user: { id: u.id, name: u.name } };
}

export async function userByToken(token) {
  if (!/^[0-9a-f]{48}$/.test(String(token || ''))) return null;
  const t = await r().hget(TOKENS(), sha(token));
  if (!t) return null;
  const u = await r().hget(USERS(), t.uid);
  return u && u.on && u.tv === t.tv ? u : null;
}

// ---- sanash ----

const LIST = () => key('list'); // hash id -> { id, name, kind: 'toliq'|'sinov', shelves, state: 'prep'|'open'|'closed'|'arxiv', ... }
const CUR = () => key('cur');

export const getSess = async (sid) => (sid ? r().hget(LIST(), String(sid)) : null);
export const curSess = async () => getSess(await r().get(CUR()));
export const listSess = async () => Object.values((await r().hgetall(LIST())) || {}).sort((a, b) => b.created_at - a.created_at);
export async function patchSess(sid, patch) {
  const s = await getSess(sid);
  if (!s) return null;
  const next = { ...s, ...patch };
  await r().hset(LIST(), { [sid]: next });
  return next;
}

export async function sessStart({ name, kind, shelves }) {
  const cur = await curSess();
  if (cur && ['prep', 'open'].includes(cur.state)) return { ok: false, message: `«${cur.name}» hali ochiq. Avval uni yakunlang` };
  const n = Math.round(Number(shelves));
  if (!(n >= 0 && n <= 300)) return { ok: false, message: "Javonlar soni 0 dan 300 gacha bo'lsin" };
  if (!['toliq', 'sinov'].includes(kind)) return { ok: false, message: 'Sanash turini tanlang' };
  if (cur && cur.state === 'closed') await patchSess(cur.id, { state: 'arxiv' });
  const s = { id: `s${newId()}` /* raqamga o'xshab qolmasin: Redis uni songa aylantiradi */, name: clean(name, 50) || (kind === 'sinov' ? 'Sinov' : "Butun do'kon"), kind, shelves: n, state: 'prep', created_at: Date.now(), started_at: null, closed_at: null };
  await r().hset(LIST(), { [s.id]: s });
  await r().set(CUR(), s.id);
  return { ok: true, sess: s };
}

// Tuzatishga yaroqli holat: 'closed'. Yakunlangan sanash yana ochilishi mumkin (yangisi boshlanmagan bo'lsa).
export async function sessState(sid, state) {
  const s = await getSess(sid);
  if (!s) return { ok: false, message: 'Sanash topilmadi' };
  if (s.id !== (await r().get(CUR()))) return { ok: false, message: 'Bu eski sanash' };
  if (state === 'closed' && s.state === 'open') return { ok: true, sess: await patchSess(sid, { state, closed_at: Date.now() }), message: '🏁 Sanash yakunlandi' };
  if (state === 'open' && s.state === 'closed') return { ok: true, sess: await patchSess(sid, { state, closed_at: null }), message: '▶️ Sanash yana ochildi' };
  // bekor qilish: sonlar o'chirilmaydi, yangi sanash boshlanmaguncha qayta ochsa bo'ladi
  if (state === 'bekor' && ['prep', 'open'].includes(s.state)) return { ok: true, sess: await patchSess(sid, { state: 'arxiv', canceled_at: Date.now() }), message: "🚫 Sanash bekor qilindi" };
  if (state === 'open' && s.state === 'arxiv' && s.canceled_at) return { ok: true, sess: await patchSess(sid, { state: s.started_at ? 'open' : 'prep', canceled_at: null }), message: '↩ Sanash qayta ochildi' };
  return { ok: false, message: "Bu holatda bo'lmaydi" };
}

// ---- telefondan kelgan yozuvlar ----

const OPID = /^[a-z0-9]{12,40}$/;
export const opsOf = async (sid) => Object.values((await r().hgetall(skey(sid, 'ops'))) || {});
export const foreignOf = async (sid) => Object.values((await r().hgetall(skey(sid, 'begona'))) || {}).filter((x) => !x.del);
export const shelvesOf = async (sid) => (await r().hgetall(skey(sid, 'javon'))) || {};
export const seenOf = async (sid) => (await r().hgetall(skey(sid, 'seen'))) || {};

function savePhoto(sid, id, data) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/.exec(String(data || ''));
  if (!m) return '';
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length < 200 || buf.length > 600000 || buf[0] !== 0xff || buf[1] !== 0xd8) return '';
  // nomni topib bo'lmaydi: id telefonda tasodifiy, ustiga yana tasodifiy qism
  return new URL(putMedia(`sanash/begona/${sid}-${id}-${newId()}.jpg`, buf)).pathname;
}

// Bitta yozuvni saqlaydi. true — telefon uni o'chirib yuborsa bo'ladi (saqlandi yoki avvaldan bor).
async function saveOp(u, op, skew, sessions) {
  if (!op || !OPID.test(String(op.id || ''))) return true; // buzuq yozuv: qayta-qayta yuborilmasin
  const s = sessions[op.sess] !== undefined ? sessions[op.sess] : (sessions[op.sess] = await getSess(op.sess));
  if (!s || !s.started_at) return true;
  const now = Date.now();
  // telefon soati noto'g'ri bo'lishi mumkin: farqi (skew) hisobga olinadi
  const at = Math.min(now, Math.max(s.started_at, (Number(op.at) || 0) + skew || now));
  const shelf = Number.isInteger(op.shelf) && op.shelf >= 1 && op.shelf <= s.shelves ? op.shelf : 0;
  if (op.t === 's') {
    if (!shelf) return true;
    const prev = await r().hget(skey(s.id, 'javon'), shelf);
    if (prev && prev.at > at) return true;
    await r().hset(skey(s.id, 'javon'), { [shelf]: { uid: u.id, name: u.name, done: Boolean(op.done), at } });
    return true;
  }
  const v = Math.max(1, Math.round(Number(op.v)) || 1);
  const qty = Math.round(Number(op.qty));
  if (!(qty >= 0 && qty <= 99999)) return true;
  const hash = skey(s.id, op.t === 'f' ? 'begona' : 'ops');
  const prev = await r().hget(hash, op.id);
  if (prev && (prev.uid !== u.id || prev.v >= v)) return true;
  const rec = { id: op.id, v, qty, shelf, uid: u.id, at: prev?.at || at, got: now };
  if (op.del) rec.del = 1;
  if (op.t === 'f') {
    Object.assign(rec, { code: clean(op.code, 60), note: clean(op.note, 120), img: prev?.img || (op.photo ? savePhoto(s.id, op.id, op.photo) : '') });
  } else {
    if (!/^[0-9a-f]{24}$/.test(String(op.pid || ''))) return true;
    rec.pid = prev?.pid || op.pid;
  }
  await r().hset(hash, { [op.id]: rec });
  return true;
}

export async function saveOps(u, body) {
  const skew = Number(body.now) > 0 ? Date.now() - Number(body.now) : 0;
  const acks = [];
  const sessions = {};
  for (const op of (Array.isArray(body.ops) ? body.ops : []).slice(0, 100)) {
    try {
      if (await saveOp(u, op, skew, sessions)) acks.push({ id: op?.id, v: op?.v || 1 });
    } catch (e) {
      console.error(`sanash: yozuv saqlanmadi: ${e.message}`); // ack yo'q — telefon qayta yuboradi
    }
  }
  return acks;
}

export const markSeen = (sid, u, body) => r().hset(skey(sid, 'seen'), { [u.id]: { at: Date.now(), pend: Math.max(0, Number(body.pend) || 0), shelf: Number(body.shelf) || 0 } });
