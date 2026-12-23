// 🖨 Yorliq pechati: server navbat saqlaydi, do'kondagi kompyuterdagi «bito-print-bot» (Python) uni
// har bir necha soniyada so'rab oladi (GET /api/addbot-print), chiqaradi va natijani qaytaradi (POST).
// Port ochish shart emas: kompyuter o'zi serverga ulanadi.
import { randomBytes, timingSafeEqual } from 'node:crypto';
import * as db from './store.js';

const QKEY = () => db.K.flag('addbot:printq');
const JOB_KEY = (id) => db.K.flag(`addbot:printjob:${id}`);
const SEEN_KEY = () => db.K.flag('addbot:printseen');
export const MAX_COPIES = 50; // bito-print-bot'dagi max_copies (standart 50)
const MAX_QUEUE = 500;

export const PRINT_MODES = { off: "O'chiq", button: '🖨 Tugma bilan', auto: '⚡ Avtomatik' };
export const newPrintToken = () => randomBytes(24).toString('hex');

export function tokenOk(cfg, given) {
  const a = Buffer.from(String(cfg.print_token || ''));
  const b = Buffer.from(String(given || ''));
  return a.length >= 32 && a.length === b.length && timingSafeEqual(a, b);
}

// navbatga qo'shish; copies 1..MAX_COPIES ga keltiriladi
export async function enqueuePrint({ pid, sku = '', name = '', copies = 1, chat = null }) {
  if (!pid) return null;
  const n = Math.max(1, Math.min(MAX_COPIES, Math.round(Number(copies) || 1)));
  const job = { id: randomBytes(8).toString('hex'), pid: String(pid), sku: String(sku), name: String(name).slice(0, 120), copies: n, chat, at: Date.now() };
  const r = db.redis();
  if ((await r.llen(QKEY()).catch(() => 0)) >= MAX_QUEUE) throw new Error("pechat navbati to'lib ketgan — kompyuterdagi bot ishlayaptimi?");
  await r.rpush(QKEY(), job);
  return job;
}

// kompyuter so'raganda: navbatdagi ishlar (ko'pi bilan max), olinganlari natija kelguncha saqlanadi
export async function takeJobs(max = 10) {
  const r = db.redis();
  await r.set(SEEN_KEY(), Date.now(), { ex: 30 * 86400 });
  const got = await r.lpop(QKEY(), max);
  const list = Array.isArray(got) ? got : got ? [got] : [];
  const jobs = [];
  for (const j of list) {
    const job = typeof j === 'string' ? JSON.parse(j) : j;
    await r.set(JOB_KEY(job.id), job, { ex: 86400 });
    jobs.push({ id: job.id, pid: job.pid, sku: job.sku, name: job.name, copies: job.copies });
  }
  return jobs;
}

// natija: { id, ok, error } → ishni qaytaradi (Telegram'ga xabar uchun), noma'lum bo'lsa null
export async function finishJob(res = {}) {
  const id = String(res.id || '');
  if (!/^[a-f0-9]{16}$/.test(id)) return null;
  const r = db.redis();
  const job = await r.get(JOB_KEY(id));
  if (!job) return null;
  await r.del(JOB_KEY(id));
  return { ...job, name: job.name || String(res.name || '').slice(0, 120), ok: Boolean(res.ok), error: String(res.error || '').slice(0, 300) };
}

export async function printStatus() {
  const r = db.redis();
  const [seen, queued] = await Promise.all([r.get(SEEN_KEY()).catch(() => null), r.llen(QKEY()).catch(() => 0)]);
  return { seen: Number(seen) || 0, queued: Number(queued) || 0 };
}

// kompyuter oxirgi marta qachon so'radi (soniya); 0 — hech qachon
export async function lastSeenSec() {
  const { seen } = await printStatus();
  return seen ? Math.round((Date.now() - seen) / 1000) : 0;
}
