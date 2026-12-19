import {expect,test} from 'bun:test'
import {createModelDecorationState,decorateModelPickerOps,formatModelLabel,modelPickerMark,modelProviderIcon} from '../src/model-icons'
import {apc,TspProxy} from '../src/tsp-proxy'

const families={
 anthropic:['Claude Opus 5','Claude Fable 5.1','anthropic/claude-sonnet-5','Haiku','opus','Sonnet','Fable','ClaudeFable'],
 gemini:['Gemini 3.5 Flash','Gemini 4 Neon','Gemini 4 Argon','Gemini 4 Hydrogen','google/gemini-pro','gemini-4-neon','Gemma','customGemini4Neon'],
 'google-antigravity':['Antigravity','agy'],
 openai:['GPT-6.3 Astra','GPT 6.3 Astra','gpt-6.2-sol','o1','o3-mini','o4-mini','codex-mini','ChatGPT','Astra','Sol','github-copilot/gpt-6.3-astra'],
 zai:['GLM-5.4','account:zai-individual-coding-plan\\GLM-5.4','Zhipu','ZCode'],
 deepseek:['deepseek-r1','DeepSeek','DeepSeekR1'],
 xai:['grok-4','xAI'],
 'qwen-portal':['qwen3-coder','QwQ'],
 minimax:['MiniMax-M1'],
 'kimi-code':['kimi-k2','Moonshot'],
 meta:['llama-4','Meta'],
 mistral:['Mistral','devstral-small','Mixtral','Codestral','Pixtral'],
 cohere:['command-a','Cohere'],
 devin:['Devin','SWE-2.1 Medium','SWE-2 High','SWE-2 Flash Medium','swe-2.1-priority','cognition/swe-2'],
}
for(const [provider,names] of Object.entries(families))test('matches '+provider+' families in IDs and labels',()=>{
 for(const name of names){
  expect(modelProviderIcon(name)).toBe('provider:'+provider)
  expect(modelProviderIcon('opaque',name)).toBe('provider:'+provider)
 }
})

test('provider prefixes outrank conflicting model names and Copilot passes through the underlying family',()=>{
 for(const [prefix,provider] of Object.entries({
  anthropic:'anthropic',openai:'openai',google:'gemini',gemini:'gemini',zai:'zai',deepseek:'deepseek',xai:'xai',
  qwen:'qwen-portal',minimax:'minimax',moonshot:'kimi-code',kimi:'kimi-code',meta:'meta',llama:'meta',mistral:'mistral',cohere:'cohere',devin:'devin',
 }))expect(modelProviderIcon(prefix+'/gpt','Claude')).toBe('provider:'+provider)
 expect(modelProviderIcon('account:zai-plan\\gpt')).toBe('provider:zai')
 expect(modelProviderIcon('github-copilot/opaque','Claude')).toBe('provider:anthropic')
 expect(modelProviderIcon('github-copilot/custom')).toBeUndefined()
 expect(modelProviderIcon('solution-metadata-commander','Acme Custom 1')).toBeUndefined()
 expect(modelProviderIcon('answer-bot','Sweet Custom')).toBeUndefined()
})

test('marks prefer existing artwork, then provider logos, routing icons and initials',()=>{
 expect(modelPickerMark({id:'gpt',icon:'star'})).toBeUndefined()
 expect(modelPickerMark({label:'Gemini',mark:{text:'G'}})).toBeUndefined()
 expect(modelPickerMark({id:'auto',label:'Claude'})).toEqual({mark:{text:'Claude',seed:'provider:anthropic',icon:'provider:anthropic'}})
 expect(modelPickerMark({label:'Auto',icon:''})).toEqual({icon:'sparkle'})
 expect(modelPickerMark({id:'Default'})).toEqual({icon:'sparkle'})
 expect(modelPickerMark({id:'custom-1',label:'Acme Custom 1'})).toEqual({mark:{text:'Acme Custom 1',seed:'custom-1'}})
 expect(modelPickerMark({label:'Acme'})).toEqual({mark:{text:'Acme',seed:'Acme'}})
 expect(modelPickerMark({id:'opaque'})).toEqual({mark:{text:'opaque',seed:'opaque'}})
 expect(modelPickerMark({label:[null,{},42]})).toBeUndefined()
})

function setup(sf='acp'){
 const injected:string[]=[]
 const proxy=new TspProxy({workers:()=>[],action(){}},chunk=>injected.push(Buffer.from(chunk).toString()))
 const open=()=>proxy.output(Buffer.from(apc('o',{id:sf,role:sf==='acp'?'acp':'omp.session'})))
 open()
 let s=0
 function frame(...ops:any[]){
  const output=proxy.output(Buffer.from(apc('f',{sf,s:++s,ops})))
  return JSON.parse(Buffer.from(output).toString().slice(8,-2)).ops
 }
 return{proxy,frame,open,injected}
}
const picker=(id:string,p:any)=>['add',id,'layer',null,{id,k:'picker',p}]
const items=[{id:'opaque',label:[{t:'Gemini 4 '},{t:'Neon'}]}]
const marked={...items[0],mark:{text:'Gemini 4 Neon',seed:'provider:gemini',icon:'provider:gemini'}}
function modelPill(children:any[],id='dock.composer.bar.model'){
 return['add',id,'dock.composer.bar',null,{id,k:'row',p:{role:'omp.composer.model',title:'Model'},c:children}]
}

test('ACP frames decorate picker arrays and records on mount and update, then forget deleted pickers',()=>{
 const {frame}=setup()
 const added=frame(
  picker('choose',{noun:'models',items}),
  picker('search',{placeholder:'Search models…',items:{opaque:items[0]},itemsAdd:[{id:'Auto'}]}),
 )
 expect(added[0][4].p.items).toEqual([marked])
 expect(added[1][4].p.items).toEqual({opaque:marked})
 expect(added[1][4].p.itemsAdd).toEqual([{id:'Auto',icon:'sparkle'}])
 const updated=frame(['set','choose',{itemsAdd:{opaque:items[0]}}],['set','search',{items,itemsAdd:items}])
 expect(updated[0][2].itemsAdd).toEqual({opaque:marked})
 expect(updated[1][2]).toEqual({items:[marked],itemsAdd:[marked]})
 expect(frame(['del','choose'],['set','choose',{items}])[1][2].items).toEqual(items)
})

test('nested pickers and set-only pickers track their own IDs and respect subtree deletion',()=>{
 const {frame}=setup()
 const nested=picker('popup.child',{title:'Select a model',items})[4]
 const added=frame(['add','popup','layer',null,{id:'popup',k:'col',c:[nested]}],['set','popup2',{role:'acp.models'}],['set','chooseModel',{items}])
 expect(added[0][4].c[0].p.items).toEqual([marked])
 expect(added[2][2].items).toEqual([marked])
 expect(frame(['set','popup.child',{items}])[0][2].items).toEqual([marked])
 const updated=frame(['del','popup'],['set','popup.child',{items}],['set','popup2',{items}])
 expect(updated[1][2].items).toEqual(items)
 expect(updated[2][2].items).toEqual([marked])
})

test('ACP ignores other composer pickers, the model pill and its effort ring',()=>{
 const {frame}=setup()
 const ops:any[]=['files','sessions','modes'].map(noun=>picker(noun,{noun,anchor:'composer',level:1,items}))
 for(const id of ['omp.composer.model','omp.composer.model.effort']){
  ops.push(['add',id,'dock',null,{id,k:'button',p:{role:id,items}}],['set',id,{items}])
 }
 expect(frame(...ops)).toEqual(ops)
})

test('ACP composer model pill keeps its owned provider icon between effort and model name across real tern acp load and switches',()=>{
 const {frame,injected}=setup()
 const added=frame(
  ['add','dock.composer','dock',null,{id:'dock.composer',k:'col',p:{role:'omp.composer'},c:[
   {id:'dock.composer.bar',k:'row',p:{role:'omp.composer.bar'},c:[
    {id:'dock.composer.bar.model',k:'row',p:{role:'omp.composer.model'},c:[
     {id:'dock.composer.bar.model.icon',k:'icon',p:{name:'model',key:'icon'}},
     {id:'dock.composer.bar.model.name',k:'text',p:{text:'Codex',key:'name'}},
     {id:'dock.composer.bar.model.chev',k:'icon',p:{name:'chev',key:'chev'}},
    ]},
   ]},
  ]}],
 )
 const pillChildren=added[0][4].c[0].c[0].c
 expect(pillChildren.map((child:any)=>child.id)).toEqual([
  'dock.composer.bar.model.icon',
  'dock.composer.bar.model.orch-icon',
  'dock.composer.bar.model.name',
  'dock.composer.bar.model.chev',
 ])
 expect(pillChildren[1]).toEqual({
  id:'dock.composer.bar.model.orch-icon',
  k:'icon',
  p:{role:'orch.composer.model.icon',name:'provider:openai',hidden:false},
 })
 const cssFrame=injected.find(chunk=>chunk.includes('orch-avatars'))
 expect(cssFrame).toContain(':is(.sf-effort, .sf-deco.sf-effort):not(.sf-cut) + .sf-icon[data-role=\\"orch.composer.model.icon\\"]:not([hidden]):not(.sf-hidden)')

 const loaded=frame(
  ['del','dock.composer.bar.model.icon'],
  ['text','dock.composer.bar.model.name','replace','6.1 Sol'],
  ['add','dock.composer.bar.model.effort','dock.composer.bar.model','dock.composer.bar.model.name',{
   id:'dock.composer.bar.model.effort',k:'effort',p:{level:'high',role:'omp.composer.model.effort'},
  }],
 )
 expect(loaded[2][3]).toBe('dock.composer.bar.model.orch-icon')

 const toGemini=frame(['text','dock.composer.bar.model.name','replace','Gemini 4 Neon'])
 expect(toGemini[1]).toEqual(['set','dock.composer.bar.model.orch-icon',{role:'orch.composer.model.icon',name:'provider:gemini',hidden:false}])

 const toClaude=frame(['set','dock.composer.bar.model.name',{spans:[{t:'Claude '},{t:'Fable 5.1'}]}])
 expect(toClaude[1]).toEqual(['set','dock.composer.bar.model.orch-icon',{role:'orch.composer.model.icon',name:'provider:anthropic',hidden:false}])

 const toDeepSeek=frame(['replace','dock.composer.bar.model.name','DeepSeek R1'])
 expect(toDeepSeek[1]).toEqual(['set','dock.composer.bar.model.orch-icon',{role:'orch.composer.model.icon',name:'provider:deepseek',hidden:false}])

 const toUnknown=frame(['text','dock.composer.bar.model.name','replace','Acme Custom 1'])
 expect(toUnknown[1]).toEqual(['set','dock.composer.bar.model.orch-icon',{hidden:true}])
})

test('ACP composer model pill inserts its owned icon immediately before model name even when effort is already mounted',()=>{
 const {frame}=setup()
 const added=frame(modelPill([
  {id:'m.effort',k:'effort',p:{role:'omp.composer.model.effort'}},
  {id:'m.name',k:'text',p:{text:'Claude Fable 5.1'}},
  {id:'m.chev',k:'icon',p:{name:'chev'}},
 ],'m'))
 expect(added[0][4].c.map((child:any)=>child.id)).toEqual(['m.effort','m.orch-icon','m.name','m.chev'])
 expect(added[0][4].c[1]).toEqual({id:'m.orch-icon',k:'icon',p:{role:'orch.composer.model.icon',name:'provider:anthropic',hidden:false}})
})

test('ACP composer model pill resolves opaque display labels from decorated model picker rows',()=>{
 const {frame}=setup()
 const added=frame(modelPill([
  {id:'m.effort',k:'deco',p:{role:'omp.composer.model.effort'}},
  {id:'m.name',k:'text',p:{text:'Fast House'}},
  {id:'m.chev',k:'icon',p:{name:'chevron-down'}},
 ],'m'))
 expect(added[0][4].c[1].p.hidden).toBe(true)

 const opened=frame(picker('choose',{noun:'models',items:[{id:'anthropic/custom-fast',label:'Fast House'}]}))
 expect(opened[1]).toEqual(['set','m.orch-icon',{role:'orch.composer.model.icon',name:'provider:anthropic',hidden:false}])
})

test('native omp model picker and composer pill frames pass through unchanged',()=>{
 const {frame}=setup('native')
 const ops=[
  picker('model',{noun:'models',items}),
  ['set','model',{itemsAdd:items}],
  modelPill([
   {id:'m.effort',k:'deco',p:{role:'omp.composer.model.effort'}},
   {id:'m.name',k:'text',p:{text:'GPT-5.6 Sol'}},
   {id:'m.chev',k:'icon',p:{name:'chevron-down'}},
  ],'m'),
 ]
 expect(frame(...ops)).toEqual(ops)
})

test('surface resets forget ACP picker and pill identities while session resets preserve live dock state',()=>{
 const {proxy,open,frame}=setup()
 for(const reset of [open,()=>proxy.output(Buffer.from(apc('x',{id:'acp'})))]){
  frame(picker('choose',{noun:'models'}),modelPill([
   {id:'m.effort',k:'deco',p:{role:'omp.composer.model.effort'}},
   {id:'m.name',k:'text',p:{text:'GPT-5.6 Sol'}},
  ],'m'))
  reset()
  expect(frame(['set','choose',{items}],['set','m.name',{text:'Gemini 4 Neon'}])).toEqual([
   ['set','choose',{items}],
   ['set','m.name',{text:'Gemini 4 Neon'}],
  ])
 }
 open()
 frame(picker('choose',{noun:'models'}),modelPill([
  {id:'m.effort',k:'deco',p:{role:'omp.composer.model.effort'}},
  {id:'m.name',k:'text',p:{text:'GPT-5.6 Sol'}},
 ],'m'))
 proxy.resetSession()
 expect(frame(['set','m.name',{text:'Gemini 4 Neon'}])).toEqual([
  ['set','m.name',{text:'Gemini 4 Neon'}],
  ['set','m.orch-icon',{role:'orch.composer.model.icon',name:'provider:gemini',hidden:false}],
 ])
})

test('decoration tolerates malformed operations and preserves the original marks on replay',()=>{
 const state=createModelDecorationState()
 const rows:any[]=[null,'bad',{id:'Claude',icon:'custom'},{id:'Grok',mark:{text:'X'}},{id:'gpt'}]
 const ops=[null,{},['add'],['set',null,null],picker('model',null),['set','model',{items:rows,itemsAdd:1}]]
 decorateModelPickerOps(ops,state)
 const original=rows[4].mark
 decorateModelPickerOps(ops,state)
 expect(rows[4].mark).toBe(original)
 expect(rows).toEqual([null,'bad',{id:'Claude',icon:'custom'},{id:'Grok',mark:{text:'X'}},{id:'gpt',mark:{text:'gpt',icon:'provider:openai',seed:'provider:openai'}}])
})

test('formatModelLabel strips prefixes and effort suffixes, formats versions and preserves acronyms',()=>{
 const cases:[string|undefined,string|undefined,string][]=[
  ['claude-opus-5-5-medium','high','Claude Opus 5.5'],
  ['gemini-4-neon-high','high','Gemini 4 Neon'],
  ['anthropic/claude-sonnet-5',undefined,'Claude Sonnet 5'],
  ['openai/gpt-6-3-astra-xhigh',undefined,'GPT-6.3 Astra'],
  ['github-copilot/gpt-6.3-astra',undefined,'GPT-6.3 Astra'],
  ['google/gemini-3-5-flash-minimal',undefined,'Gemini 3.5 Flash'],
  ['account:zai-individual-coding-plan\\GLM-5.4',undefined,'GLM-5.4'],
  ['SWE-2.1 Medium',undefined,'SWE-2.1'],
  ['cognition/swe-2-1-low',undefined,'SWE-2.1'],
  ['claude-3-8-sonnet_max',undefined,'Claude 3.8 Sonnet'],
  ['Gemini 4 Neon Auto',undefined,'Gemini 4 Neon'],
  ['Gemini 4 Neon Off',undefined,'Gemini 4 Neon'],
  ['gpt-4o-mini',undefined,'GPT-4o Mini'],
  ['DeepSeek-R1',undefined,'DeepSeek R1'],
  ['MiniMax-M1',undefined,'MiniMax M1'],
  ['swe-2.1-priority','priority','SWE-2.1'],
  ['auto',undefined,'Auto'],
  ['',undefined,''],
  [undefined,'high',''],
 ]
 for(const [model,effort,expected] of cases){
  expect(formatModelLabel(model,effort)).toBe(expected)
 }
})
