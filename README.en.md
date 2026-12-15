<p align="center"><img src="docs/images/logo.svg" width="88" height="88" alt="DSH engine drydock"></p>

# DSH engine drydock (dsh-drydock)

> **The engine's spare drydock: dock when it stalls, repair when it breaks, roll back when a change goes wrong.**
>
> When DSH won't start, an independent way in is still there: pre-boot self-check, broken-plugin quarantine, engine rescue (3081 / 3082) — plus a tidy plugin manager. The official page and markets handle **getting plugins in**; the drydock handles **what happens afterwards** — undo a bad install, rescue a dead engine.

![dsh](https://img.shields.io/badge/dsh-0.1.7+-blue) ![license](https://img.shields.io/badge/license-MIT-green)
![latest](https://img.shields.io/npm/v/dsh-drydock?label=latest&color=orange) ![desktop](https://img.shields.io/npm/v/dsh-drydock/desktop?label=desktop&color=blue) ![next](https://img.shields.io/npm/v/dsh-drydock/next?label=next&color=lightgrey) ![npm](https://img.shields.io/npm/dt/dsh-drydock)

> Community plugin — not an official DSH package. npm: `dsh-drydock` (formerly `dsh-plugin-manager-pro`, deprecated on npm but not deleted) · GitHub: [nonentity303/dsh-drydock](https://github.com/nonentity303/dsh-drydock) · Cross-platform (Windows / macOS / Linux).
>
> **Current version: 1.2.3-desktop.1 (desktop channel prerelease)**. Trust the badges: they show the live `latest` / `desktop` / `next` versions; npm snapshots and third-party catalogs (ADP) may lag. A brand-new release is blocked by pnpm's **24 h cool-down** (`minimumReleaseAge`) — pin the version explicitly (or pass `--config.minimumReleaseAge=0`). Channels: `-desktop.N` = desktop, `-rc.N` = web preview, no suffix = stable.

## Install (30 seconds)

```sh
dsh plugin --profile web add dsh-drydock@1.2.1   # web (stable = npm latest); after 24 h you may omit the version
dsh plugin --profile desktop add dsh-drydock@desktop  # DSH Desktop: start once, fully quit, use its bundled CLI (resources\runtime\cli\bin\dsh.cmd; the global dsh rejects --profile desktop), reopen
dsh plugin --profile web add ./dsh-drydock-<version>.tgz  # offline tgz (GitHub Release or `npm pack`)
dsh plugin --profile web add dsh-drydock@1.2.0   # roll back to the previous stable release
dsh web                                          # restart to apply (client bundles load at engine startup)
```

Two entries after install: **3080 sidebar "Plugin manager"** (takes over the built-in plugins page) and the **3081 fallback page** `http://127.0.0.1:3081/plugins`. Set your browser home page to `http://127.0.0.1:3081/` = open → self-check → repair → start.

- **No profile install?** `npx dsh-drydock` (3081 launcher) · `npx dsh-drydock-boot --repair-only` · `npx dsh-drydock-rescue` (3082 backup rescue).
- **Self-update?** The manager rehearses a target in isolation and only installs after it passes; the CLI is `npx dsh-drydock-update --check | --fetch | --now | --later` (https + SRI only, rollback on failure). → [docs/自更新.md](docs/自更新.md)

## Feature overview

| Capability | One-liner | Details |
| --- | --- | --- |
| **Standalone rescue toolchain** | 3081 launcher / fallback / rescue page + 3082 backup daemon in separate processes and ports, independent of Cordis; `verify/fix/start/stop/status` with exit codes | [RESCUE](docs/RESCUE.md) |
| **Pre-update rehearsal** | Batch updates rehearse first (each alone / this batch combined / whole plugin set); self-update shows "install & restart" only after the rehearsal passes, with rollback | [自更新](docs/自更新.md) |
| **Transactional uninstall / rollback / undo** | Impact preview + verdict → backup → remove → verify, automatic rollback; last 20 operations undoable; scenarios | [USAGE](docs/USAGE.md) |
| **Update-source trust model + provenance** | Defaults: npm `registry.npmjs.org` / GitHub / npmmirror, registry is authoritative, custom sources are fallback only; `http://` sources are labelled "**plaintext · fallback only**", need explicit `authoritative: true` + `allowInsecure: true`; only `@deepseek-ai/*` uses the `next` track; downloads-folder installs must match a **provenance** record | [SECURITY](docs/SECURITY.md) |
| **3081 fallback page + watchdog** | With the engine down you can still toggle / update / uninstall / restart; two consecutive failed health probes start the engine (unless you stopped it) | [USAGE](docs/USAGE.md) |
| **Operations core** | `doctor` answers "which host, was it reviewed, which patches must be replayed"; reviewed-host gate; `verify` emits 30-day evidence | [兼容门禁](docs/兼容门禁-reviewed-hosts.md) · [补丁清点](docs/补丁清点与升级.md) |
| **Desktop (three things)** | Only what the official app does not cover: offline read-only diagnostics, self-heal after official recovery, rescue-profile rebuild through the official channel | [能力总览](docs/能力总览.md) |
| **1.2 rescue continuity** | Autostart self-heal (E2) + rescue layer externalized (E1: 3081 still starts after `~/.dsh` is gone) + last-good snapshot rollback (A1) + `/preview` rehearsal (A2) | [RESCUE](docs/RESCUE.md) |
| **Crash attribution / data restore / install probe** | Crash-log signature attribution; read-only backup detection + a "data restore (external backup)" entry on the rescue page; isolated install probe (`probe`, off by default — **not a sandbox, no malware verdict**) | [崩溃归因](docs/崩溃归因.md) · [SECURITY](docs/SECURITY.md) |

## Upgrade check (pre-0.9.1 builds)

> ⛔ **`dsh-plugin-manager-pro` before 0.9.1 (incl. `0.9.1-rc2`) is retired**: known supply-chain risk, and it crashes on Node < 22.14. npm shows a **strengthened deprecation notice** (not deleted, but do not use).

```sh
dsh plugin --profile web remove dsh-plugin-manager-pro   # drop the old package
dsh plugin --profile web add dsh-drydock@^1.1.7          # the only recommended entry
dsh web                                                   # restart to apply
```

Rollback inside 1.1.x uses the same name; engine must be ≥ 0.1.7-rc.2. See [docs/INSTALL.md](docs/INSTALL.md) · [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Entries

| Entry | Address | Purpose |
| --- | --- | --- |
| Manager (3080) | `http://127.0.0.1:3080` → sidebar "Plugin manager" | Everyday entry: list / install / configure / uninstall / rescue |
| Fallback page (3081) | `http://127.0.0.1:3081/plugins` | Works with the engine down: toggle / update / uninstall / restart |
| Boot page (3081) | `http://127.0.0.1:3081/` | Open → self-check → repair → start (best as home page) |
| Rescue page (3081) | `http://127.0.0.1:3081/rescue` | verify / fix / start / stop / status |
| Rescue button 🛟 | bottom-right of 3080 | Draggable, remembered position; entry when settings are broken |

> The engine also serves `/rescue` at 3080, but it goes through host admission: entering from inside the app works; typing it in the address bar is rejected. Use 3081 when the engine is down.

## When something breaks

| Symptom | Where to go |
| --- | --- |
| 3080 UI / plugin page misbehaves | 🛟 rescue button, or `/rescue` from inside the app |
| Engine down, 3080 unreachable | `http://127.0.0.1:3081/`: self-check → repair → start |
| A plugin disabled / crashes the engine | `http://127.0.0.1:3081/plugins`: toggle, health verdict, uninstall |
| Port status / remove the launcher | `npx dsh-drydock --status` · `npx dsh-drydock --uninstall` |

More: [docs/RESCUE.md](docs/RESCUE.md) · [docs/FAQ.md](docs/FAQ.md).

## Environment and ports

Windows 10/11 · macOS · Linux; Node ≥ 22.12 (24.x recommended); DSH engine ≥ 0.1.7-rc.2 (`<0.3.0-0`) plus pnpm. Ports (loopback only): **3080** engine · **3081** launcher · **3082** backup rescue · **4081** supervisor lock. Details: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Docs

Chinese-first; this page is the English entry. Full index (including operations core, releasing, evidence schemas): [docs/README.md](docs/README.md).

| Doc | Content |
| --- | --- |
| [docs/能力总览.md](docs/能力总览.md) | Capability details, everyday use, boundaries, desktop commands |
| [docs/INSTALL.md](docs/INSTALL.md) · [docs/USAGE.md](docs/USAGE.md) | Install / update / rollback / cool-down / ports · tabs, transactional uninstall, scenarios, market |
| [docs/SECURITY.md](docs/SECURITY.md) · [docs/RESCUE.md](docs/RESCUE.md) | Trust model, provenance, guards · rescue toolchain, 3081 API, 3082 |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) · [docs/FAQ.md](docs/FAQ.md) | Requirements and matrix · FAQ |
| [CHANGELOG.md](CHANGELOG.md) · [docs/releases/](docs/releases/) | **Full version history** and per-release notes (1.1.0 / 1.1.4 etc. live here) |

## License

MIT. Patch persistence is inspired by [hrhgit/deepseek-harness-plugin-manager](https://github.com/hrhgit/deepseek-harness-plugin-manager) (MIT). 中文（主文档）：[README.md](README.md).
