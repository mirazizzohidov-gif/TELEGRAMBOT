import { getCfg, printResult } from '../lib/addbot.js';
import { finishJob, takeJobs, tokenOk } from '../lib/addprint.js';

// 🖨 Do'kondagi kompyuterdagi pechat boti (bito-print-bot) uchun:
//   GET  /api/addbot-print            → { jobs: [{ id, pid, sku, name, copies }] }
//   POST /api/addbot-print {id,ok,error} → natija (Telegram'ga xabar)
// Kalit: «X-Print-Token» sarlavhasi (dashboard → 📦 Mahsulot qo'shish → 🖨 Pechat).
export default async function handler(req, res) {
  const cfg = await getCfg();
  if (!cfg.print_mode || cfg.print_mode === 'off') return res.status(403).json({ ok: false, error: "Pechat dashboard'da o'chiq" });
  if (!tokenOk(cfg, req.headers['x-print-token'])) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  if (req.method === 'GET') return res.status(200).json({ ok: true, jobs: await takeJobs(10) });
  if (req.method === 'POST') {
    let body = req.body;
    if (typeof body === 'string') {
      try {
        body = JSON.parse(body);
      } catch {
        return res.status(400).json({ ok: false });
      }
    }
    const job = await finishJob(body || {});
    if (job) await printResult(cfg, job).catch((e) => console.error('addbot-print: xabar', e.message));
    return res.status(200).json({ ok: true, known: Boolean(job) });
  }
  return res.status(405).json({ ok: false, error: 'Use GET or POST' });
}
