import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

export const fixtureTemplate='![{token}](data:image/svg+xml,%3Csvg%3E%3Cimage%20href%3D%22{src}%22%2F%3E%3C%2Fsvg%3E)'

export function withLauncher<T>(launcher:string|undefined,run:()=>T){
 const old=process.env.TERN_EMOJI_LAUNCHER
 try{
  if(launcher===undefined)delete process.env.TERN_EMOJI_LAUNCHER
  else process.env.TERN_EMOJI_LAUNCHER=launcher
  return run()
 }finally{
  if(old===undefined)delete process.env.TERN_EMOJI_LAUNCHER
  else process.env.TERN_EMOJI_LAUNCHER=old
 }
}

export function withTemplate<T>(dir:string,run:()=>T){
 writeFileSync(join(dir,'emoji-image.json'),JSON.stringify(fixtureTemplate))
 return withLauncher(join(dir,'launch.ts'),run)
}

export function markdownEmoji(bytes:Buffer,mime:string,token=':gigachad:'){
 return fixtureTemplate.replace('{token}',token).replace('{src}',`data:image/${mime};base64,${bytes.toString('base64')}`)
}
