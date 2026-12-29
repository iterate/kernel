# Install Iterate

Use an empty directory with Git, Node 26, pnpm 12 and the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/). The owner needs Workers Paid, R2 and an active, unused zone. Iterate takes the whole zone, including email. Use an owner address outside it.

Run `cf auth login` as the owner, or use the environment supplied in a managed sandbox. Export `DOMAIN` as the zone name. Run this block from the same directory again to resume an interrupted deploy.

```bash
set -euo pipefail
export DOMAIN="${DOMAIN:?Set DOMAIN to the unused zone}"
if [ ! -d kernel/.git ]; then git clone --depth 1 https://git.iterate.com/repos/kernel; fi
cd kernel
pnpm install --frozen-lockfile
pnpm build
cd core/alchemy
export ITERATE_MIND_CONFIG=mind.config.local.json ITERATE_USE_CF=1
if [ ! -f "$ITERATE_MIND_CONFIG" ]; then node src/prepare.ts; fi
stage=$(node -p 'const c=require("./mind.config.local.json"); if(c.controlPlaneHostname!=="iterate."+process.env.DOMAIN) throw Error("Wrong zone"); c.alchemy.stageName')
pnpm exec alchemy deploy alchemy.run.ts --stage "$stage" --yes
deadline=$((SECONDS+420))
until curl -fsSN --max-time 60 "https://iterate.$DOMAIN/birth" | grep '"status":"created"'; do
  (( SECONDS < deadline )) || { echo "Check /birth" >&2; exit 1; }
  sleep 5
done
until curl -fsS --max-time 15 -H 'Sec-Fetch-Dest: iframe' "https://itx-render.$DOMAIN/" | grep -F 'id="boot"' >/dev/null; do
  (( SECONDS < deadline )) || { echo "Check the UI build" >&2; exit 1; }
  sleep 5
done
```

If Cloudflare is still starting the state worker or reports `ConsumerScriptUnbound`, wait two minutes and resume. After creation, open `https://iterate.<domain>/sign-in` or your room link, verify the owner’s email and add a passkey.
