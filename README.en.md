<p align="center"><img src="docs/images/logo.svg" width="88" height="88" alt="DSH engine drydock"></p>

# DSH engine drydock (dsh-drydock)

> **The engine's spare drydock: dock when it stalls, repair when it breaks, roll back when a change goes wrong.**
>
> When DSH won't start, an independent way in is still there: pre-boot self-check, broken-plugin quarantine, engine rescue (3081 / 3082) — plus a tidy plugin manager. The official page and markets handle **getting plugins in**; the drydock handles **what happens afterwards** — undo a bad install, rescue a dead engine.

![dsh](https://img.shields.io/badge/dsh-0.1.7%20~%200.2.x%20%2B%200.3.0--rc.x-blue) ![license](https://img.shields.io/badge/license-MIT-green)
![latest](https://img.shields.io/npm/v/dsh-drydock?label=latest&color=orange) ![desktop](https://img.shields.io/npm/v/dsh-drydock/desktop?label=desktop&color=blue) ![next](https://img.shields.io/npm/v/dsh-drydock/next?label=next&color=lightgrey) ![npm](https://img.shields.io/npm/dt/dsh-drydock) [![dsh-plugin](https://img.shields.io/badge/dsh-plugin-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

> Community plugin — not an official DSH package. npm: `dsh-drydock` (formerly `dsh-plugin-manager-pro`, deprecated on npm but not deleted) · GitHub: [nonentity303/dsh-drydock](https://github.com/nonentity303/dsh-drydock) · Cross-platform (Windows tested; macOS / Linux have experimental Node-layer CI only — global root paths and autostart are untested).
>
> **Current version: 1.3.2-rc.2** (working tree / **local candidate, not yet published**; when published it goes only to npm `next` as a prerelease, semver below the stable `1.3.2`; `latest` is the published **1.3.1**, and `next` currently resolves to the published **1.3.2-rc.1**). Per the [1.3.x plan](docs/1.3.x版本目标与大方针.md), **1.3.1 = policy and capability routing** (INI / probe / adapter / server-side capability assertions; published as `latest`), while **1.3.2 = desktop feature trunk (P7 core)**. 1.3.2-rc.1 hands **entry enable/disable, quarantine, plugin updates, user-plugin uninstall and official bundle toggles / version exemptions** to the official `pluginManager`, and adds drydock's **own "Plugin manager" entry** in the desktop sidebar (it does not take over the official page). **1.3.2-rc.2 completes the three remaining P7 core items**: package-install delegation (inspect / install / cancel; pending build scripts require explicit approval before retry), desktop self-update delegation (`selfUpdate` open; desktop follows core `latest`; "now" calls the official `updateBundle('dsh-drydock', version)`, registry-source bundles only; local tgz installs must be reinstalled from the official plugins page; failures are restored by the official manager), and safe desktop rescue (`repair` open: broken bundles / failed entries are only disabled through the official service; restart only gives manual guidance; no file writes, no pnpm spawn, no killing/launching Electron). Isolated DSH 0.3.0-rc.5 desktop runs measured the rc.1 delegation backend and rc.2 package install (inspectInstall → official install of dsh-whale-widget@0.4.3 → uninstallPackages → byte-identical restore), fixProfile, marketSearch/scenarioSave denials and locked denial; still untested: real Electron clicking, the positive real-network path of desktop self-update updateBundle (fixtures only), 0.2.2-rc.5, and the real pendingBuilds approve-retry / mid-install cancel success paths (cancel chain covered by fixtures only). **Not open yet**: market, scenarios (1.3.3), update-source editing, download directories, the desktop auto-quarantine toggle; desktop `local` / `engine` remain refused. Trust the badges: they show the live `latest` / `desktop` / `next` versions; npm snapshots and third-party catalogs (ADP) may lag. A brand-new release is blocked by pnpm's **24 h cool-down** (`minimumReleaseAge`) — pin the version explicitly (or pass `--config.minimumReleaseAge=0`). The desktop channel preview remains `1.2.3-desktop.1` (no 0.3). Channels: `-desktop.N` = desktop, `-rc.N` = web preview, no suffix = stable.
>
> ⚠️ **DSH 0.3.0-rc.1 ~ 0.3.0-rc.5 is supported by drydock 1.3.0 (`latest`, introduced in `1.3.0-rc.3`)** — install 1.3.0 before upgrading the engine (web form tested on 0.3.0-rc.2 and 0.3.0-rc.5, rc.1 not tested separately; checklist in [docs/FAQ.md](docs/FAQ.md)). 1.2.x (incl. 1.2.6) does not include 0.3 (its `engines.dsh` upper bound is still `<0.3.0-0`), and DSH 0.3 skips the whole bundle; the 0.3 desktop form is supported via official `pluginManager` delegation since **1.3.2-rc.1** (delegation backend and rc.2 package install / `fixProfile` / policy denials / locked measured in isolation on 0.3.0-rc.5; desktop self-update updateBundle positive real-network path covered by fixtures only; real Electron clicking, 0.2.2-rc.5, pendingBuilds approve-retry and mid-install cancel real success paths untested). See [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Install (30 seconds)

```sh
# Web (stable = npm dist-tag latest = 1.3.1) — pin the version to bypass the 24 h cool-down
dsh plugin --profile web add dsh-drydock@1.3.1
# Preview channel (next): currently the published 1.3.2-rc.1; 1.3.2-rc.2 is a local candidate (not yet published), see docs/releases/1.3.2-rc.2.md
dsh plugin --profile web add dsh-drydock@next

# Desktop (official DSH Desktop, separate desktop profile; desktop channel = npm dist-tag desktop, currently 1.2.3-desktop.1)
#   Launch the desktop app once (initializes the desktop profile) → fully quit from the tray → use the desktop-bundled CLI → reopen
#   Windows example (adjust to your install); the global dsh rejects --profile desktop
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add dsh-drydock@desktop

# Offline tgz (download the asset for your channel from GitHub Releases, or npm pack)
dsh plugin --profile web add ./dsh-drydock-1.3.0.tgz
#   Desktop offline package: use the bundled CLI and the desktop-channel asset
"%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd" plugin --profile desktop add ./dsh-drydock-1.2.3-desktop.1.tgz

# Roll back web to the previous stable 1.2.6 (1.x rollback uses the same name); for desktop prefer uninstall (do not roll back to 1.1.7-desktop.1)
dsh plugin --profile web add dsh-drydock@1.2.6

# Restart web to apply (client bundles load at engine startup)
dsh web
```

Offline downloads: [Releases](https://github.com/nonentity303/dsh-drydock/releases) — web stable: `dsh-drydock-1.3.1.tgz` from `v1.3.1`; current `next` prerelease: `dsh-drydock-1.3.2-rc.1.tgz` from the Pre-release `v1.3.2-rc.1` (not Latest); 1.3.2-rc.2 is a local candidate with no Release asset yet; older rc assets (`v1.3.1-rc.1` / `v1.3.1-rc.2` / `v1.3.0-rc.3`) remain downloadable; desktop channel: `dsh-drydock-1.2.3-desktop.1.tgz` from the Pre-release `v1.2.3-desktop.1` (no 0.3).

Web install gives two entries: **3080 sidebar "Plugin manager"** (takes over the built-in plugins page) and the **3081 fallback page** `http://127.0.0.1:3081/plugins`. Set your browser home page to `http://127.0.0.1:3081/` = open → self-check → repair → start.
On the desktop app: **the official "Plugins" page stays** (drydock appears as a plugin row); the rescue button 🛟 and the diagnostics/rescue backend remain. Clicking 🛟 opens the official right-hand "Quick check & repair" card (falls back to the 3081 external console if the dock is unavailable); on the desktop profile the 3081/3082 control plane is read-only (no engine start/stop/restart; write operations return 409 while the app is running; running is detected by process probe plus the profile write lock, and probe failures stay read-only conservatively), and offline repair / plugin edits work after the app fully exits. **Since 1.3.2-rc.1** the desktop sidebar also has drydock's own "Plugin manager" entry (it does not take the official `plugins` id/key; the official page stays): in `delegated` mode it shows the delegated panel — enable/disable installed entries, update and uninstall user plugins, toggle official bundles / version exemptions through the official plugin manager; the first frame shows a loading placeholder before the snapshot settles. **Since 1.3.2-rc.2** it also supports plugin install (inspect / install / cancel via the official `installBundle`; pending build scripts need explicit approval), drydock self-update (official `updateBundle`; follows core `latest`; registry sources only) and safe rescue (disable broken bundles / failed entries only through the official service; restart is manual guidance only). Market, scenarios, update-source editing, download directories and the auto-quarantine toggle remain closed. Desktop entries and commands: [docs/能力总览.md](docs/能力总览.md) §七.

- **No profile install?** `npx dsh-drydock` (3081 launcher) · `npx dsh-drydock-boot --repair-only` · `npx dsh-drydock-rescue` (3082 backup rescue).
- **Self-update?** The manager rehearses a target in isolation and only installs after it passes; the CLI is `npx dsh-drydock-update --check | --fetch | --now | --later` (https + SRI only, rollback on failure). In desktop delegated mode `selfUpdate` is open: rehearsal still runs in isolation, while "now" calls the official `updateBundle('dsh-drydock', version)` (registry sources only; local tgz installs must be reinstalled from the official plugins page; failures are restored by the official manager). → [docs/自更新.md](docs/自更新.md)

## Feature overview

| Capability | One-liner | Details |
| --- | --- | --- |
| **Standalone rescue toolchain** | 3081 launcher / fallback / rescue page + 3082 backup daemon in separate processes and ports, independent of Cordis; `verify/fix/start/stop/status` with exit codes | [RESCUE](docs/RESCUE.md) |
| **Pre-update rehearsal** | Batch updates rehearse first (each alone / this batch combined / whole plugin set); self-update shows "install & restart" only after the rehearsal passes, with rollback; on desktop delegated it goes through the official updateBundle. **The rehearsal is not a sandbox: candidate code runs with the current user's privileges** | [自更新](docs/自更新.md) |
| **Transactional uninstall / rollback / undo** | Impact preview + verdict → backup → remove → verify, automatic rollback; last 20 operations undoable; scenarios | [USAGE](docs/USAGE.md) |
| **Update-source trust model + provenance** | Defaults: npm `registry.npmjs.org` / GitHub / npmmirror, registry is authoritative, custom sources are fallback only; `http://` sources are labelled "**plaintext · fallback only**", need explicit `authoritative: true` + `allowInsecure: true`; only `@deepseek-ai/*` uses the `next` track; downloads-folder installs must match a **provenance** record | [SECURITY](docs/SECURITY.md) |
| **3081 fallback page + watchdog** | With the engine down you can still toggle / update / uninstall / restart; two consecutive failed health probes start the engine (unless you stopped it) | [USAGE](docs/USAGE.md) |
| **Operations core** | `doctor` answers "which host, was it reviewed, which patches must be replayed"; reviewed-host gate; `verify` emits 30-day evidence | [兼容门禁](docs/兼容门禁-reviewed-hosts.md) · [补丁清点](docs/补丁清点与升级.md) |
| **Desktop (1.3.2-rc.2 local candidate)** | The official desktop **keeps its own "Plugins" page** (no takeover of the `plugins` id/key; web still hands it to drydock); since 1.3.2-rc.1 a drydock-owned sidebar "Plugin manager" entry opens the delegated panel with a loading placeholder on first frame; since 1.3.2-rc.2 the panel can **inspect / install / cancel plugin installs** (official `inspectInstall` / `installBundle` / `cancelInstall`; pending build scripts need explicit approval), **self-update** (official `updateBundle`, follows core `latest`, registry sources only) and **safe rescue** (disable broken bundles / failed entries only through the official service; restart is manual guidance only); enable/disable, update, uninstall and official bundle toggles / version exemptions also go through the official `pluginManager`; the rescue button opens the official right-hand "Quick check & repair" card and the desktop control plane is read-only (no engine start/stop); no autostart, no pnpm, no direct profile manifest rewrites | [能力总览](docs/能力总览.md) |
| **1.2 rescue continuity** | Autostart self-heal (E2) + rescue layer externalized (E1: 3081 still starts after `~/.dsh` is gone) + last-good snapshot rollback (A1) + `/preview` rehearsal (A2) | [RESCUE](docs/RESCUE.md) |
| **Crash attribution / data restore / install probe** | Crash-log signature attribution; read-only backup detection + a "data restore (external backup)" entry on the rescue page; isolated install probe (`probe`, off by default — **not a sandbox**: candidate code runs with the current user's privileges, no malware verdict; narrowing environment variables does not isolate the filesystem or process permissions) | [崩溃归因](docs/崩溃归因.md) · [SECURITY](docs/SECURITY.md) |

## Upgrade check (pre-0.9.1 builds)

> ⛔ **`dsh-plugin-manager-pro` before 0.9.1 (incl. `0.9.1-rc2`) is retired**: known supply-chain risk, and it crashes on Node < 22.14. npm shows a **strengthened deprecation notice** (not deleted, but do not use).

```sh
dsh plugin --profile web remove dsh-plugin-manager-pro   # drop the old package
dsh plugin --profile web add dsh-drydock@1.3.0           # the only recommended entry
dsh web                                                   # restart to apply
```

Rollback inside 1.x uses the same name; engine `>=0.1.7-rc.2 <0.3.0-0` or `>=0.3.0-rc.1 <0.4.0-0` uses latest 1.3.1 (0.3 support since 1.3.0; 0.3.0-rc.2 and 0.3.0-rc.5 web tested, rc.1 not tested separately; 0.3 desktop delegation backend and rc.2 package install / fixProfile / policy denials / locked tested in isolation on 0.3.0-rc.5; desktop self-update updateBundle positive real-network path covered by fixtures only; real Electron clicking, 0.2.2-rc.5, pendingBuilds approve-retry and mid-install cancel real success paths untested); `next` is currently the published 1.3.2-rc.1 (1.3.2-rc.2 is a local candidate, not published). See [docs/INSTALL.md](docs/INSTALL.md) · [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Entries

| Entry | Address | Purpose |
| --- | --- | --- |
| Manager (3080) | `http://127.0.0.1:3080` → sidebar "Plugin manager" | Everyday entry: list / install / configure / uninstall / rescue |
| Fallback page (3081) | `http://127.0.0.1:3081/plugins` | Works with the engine down: toggle / update / uninstall / restart |
| Boot page (3081) | `http://127.0.0.1:3081/` | Open → self-check → repair → start (best as home page) |
| Rescue page (3081) | `http://127.0.0.1:3081/rescue` | verify / fix / start / stop / status |
| Rescue button 🛟 | bottom-right of 3080 | Draggable, remembered position; entry when settings are broken; on desktop it opens the official right-hand "Quick check & repair" card (falls back to 3081) |

> The engine also serves `/rescue` at 3080, but it goes through host admission: entering from inside the app works; typing it in the address bar is rejected. Use 3081 when the engine is down. The desktop app does not register these in-engine entries: its rescue button only opens the official right-hand card, and `/rescue` is no longer the desktop primary entry (still reachable for emergencies); see [docs/能力总览.md](docs/能力总览.md) §七 for desktop entries and commands.

## When something breaks

| Symptom | Where to go |
| --- | --- |
| 3080 UI / plugin page misbehaves | 🛟 rescue button, or `/rescue` from inside the app |
| Engine down, 3080 unreachable | `http://127.0.0.1:3081/`: self-check → repair → start |
| A plugin disabled / crashes the engine | `http://127.0.0.1:3081/plugins`: toggle, health verdict, uninstall |
| Port status / remove the launcher | `npx dsh-drydock --status` · `npx dsh-drydock --uninstall` |

More: [docs/RESCUE.md](docs/RESCUE.md) · [docs/FAQ.md](docs/FAQ.md); desktop entries and commands: [docs/能力总览.md](docs/能力总览.md) §七.

## Environment and ports

Windows 10/11 (tested) · macOS / Linux (experimental Node-layer CI only, untested); Node ≥ 22.12 (24.x recommended; DSH 0.3 itself requires Node `^24.22.3 || >=26.13.1`); DSH engine `>=0.1.7-rc.2 <0.3.0-0` or `>=0.3.0-rc.1 <0.4.0-0` (1.3.0; 0.3.0-rc.2 and 0.3.0-rc.5 web tested, rc.1 not tested separately; 0.3 desktop delegation backend and rc.2 package install / fixProfile tested in isolation on 0.3.0-rc.5; desktop self-update updateBundle positive real-network path only fixtures, real Electron clicking untested) plus pnpm. Ports (loopback only): **3080** engine · **3081** launcher · **3082** backup rescue · **4081** supervisor lock. Details: [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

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
