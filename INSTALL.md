# Install Iterate

Use a fresh directory with Git, Node 26, pnpm 12 and the [Cloudflare CLI](https://developers.cloudflare.com/cf/get-started/). Ask the owner to enable Workers Paid and R2 and choose an active, unused Cloudflare zone. Iterate takes the whole zone, including email. The owner’s email must be elsewhere.

Run `cf auth login` as the owner unless already signed in. In a managed sandbox use the supplied environment. Set `DOMAIN` to the zone, then run this block once.

```bash
set -euo pipefail
git clone --depth 1 https://git.iterate.com/repos/kernel
cd kernel
pnpm install --frozen-lockfile
pnpm build
cd core/alchemy
stage=$(node src/prepare.ts)
export ITERATE_MIND_CONFIG=mind.config.local.json ITERATE_USE_CF=1
pnpm exec alchemy deploy alchemy.run.ts --stage "$stage" --yes
curl -fsS --retry 20 --retry-delay 5 --retry-all-errors --max-time 300 "https://iterate.$DOMAIN/birth" | grep -E '"status" *: *"created"'
```

If Alchemy stops, fix the reported issue and resume at the deploy line with the same config and stage. Once creation finishes, open `https://iterate.<domain>/sign-in` or the supplied room link, verify the owner’s email and add a passkey.
