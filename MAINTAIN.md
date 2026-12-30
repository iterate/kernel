# Maintain an existing mind

Use Git for apps and config. For kernel, infrastructure or offline work, see [Cloudflare](#work-from-cloudflare).

## Update apps and config

Test local edits and push to the target repo’s `main`. After an external push, call `await itx.repos.get(path).announceTip()` on the target. Compare its SHA with the push and check the running feature.

For an upgrade, use the same upstream `main` commits as a [fresh install](INSTALL.md). Include the target’s installed shared apps in `optional`. Keep private repos and data local. Run this on the upstream mind and review the returned map.

```js
const optional = [] // e.g. ["/repos/calendar-app", "/repos/calls"]
const repos = itx.cd("/").repos
const template = repos.get("/repos/config-template")
const commitOid = await template.tip()
const { dependencies } = JSON.parse(await template.readFile("package.json", { commitOid }))
const shared = Object.keys(dependencies).filter(k => k.startsWith("@repos/")).map(k => k.replace("@", "/"))
const paths = new Set(["/repos/kernel", ...shared, ...optional])
const tips = await Promise.all([...paths].map(async path => [path, await repos.get(path).tip()]))
return Object.fromEntries([...tips, ["/repos/config-template", commitOid]])
```

Deploy the pinned kernel first if it changed. On every redeploy rebase private config on the pinned template. Move common fixes upstream. If a fork is essential, document why in `forks` keyed by repo path and rebase it on its pin. Preserve private history and mirrors.

On the target run `await itx.repos.updateFromOrigins(r => itx.fetch(r), { commits, template, forks, check: true })`. For a private config mirror, set `template` to the upstream template’s HTTPS Git URL. Omit unused options. Check `refused` and each repo result. Apply the same map without `check`. If interrupted, fix the failure and resume with those pins.

Verify exact shared commits, ancestry for local changes, the published workers, the served UI and a reply in an existing chat.

## Work from Cloudflare

Coordinate with other operators and use a private directory on a computer or sandbox. Follow [Setup](INSTALL.md#setup) and run `cf auth login` unless already authenticated. Set `export DOMAIN=example.com` to an existing zone. Export `CLOUDFLARE_ACCOUNT_ID` and `EXPECTED_STAGE` when known. For production rollouts of current main set both and `export PRODUCTION=1`. Use kernel `main` with dependencies installed as in [Build](INSTALL.md#build). Start each section beside `kernel/`.

Read the stack config from its boundary Worker. If routing is broken, read the known boundary Worker’s settings directly in the verified account and check its stage and zones. If the binding is missing, use the last good deployment or a backup.

```bash
set -euo pipefail
(
cd kernel/core/alchemy
export ITERATE_MIND_CONFIG="$PWD/../../../existing-mind.json"
node --input-type=module <<'JS'
import {writeFileSync} from "node:fs"
import {cloudflare, cloudflareToken} from "./src/cf.ts"
import {deployedMind} from "./src/deployed-mind.ts"
const {DOMAIN, CLOUDFLARE_ACCOUNT_ID, EXPECTED_STAGE, ITERATE_MIND_CONFIG} = process.env
const cf = cloudflare(await cloudflareToken())
const {accountId, stageName, mind, deployConfig} = await deployedMind(cf, DOMAIN, CLOUDFLARE_ACCOUNT_ID)
if (!deployConfig) throw Error("Missing DEPLOY_CONFIG")
if (EXPECTED_STAGE && EXPECTED_STAGE !== stageName) throw Error("Wrong stage")
writeFileSync(ITERATE_MIND_CONFIG, JSON.stringify(deployConfig), {mode: 0o600, flag: "wx"})
console.log(accountId, stageName, mind.controlPlaneHostname, mind.mindId, {devMind: !!deployConfig.devMind})
JS
)
```

Confirm the printed account, hostname, stage, mind ID and owners (in the private file) against the owner’s records or `https://<controlPlaneHostname>/.well-known/iterate` before changing anything. Never use a dev mind as a production target or create a new identity for a repair.

### Edit a repo when the mind is offline

Use [Cloudflare Artifacts](https://developers.cloudflare.com/artifacts/guides/authentication/) in namespace `iterate-<stage>-repos`. For example, `/repos/config` is `repos--config`. With the same `cf` function use the [Artifacts API](https://developers.cloudflare.com/artifacts/api/rest-api/) under `/accounts/<account>/artifacts/namespaces/<namespace>`.

- Read `GET /repos/<name>` for the Git remote. In one script, `POST /tokens` with `{repo,scope:"read",ttl:600}`. Use `write` only to publish. Pass `Authorization: Bearer <plaintext>` as Git’s `http.extraHeader` through the child environment. Keep tokens out of output, arguments and remotes. In `finally`, `DELETE /tokens/<id>` and verify absence in `GET /repos/<name>/tokens`.
- Verify the live Worker picked up the commit. Only repos in the stack’s `repos` list have automatic Artifacts notifications. When the mind is reachable, use `await itx.repos.get(path).announceTip()` on the target for a missed notification and check publication again.

### Upgrade the kernel or change infrastructure

Use a clean checkout of the intended commit. Run [Build](INSTALL.md#build) after your last edit. Keep the same Alchemy state. For revisions without `ITERATE_USE_CF`, check their authentication instructions first. Run these two blocks in the same Bash session.

```bash
set -euo pipefail
cd kernel/core/alchemy
unset ITERATE_TEST_LOCAL_STATE
export ITERATE_USE_CF=1 ITERATE_MIND_CONFIG="$PWD/../../../existing-mind.json"
stage=$(node --input-type=module <<'JS'
import {loadMindConfig} from "./src/config.ts"
const {DOMAIN, CLOUDFLARE_ACCOUNT_ID, EXPECTED_STAGE, PRODUCTION} = process.env
const m = loadMindConfig()
if (!m.cloudflare.zones.includes(DOMAIN) ||
    (CLOUDFLARE_ACCOUNT_ID && CLOUDFLARE_ACCOUNT_ID !== m.cloudflare.accountId) ||
    (EXPECTED_STAGE && EXPECTED_STAGE !== m.alchemy.stageName) ||
    (PRODUCTION === "1" && (m.devMind || !EXPECTED_STAGE || !CLOUDFLARE_ACCOUNT_ID))) throw Error("Wrong target")
console.log(m.alchemy.stageName)
JS
)
inputs() {
  if [[ ${PRODUCTION:-} == 1 ]]; then
    test "$(git rev-parse HEAD)" = "$(git ls-remote https://git.iterate.com/repos/kernel refs/heads/main | cut -f1)" || return 1
  fi
  git rev-parse HEAD
  git hash-object "$ITERATE_MIND_CONFIG"
}
test -z "$(git status --porcelain)"
planned=$(inputs)
echo "$planned"
pnpm exec alchemy plan alchemy.run.ts --stage "$stage"
```

Review the SHA, target, migrations, access changes and deletions, including old telemetry storage. Back up and get owner approval before destructive changes. Never destroy a stack to repair it. If the checkout, config or live stack changes, plan again.

```bash
test -z "$(git status --porcelain)"
current=$(inputs)
test "$planned" = "$current"
unset planned
pnpm exec alchemy deploy alchemy.run.ts --stage "$stage" --yes
```

Verify the live kernel commit, [readiness](INSTALL.md#check-readiness) on the actual control plane hostname, unchanged identity and owners, sign-in and an agent reply. Test the intended change.

After any maintenance, remove temporary grants and private working copies.
