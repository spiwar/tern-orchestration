export interface JobProgress{
 fraction:number
 percent:number
 done?:number
 total?:number
 stage?:string
 label:string
 headline:string
 passed?:number
 failed?:number
 warnings?:number
 errors?:number
 tone:'accent'|'success'|'warn'|'error'
}

type Node={id:string;k:string;p?:Record<string,any>;c?:Node[]}

const ANSI=/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\-_])/g
const BRACKET_FRAC=/^\s*\[(\d+)\s*\/\s*(\d+)\]\s*(.*)$/
const STEP_FRAC=/^\s*(?:step|stage|phase|task)\s+(\d+)\s*\/\s*(\d+)\s*[:\-]?\s*(.*)$/i
const VERB_FRAC=/^\s*(?:compiling|building|linking|checking|testing|running|downloading|fetching|installing|bundling|packaging)\b.*?\((\d+)\s*\/\s*(\d+)\)\s*(.*)$/i
const COUNT_FRAC=/^\s*(\d+)\s*\/\s*(\d+)\s+(?:files?|targets?|projects?|modules?|packages?|tests?|specs?|crates?|shaders?|steps?)\b\s*[:\-]?\s*(.*)$/i
const BRACKET_PCT=/^\s*\[\s*(\d{1,3})%\s*\]\s*(.*)$/
const PCT_CUE=/\b(?:building|compiling|linking|downloading|uploading|extracting|installing|bundling|testing|running|step|stage|progress|eta|kb\/s|mb\/s|kib\/s|mib\/s)\b|[█▓▒░━╸]/i
const PCT_VALUE=/(?:^|[\s([|])(\d{1,3})%(?:$|[\s)\]|,:])/
const MSBUILD_WARN=/\b(\d+)\s+Warning\(s\)/i
const MSBUILD_ERR=/\b(\d+)\s+Error\(s\)/i
const DIAG_WARN=/:\s*warning(?:\s+[A-Za-z0-9_-]+)?:/i
const DIAG_ERR=/:\s*(?:fatal\s+)?error(?:\s+[A-Za-z0-9_-]+)?:/i
const TEST_PASS=/\b(\d+)\s+pass(?:ed)?\b/i
const TEST_FAIL=/\b(\d+)\s+fail(?:ed)?\b/i

const clean=(text:string)=>text.replace(/\s+/g,' ').trim()
const clip=(text:string,max=72)=>text.length<=max?text:`${text.slice(0,max-1).replace(/[\uD800-\uDBFF]$/,'')}…`

function parseStage(raw:string|undefined){
 const text=clean(raw??'').replace(/^[:\-|•·]+\s*/,'')
 return text?clip(text):undefined
}

export function parseJobProgress(output:string):JobProgress|undefined{
 if(!output)return
 const lines=output.replace(ANSI,'').split(/\r\n|\n|\r/).slice(-240)
 let fraction:number|undefined
 let done:number|undefined
 let total:number|undefined
 let stage:string|undefined
 let passed:number|undefined
 let failed:number|undefined
 let msWarnings:number|undefined
 let msErrors:number|undefined
 let diagWarnings=0
 let diagErrors=0

 for(const rawLine of lines){
  const line=rawLine.trim()
  if(!line)continue
  const mw=line.match(MSBUILD_WARN)
  if(mw)msWarnings=Number(mw[1])
  const me=line.match(MSBUILD_ERR)
  if(me)msErrors=Number(me[1])
  if(!mw&&DIAG_WARN.test(line))diagWarnings++
  if(!me&&DIAG_ERR.test(line))diagErrors++
  const tp=line.match(TEST_PASS)
  if(tp)passed=Number(tp[1])
  const tf=line.match(TEST_FAIL)
  if(tf)failed=Number(tf[1])

  const frac=line.match(BRACKET_FRAC)??line.match(STEP_FRAC)??line.match(VERB_FRAC)??line.match(COUNT_FRAC)
  if(frac){
   const a=Number(frac[1]),b=Number(frac[2])
   if(b>0&&a>=0&&a<=b){
    done=a;total=b;fraction=a/b
    stage=parseStage(frac[3])??stage
    continue
   }
  }
  const bp=line.match(BRACKET_PCT)
  if(bp){
   const pct=Number(bp[1])
   if(pct>=0&&pct<=100){
    fraction=pct/100;done=undefined;total=undefined
    stage=parseStage(bp[2])??stage
    continue
   }
  }
  if(PCT_CUE.test(line)){
   const pm=line.match(PCT_VALUE)
   if(pm){
    const pct=Number(pm[1])
    if(pct>=0&&pct<=100){
     fraction=pct/100;done=undefined;total=undefined
     const rest=line.replace(PCT_VALUE,' ').replace(/[█▓▒░━╸[\]|]+/g,' ')
     stage=parseStage(rest)??stage
    }
   }
  }
 }

 if(fraction===undefined)return
 const clamped=Math.max(0,Math.min(1,fraction))
 const percent=Math.round(clamped*100)
 const warnings=msWarnings??(diagWarnings||undefined)
 const errors=msErrors??(diagErrors||undefined)
 const label=done!=null&&total!=null?`${done}/${total} · ${percent}%`:`${percent}%`
 const headline=done!=null&&total!=null?`${done} / ${total} (${percent}%)`:`${percent}%`
 const tone=(errors??0)>0||(failed??0)>0?'error':(warnings??0)>0?'warn':percent>=100?'success':'accent'
 return {fraction:clamped,percent,done,total,stage,label,headline,passed,failed,warnings,errors,tone}
}

export function jobWidgetNode(id:string,title:string,progress:JobProgress):Node{
 const stats:Node[]=[]
 if(progress.passed!=null)stats.push({id:id+'.pass',k:'text',p:{role:'omp.job.widget.stat',text:`${progress.passed} pass`,tone:'success'}})
 if(progress.failed!=null&&progress.failed>0)stats.push({id:id+'.fail',k:'text',p:{role:'omp.job.widget.stat',text:`${progress.failed} fail`,tone:'error'}})
 if(progress.warnings!=null&&progress.warnings>0)stats.push({id:id+'.warn',k:'text',p:{role:'omp.job.widget.stat',text:`${progress.warnings} warn`,tone:'warn'}})
 if(progress.errors!=null&&progress.errors>0)stats.push({id:id+'.err',k:'text',p:{role:'omp.job.widget.stat',text:`${progress.errors} err`,tone:'error'}})
 return {
  id,k:'col',p:{role:'omp.job.widget'},c:[
   {id:id+'.head',k:'row',p:{role:'omp.job.widget.head'},c:[
    {id:id+'.title',k:'text',p:{role:'omp.job.widget.title',text:clip(clean(title),48),wrap:'none'}},
    ...(progress.stage?[{id:id+'.stage',k:'text',p:{role:'omp.job.widget.stage',text:progress.stage,wrap:'none'}}]:[]),
    {id:id+'.headline',k:'text',p:{role:'omp.job.widget.headline',text:progress.headline,wrap:'none'}},
   ]},
   {id:id+'.meter',k:'row',p:{role:'omp.job.widget.meter'},c:[
    {id:id+'.bar',k:'meter',p:{value:progress.fraction,style:'bar',size:'sm',label:progress.label,tone:progress.tone}},
   ]},
   ...(stats.length?[{id:id+'.stats',k:'row',p:{role:'omp.job.widget.grid',wrap:true},c:stats}]:[]),
  ]
 }
}

export function jobHovercardNode(id:string,title:string,progress:JobProgress):Node{
 return {
  id,k:'col',p:{role:'omp.jobs.hovercard'},c:[
   {id:id+'.tiles',k:'row',p:{role:'omp.job.tiles'},c:[
    {id:id+'.tile',k:'col',p:{role:'omp.job.tile'},c:[
     {id:id+'.head',k:'row',p:{role:'omp.job.tile.head'},c:[
      {id:id+'.dot',k:'text',p:{role:'omp.job.tile.dot',text:'●',tone:progress.tone}},
      {id:id+'.title',k:'text',p:{role:'omp.job.tile.title',text:clip(clean(title),44),wrap:'none'}},
      {id:id+'.ring',k:'meter',p:{role:'omp.job.tile.ring',style:'ring',size:'sm',value:progress.fraction,label:`${progress.percent}%`,tone:progress.tone}},
     ]},
     ...(progress.stage?[{id:id+'.lead',k:'text',p:{role:'omp.job.tile.lead',text:progress.stage}}]:[]),
     {id:id+'.figure',k:'text',p:{role:'omp.job.tile.figure',text:progress.headline}},
     {id:id+'.meter',k:'meter',p:{role:'omp.job.tile.meter',style:'bar',size:'sm',value:progress.fraction,tone:progress.tone}},
    ]},
   ]},
  ]
 }
}
