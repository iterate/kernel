# Maintain an existing mind

Use target access and public Git from a computer or another mind. For kernel, infrastructure or offline work, see [Cloudflare](#work-from-cloudflare).

## Update apps and config

Test local edits and push to the target repo’s `main`. After an external push, call `await itx.repos.get(path).announceTip()` on the target. Compare its SHA with the push and check the running feature.

From a new private directory, pin the public template, its dependencies and the kernel once. Add only approved, installed public apps to the example’s empty list. Keep private apps local. Resume with the same `commits.json`.

```bash
set -euo pipefail
git clone --depth 1 -b main https://git.iterate.com/repos/config-template
node --input-type=module <<'JS'
import {execFileSync} from "node:child_process"
import {writeFileSync} from "node:fs"
import pkg from "./config-template/package.json" with {type:"json"}
const git = (...args) => execFileSync("git", args, {encoding:"utf8"}).trim()
const optional = [] // e.g. ["calendar-app"]
const shared = Object.keys(pkg.dependencies).filter(k => k.startsWith("@repos/")).map(k => k.slice("@repos/".length))
const commits = {"/repos/config-template": git("-C", "config-template", "rev-parse", "HEAD")}
for (const name of ["kernel", ...shared, ...optional]) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name) || name === "config-template") throw Error(name)
  const path = "/repos/" + name
  const [sha] = git("ls-remote", "--exit-code", "https://git.iterate.com" + path, "refs/heads/main").split("\t")
  if (!/^[a-f0-9]{40}$/.test(sha)) throw Error(path)
  commits[path] = sha
}
writeFileSync("commits.json", JSON.stringify(commits, null, 2), {flag:"wx"})
JS
```

Review `commits.json`. Deploy the exact pinned `/repos/kernel` SHA first if it changed. Rebase private `/repos/config` onto the pinned template commit (keeping private history and mirrors, never pushing private config upstream). Move common fixes upstream. If a fork is essential, document why in `forks` keyed by repo path and rebase it on its pin.

On the target run `await itx.repos.updateFromOrigins(r => itx.fetch(r), { commits, template, forks, check: true })`. For a private config mirror, set `template` to `https://git.iterate.com/repos/config-template`. Omit unused options. Check `refused`, `kernel` and every repo result. Apply the same map without `check`. If interrupted, fix the failure and rerun apply with those same pins so unchanged repos also settle any pending commit events.

Verify exact shared commits, ancestry for local changes, the published workers, the served UI and a reply in an existing chat.

## Work from Cloudflare

Coordinate with other operators and use a private directory on a computer or sandbox. Follow [Setup](INSTALL.md#setup) and run `cf auth login` unless already authorized. Set `export DOMAIN=example.com` to an existing zone. Export `CLOUDFLARE_ACCOUNT_ID` and `EXPECTED_STAGE` when known. For production rollouts set both and `export PRODUCTION=1`. Start each section beside `kernel/`.

Export the reviewed `KERNEL_SHA` (the value of `/repos/kernel` in `commits.json` for upgrades) and follow [Build](INSTALL.md#build). Keep the same checkout and Alchemy state for the whole operation.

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

Run this block from beside `kernel/` with `APPROVED` unset. Review the SHA, target, migrations, access changes and deletions. Back up and get owner approval before destructive changes. Never destroy a stack to repair it. To apply, repeat the block with `APPROVED` set to the exact value printed by the successful plan. Plan again if the live stack or inputs change.

```bash
set -euo pipefail
(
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
test -z "$(git status --porcelain)"
sha=$(git rev-parse HEAD)
test "$sha" = "$KERNEL_SHA"
config=$(git hash-object "$ITERATE_MIND_CONFIG")
inputs="$sha:$stage:$config:$(pwd -P)"
if [[ -z ${APPROVED:-} ]]; then
  pnpm exec alchemy plan alchemy.run.ts --stage "$stage"
  echo "APPROVED=$inputs"
else
  test "$APPROVED" = "$inputs"
  pnpm exec alchemy deploy alchemy.run.ts --stage "$stage" --yes
fi
)
```

Verify the live kernel commit, [readiness](INSTALL.md#check-readiness) on the actual control plane hostname, unchanged identity and owners, sign-in and an agent reply. Test the intended change.

After any maintenance, remove temporary grants and private working copies.
