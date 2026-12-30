# iterate/kernel

The platform behind [iterate](https://iterate.com). A **mind** is one deployment: a small stack of Cloudflare Workers in its owner's own Cloudflare account, at its own domain. It holds agents, their memory as event logs, git repos, secrets and the apps its owner writes. Its people are members, who reach all of it, and anyone else, who reaches only what its apps serve.

> **Branches & releases:** `main` is the bleeding-edge branch running on `iterate.com`. Other minds track the `release` branch — see [Releases](https://git.iterate.com/repos/kernel/releases) for changelogs and tags.

## What is where

| Folder                  | What it is                                                                                                                                                              |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core/boundary-worker`  | The only public Worker. Every request comes in through it, and it says who is calling. Every request that leaves with a secret goes out through it.                     |
| `core/auth-worker`      | Who is a member, sign-in (passkeys, mailed codes) and the mind's own OAuth server, at `iterate.<domain>`.                                                               |
| `core/secrets-worker`   | The vault. A secret's value never reaches the mind's code: the vault fills it into an outgoing request, after an approval when a rule asks for one.                     |
| `core/mind-worker`      | The mind itself: its contexts (each a Durable Object with an event log), repos, sandboxes, and the owner's code: the module that the deploy names as `entry`.             |
| `core/telemetry-worker` | Optional: events, logs and traces in the owner's account.                                                                                                               |
| `core/itx`              | The kernel the Workers share: a context, its log, and `itx`, the handle code uses to reach a mind.                                                                      |
| `core/lib`              | npm `iterate`: the SDK a mind's code builds on.                                                                                                                         |
| `core/alchemy`          | The one Alchemy script that deploys a stack.                                                                                                                            |
| `tools/cli`             | The `iterate` CLI and Node mind client (bundled into npm `iterate`'s `dist/cli.mjs` and `dist/node.mjs`).                                                               |
| `tools/home-lab`        | Runs the mind Worker on your own machine, behind a deployed boundary.                                                                                                   |

## Guides

- [Connected apps](docs/connected-apps.md) covers calling an app by its `itx` address, listing it in the catalogue and handling disconnects.
- [CLI providers](tools/cli/src/README.md#provide) explains how to lend a local file’s methods to a mind.
- [docs/engineering-invariants.md](docs/engineering-invariants.md): expected outcomes are modeled, and recovery is bounded and observable.
- [docs/telemetry.md](docs/telemetry.md): how a mind reads its own telemetry.

## Install and maintain a mind

- [Install a new mind](INSTALL.md) in the owner’s Cloudflare account.
- [Maintain an existing mind](MAINTAIN.md) to update apps, upgrade the kernel or fix a problem. See [Alchemy](core/alchemy/README.md) for stack details.

## Read the code in this order

1. [core/lib/README.md](core/lib/README.md): the SDK that a mind's code uses.
2. [core/alchemy/README.md](core/alchemy/README.md) and `core/alchemy/src/stack.ts`: the whole stack in one file.
3. Each Worker's `src/worker.ts`, the boundary's first.
4. `core/itx/src`: the kernel.

The packages built on core are in [iterate/packages](https://github.com/iterate/packages).

## License, and how to contribute

AGPL-3.0 ([LICENSE](LICENSE)), except the SDK (`core/lib`, npm `iterate`), which is Apache-2.0 by the LICENSE in its folder.

The source is `https://git.iterate.com/repos/kernel`. [github.com/iterate/kernel](https://github.com/iterate/kernel) is a read-only mirror of it, with the same commits: [`.github/workflows/mirror.yml`](.github/workflows/mirror.yml) pushes the source's main there. The mirror publishes `core/lib` to npm as `iterate` ([`.github/workflows/npm-publish.yml`](.github/workflows/npm-publish.yml)).

- Found a bug, or want something? [Open an issue](https://github.com/iterate/kernel/issues).
- Have a fix in mind? Push it to a fork and link the compare view in an issue. A pull request on the mirror cannot be merged: the mirror takes the source's commits alone.
