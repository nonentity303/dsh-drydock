import {closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync,
  readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync} from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {randomUUID, createHash} from 'node:crypto'
import {editIni, isName, resolvePolicy} from './dd13-policy.mjs'

export function paths(home, name) {
  if (!home || !isName(name)) throw new Error('INVALID_LOCATION')
  const root = resolve(home), dir = join(root,'profiles',name)
  const ini = base => join(base,'.drydock','drydock.ini')
  return {home:root,dir,global:ini(root),profile:ini(dir),stamp:join(dir,'.drydock','probe-v1.json')}
}
export function forDirectory(path) {
  const dir = resolve(path)
  if (basename(dirname(dir)) !== 'profiles' || !isName(basename(dir))) return null
  return paths(dirname(dirname(dir)),basename(dir))
}
function stat(path) {
  try { return lstatSync(path) } catch(e) { if(e.code !== 'ENOENT') throw e }
}
// 只比较「已经解析好的目录路径」的文本；不要 realpath 两次，否则 junction 会被误当成普通目录。
// dev.4 原为 `realpathSync.native(dir) === resolve(dir)`：Windows 上盘符/目录大小写不同会误拒合法 profile。
export function samePath(a, b) {
  try {
    const na = resolve(a), nb = resolve(b)
    return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb
  } catch { return false }
}
export function regularDirectory(dir) {
  try {
    return stat(dir)?.isDirectory() === true && samePath(realpathSync.native(dir), resolve(dir))
  } catch { return false }
}
export function readSmall(file, limit = 32768) {
  const parent = dirname(file)
  if (!stat(parent)) return ''
  if (!regularDirectory(parent)) throw new Error('LINKED_PATH')
  const info = stat(file)
  if (!info) return ''
  if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error('UNSAFE_FILE')
  return new TextDecoder('utf-8',{fatal:true}).decode(readFileSync(file))
}
export function getPolicy(loc, {env={}, cli={}}={}) {
  function safe(file) { try { return readSmall(file) } catch { return null } }
  return resolvePolicy({global:safe(loc.global),profile:safe(loc.profile),env,cli})
}
export function atomicWrite(file, data, {replace=false, expected, commit=renameSync}={}) {
  if (Buffer.byteLength(data) > 32768) throw new Error('TOO_LARGE')
  const dir = dirname(file)
  if (!regularDirectory(dirname(dir))) throw new Error('INVALID_ROOT')
  if (!stat(dir)) mkdirSync(dir,{mode:0o700})
  if (!regularDirectory(dir)) throw new Error('LINKED_PATH')
  const lock = file+'.writing', tmp = file+'.'+randomUUID()+'.tmp'
  const guard = openSync(lock,'wx',0o600)
  let fd, own = false
  try {
    if (!replace && stat(file)) throw new Error('EXISTS')
    const old = readSmall(file)
    if (expected !== undefined && old !== expected) throw new Error('STALE')
    fd = openSync(tmp,'wx',0o600)
    own = true
    writeFileSync(fd,data,'utf8')
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    if (readSmall(file) !== old) throw new Error('STALE')
    commit(tmp,file)
    own = false
  } finally {
    if (fd !== undefined) closeSync(fd)
    if (own) try { unlinkSync(tmp) } catch {}
    closeSync(guard)
    unlinkSync(lock)
  }
}
// dev.4 的 --replace 只会覆盖「本来就合法」的文件：原文有语法/坏值时 editIni 先抛错。
// 本 demo 修法：只在 replace 且「原文件是文本层坏 INI + 至少给了一个字段」时，从空模板重建；
// 不可读字节（readSmall 抛错）仍不能靠这里恢复。重建会丢弃坏文件里的旧内容和未知键，
// 所以调用方在 --replace 重建前应自行留档；本 helper 只负责算新的正文。
export function mergePolicy(original, changes, {replace = false} = {}) {
  try { return editIni(original, changes) }
  catch (error) {
    if (replace && error?.message === 'INVALID_EXISTING_INI' && Object.keys(changes ?? {}).length > 0)
      return editIni('', changes)
    throw error
  }
}
export function savePolicy(loc,scope,changes,options={}) {
  if (!['global','profile'].includes(scope)) throw new Error('INVALID_SCOPE')
  const file = loc[scope], original = readSmall(file)
  if(options.expected!==undefined && options.expected!==original)throw new Error('STALE')
  const body = mergePolicy(original,changes,{replace:!!options.replace})
  const other = scope === 'global' ? 'profile' : 'global'
  if (!resolvePolicy({[scope]:body,[other]:readSmall(loc[other])}).valid) throw new Error('CONFLICT')
  atomicWrite(file,body,{...options,expected:original})
  return file
}
export function profiles(home) {
  const dir = join(resolve(home),'profiles')
  try {
    const names = readdirSync(dir,{withFileTypes:true}).filter(row => row.isDirectory() &&
      isName(row.name) && (['web','desktop'].includes(row.name) ||
        ['package.json','cordis.yml','cordis.patch.yml'].some(f=>stat(join(dir,row.name,f))?.isFile())))
      .map(row=>row.name)
    const order = key => key==='web'?0:key==='desktop'?1:2
    if (names.length) return names.sort((a,b)=>order(a)-order(b)||a.localeCompare(b))
  } catch {}
  return ['web','desktop']
}
/**
 * 指纹用的文件身份：size/mtime/ctime —— **不包含 ino**。
 * 1.3.2-rc.2 真机修复：Electron 的 asar 虚拟文件系统里 stat().ino 每次调用都会递增
 * （本机 Electron-run-as-node 实测同一文件连续 4 次 stat：ino = 1,2,3,4；size/mtime/ctime 不变），
 * 而 desktop 的 installAnchor 正在 app.asar 内。把 ino 放进依赖指纹 → 每次 current() 都判
 * 「指纹变了」→ 重新探针（pending）→ 只读，真机委托页永远起不来（只在 asar 下出现；
 * 隔离探针读的是解包目录，ino 稳定，所以离线测试发现不了）。
 */
export function identity(file) {
  const s = stat(file)
  return s?.isFile() ? [s.size,s.mtimeMs,s.ctimeMs].join(':') : '-'
}
export function digest(value) { return createHash('sha256').update(value).digest('hex') }
// ── 1.3.2（issue #28）：锁判活 ───────────────────────────────────────────────
// 旧 busy() 只看 package.json.lock / .package.json.lock 存不存在 → 1.3.1 事故里残留的
// `23248\n`（死 pid）让整个 profile 永远只读（管理器/救援卡退化为调试页）。
// 现在读锁内容探 pid（与官方 dsh-atomic-write 的 holderExited 同口径：pid 活着 → 忙；ESRCH → 死 → 陈旧）：
//   · 合法 pid（`<pid>\n` 或 JSON `{"pid":n}`）且进程存活 → 忙；
//   · 合法 pid 但进程已死（ESRCH）→ 陈旧（不再算忙，交给官方 withFileLock 的 takeOverExitedLock 接管/清理）；
//   · 坏记录/空内容：刚写入（< 60s）按忙（可能是另一进程正写到一半），超过宽限视为陈旧；
//   · desktop 的 `lock` 保留旧语义（存在即忙；桌面锁由 desktop-console 管，这里不做弱化）。
// 不删任何锁文件（drydock 不是锁的主人；官方管理器会接管死锁）。
const LOCK_BAD_RECORD_GRACE_MS = 60 * 1000
const LOCK_FILES = dir => [...(basename(resolve(dir)) === 'desktop' ? ['lock'] : []), 'package.json.lock', '.package.json.lock']
function lockPidOf(text) {
  const raw = String(text ?? '').trim()
  if (raw === '') return null
  const asNumber = /^(\d+)$/.exec(raw)
  if (asNumber) {
    const n = Number(asNumber[1])
    return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null
  }
  try {
    const parsed = JSON.parse(raw)
    const n = Number(parsed && typeof parsed === 'object' ? parsed.pid : NaN)
    if (Number.isSafeInteger(n) && n > 0 && n <= 2147483647) return n
  } catch {}
  const inline = /^\s*pid\s*[=:]\s*(\d+)\s*$/i.exec(raw)
  if (inline) {
    const n = Number(inline[1])
    return Number.isSafeInteger(n) && n > 0 && n <= 2147483647 ? n : null
  }
  return null
}
function lockHolderAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0); return true }
  catch (error) { return Boolean(error) && error.code === 'EPERM' }
}
/**
 * 锁状态明细：`{ busy, file, pid, reason }`。
 * reason: 'alive'（持有者活着）| 'bad-record-fresh'（坏记录且很新）| 'desktop-lock'（桌面 lock 旧语义）|
 *         'stale-dead-pid'（pid 已死，陈旧）| 'stale-bad-record'（坏记录且已过宽限）| 'none' | 'stat-failed' | 'unreadable'
 * 给上层（dd13-runtime snapshots / 只读原因）带出「谁持有锁」用。
 */
export function busyState(dir) {
  let files
  try { files = LOCK_FILES(dir) } catch { return { busy: true, file: null, pid: null, reason: 'stat-failed' } }
  let stale = null
  for (const name of files) {
    const file = join(dir, name)
    let info
    try { info = stat(file) } catch { return { busy: true, file, pid: null, reason: 'stat-failed' } }
    if (!info) continue
    if (name === 'lock') return { busy: true, file, pid: null, reason: 'desktop-lock' }
    if (!info.isFile()) return { busy: true, file, pid: null, reason: 'stat-failed' }
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { return { busy: true, file, pid: null, reason: 'unreadable' } }
    const pid = lockPidOf(text)
    if (pid !== null) {
      if (lockHolderAlive(pid)) return { busy: true, file, pid, reason: 'alive' }
      stale = stale ?? { busy: false, file, pid, reason: 'stale-dead-pid' }
      continue
    }
    // 坏记录 / 空内容：刚写入按忙，过宽限按陈旧
    const age = Date.now() - (Number.isFinite(info.mtimeMs) ? info.mtimeMs : 0)
    if (!(age >= LOCK_BAD_RECORD_GRACE_MS)) return { busy: true, file, pid: null, reason: 'bad-record-fresh' }
    stale = stale ?? { busy: false, file, pid: null, reason: 'stale-bad-record' }
  }
  return stale ?? { busy: false, file: null, pid: null, reason: 'none' }
}
export function busy(dir) {
  try { return busyState(dir).busy === true } catch { return true }
}
