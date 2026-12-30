#!/usr/bin/env bash
set -euo pipefail

DOMAIN="${DOMAIN:?Set DOMAIN to the unused zone}"
[[ "$DOMAIN" =~ ^[a-z0-9-]+(\.[a-z0-9-]+)+$ ]] || { echo "Set DOMAIN to the unused zone" >&2; exit 1; }
export DOMAIN

for cmd in git node pnpm curl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "Missing required command: $cmd" >&2; exit 1; }
done

cd "$(dirname "${BASH_SOURCE[0]}")/../.."

pnpm install --frozen-lockfile --prefer-offline
pnpm build
cd core/alchemy

export ITERATE_MIND_CONFIG=mind.config.local.json ITERATE_USE_CF=1
if [ ! -f "$ITERATE_MIND_CONFIG" ]; then node src/prepare.ts; fi
stage=$(node -p 'const c=require("./mind.config.local.json"); if(c.controlPlaneHostname!=="iterate."+process.env.DOMAIN) throw Error("Wrong zone"); c.alchemy.stageName')
pnpm exec alchemy deploy alchemy.run.ts --stage "$stage" --yes

deadline=$((SECONDS+420))
until (( SECONDS >= deadline )); do
  started=$SECONDS
  rem=$((deadline - SECONDS))
  result=$(curl -fsSN --connect-timeout 10 --max-time "$rem" "https://iterate.$DOMAIN/birth" || true)
  case "$result" in
    *'"status":"failed"'*) echo "Mind creation failed" >&2; exit 1 ;;
    *'"status":"created"'*) exit 0 ;;
  esac
  if (( SECONDS - started < 2 && SECONDS < deadline )); then sleep 2; fi
done
echo "Timed out waiting for /birth" >&2
exit 1
