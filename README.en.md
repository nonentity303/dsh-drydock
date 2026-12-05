<p align="center"><img src="docs/images/logo.svg" width="88" height="88" alt="DSH engine drydock"></p>

# DSH engine drydock (dsh-drydock)

> **When the engine won't start, it is still there.** A **boot-time reliability toolchain** for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness): pre-boot self-check, broken-plugin quarantine and engine rescue (3081 / 3082) in separate processes and ports, plus a tidy plugin manager.
>
> The official page and plugin markets handle **getting plugins in**; the drydock handles **what happens afterwards** — undo a bad install, rescue a dead engine. *It fixes this boot; we fix why the next one would break.*

![dsh](https://img.shields.io/badge/dsh-0.1.7+-blue) ![license](https://img.shields.io/badge/license-MIT-green)
![latest](https://img.shields.io/npm/v/dsh-drydock?label=latest&color=orange) ![desktop](https://img.shields.io/npm/v/dsh-drydock/desktop?label=desktop&color=blue) ![next](https://img.shields.io/npm/v/dsh-drydock/next?label=next&color=lightgrey) ![npm](https://img.shields.io/npm/dt/dsh-drydock)

> Community plugin — not an official DSH package. npm: `dsh-drydock` (formerly `dsh-plugin-manager-pro`, which is deprecated on npm but not deleted) · GitHub: [nonentity303/dsh-drydock](https://github.com/nonentity303/dsh-drydock) · Cross-platform (Windows / macOS / Linux).
>
> **Current version: 1.1.6** (tracks `master`). **Trust the badges**, not this line: they are the live `latest` / `desktop` / `next` versions. Snapshots (npm page, ADP catalog) may lag — take versions and install commands from the badges, `npm view dsh-drydock dist-tags`, or <https://github.com/nonentity303/dsh-drydock/blob/master/status.json>.
> ⚠️ A brand-new release is blocked by pnpm's **24 h cool-down** (`minimumReleaseAge`) — pin the version explicitly. Channels: `-desktop.N` = desktop, `-rc.N` = web preview, no suffix = stable.

## Five signature features

### ① Standalone rescue toolchain — works when the engine does not
The 3081 launcher (`/` boot page, `/plugins` fallback manager, `/rescue` rescue page) and the 3082 backup rescue daemon run in **separate processes and ports**, independent of the Cordis runtime; `verify / fix / start / stop / status` return explicit exit codes (0 ready / 1 start failed / 2 repair incomplete). → [docs/RESCUE.md](docs/RESCUE.md)

### ② Transactional uninstall / rollback / one-click undo
Impact preview + verdict (safe / caution / risky) → backup → remove → verify every step → **automatic rollback on any failure**; Windows file-lock leftovers are queued in `pendingRemovals`; the last 20 operations are undoable and plugin combinations can be saved as **named scenarios**. → [docs/USAGE.md](docs/USAGE.md)

### ③ Update-source trust model + download provenance
Defaults are npm official `registry.npmjs.org` / GitHub official repo / npmmirror, and **the registry version is authoritative**; custom sources are `authoritative: false` by default and **fallback only**; `http://` sources are labelled "**plaintext · fallback only**" and need explicit `authoritative: true` + `allowInsecure: true`; only `@deepseek-ai/*` uses the `next` track; auto-install from the downloads folder requires a matching **provenance** record (name + version + source + digest, 7 days). → [docs/SECURITY.md](docs/SECURITY.md)

### ④ 3081 fallback page + engine watchdog
With the engine down, `http://127.0.0.1:3081/plugins` still toggles, updates, uninstalls and restarts it; the resident supervisor also watches engine health — **two consecutive failed probes → it starts the engine**, recycles a hung launcher, and stays quiet after you explicitly stop the engine. → [docs/USAGE.md](docs/USAGE.md)

### ⑤ Operations core: host / compatibility / patch inventory / evidence
`dsh-drydock-doctor` answers "which host am I on, was it reviewed, which local patches must be replayed after an upgrade"; install/update passes a **reviewed-host gate** (unverified hosts refused; `DSH_DRYDOCK_FORCE_HOST=1` forces with an audit line); `dsh-drydock-verify` emits machine-readable evidence valid for **30 days** (failures emit fail evidence too). → [docs/兼容门禁-reviewed-hosts.md](docs/兼容门禁-reviewed-hosts.md) · [schema/README.md](schema/README.md)

## Install (30 seconds)

```sh
dsh plugin --profile web add dsh-drydock@1.1.4   # web profile (stable = npm latest); after 24 h you may omit the version
dsh plugin --profile desktop add dsh-drydock@desktop  # DSH Desktop: start it once, fully quit, use its own CLI, reopen
dsh plugin --profile web add ./dsh-drydock-<version>.tgz  # offline tgz (GitHub Release or `npm pack`)
dsh plugin --profile web add dsh-drydock@1.1.3   # roll back to the previous stable release
dsh web                                          # restart to apply (client bundles load at engine startup)
```

Two entries after install: **3080 sidebar "Plugin manager"** (takes over the built-in plugins page) and the **3081 fallback page** `http://127.0.0.1:3081/plugins`. Set the browser home page to `http://127.0.0.1:3081/` = open → self-check → repair → start.

- **No profile install?** `npx dsh-drydock` (3081 launcher) · `npx dsh-drydock-boot --repair-only` · `npx dsh-drydock-rescue` (3082 backup rescue).
- **Self-update**: `npx dsh-drydock-update --check` → `--fetch` (download + SRI verify + stage) → `--now` (stop engine → install → health check → restart, rollback on failure) or `--later`. https + SRI only; desktop never self-applies. → [docs/自更新.md](docs/自更新.md)
- **Not installing / still old UI?** Client bundles load at startup — **restart `dsh web`**; during the cool-down pin the version (or add `dsh-drydock@1.1.4` to `minimumReleaseAgeExclude`). → [docs/INSTALL.md](docs/INSTALL.md)

## Upgrade check (pre-0.9.1 builds)

> ⛔ **`dsh-plugin-manager-pro` before 0.9.1 (incl. `0.9.1-rc2`) is retired**: known supply-chain risk and it crashes on Node < 22.14. npm shows a **strengthened deprecation notice** (not deleted, but do not use).

```sh
dsh plugin --profile web remove dsh-plugin-manager-pro   # drop the old package
dsh plugin --profile web add dsh-drydock@^1.1.4          # the only recommended entry
dsh web                                                   # restart to apply
```

`dsh-drydock` is the only recommended name; rollback inside 1.0.x uses the same name. Engine must be ≥ 0.1.7-rc.2 (`<0.3.0-0`). See [docs/INSTALL.md](docs/INSTALL.md) · [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Desktop (DSH Desktop) support (since 1.1.0)

> The desktop app owns install / start / update / uninstall / crash recovery, so the drydock only does what the official app does **not** cover: **offline read-only diagnostics, self-heal after an official recovery, rebuilding a rescue profile through the official channel** (no page takeover, no autostart, never starts/stops the Host, never writes `node_modules`).

```sh
npx dsh-drydock-doctor                                        # ① offline read-only diagnostics (--json for issues)
npx dsh-drydock-boot --heal-recovery [--apply --confirm web]  # ② self-heal after official recovery (dry-run default)
npx dsh-drydock-boot --rescue-profile                         # ③ rebuild rescue profile via official channel
npx dsh-drydock-modules --audit                               # ④ files that never execute on this host
```

**First-launch host probe + automatic stripping**: the first start probes web / desktop / unknown and persists it; modules that do not belong are **never even `import`ed** (desktop strips `lib/rescue-profile.mjs`, 1,331 lines). → [docs/环境自适应与剥离.md](docs/环境自适应与剥离.md) · ⚠️ covered by fixtures and injected unit tests, but **the real-machine path is not validated yet** — run `dsh-drydock-doctor` first.

## 1.1.4 release notes (security fix + performance)

- **Dependency**: `zod` `^4.4.3` → **`^4.6.6`** (GHSA-mrhx-c7xc-m3w5 / CVE-2023-54404: `$ZodArray` accumulated one issue per failing element, so an oversized array could exhaust memory).
- **Second gate**: client-facing array parameters now have business bounds (batch ops `.max(500)`, `setSources` `.max(50)`, evidence `checks` `.max(100)`, `matrix.entries` `.max(10000)`); schemas regenerated with `maxItems`.
- **Performance**: self-update status read in-process (134–174 ms → 0.1–0.2 ms per plugin-page open); startup snapshot preheat (removes drydock's ~271 ms list/README cold path — page/engine cold start itself remains); progressive section rendering (80 rows first page + show-more/auto-reveal; full 344 rows dropped from ~7,355 to ~1,700 DOM nodes); exactly one `list()` RPC per mount. **Known remaining slow spot (engine-side, not fixed here)**: every switch to the "official bundles" tab still costs ~0.7 s because the engine's `listBundles()` rebuilds a 100+ package inventory per call; see [docs/FAQ.md](docs/FAQ.md) §6 (client cache planned for 1.1.5). See `dev-docs/drydock-1.1.4-性能优化方案.md`.
- Also includes **1.1.3** (self-update hardening) and the 1.1.1 **operations core**; **1.1.1 / 1.1.2 are withdrawn** — use 1.1.4 or 1.1.0. Details: [docs/releases/1.1.4.md](docs/releases/1.1.4.md) · history: [CHANGELOG.md](CHANGELOG.md)

## Entries

| Entry | Address | Purpose |
| --- | --- | --- |
| Manager (3080) | `http://127.0.0.1:3080` → sidebar "Plugin manager" | Everyday entry: list / install / configure / uninstall / rescue |
| Fallback page (3081) | `http://127.0.0.1:3081/plugins` | Works with the engine down: toggle / update / uninstall / restart |
| Boot page (3081) | `http://127.0.0.1:3081/` | Open → self-check → repair → start (best as home page) |
| Rescue page (3081) | `http://127.0.0.1:3081/rescue` | verify / fix / start / stop / status |
| Rescue button 🛟 | bottom-right of 3080 | Draggable, remembered position; entry when settings are broken |

> The engine also serves `/rescue` at 3080, but it goes through host admission: entering **from inside the app** works; typing it in the address bar is an origin-less top-level navigation and gets rejected.

## Everyday use

1. **Toggle**: 3080 sidebar → row switches (core locked); writes `cordis.patch.yml`, **applies after restart**. **Update**: Maintenance → "Check updates" → "Update" (trust model decides the source).
2. **Uninstall / rescue**: row uninstall → preview + verdict → backup → execute → verify, automatic rollback (Operations tab undoes the last operations); rescue commands and exit codes in [docs/RESCUE.md](docs/RESCUE.md).

## What it manages / does not

| Scenario | Who handles it |
| --- | --- |
| Finding plugins, browsing markets, one-click installs | The official page / markets — the drydock **does not build a catalog** |
| A broken install / too many plugins / engine down | **The drydock**: transactional uninstall + undo (last 20), scenarios, independent 3081 / 3082 rescue |
| Backup / WebDAV / themes / static scanning | Not done here |

## When something breaks

| Symptom | Where to go |
| --- | --- |
| Engine runs but 3080 UI misbehaves | 🛟 rescue button at 3080 bottom-right, or `/rescue` from inside the app |
| Engine down, 3080 unreachable | `http://127.0.0.1:3081/`: self-check → repair → start |
| A plugin disabled the UI | `http://127.0.0.1:3081/plugins` toggles it without the engine |
| A plugin crashes the engine | 3081 `/plugins` → health verdict → disable or uninstall |
| Uninstall blocked by a running engine / remove launcher | Refuses to force-delete (disable → restart → retry) · `npx dsh-drydock --uninstall` |
| Upgrade left local patches behind | `npx dsh-drydock-upgrade --profile web` prints the list (**never writes**) |

## Environment and ports

- **Platform / Node**: Windows 10/11 · macOS · Linux (autostart is Windows-only); Node `>=22.12.0` (use 24.x). **Engine**: DSH `dsh` ≥ `0.1.7-rc.2` (`<0.3.0-0`) plus `pnpm`.
- **Ports** (loopback only): **3080** engine · **3081** launcher (boot / fallback / rescue) · **3082** backup rescue · **4081** supervisor lock (3081 + 1000).

Details: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Docs

Detailed docs are Chinese-first; this page is the English entry. Index: [docs/README.md](docs/README.md).

| Doc | Content |
| --- | --- |
| [docs/INSTALL.md](docs/INSTALL.md) · [docs/USAGE.md](docs/USAGE.md) | Install / update / uninstall / rollback / offline tgz / cool-down / ports · carriers, tabs, transactional uninstall, scenarios, market |
| [docs/SECURITY.md](docs/SECURITY.md) · [docs/RESCUE.md](docs/RESCUE.md) | Trust model, provenance, guards, admission · rescue toolchain, 3081 API, 3082 |
| [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md) · [docs/FAQ.md](docs/FAQ.md) · [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) · [docs/LAUNCHER.md](docs/LAUNCHER.md) | Requirements and matrix · FAQ · architecture and sidecars · CLI commands and exit codes |
| [docs/宿主描述与桌面消歧.md](docs/宿主描述与桌面消歧.md) · [docs/兼容门禁-reviewed-hosts.md](docs/兼容门禁-reviewed-hosts.md) | Host descriptor (official vs community client) · reviewed-host gate (30-day expiry) |
| [docs/补丁清点与升级.md](docs/补丁清点与升级.md) · [schema/README.md](schema/README.md) | Patch inventory and replay checklist · evidence / matrix / badge schemas |
| [CHANGELOG.md](CHANGELOG.md) · [docs/releases/](docs/releases/) · [docs/archive/README-v0.9.1-full.md](docs/archive/README-v0.9.1-full.md) | Version history · per-release notes ([1.1.4](docs/releases/1.1.4.md)) · v0.9.1 archive (not current) |

## License

MIT. Patch persistence is inspired by [hrhgit/deepseek-harness-plugin-manager](https://github.com/hrhgit/deepseek-harness-plugin-manager) (MIT). 中文（主文档）：[README.md](README.md).
