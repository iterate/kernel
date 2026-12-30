# Repair or upgrade a mind

Start with the owner's Cloudflare access and the existing domain. The mind can be offline. Work in a private directory. Preserve its data, identity, owners and Alchemy state.

Use [Setup](INSTALL.md#setup) and [Build](INSTALL.md#build) at the intended kernel commit. Run `cf auth login` unless already authenticated. Set `export DOMAIN=example.com` to the existing zone. Start each block **beside** the kernel checkout. Skip new-mind preparation.

## Read the deployed configuration

```bash
set -euo pipefail
cd kernel/core/alchemy
export ITERATE_USE_CF=1 ITERATE_MIND_CONFIG="$PWD/../../../existing-mind.json"
node --input-type=module <<'JS'
import {writeFileSync} from "node:fs"
import {cloudflare, cloudflareToken} from "./src/cf.ts"
import {namesOf} from "./src/config.ts"
const {DOMAIN: domain, ITERATE_MIND_CONFIG: file} = process.env
const cf = cloudflare(await cloudflareToken())
const {result: [zone]} = await cf("GET", "/zones?name=" + domain)
if (zone.name !== domain || zone.status !== "active") throw Error("Check the zone")
const {result: routes} = await cf("GET", "/zones/" + zone.id + "/workers/routes")
const worker = routes.find(r => r.pattern === "*." + domain + "/*")?.script
if (!worker) throw Error("Find the existing boundary Worker in this account")
const account = zone.account.id
const {result} = await cf("GET", "/accounts/" + account + "/workers/scripts/" + worker + "/settings")
const text = result.bindings.find(b => b.name === "DEPLOY_CONFIG").text
const m = JSON.parse(text)
if (m.cloudflare.accountId !== account || m.controlPlaneHostname !== "iterate." + domain ||
    !m.cloudflare.zones.includes(domain) || namesOf(m).boundary !== worker) throw Error("Wrong target")
writeFileSync(file, text, {mode: 0o600, flag: "wx"})
console.log(m.controlPlaneHostname, m.alchemy.stageName, m.mindId)
JS
```

Check the ID against the owner’s records or `https://iterate.$DOMAIN/.well-known/iterate` if available. If routing is broken or custom, find the boundary Worker in the account and use its name directly. If the binding is gone, recover it from the last good deployment or backup. Never generate a new identity to repair an existing mind.

## Repair the affected part

**Kernel or infrastructure.** Fix the cause in the checkout or use the chosen release. Preview the change against the existing stack.

```bash
set -euo pipefail
cd kernel/core/alchemy
export ITERATE_USE_CF=1 ITERATE_MIND_CONFIG="$PWD/../../../existing-mind.json"
stage=$(node -p 'require(process.env.ITERATE_MIND_CONFIG).alchemy.stageName')
pnpm exec alchemy plan alchemy.run.ts --stage "$stage"
```

Check migrations, access changes and replacements. Back up before any destructive change and get the owner's approval. Apply the reviewed plan by repeating the block with `alchemy deploy` in place of `alchemy plan` and adding `--yes`. Never destroy the stack as a repair step.

**Broken app or config.** Use Git directly through [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/guides/authentication/). The namespace is `iterate-<stage>-repos`, e.g. `/repos/config` is `repos--config`. With the same `cf` function and [Artifacts API](https://developers.cloudflare.com/artifacts/api/rest-api/), work under `/accounts/<account>/artifacts/namespaces/<namespace>`.

- Read `GET /repos/<name>` for the Git remote. In one script, `POST /tokens` with `{repo,scope:"read",ttl:600}`. Use `write` only to publish. Pass `Authorization: Bearer <plaintext>` as Git’s `http.extraHeader` through the child environment. Keep tokens out of output, arguments and remotes. In `finally`, `DELETE /tokens/<id>` and verify absence in `GET /repos/<name>/tokens`.
- Revert the bad change or merge the fix, preserving owner edits. Check new dependencies, test and push normally. Check the resulting Worker update. If anything looks odd, read the source and fix the cause.

## Verify

Check [readiness](INSTALL.md#check-readiness), unchanged identity and owners, the deployed commit, sign-in and an agent reply. Reproduce the original failure and confirm the fix. Remove private working copies and temporary grants when done.
