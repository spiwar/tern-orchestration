import {afterEach,beforeEach,expect,test} from 'bun:test'
import {mkdirSync,mkdtempSync,realpathSync,rmSync,writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {resolveDeliveryFolder} from '../src/remote-folders'

let home:string
beforeEach(()=>{home=mkdtempSync(join(tmpdir(),'remote-folders-'))})
afterEach(()=>{rmSync(home,{recursive:true,force:true})})

test('Windows looks up redirected user shell folders by registry value',async()=>{
 for(const [folder,key,path] of [
  ['downloads','{374DE290-123F-4565-9164-39C4925E467B}',join(home,'Incoming')],
  ['desktop','Desktop',join(home,'OneDrive','Desktop')],
  ['documents','Personal',join(home,'OneDrive','Documents')],
 ] as const){
  mkdirSync(path,{recursive:true})
  const registry=async(name:string)=>name===key?path:''
  const root=await resolveDeliveryFolder(folder,{platform:'win32',home,registry})
  expect(root).toBe(realpathSync.native(path))
 }
})

test('Linux honors XDG redirects and rejects disabled or relative entries',async()=>{
 const config=join(home,'settings')
 mkdirSync(config)
 mkdirSync(join(home,'Incoming files'))
 writeFileSync(join(config,'user-dirs.dirs'),'XDG_DOWNLOAD_DIR="$HOME/Incoming files"\nXDG_DESKTOP_DIR="$HOME/"\nXDG_DOCUMENTS_DIR="relative"')
 const options={platform:'linux' as const,home,config}
 expect(await resolveDeliveryFolder('downloads',options)).toBe(realpathSync.native(join(home,'Incoming files')))
 await expect(resolveDeliveryFolder('desktop',options)).rejects.toThrow('delivery folder unavailable')
 await expect(resolveDeliveryFolder('documents',options)).rejects.toThrow('delivery folder unavailable')
})

test('macOS requires an existing directory in the home folder',async()=>{
 mkdirSync(join(home,'Desktop'))
 writeFileSync(join(home,'Documents'),'file')
 const options={platform:'darwin' as const,home}
 expect(await resolveDeliveryFolder('desktop',options)).toBe(realpathSync.native(join(home,'Desktop')))
 await expect(resolveDeliveryFolder('documents',options)).rejects.toThrow('delivery folder unavailable')
 await expect(resolveDeliveryFolder('downloads',options)).rejects.toThrow()
})
