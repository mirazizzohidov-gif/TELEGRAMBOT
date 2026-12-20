import { getCfg, handleAddbotUpdate } from '../lib/addbot.js';
import { runInBackground } from '../lib/background.js';
import * as db from '../lib/store.js';

// 📦 Mahsulot qo'shish boti (alohida Telegram bot) webhook'i. Telegram'ga darhol 200 qaytaradi, ish orqa fonda.
export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'Use POST' });
  const cfg = await getCfg();
  if (!cfg.secret || req.headers['x-telegram-bot-api-secret-token'] !== cfg.secret) return res.status(401).json({ ok: false, error: 'Unauthorized' });
  let update = req.body;
  if (typeof update === 'string') {
    try {
      update = JSON.parse(update);
    } catch {
      return res.status(400).json({ ok: false });
    }
  }
  if (update?.update_id !== undefined) {
    const fresh = await db.redis().set(db.K.flag(`addbot:upd:${update.update_id}`), 1, { nx: true, ex: 600 }).catch(() => 'OK');
    if (fresh) runInBackground(handleAddbotUpdate(update, cfg));
  }
  return res.status(200).json({ ok: true });
}
