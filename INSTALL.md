# Install Iterate

Use an **unused active zone** in a Cloudflare account with Workers Paid and R2. Iterate manages the whole zone, including email. Sign in as the owner with an address outside it.

## On your computer

Install Bash, Git, curl with CA certificates, and Node 26 with npm. With Node on your PATH, run `npm install -g pnpm@12.18.0 cf@1.0.0-beta.12`. In a fresh container use [the Debian recipe](#fresh-debian-container) instead. A restored installer already has these tools.

Verify each command prints a version (Node 26, pnpm 12.18.0, cf 1.0.0-beta.12). The last check should print the kernel’s main commit.

```sh
bash --version | head -1
git --version
curl --version | head -1
node --version
pnpm --version
cf --version
git ls-remote https://git.iterate.com/repos/kernel refs/heads/main
```

## Deploy

Run `cf auth login` (headless, `cf auth login --no-browser`). Skip login if the hosting mind already supplied credentials. Run `export DOMAIN=your-zone.com` with your domain. From an empty directory run

```bash
if [ ! -d kernel/.git ]; then git clone --depth 1 https://git.iterate.com/repos/kernel; fi
cd kernel
bash core/alchemy/install.sh
```

Keep that checkout private. To resume, rerun from its parent directory. If Cloudflare is still starting the state worker or reports `ConsumerScriptUnbound`, wait two minutes first. Open `https://iterate.<domain>/sign-in` or the room link, verify your email and add a passkey.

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
