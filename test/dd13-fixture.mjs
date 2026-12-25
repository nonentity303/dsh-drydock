import {mkdirSync, mkdtempSync, realpathSync, writeFileSync} from 'node:fs'
import {basename,dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'

export function profile(prefix, name='web') {
  // Windows 8.3 短名（GitHub runner 的 RUNNER~1）与 macOS /var→/private/var 都会让
  // 后续 realpath 与 resolve 路径文本不等；夹具先落到规范真实路径，模拟真实长路径宿主。
  let base=tmpdir(); try{base=realpathSync.native(base)}catch{}
  const root = mkdtempSync(join(base,prefix))
  const dir = join(root,'profiles',name)
  mkdirSync(dir,{recursive:true})
  writeFileSync(join(root,'package.json'),JSON.stringify({name:'@deepseek-ai/dsh',version:'0.3.0-rc.5'}))
  return dir
}
export function inProfile(ctx) {
  const dir = resolve(fileURLToPath(ctx.loader.ctx.baseUrl))
  const home = dirname(dirname(dir))
  ctx.profileContext = {name:basename(dir),dir,home,installAnchor:join(home,'package.json'),
    startedBundles:['dsh-drydock'],patchPath:join(dir,'cordis.patch.yml')}
  return ctx
}
