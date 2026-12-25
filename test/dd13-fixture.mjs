import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs'
import {basename,dirname,join,resolve} from 'node:path'
import {fileURLToPath} from 'node:url'
import {tmpdir} from 'node:os'

export function profile(prefix, name='web') {
  const root = mkdtempSync(join(tmpdir(),prefix))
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
