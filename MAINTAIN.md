# Maintain an existing mind

Use Git for app and config updates. Use Alchemy for kernel and infrastructure changes. Both work from the owner’s Cloudflare account even if the mind is offline.

## Update an app or config

Use the mind’s Git repos. Test the change and push to the target repo’s `main`. Preserve private config and owner edits when merging upstream. Check the published commit and try the changed feature.

For a mind tracking upstream releases, preview with `await itx.repos.updateFromOrigins(r => itx.fetch(r), {check:true})` on the target. Review the required kernel, dependency changes and conflicts. The apply call without `{check:true}` reads the release branches again and can partially succeed. Check each result. For a mind tracking specific commits, merge those commits directly.

## Work from Cloudflare

Use a private directory. Follow [Setup](INSTALL.md#setup) and run `cf auth login` unless already authenticated. Set `export DOMAIN=example.com` to an existing zone. Use kernel `main` with dependencies installed as in [Build](INSTALL.md#build). Start each block beside `kernel/`.

Read the stack config from its boundary Worker. If routing is broken, use the known boundary Worker in the verified account. If the binding is missing, use the last good deployment or a backup.

```bash
set -euo pipefail
cd kernel/core/alchemy
export ITERATE_MIND_CONFIG="$PWD/../../../existing-mind.json"
node --input-type=module <<'JS'
import {writeFileSync} from "node:fs"
import {cloudflare, cloudflareToken} from "./src/cf.ts"
import {namesOf} from "./src/config.ts"
const {DOMAIN: domain, ITERATE_MIND_CONFIG: file} = process.env
const cf = cloudflare(await cloudflareToken())
const {result: zones} = await cf("GET", "/zones?name=" + encodeURIComponent(domain))
const matches = zones?.filter(z => z.name === domain && z.status === "active")
if (matches?.length !== 1) throw Error("Select one active zone in the intended account")
const [zone] = matches, account = zone.account.id
const {result: routes} = await cf("GET", "/zones/" + zone.id + "/workers/routes")
const workers = new Set(routes.filter(r => [domain+"/*", "*."+domain+"/*"].includes(r.pattern)).map(r => r.script))
const [worker] = workers
if (workers.size !== 1 || !worker) throw Error("Check the apex and wildcard routes")
const {result} = await cf("GET", "/accounts/" + account + "/workers/scripts/" + worker + "/settings")
const text = result?.bindings.find(b => b.name === "DEPLOY_CONFIG")?.text
if (!text) throw Error("Missing DEPLOY_CONFIG")
const m = JSON.parse(text)
if (m.cloudflare.accountId !== account || !m.cloudflare.zones.includes(domain) ||
    namesOf(m).boundary !== worker) throw Error("Wrong target")
writeFileSync(file, text, {mode: 0o600, flag: "wx"})
console.log(m.controlPlaneHostname, m.alchemy.stageName, m.mindId)
JS
```

Confirm the printed hostname, stage and mind ID against the owner’s records or `https://<controlPlaneHostname>/.well-known/iterate` before changing anything.

### Edit a repo when the mind is offline

Use [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/guides/authentication/) in namespace `iterate-<stage>-repos`. For example, `/repos/config` is `repos--config`. With the same `cf` function use the [Artifacts API](https://developers.cloudflare.com/artifacts/api/rest-api/) under `/accounts/<account>/artifacts/namespaces/<namespace>`.

- Read `GET /repos/<name>` for the Git remote. In one script, `POST /tokens` with `{repo,scope:"read",ttl:600}`. Use `write` only to publish. Pass `Authorization: Bearer <plaintext>` as Git’s `http.extraHeader` through the child environment. Keep tokens out of output, arguments and remotes. In `finally`, `DELETE /tokens/<id>` and verify absence in `GET /repos/<name>/tokens`.
- Verify the live Worker picked up the commit. Only repos in the stack’s `repos` list have automatic Artifacts notifications. When the mind is reachable, use `await itx.repos.get(path).announceTip()` on the target for a missed notification and check publication again.

### Upgrade the kernel or change infrastructure

Check out the intended commit and run [Build](INSTALL.md#build) after your last edit. Preview the change against the same Alchemy state. For older commits without `ITERATE_USE_CF`, check that revision’s authentication instructions first.

```bash
set -euo pipefail
cd kernel/core/alchemy
export ITERATE_USE_CF=1 ITERATE_MIND_CONFIG="$PWD/../../../existing-mind.json"
stage=$(node -p 'require(process.env.ITERATE_MIND_CONFIG).alchemy.stageName')
pnpm exec alchemy plan alchemy.run.ts --stage "$stage"
```

Review migrations, access changes and deletions, including old telemetry storage. Back up and get owner approval before destructive changes. If the checkout or config changes, plan again. Repeat the block with `alchemy deploy` in place of `alchemy plan` and add `--yes`.

Verify the live kernel commit, [readiness](INSTALL.md#check-readiness) on the actual control plane hostname, unchanged identity and owners, sign-in and an agent reply. Test the intended change.

After any maintenance, remove temporary grants and private working copies.
