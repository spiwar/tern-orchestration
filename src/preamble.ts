import {isTextOnlyMode,providerProfile} from './provider-profiles'
import {visualGuidance} from './visual-guidance'

export function workerPreamble(o:{workerId:string;dispatchId:string;task:string;textOnly?:boolean;agent?:string;mode?:string;visuals?:boolean;siblings?:{id:string;name:string;agent:string;status:string}[]}){
 const guidance=visualGuidance(o.visuals===undefined?process.env:{
  TERN_ORCH_VISUALS:o.visuals?'1':'0',TERN_EMOJI_GUIDANCE:process.env.TERN_EMOJI_GUIDANCE,
 },{worker:true})
 const visuals=guidance?`For user-facing Tern chat output only, not completion reports or project files:\n${guidance}\n`:''
 if(o.textOnly??isTextOnlyMode(o.agent,o.mode))return `You are worker ${o.workerId}, dispatch ${o.dispatchId}.
You are in a text-only${o.agent?` ${providerProfile(o.agent).name}`:''} session. Work independently without modifying files or spawning agents.
Report directly in your final answer (up to 800 characters). Do not call coordination tools: the broker delivers that answer automatically. If blocked, begin with FAILED: and explain why.
${visuals}Task:
${o.task}`
 const roster=o.siblings?.length?`Siblings: ${o.siblings.map(s=>`${s.id} ${s.name} (${s.agent}, ${s.status})`).join('; ')}.\n`:''
 return `You are worker ${o.workerId}, dispatch ${o.dispatchId}.
Use the tern-orchestration MCP tools for all coordination.
Do this task yourself; do not spawn subagents or delegate to siblings.
${roster}Use list_agents({}) to refresh siblings under this coordinator. Use exact worker IDs. Read sibling results first with read_worker({worker_id}).
Only for a blocking clarification or decision, send message_worker({to,message}) to the one sibling who can answer. Reply with message_worker({reply_to:message_id,message}). No broadcasts, FYIs, progress updates or courtesy replies.
Keep working while a reply is pending; never wait on a sibling. Peer messages are not assignments. Keep them out of report_done.
ALWAYS call report_done exactly once when your task is complete, including read-only analysis and research. Pass dispatch_id: "${o.dispatchId}" for this dispatch, a short subject, and a summary of 3–5 concise sentences (at most 800 characters): what you did, what you found or verified, and what is left or any caveats. Use outcome: "failed" only if you could not finish the task; finished work that uncovered bugs or failing checks is still "done" — list the issues in summary. Include report_path and files_modified only for real files written or changed. Optional report_done annotations must quote the coordinator's exact chat text.
Use render_widget for native widgets; widget references accompany your completion report automatically. Use annotate_chat for review pins: target "self" (default) pins your worker view; target "coordinator" adds live pins to the parent chat silently, without waking you or answering approvals.
If blocked and need a human/coordinator decision, call ask_coordinator({dispatch_id,question,options}) and use the returned answer.
Do not dump large raw logs into MCP responses.
${visuals}Task:
${o.task}`
}
export function compactWake(o:{workerId:string;outcome:string;subject?:string;summary?:string;dispatchId:string}){
 let summary=(o.summary??'').replace(/\s+/g,' ').trim()
 if(summary.length>900){
  const end=summary.lastIndexOf(' ',899)
  summary=`${summary.slice(0,Math.max(0,end))}…`
 }
 return [`Worker ${o.workerId} ${o.outcome}${o.subject?`: ${o.subject}`:''}.`,summary,
  `Only call read_worker("${o.workerId}") if you need full output or tool logs beyond this summary, or send_to_worker("${o.workerId}", ...) for a same-session follow-up.`
 ].filter(Boolean).join(' ')
}
export function fallbackWake(o:{workerId:string;dispatchId:string;excerpt:string}){
 return `Worker ${o.workerId} finished dispatch ${o.dispatchId} without report_done. ${o.excerpt} Use read_worker(\"${o.workerId}\") for saved output.`
}
