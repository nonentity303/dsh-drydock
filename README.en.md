<p align="center"><img src="docs/images/logo.svg" width="88" height="88" alt="DSH engine drydock"></p>

# DSH engine drydock (dsh-drydock)

> **The engine's spare drydock: dock when it stalls, repair when it breaks, roll back when a change goes wrong.**
>
> The official plugin page gets plugins **in**. drydock looks after **what happens afterwards**: undo a bad change, recover from a failed update, or rescue an engine that will not start.

![dsh](https://img.shields.io/badge/dsh-0.1.7%20~%200.2.x%20%2B%200.3.0--rc.x-blue) ![license](https://img.shields.io/badge/license-MIT-green) ![latest](https://img.shields.io/npm/v/dsh-drydock?label=latest&color=orange) ![desktop](https://img.shields.io/npm/v/dsh-drydock/desktop?label=desktop&color=blue) ![next](https://img.shields.io/npm/v/dsh-drydock/next?label=next&color=lightgrey) [![dsh-plugin](https://img.shields.io/badge/dsh-plugin-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

**Current version: 1.3.2** (stable, published to `latest` on 2027-01-02, with DSH 0.3 desktop delegation, Web all-plugin cards / uninstall rehearsal and three P1 regression fixes; the preview channel remains `1.3.2-rc.3` and the legacy `desktop` channel is `1.2.3-desktop.1`; **the live badges are authoritative for channels**). Community plugin, not an official DSH package; npm: `dsh-drydock`.

![DSH Web All-plugins page: an expanded drydock card showing its summary, entries, update source and uninstall action](https://raw.githubusercontent.com/nonentity303/dsh-drydock/master/assets/readme/all-plugins-en.png)
<sub>**Figure** · Captured on an isolated engine (DSH Web + drydock 1.3.2, liquid-glass theme, no wallpaper): the All-plugins page groups user plugins into one card per bundle; expanding the drydock card shows its summary, entries, per-bundle update source and Uninstall. Source: `assets/readme/all-plugins-en.png`.</sub>
## Capability overview

Start with the big picture, then dive into a task. Full capability details live in [docs/能力总览.md](docs/能力总览.md) (Chinese).

| Capability | What you get | Details |
| --- | --- | --- |
| **Standalone rescue toolchain** | The 3081 launcher / fallback page and 3082 backup daemon run independently of the engine, so you can diagnose, repair and start/stop even when it will not boot. | [RESCUE](docs/RESCUE.md) |
| **Pre-update rehearsal** | Install and boot the target in an isolated environment first; update only if it passes and roll back on failure. **Not a sandbox: candidate code runs with your user privileges.** | [Self-update](docs/自更新.md) |
| **Transactional uninstall / rollback / undo** | Preview impact, then rehearse the uninstall in an isolated environment; back up and roll back automatically on failure. Undo from operation history, and save enablement sets as scenarios. | [USAGE](docs/USAGE.md) |
| **Update-source trust model + provenance** | Registry is authoritative; custom sources are fallback only. Plaintext sources are clearly marked. Download-folder installs must match the content digest and provenance. | [SECURITY](docs/SECURITY.md) |
| **3081 fallback page + watchdog** | Toggle, update and uninstall with the engine down. Two failed health checks start it automatically; a manual stop is respected. | [USAGE](docs/USAGE.md) |
| **Operations core** | `doctor` reports the host, compatibility gate and patches to replay; `verify` emits 30-day evidence. | [Compatibility gate](docs/兼容门禁-reviewed-hosts.md) · [Patch inventory](docs/补丁清点与升级.md) |
| **Desktop** | Keeps the official Plugins page and adds drydock's own sidebar entry: manage plugins, official optional packages, undo and scenarios in delegated mode; 3081/3082 stays read-only while the app runs. | [Desktop guide](docs/桌面版.md) · [Version adaptation](docs/版本适配.md) |
| **Crash attribution / data restore / install probe** | Crash-log signature attribution; read-only backup detection; isolated install probe (`probe`, off by default — **not a sandbox**: candidate code runs with the current user's privileges, no malware verdict; narrowing environment variables does not isolate the filesystem or process permissions). | [Crash attribution](docs/崩溃归因.md) · [SECURITY](docs/SECURITY.md) |

## Install

### Web

```sh
# Current stable; pinning the version avoids the 24-hour cool-down for a new release
dsh plugin --profile web add dsh-drydock@1.3.2
dsh web
```
For the preview channel use `@next` (currently `1.3.2-rc.3`, published; you can also pin `@1.3.2-rc.3`). 1.3.2 is the current stable release; immediately after release, pin the version to avoid pnpm's 24-hour minimum-release-age cool-down.

### DSH Desktop

Start DSH Desktop once so it initializes the desktop profile, then **fully quit from the tray**; use the CLI bundled with the desktop installation (the global `dsh` rejects `--profile desktop`), and reopen DSH Desktop after installation.

```powershell
# DSH 0.3 Desktop uses stable 1.3.2, which includes official delegation; adjust the first line to your install directory
$dshCli = "C:\dsh\resources\runtime\cli\bin\dsh.cmd"
& $dshCli plugin --profile desktop add dsh-drydock@1.3.2
```

**Pick the right package**: official desktop delegation starts in 1.3.2-rc.1 and stable 1.3.2 inherits it. The legacy `desktop` channel (1.2.3-desktop.1) does not include DSH 0.3. Download the matching `.tgz` from [GitHub Releases](https://github.com/nonentity303/dsh-drydock/releases). See [Version adaptation](docs/版本适配.md) for the full table.

## Documentation map

| Goal / question | Start here | What it covers |
| --- | --- | --- |
| What can it do and what is out of scope? | [Capability overview](docs/能力总览.md) | Capabilities, everyday use, boundaries and where to start when something breaks |
| Install, upgrade, roll back or use offline packages | [INSTALL](docs/INSTALL.md) | Web / desktop install, cool-down, autostart, uninstall and rollback |
| Upgrade from the old package (before 0.9.1) | [Old-package upgrade check](docs/INSTALL.md#legacy-upgrade) | Why it is retired, remove the old name, switch names; existing 1.x users need no rename |
| Which drydock fits my DSH version, and what is version-specific? | [Version adaptation](docs/版本适配.md) | DSH 0.3, desktop delegation, support starting points and feature index |
| Use the desktop page, official optional packages, undo or scenarios | [Desktop guide](docs/桌面版.md) | Three tabs, step-by-step tasks, undo limits and failure handling |
| Use the web manager, uninstall, history, scenarios | [USAGE](docs/USAGE.md) | Zones and switches, transactional uninstall, market and fallback page |
| Requirements, platforms, Node and ports | [COMPATIBILITY](docs/COMPATIBILITY.md) | Environment, engine compatibility matrix and verified scope |
| Engine will not start, page is broken, remove launcher | [RESCUE](docs/RESCUE.md) · [LAUNCHER](docs/LAUNCHER.md) | 3081 / 3082 rescue flows, exit codes and commands |
| A specific error or misbehaving page | [FAQ](docs/FAQ.md) | Symptoms, causes and actions |
| Permissions, source trust, write guards | [SECURITY](docs/SECURITY.md) | Data scope, provenance, admission and threat model |
| Self-update, isolated rehearsal and rollback | [Self-update](docs/自更新.md) | Gates, receipts and active-session checks |
| Architecture, policy, release process, all docs | [Full documentation index](docs/README.md) | Topic-based docs map and developer entry points |

For version changes see [CHANGELOG](CHANGELOG.md) and the [per-release notes](docs/releases/).

## Permissions and security boundary

- **Local only**: the server binds `127.0.0.1` only; no account, cloud service or telemetry.
- **Only the local profile is touched; no credentials or message bodies**: reads and writes stay in `package.json`, `cordis.patch.yml`, `plugin-manager.json`, `node_modules/`, `vendor/downloads/` under the current profile and `$DSH_HOME/downloads/`, with `.rescue-bak-*` backups before writes. drydock does not read, package or upload `.credentials.yaml` (API keys), `settings.yaml` or message content. The sole exception is the **read-only active-turn probe** before self-update: it reads only turn start/end, `seq` and `time` metadata; it does not retain bodies, write them or send them anywhere (see [SECURITY](docs/SECURITY.md)).
- **Sources and digests**: defaults include npm `registry.npmjs.org`, GitHub and `npmmirror`; registry is authoritative for versions. Custom sources default to `authoritative: false` and serve only as fallbacks. Plain `http://` sources are marked **plaintext · fallback only** and become authoritative only with explicit `authoritative: true` + `allowInsecure: true`. Only `@deepseek-ai/*` uses the `next` track. Download-folder installs require `provenance`; a missing content digest is rejected by default.

## Platform and requirements

- **Systems**: Windows 10/11 tested; macOS / Linux have experimental Node-layer CI only; global root paths and autostart are untested.
- **Runtime**: Node ≥ 22.12 (24.x recommended; DSH 0.3 itself requires `^24.22.3 || >=26.13.1`) + pnpm. For supported DSH ranges see [COMPATIBILITY](docs/COMPATIBILITY.md). **Ports** (loopback only): `3080` engine, `3081` launcher, `3082` backup rescue, `4081` supervisor lock.

## License

MIT. Patch persistence is inspired by [hrhgit/deepseek-harness-plugin-manager](https://github.com/hrhgit/deepseek-harness-plugin-manager) (MIT). 中文（主文档）：[README.md](README.md).
