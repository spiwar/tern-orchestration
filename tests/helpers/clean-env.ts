export function cleanEnv(overrides:Record<string,string|undefined>={}):Record<string,string>{
 const env=Object.fromEntries(Object.entries(process.env).filter((entry):entry is [string,string]=>entry[1]!==undefined))
 for(const key of Object.keys(env)){
  if(key.startsWith('TERN_ORCH_')||key.startsWith('TERN_EMOJI_')||key==='TERN_PANE'||key==='TERN_WINDOW_PANE'||key==='TERN_WINDOW_KEY')delete env[key]
 }
 for(const [key,value] of Object.entries(overrides)){
  if(value===undefined)delete env[key]
  else env[key]=value
 }
 return env
}
