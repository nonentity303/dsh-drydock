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
export function busy(dir) {
  try { return [...(basename(resolve(dir))==='desktop'?['lock']:[]),'package.json.lock','.package.json.lock'].some(f=>Boolean(stat(join(dir,f)))) }
  catch { return true }
}
