type Span={from:number;to:number}
type Decoration=Span&{s:string;fx:'shimmer'}

const styles:Record<string,string>={megacook:'warning',orchestrate:'accent',swarm:'success',zerg:'error'}
const keywords=/(?<![\p{L}\p{N}_./\\-])(?<!::)(megacook|orchestrate|swarm|zerg)(?![\p{L}\p{N}_/\\(-]|\.[\p{L}\p{N}_-])/gu

function nonProse(text:string){
 const spans:Span[]=[]
 const ticks=new Map<number,Span>()
 const tags=new Map<string,Span[]>()
 const parts=/^ {0,3}(`{3,}(?!`)[^`\r\n]*|~{3,}[^\r\n]*)|`+|<!--|<(\/?)([a-zA-Z][\w:-]*)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/gm
 for(let match;match=parts.exec(text);){
  const [token,line,closing,name]=match
  const span={from:match.index,to:parts.lastIndex}
  spans.push(span)
  if(line){
   const fence=/^(`+|~+)/.exec(line)![0]
   const close=/^ {0,3}(`{3,}|~{3,})[ \t]*$/gm
   close.lastIndex=span.to
   for(let end;end=close.exec(text);)if(end[1].startsWith(fence))break
   parts.lastIndex=span.to=close.lastIndex||text.length
  }else if(token==='<!--'){
   const end=text.indexOf('-->',span.to)
   parts.lastIndex=span.to=end<0?text.length:end+3
  }else if(name){
   const key=name.toLowerCase()
   const stack=tags.get(key)
   if(closing){
    const open=stack?.pop()
    if(open)open.to=span.to
   }else if(!token.endsWith('/>')){
    if(stack)stack.push(span)
    else tags.set(key,[span])
   }
  }else{
   const open=ticks.get(token.length)
   if(open)open.to=span.to
   ticks.set(token.length,span)
  }
 }
 return spans
}

export function composerKeywords(text:string,base:readonly Span[]=[]):Decoration[]{
 const out:Decoration[]=[]
 if(/^\s*!/.test(text))return out
 let blocked:Span[]|undefined
 let native=base,i=0,j=0,until=0
 for(const match of text.matchAll(keywords)){
  if(!blocked){
   blocked=/[`<]|~~~/.test(text)?nonProse(text):[]
   if(base.some((span,k)=>k>0&&span.from<base[k-1].from))native=[...base].sort((a,b)=>a.from-b.from)
  }
  const from=match.index,to=from+match[0].length
  while(i<blocked.length&&blocked[i].from<to){
   const span=blocked[i++]
   if(span.from>=until)until=span.to
  }
  if(from<until)continue
  while(j<native.length&&(native[j].to<=from||native[j].to<=native[j].from))j++
  if(j<native.length&&native[j].from<to)continue
  out.push({from,to,s:styles[match[0]],fx:'shimmer'})
 }
 return out
}
