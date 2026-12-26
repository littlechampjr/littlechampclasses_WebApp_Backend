#!/usr/bin/env bash
# Ships this backend to the EC2 server and restarts it. Run from the backend folder:
#   deploy/aws/deploy.sh
# Needs deploy/aws/server.env (written by provision.sh) and .env.production next to package.json.
set -euo pipefail
cd "$(dirname "$0")/../.."
source deploy/aws/server.env   # HOST, KEY, API_HOST, LIVE_HOST, API_ALIAS, LIVE_ALIAS, LIVEKIT_KEY, LIVEKIT_SECRET
# Until GoDaddy points live.<domain> here, phones must use the sslip.io name: LIVEKIT_PUBLIC_HOST=$LIVE_ALIAS deploy.sh
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new ubuntu@$HOST"

test -f .env.production || { echo "Missing .env.production (copy .env.example and fill it)"; exit 1; }

echo "→ Building locally to catch errors before upload"
npm run build >/dev/null

echo "→ Uploading code"
rsync -az --delete -e "ssh -i $KEY" \
  --exclude node_modules --exclude .git --exclude '.env*' --exclude .local-db --exclude dist --exclude test \
  ./ ubuntu@$HOST:/tmp/lcj-api/

echo "→ Writing server settings (not stored in git)"
# The API reaches LiveKit on the same machine; phones and browsers use the public wss:// address.
{
  grep -vE '^(PORT|LIVEKIT_URL|LIVEKIT_API_KEY|LIVEKIT_API_SECRET|VERCEL|NODE_ENV)=' .env.production
  echo "PORT=4000"
  echo "LIVEKIT_URL=wss://${LIVEKIT_PUBLIC_HOST:-$LIVE_HOST}"
  echo "LIVEKIT_API_KEY=$LIVEKIT_KEY"
  echo "LIVEKIT_API_SECRET=$LIVEKIT_SECRET"
} | $SSH "sudo tee /etc/lcj/api.env >/dev/null && sudo chown root:lcj /etc/lcj/api.env && sudo chmod 640 /etc/lcj/api.env"

API_SITES=$API_HOST; [ -n "${API_ALIAS:-}" ] && [ "$API_ALIAS" != "$API_HOST" ] && API_SITES="$API_HOST, $API_ALIAS"
LIVE_SITES=$LIVE_HOST; [ -n "${LIVE_ALIAS:-}" ] && [ "$LIVE_ALIAS" != "$LIVE_HOST" ] && LIVE_SITES="$LIVE_HOST, $LIVE_ALIAS"
sed -e "s/__API_HOST__/$API_SITES/g" -e "s/__LIVE_HOST__/$LIVE_SITES/g" deploy/aws/Caddyfile | $SSH "sudo tee /etc/caddy/Caddyfile >/dev/null"
sed -e "s/__LIVEKIT_KEY__/$LIVEKIT_KEY/g" -e "s/__LIVEKIT_SECRET__/$LIVEKIT_SECRET/g" deploy/aws/livekit.yaml |
  $SSH "sudo tee /etc/lcj/livekit.yaml >/dev/null && sudo chown root:lcj /etc/lcj/livekit.yaml && sudo chmod 640 /etc/lcj/livekit.yaml"

echo "→ Installing and restarting"
$SSH 'set -e
  sudo rsync -a --delete --exclude node_modules /tmp/lcj-api/ /srv/lcj/api/
  sudo chown -R lcj:lcj /srv/lcj/api
  cd /srv/lcj/api
  sudo -u lcj npm ci --no-audit --no-fund >/dev/null
  sudo -u lcj npm run build >/dev/null
  sudo -u lcj npm prune --omit=dev >/dev/null
  sudo systemctl restart livekit lcj-api
  sudo systemctl reload caddy || sudo systemctl restart caddy
  sleep 3
  curl -fsS http://127.0.0.1:4000/api/health'
echo
echo "✓ Live at https://$API_HOST  (LiveKit: wss://$LIVE_HOST)"
