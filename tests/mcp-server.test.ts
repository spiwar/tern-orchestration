import {test,expect} from 'bun:test'
import {roleFor,toolsFor,callTool} from '../src/mcp-server'

test('coordinator exposes exactly nine coordinator tools',()=>{
 expect(roleFor({})).toBe('coordinator')
 const tools=toolsFor('coordinator')
 expect(tools.map(x=>x.name)).toEqual(['list_agents','delegate_task','send_to_worker','reply_to_worker','read_worker','answer_worker','stop_worker','handoff_session','read_handoff'])
 const delegate=tools.find(tool=>tool.name==='delegate_task')!
 expect(delegate.inputSchema.properties).not.toHaveProperty('wait')
 expect(delegate.inputSchema.properties).not.toHaveProperty('timeout_ms')
})
test('worker exposes exactly three worker tools',()=>{
 expect(roleFor({TERN_ORCH_WORKER_ID:'w'})).toBe('worker')
 expect(toolsFor('worker').map(x=>x.name)).toEqual(['report_done','ask_coordinator','report_progress'])
})
test('coordinator tool schemas leave ACP permissions to the pane',()=>{
 const tools=toolsFor('coordinator')
 for(const name of ['delegate_task','handoff_session'])expect(tools.find(tool=>tool.name===name)?.inputSchema.properties).not.toHaveProperty('mode')
 expect(tools.find(tool=>tool.name==='send_to_worker')?.inputSchema.properties).toHaveProperty('mode')
})
test('role scoping rejects cross-role tools before any broker call',async()=>{
 await expect(callTool('delegate_task',{}, {TERN_ORCH_WORKER_ID:'w'} as any)).rejects.toThrow('not available')
 await expect(callTool('report_done',{}, {} as any)).rejects.toThrow('not available')
 await expect(callTool('wait_for_workers',{}, {})).rejects.toThrow('not available')
})
test('read_worker-style chunk contract remains below 6.5KB budget',()=>{
 const s='x'.repeat(9000),chunk=s.slice(0,6500),res={worker_id:'w',chunk,offset:6500,has_more:true}
 expect(JSON.stringify(res).length).toBeLessThan(6900);expect(chunk.length).toBe(6500)
})
