import type {Database} from 'bun:sqlite'

export type ForkEdge={parentSessionId:string;childSessionId:string}
const validSession=(id:unknown):id is string=>typeof id==='string'&&!!id.trim()&&id.length<=1024&&!/[\x00-\x1f\x7f-\x9f]/.test(id)
export function validFork(parent:unknown,child:unknown){
 return validSession(parent)&&validSession(child)&&parent!==child
}

export async function publishFork(provider:string,edge:ForkEdge,brokerPath?:string){
 if(!brokerPath)return
 const {url,hostToken}=await Bun.file(brokerPath).json()
 if(!hostToken||!/^http:\/\/127\.0\.0\.1:\d+$/.test(url))return
 await fetch(url+'/api/sessions/lineage',{method:'POST',headers:{authorization:'Bearer '+hostToken,'content-type':'application/json'},
  body:JSON.stringify({provider,...edge}),signal:AbortSignal.timeout(1500)})
}

export async function lineageRoute(db:Database,req:Request,url:URL){
 if(req.method==='POST'){
  const {provider,parentSessionId,childSessionId}=await req.json()
  if(typeof provider!=='string'||provider==='omp'||!/^[a-z0-9][a-z0-9_.-]*$/.test(provider)||!validFork(parentSessionId,childSessionId))
   throw new Error('Invalid provider fork')
  db.run('INSERT OR IGNORE INTO session_forks(provider,parentSessionId,childSessionId) VALUES (?,?,?)',[provider,parentSessionId,childSessionId])
  return {ok:true}
 }
 const provider=url.searchParams.get('provider'),session=url.searchParams.get('sessionId')
 if(req.method!=='GET'||!provider||!validSession(session))throw new Error('Expected provider and sessionId')
 const edges=db.query<ForkEdge,[string,string,string]>(`SELECT parentSessionId,childSessionId FROM session_forks
  WHERE provider=? AND (parentSessionId=? OR childSessionId=?) ORDER BY rowid DESC LIMIT 100`).all(provider,session,session)
 return {provider,edges}
}
