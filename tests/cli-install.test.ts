import {afterEach,expect,test} from 'bun:test'
import {execFileSync} from 'node:child_process'
import {existsSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {dirname,join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {defaultSettingsPath,install,ternSettingsPath,uninstall} from '../src/cli'
import {cleanEnv} from './helpers/clean-env'

const dirs:string[]=[]
function tempDir(prefix:string){const dir=mkdtempSync(join(tmpdir(),prefix));dirs.push(dir);return dir}
afterEach(()=>{
 for(const dir of dirs.splice(0).reverse())rmSync(dir,{recursive:true,force:true})
})

test('ternSettingsPath respects TERN_CONFIG_DIR and falls back to default',()=>{
 expect(ternSettingsPath({})).toBe(defaultSettingsPath())
 expect(ternSettingsPath({TERN_CONFIG_DIR:'/custom/tern'})).toBe(join('/custom/tern','settings.json'))
})

test('repository root is a valid schema-1 Tern plugin package',()=>{
 const manifest=Bun.TOML.parse(readFileSync(new URL('../plugin.toml',import.meta.url),'utf8')) as any
 expect(manifest).toMatchObject({
  schema:1,
  id:'tern-orchestration',
  host:'plugin/host.luau',
  window:'plugin/window.luau',
 })
 expect(manifest.blocks).toContainEqual(expect.objectContaining({id:'workers',palette:true}))
 for(const entry of [manifest.host,manifest.window])expect(existsSync(new URL(`../${entry}`,import.meta.url))).toBe(true)
 expect(existsSync(new URL('../plugin/plugin.toml',import.meta.url))).toBe(false)
})

test('skill has valid YAML frontmatter for discovery',()=>{
 const markdown=readFileSync(new URL('../skill/SKILL.md',import.meta.url),'utf8')
 const frontmatter=markdown.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
 expect(frontmatter).not.toBeNull()
 expect(Bun.YAML.parse(frontmatter![1])).toMatchObject({
  name:'tern-orchestration',
  description:expect.stringMatching(/\S/),
 })
})

test('CLI installs and removes both skill copies when Gemini is configured',()=>{
 const home=tempDir('orch-skill-home-')
 const path=join(home,'settings.json')
 const agents=join(home,'.agents','skills','tern-orchestration')
 const geminiConfig=join(home,'.gemini','config')
 const gemini=join(geminiConfig,'skills','tern-orchestration')
 const visuals=join(home,'.agents','skills','tern-visuals','SKILL.md')
 const geminiVisuals=join(geminiConfig,'skills','tern-visuals','SKILL.md')
 const cli=fileURLToPath(new URL('../src/cli.ts',import.meta.url))
 const env=cleanEnv({HOME:home,USERPROFILE:home,TERN_ORCH_VISUALS:'1'})
 const run=(operation:string,...flags:string[])=>
  execFileSync(process.execPath,['run',cli,operation,'--settings',path,'--skip-link','--skip-shell-hook',...flags],{env})
 run('install','--skip-skill')
 expect(existsSync(agents)).toBe(false)
 expect(existsSync(visuals)).toBe(false)
 run('install')
 const visualSkill=readFileSync(visuals,'utf8')
 expect(Bun.YAML.parse(visualSkill.split('---')[1])).toMatchObject({name:'tern-visuals'})
 const source=readFileSync(new URL('../skill/SKILL.md',import.meta.url),'utf8')
 expect(readFileSync(join(agents,'SKILL.md'),'utf8')).toBe(source)
 expect(existsSync(geminiConfig)).toBe(false)

 mkdirSync(geminiConfig,{recursive:true})
 run('install')
 expect(readFileSync(join(agents,'SKILL.md'),'utf8')).toBe(source)
 expect(readFileSync(join(gemini,'SKILL.md'),'utf8')).toBe(source)
 expect(readFileSync(geminiVisuals,'utf8')).toBe(visualSkill)

 run('uninstall','--skip-skill')
 expect(existsSync(agents)).toBe(true)
 expect(existsSync(gemini)).toBe(true)
 run('uninstall')
 expect(existsSync(agents)).toBe(false)
 expect(existsSync(gemini)).toBe(false)
 expect(existsSync(visuals)).toBe(false)
 expect(existsSync(geminiVisuals)).toBe(false)
 expect(existsSync(geminiConfig)).toBe(true)
 mkdirSync(dirname(visuals),{recursive:true})
 writeFileSync(visuals,'User-owned skill')
 run('install')
 run('uninstall')
 expect(readFileSync(visuals,'utf8')).toBe('User-owned skill')
})

test('install and uninstall atomically merge temp settings without touching real settings',async()=>{
 const path=join(tempDir('orch-settings-'),'settings.json')
 const ompDir=join(dirname(path),'omp')
 writeFileSync(path,JSON.stringify({agents:{mcp:[{name:'other',enabled:true}]},plugins_disabled:['tern-orchestration','x']},null,2))
 await install(path,true,true,ompDir,{profilePaths:[]})
 const x=JSON.parse(readFileSync(path,'utf8'));const entry=x.agents.mcp.find((m:any)=>m.name==='tern-orchestration')
 expect(entry).toBeTruthy();expect(entry.transport).toBe('stdio');expect(x.agents.mcp.some((m:any)=>m.name==='other')).toBe(true)
 expect(entry.env).toMatchObject({TERN_PANE:'${TERN_PANE}',TERN_WINDOW_KEY:'${TERN_WINDOW_KEY}',TERN_ORCH_BROKER:'${TERN_ORCH_BROKER}',TERN_ORCH_CONNECTION:'${TERN_ORCH_CONNECTION}'})
 expect(entry.env).not.toHaveProperty('TERN_ORCH_GENERATION')
 expect(x.plugins_disabled).toEqual(['x']);expect(existsSync(path+'.tern-orch.bak')).toBe(true)
 await uninstall(path,true,true,ompDir,{profilePaths:[]})
 const y=JSON.parse(readFileSync(path,'utf8'));expect(y.agents.mcp.some((m:any)=>m.name==='tern-orchestration')).toBe(false);expect(y.agents.mcp.some((m:any)=>m.name==='other')).toBe(true)
})
