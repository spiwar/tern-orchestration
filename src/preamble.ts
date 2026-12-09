export function workerPreamble(o:{workerId:string;dispatchId:string;task:string}){
 return `You are worker ${o.workerId}, dispatch ${o.dispatchId}.
Use the tern-orchestration MCP tools for all coordination.
ALWAYS call report_done exactly once when your task is complete, including read-only analysis and research. Pass dispatch_id: "${o.dispatchId}" for this dispatch, outcome: "done" (or "failed"), a short subject, and a summary of 3–5 sentences and at most 800 characters. Include report_path if you wrote a longer report, and files_modified if you changed files.
If blocked and need a human/coordinator decision, call ask_coordinator({dispatch_id,question,options}) and use the returned answer.
Do not dump large raw logs into MCP responses.
Task:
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
