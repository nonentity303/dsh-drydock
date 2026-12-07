# 如何恢复这个备份

> 这份备份是 drydock 在卸载插件前自动生成的（schema `drydock-backup/1`）。
> 它**自带救援控制台**：DSH 起不来、插件目录被毁、甚至 drydock 已被卸载，也能靠它恢复。
> 包里**没有** `node_modules`，也没有凭据文件与会话数据——恢复后依赖需要重建。

## 包里有什么

| 路径 | 作用 |
|---|---|
| `manifest.json` | 清单：每个文件的 sha256、字节数、创建时间、引擎版本 |
| `files/` | 白名单文件的原样副本（`package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`plugin-manager.json`，存在才拷） |
| `rescue/rescue.mjs` | 零依赖救援脚本（只用 Node 内置模块，Node ≥ 20） |
| `rescue/如何恢复.md` | 本文件 |
| `README.txt` | 一页纸速查 |

## 第一步：先看，不写

需要 Node **20 或更高**（`node --version` 确认）。在备份包目录里执行：

```powershell
# 1) 看清单：什么时候备份的、备了哪些文件
node rescue/rescue.mjs --list

# 2) 核对备份是否完好（逐个 sha256）
node rescue/rescue.mjs --check

# 3) 预览恢复：会恢复什么、跳过什么、有什么冲突（这一步不写任何文件）
node rescue/rescue.mjs --restore --target "<profile 目录>" --dry-run
```

`<profile 目录>` 例如 `C:\Users\<你>\.dsh\profiles\web`（以你机器上的实际路径为准）。
`--dry-run` 输出三类：`将恢复` / `跳过`（目标已一致）/ `冲突`（备份损坏或路径不安全）。
**有冲突时不要直接 apply**，先处理冲突。

## 第二步：确认后再写

```powershell
node rescue/rescue.mjs --restore --target "<profile 目录>" --apply
```

- 脚本会先把目标处**已存在**的文件复制成 `*.pre-restore-<时间戳>`（同目录），再按 manifest 写回；
- 每个文件写回后都会重新算 sha256 校验；
- 如果目标已经与备份完全一致，输出 `noop` 且不写任何文件（可以放心重复执行）；
- 想反悔：把对应的 `*.pre-restore-<时间戳>` 改名回去即可。

## 没有 Node 时：手动复制

1. 打开备份包的 `files/` 目录；
2. 把里面的每个文件复制到目标 profile 目录的同名位置（保持相对路径不变）；
3. 覆盖前先把目标处原文件改名成 `*.bak` 自己留底；
4. `files/` 里没有的文件就**不要动**（脚本也只写白名单内的文件）。

目标 profile 目录在哪：web 形态通常是 `<DSH_HOME>\profiles\<profile 名>`；
找不到时看 drydock 的 3081 兜底页，或本包 `README.txt` 里记录的原路径。

## 恢复之后：重建依赖

备份不含 `node_modules`，恢复后必须重建依赖，否则插件仍加载不了：

```powershell
dsh plugin --profile <profile 名> install
# 或者在该 profile 目录里：
pnpm install
```

依赖装完再启动 DSH。若还是起不来，打开 3081 兜底页（`http://127.0.0.1:3081`）
看启动日志与修复计划，或按 `README.txt` 里的路径把失败日志交给 drydock 的 doctor。

## 边界（说清楚，不夸大）

- 本备份**只覆盖配置层**：profile 清单、cordis 补丁、锁文件、管理器侧车；
  不备份会话、记忆、下载目录、插件源码与依赖。
- 凭据文件与会话目录**从不入包**；本目录里的任何文件都不含密钥。
- 本脚本不删除、不移动 `node_modules`，也不会改 profile 目录以外的任何位置。
