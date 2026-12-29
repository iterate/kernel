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
curl -fsSN --retry 20 --retry-delay 5 --retry-all-errors --retry-max-time 300 --max-time 300 "https://iterate.$DOMAIN/birth" | awk '{print} /"status":"created"/{ok=1} END{exit !ok}'
```

If Cloudflare is still starting the state worker or reports `ConsumerScriptUnbound`, wait two minutes and resume. After creation, open `https://iterate.<domain>/sign-in` or your room link, verify the owner’s email and add a passkey.
