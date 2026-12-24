const adjectives=['Swift','Calm','Bright','Quiet','Keen','Bold','Daring','Wise']
const animals=['Falcon','Otter','Lynx','Raven','Heron','Fox','Badger','Wolf']
const pairs=adjectives.flatMap(adjective=>animals.map(animal=>adjective+animal))

export function sanitizeWorkerName(value?:string){
 if(typeof value!=='string')return
 const trimmed=value.trim()
 const name=/^[A-Za-z0-9_-]+$/.test(trimmed)
  ?trimmed
  :trimmed.match(/[A-Za-z0-9]+/g)?.map(word=>word[0].toUpperCase()+word.slice(1)).join('')
 const short=name?.slice(0,48)
 if(!short||!/[A-Za-z0-9]/.test(short))return
 return /^\d+$/.test(short)?('Agent'+short).slice(0,48):short
}

export function generateWorkerName(workers:readonly {name:string}[]){
 const taken=new Set(workers.map(worker=>worker.name.toLowerCase()))
 const start=Math.floor(Math.random()*pairs.length)
 for(let round=1;;round++){
  for(let i=0;i<pairs.length;i++){
   const pair=pairs[(start+i)%pairs.length]
   const candidate=round===1?pair:pair+'-'+round
   if(!taken.has(candidate.toLowerCase()))return candidate
  }
 }
}
