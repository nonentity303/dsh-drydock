# DSH engine drydock (dsh-drydock)

**The engine's spare drydock: dock when it stalls, repair when it breaks, roll back when a change goes wrong.** The official plugin page gets plugins *in*; drydock looks after *what happens afterwards* — undo a bad change, recover from a failed update, or rescue an engine that will not start.

![DSH Web All-plugins page: an expanded drydock card with its summary, entries, update source and uninstall action](all-plugins-en.png)

**Figure 1** · Captured from drydock 1.3.2 taking over the All-plugins page: user plugins are grouped into one card per bundle, and expanding a card shows its summary, entries, per-bundle update source and uninstall action. Appearance follows the host and theme; this shot is the liquid-glass theme with no wallpaper in an isolated engine.

## What it does

- **Standalone rescue toolchain**: the 3081 launcher / fallback page and the 3082 backup daemon run independently of the engine, so you can diagnose, repair and start/stop even when it will not boot.
- **Pre-update rehearsal**: install and boot the target in an isolated environment first; update only if it passes, and roll back on failure. **Not a sandbox: candidate code runs with your user privileges.**
- **Transactional uninstall / rollback / undo**: preview the impact first, then rehearse the uninstall in an isolated environment; back up and roll back automatically on failure. Undo from operation history, and save enablement sets as scenarios.
- **Update-source trust model + provenance**: the registry is authoritative and custom sources are fallback only; plaintext `http://` sources are marked; download-folder installs must match the content digest and provenance.
- **Desktop**: keeps the official Plugins page and adds drydock's own sidebar entry; in delegated mode it manages plugins, official optional packages, undo and scenarios.

## Install

```sh
dsh plugin --profile web add dsh-drydock
dsh web
```

For desktop, release channels and offline packages see the [installation guide](https://github.com/nonentity303/dsh-drydock/blob/master/docs/INSTALL.md).

## Security boundary and docs

drydock works **locally only**: the server binds `127.0.0.1` only; no account, cloud service or telemetry. It reads and writes only the current profile's configuration, dependencies and `$DSH_HOME/downloads/`, and never reads, packages or uploads credentials files, API keys or message bodies (the pre-update active-turn probe is a read-only metadata exception). The rehearsal `probe` is **not a sandbox** and does not isolate the filesystem or process permissions.

Full details: [Capability overview](https://github.com/nonentity303/dsh-drydock/blob/master/docs/能力总览.md) · [Usage guide](https://github.com/nonentity303/dsh-drydock/blob/master/docs/USAGE.md) · [Security boundary](https://github.com/nonentity303/dsh-drydock/blob/master/docs/SECURITY.md) · [Rescue flows](https://github.com/nonentity303/dsh-drydock/blob/master/docs/RESCUE.md) · [Chinese README](https://github.com/nonentity303/dsh-drydock/blob/master/README.md) · [English README](https://github.com/nonentity303/dsh-drydock/blob/master/README.en.md)

Community plugin, not an official DSH package; MIT licensed.
