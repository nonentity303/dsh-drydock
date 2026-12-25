// Test use only. A free port from listen(0) may be an HTTP "bad port"
// (e.g. 6679). Use high ports on loopback without changing fetch or the OS.
import {randomInt} from 'node:crypto'
import {once} from 'node:events'
const allocated=new Set()
export async function listenTest(server,choose=()=>randomInt(16384,65536)){
  for(let attempt=0;attempt<64;attempt++){
    const port=choose()
    if(!Number.isInteger(port)||port<16384||port>65535||allocated.has(port))continue
    allocated.add(port)
    try {
      server.listen(port,'127.0.0.1')
      await once(server,'listening')
      return port
    } catch(error) {
      if(!['EACCES','EADDRINUSE'].includes(error.code))throw error
    }
  }
  throw new Error('No available high test port on loopback')
}
