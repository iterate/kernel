# Install Iterate

Already installed? Follow [Maintain an existing mind](MAINTAIN.md) for updates and fixes.

Use an unused active Cloudflare zone with Workers Paid and R2. Iterate manages the whole zone, including email. Use an owner address outside it.

## Setup

Install Bash, Git, curl with CA certificates and Node 26 with npm. Run `npm install -g pnpm@12.18.0 cf@1.0.0-beta.12`. For a [fresh Debian container](#fresh-debian-container) use the recipe below instead. A restored installer already has the tools.

Check the versions and that Git returns a commit for main.

```sh
bash --version | head -1
git --version
curl --version | head -1
node --version
pnpm --version
cf --version
git ls-remote https://git.iterate.com/repos/kernel refs/heads/main
```

## Build

Run in Bash from a private directory. This part needs no sign-in. Keep the checkout to resume.

```bash
set -euo pipefail
if [ ! -e kernel/.git ]; then git clone --depth 1 https://git.iterate.com/repos/kernel; fi
if [[ -n ${KERNEL_SHA:-} ]]; then
  [[ $KERNEL_SHA =~ ^[0-9a-f]{40}$ ]]
  test -z "$(git -C kernel status --porcelain)"
  git -C kernel cat-file -e "$KERNEL_SHA^{commit}" 2>/dev/null || git -C kernel fetch origin "$KERNEL_SHA"
  git -C kernel checkout --detach "$KERNEL_SHA"
fi
(cd kernel && pnpm install --frozen-lockfile --prefer-offline && pnpm build)
```

## Deploy

Sign in with `cf auth login` (headless, `cf auth login --no-browser`) unless already authorized. Set `export DOMAIN=your-zone.com` unless your host supplies it. Run from the same directory.

```bash
set -euo pipefail
cd kernel/core/alchemy
export ITERATE_USE_CF=1 ITERATE_MIND_CONFIG=mind.config.local.json
stage=$(node src/prepare.ts)
pnpm exec alchemy deploy alchemy.run.ts --stage "$stage" --yes
```

## Check readiness

Wait for creation and the first UI build in one request. The server waits up to 110 seconds for events and returns the current status.

```sh
curl -fsS --max-time 120 "https://iterate.$DOMAIN/birth?wait=1"
```

Continue when the status is `created`. A new route can take a minute to come up. If the route was unavailable, rerun just this check once it is live. If creation failed or the wait expired, inspect the root events, UI build events in `/apps/esm` and Worker logs.

Open `https://iterate.<domain>/sign-in`, verify your email and add a passkey. A disposable dev mind uses Cloudflare Access directly. If anything looks off, read the source in `core/alchemy` and fix it as you see fit.

## Fresh Debian container

Start a clean Debian 13 container (e.g. `docker run -it debian:trixie bash`). Run this as root **inside the container** before the checks above.

```bash
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends bash ca-certificates curl git libatomic1 xz-utils
rm -rf /var/lib/apt/lists/*
case $(uname -m) in
  x86_64) arch=x64 ;;
  aarch64) arch=arm64 ;;
  *) echo "Use a Linux x64 or arm64 container" >&2; exit 1 ;;
esac
version=v26.13.1
archive=node-$version-linux-$arch.tar.xz
url=https://nodejs.org/dist/$version
(
  cd /tmp
  curl -fsSLO "$url/$archive"
  curl -fsSL "$url/SHASUMS256.txt" | grep "  $archive$" | sha256sum -c -
  tar -xJf "$archive" -C /usr/local --strip-components=1
  rm "$archive"
)
npm install -g --no-audit --no-fund pnpm@12.18.0 cf@1.0.0-beta.12
npm cache clean --force
mkdir -p /work
```

## Optional installer cache

Only on a new, disposable container, **before sign-in**, warm the package store. A deployment always clones current source and checks its lockfile. Cache misses download normally.

```bash
set -euo pipefail
cd /work
git clone --depth 1 https://git.iterate.com/repos/kernel
(cd kernel && pnpm install --frozen-lockfile --ignore-scripts)
rm -rf kernel
```

Snapshot this clean disk. Restore a separate copy for each install. Never snapshot a signed-in or deployed container.
