import type {ToolDiff} from './types'

type Hunk={oldStart:number;newStart:number;lines:string[]}
type Change={x:number;y:number;insert:boolean}
const context=3
const maxDistance=512
const maxRows=1200
const maxChars=120000

function lines(text?:string){
 return text?text.replace(/\r\n/g,'\n').replace(/\n$/,'').split('\n'):[]
}

function edits(a:string[],b:string[],start:number,n:number,m:number){
 if(Math.abs(n-m)>maxDistance)return
 const offset=maxDistance+1
 const reach=new Int32Array(2*offset+1)
 const trace:Int32Array[]=[]
 let budget=1000000
 for(let d=0;d<=maxDistance;d++){
  trace.push(reach.slice())
  for(let k=-d;k<=d;k+=2){
   const i=offset+k
   let x=k===-d||k!==d&&reach[i-1]<reach[i+1]?reach[i+1]:reach[i-1]+1
   let y=x-k
   while(x<n&&y<m&&a[start+x]===b[start+y]){
    if(--budget<0)return
    x++;y++
   }
   reach[i]=x
   if(x<n||y<m)continue
   const changes:Change[]=[]
   for(;d>0;d--){
    const prev=trace[d],diag=x-y,j=offset+diag
    const insert=diag===-d||diag!==d&&prev[j-1]<prev[j+1]
    const from=diag+(insert?1:-1)
    x=prev[offset+from]
    y=x-from
    changes.push({x:start+x,y:start+y,insert})
   }
   return changes.reverse()
  }
 }
}

export function workerDiff({oldText,newText,path}:ToolDiff){
 const a=lines(oldText),b=lines(newText)
 let first=0,endA=a.length,endB=b.length
 while(first<endA&&first<endB&&a[first]===b[first])first++
 while(endA>first&&endB>first&&a[endA-1]===b[endB-1]){endA--;endB--}
 const hunks:Hunk[]=[]
 let added=0,removed=0,rows=0,chars=0,truncated=false
 function append(h:Hunk,sign:string,line:string){
  if(rows>=maxRows||chars>=maxChars){truncated=true;return}
  const part=line.slice(0,maxChars-chars)
  if(part.length<line.length)truncated=true
  h.lines.push(sign+part)
  rows++;chars+=part.length
 }
 function begin(x:number,y:number){
  const before=Math.min(context,x,y)
  const h={oldStart:x-before+1,newStart:y-before+1,lines:[]}
  hunks.push(h)
  for(let i=x-before;i<x;i++)append(h,' ',a[i])
  return h
 }
 function follow(h:Hunk,x:number,count:number){
  for(let i=x;i<Math.min(a.length,x+count);i++)append(h,' ',a[i])
 }
 const changes=edits(a,b,first,endA-first,endB-first)
 if(!changes){
  const h=begin(first,first)
  removed=endA-first;added=endB-first
  for(let i=first;i<endA&&!truncated;i++)append(h,'-',a[i])
  for(let i=first;i<endB&&!truncated;i++)append(h,'+',b[i])
  follow(h,endA,context)
 }else{
  let h:Hunk|undefined,next=0
  for(const {x,y,insert} of changes){
   if(insert)added++
   else removed++
   if(truncated)continue
   if(!h||x-next>2*context){
    if(h)follow(h,next,context)
    h=begin(x,y)
   }else follow(h,next,x-next)
   append(h,insert?'+':'-',insert?b[y]:a[x])
   next=x+(insert?0:1)
  }
  if(h)follow(h,next,context)
 }
 return {path,title:path,hunks,added,removed,truncated,approximate:!changes&&!!added&&!!removed}
}
