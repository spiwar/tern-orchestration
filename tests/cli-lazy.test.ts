import {expect,test} from 'bun:test'
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join,resolve} from 'node:path'
import {defaultSettingsPath,install,mcpEntry,readSettings,ternExe,ternSettingsPath,uninstall} from '../src/cli'
import {cleanEnv} from './helpers/clean-env'

const cli=resolve(import.meta.dir,'../src/cli.ts')

for(const command of ['status','doctor','mcp']){
 test(`${command} loads only its CLI dependencies`,()=>{
  const dir=mkdtempSync(join(tmpdir(),'orch-cli-probe-'))
  try{
   const preload=join(dir,'probe.ts'),broker=join(dir,'broker.json')
   writeFileSync(preload,`
    import {basename} from 'node:path'
    process.on('exit',()=>console.error(JSON.stringify(Object.keys(require.cache).map(path=>basename(path)))))
   `)
   writeFileSync(broker,JSON.stringify({pid:42,hostToken:'host',token:'secret'}))
   const input=command==='mcp'?JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05',capabilities:{},clientInfo:{name:'probe',version:'1'}}})+'\n':''
   const child=Bun.spawnSync([process.execPath,'run','--preload',preload,cli,command],{
    env:cleanEnv({TERN_ORCH_BROKER:broker}),stdin:Buffer.from(input),stdout:'pipe',stderr:'pipe',windowsHide:true,
   })
   expect(child.exitCode).toBe(0)
   const loaded:string[]=JSON.parse(child.stderr.toString().trim())
   expect(loaded).toContain('cli.ts')
   for(const file of ['broker.ts','db.ts','tsp-proxy.ts','acp-runtime.ts','visual-bridge.ts','copilot-acp-bridge.ts','shell-hook.ts']){
    expect(loaded).not.toContain(file)
   }
   const result=JSON.parse(child.stdout.toString())
   if(command==='mcp'){
    expect(loaded).toContain('mcp-server.ts')
    expect(result).toMatchObject({id:1,result:{serverInfo:{name:'tern-orchestration'}}})
   }else{
    expect(loaded).not.toContain('mcp-server.ts')
    expect(result).toEqual({ok:true,broker:{pid:42},bun:Bun.version,platform:process.platform})
   }
  }finally{rmSync(dir,{recursive:true,force:true})}
 })
}

test('CLI exports install and uninstall the MCP entry without disturbing other settings',async()=>{
 const dir=mkdtempSync(join(tmpdir(),'orch-cli-settings-'))
 try{
  expect(ternSettingsPath({})).toBe(defaultSettingsPath())
  expect(ternExe()).toBeTruthy()
  const path=ternSettingsPath({TERN_CONFIG_DIR:dir})
  const original={agents:{mcp:[{name:'other'}]}}
  writeFileSync(path,JSON.stringify(original))
  const args:Parameters<typeof install>=[path,true,true,join(dir,'omp'),{profilePaths:[]}]
  expect(await install(...args)).toEqual({settingsPath:path,installed:true})
  const entries=readSettings(path).agents.mcp
  expect(entries).toEqual([...original.agents.mcp,mcpEntry(entries[1].command,cli)])
  expect(await uninstall(...args)).toEqual({settingsPath:path,installed:false})
  expect(readSettings(path)).toEqual(original)
 }finally{rmSync(dir,{recursive:true,force:true})}
})
