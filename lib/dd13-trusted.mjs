// Static, reviewed descriptors only. Never import a name/path from an INI.
// Third parties may label a profile, display diagnostics and set ports.
// A descriptor cannot relax the built-in write policy.
import {isName} from './dd13-policy.mjs'
export function trustedRegistry(list) {
  const map=new Map()
  for(const item of list) {
    if(!item || item.api!=='drydock-adapter/1' || !isName(item.id) ||
      ['auto','safe','official-web','official-desktop'].includes(item.id) ||
      !isName(item.profile) || ['web','desktop'].includes(item.profile) ||
      !/^@[a-z0-9-]+\/[a-z0-9-]+$/.test(item.packageName) || !/^\d+\.\d+\.\d+$/.test(item.version) ||
      item.route!=='read-only' || Object.keys(item).length!==6 || Object.values(item).some(x=>typeof x!=='string') ||
      map.has(item.id))throw new Error('INVALID_ADAPTER')
    map.set(item.id,Object.freeze({...item}))
  }
  return Object.freeze({
    resolve(id,profile,manifest) {
      const d=map.get(id)
      return d && d.profile===profile && d.packageName===manifest?.name &&
        d.version===manifest.version ? d : null
    }
  })
}
export const trusted=trustedRegistry([
  {id:'studio-v1',api:'drydock-adapter/1',profile:'studio',packageName:'@sample/studio-shell',version:'1.0.0',route:'read-only'}
])
