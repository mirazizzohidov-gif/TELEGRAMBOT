#!/usr/bin/env bash
# GitHub'da yangi kod bo'lsa: yuklab oladi va botni qayta ishga tushiradi.
set -euo pipefail
cd /opt/mixbot
mkdir -p /opt/mixbot/data/media
# Caddy: video yuklash uchun 520 MB gacha (bir martalik yangilash)
if grep -q 'max_size 60MB' /etc/caddy/Caddyfile 2>/dev/null; then
  sed -i 's/max_size 60MB/max_size 520MB/' /etc/caddy/Caddyfile && systemctl reload caddy || true
fi
git fetch -q origin main
[ "$(git rev-parse HEAD)" = "$(git rev-parse origin/main)" ] && exit 0
OLD_LOCK=$(git rev-parse HEAD:package-lock.json 2>/dev/null || echo none)
git reset -q --hard origin/main
if [ "$OLD_LOCK" != "$(git rev-parse HEAD:package-lock.json 2>/dev/null || echo none)" ]; then
  npm ci --no-audit --no-fund --omit=dev || npm install --no-audit --no-fund
  node node_modules/ffmpeg-static/install.js || true
fi
systemctl restart mixbot
echo "deploy: $(git log --oneline -1)"
# Telegram: egasiga "yangilandi" xabari (bot yonganini tekshirib)
sleep 6
ENVV() { sed -n "s/^$1=//p" /opt/mixbot/.env | head -n1 | sed -e 's/^"//' -e 's/"$//'; }
TOKEN=$(ENVV BOT_TOKEN)
CHAT=$(ENVV CHANNEL2_OWNER_ID)
[ -z "$CHAT" ] && CHAT=$(ENVV ADMIN_IDS | tr ', ' '\n\n' | sed -n '/^-\?[0-9]\+$/{p;q}')
if [ -n "$TOKEN" ] && [ -n "$CHAT" ] && [ "$(ENVV DEPLOY_NOTIFY)" != "0" ]; then
  if curl -fs -m 5 localhost:3000/health >/dev/null; then ST="✅ Bot ishlayapti"; else ST="❌ Bot javob bermayapti — tekshiring"; fi
  MSG=$(printf '🚀 Bot yangilandi\n%s\n\n%s' "$(git log -1 --format=%s | cut -c1-300)" "$ST")
  curl -fs -m 10 "https://api.telegram.org/bot${TOKEN}/sendMessage" --data-urlencode "chat_id=${CHAT}" --data-urlencode "text=${MSG}" -d disable_notification=true >/dev/null || true
fi
