export type WorkerStatus='queued'|'running'|'done'|'failed'|'stopped';
export type WorkerOutcome='done'|'failed'|'stopped';
export type PermissionMode='full-access'|'agent-full-access'|'auto'|'agent'|'read-only';
export interface WorkerRecord{id:string;name:string;windowKey:string;pane:string;task:string;agent:string;model?:string;effort?:string;mode:PermissionMode;status:WorkerStatus;dismissed:boolean;createdAt:number;updatedAt:number;startedAt?:number;settledAt?:number;summary?:string;output?:string;error?:string;reportPath?:string;filesModified:string[];toolCount:number;tokens?:number;contextPct?:number;currentDoing?:string;acpSessionId?:string;executedModel?:string;executedEffort?:string;worktreePath?:string;worktreeBranch?:string;cwd:string}
export interface DispatchRecord{id:string;workerId:string;task:string;status:'running'|'done'|'failed'|'stopped';createdAt:number;finishedAt?:number;followUpOf?:string;clientRequestId?:string;reported:boolean}
export interface ToolEvent{id?:number;toolCallId?:string;workerId:string;dispatchId:string;label:string;state:'run'|'ok'|'err';t0:number;t1?:number;target?:string;files?:string[];output?:string}
export type ToolUpdate=Omit<ToolEvent,'id'|'state'>&{state?:ToolEvent['state']}
export interface QuestionRecord{id:string;workerId:string;dispatchId:string;question:string;options?:string[];status:'pending'|'answered'|'cancelled';answer?:string;createdAt:number;answeredAt?:number}
export interface TranscriptEntry{id?:number;workerId:string;dispatchId:string;kind:'message'|'thought'|'tool'|'report'|'system';text:string;createdAt:number;report?:Pick<ReportDoneInput,'files_modified'|'report_path'>}
export interface WorkerView{worker:WorkerRecord;dispatches:DispatchRecord[];tools:ToolEvent[];transcript:TranscriptEntry[]}
export interface WakeRecord{id:string;windowKey:string;pane:string;workerId?:string;kind:string;text:string;status:'pending'|'delivered'|'cancelled';createdAt:number;deliveredAt?:number}
export interface ReportDoneInput{outcome:WorkerOutcome;subject:string;summary:string;files_modified?:string[];report_path?:string}
export interface DelegateInput{task:string;pane?:string;cwd?:string;agent?:string;model?:string;effort?:string;mode?:PermissionMode;isolation?:'worktree'|'current';client_request_id?:string;name?:string;window_key?:string;wait?:boolean;timeout_ms?:number;quiet_grace_ms?:number}
export interface TrayWorkerSnapshot{id:string;name:string;agent:string;status:WorkerStatus;elapsedMs:number;toolCount:number;doing?:string;model?:string;effort?:string;mode?:string;tokens?:number;contextPct?:number;stats?:string;error?:string;task:string;summary?:string;output?:string;filesModified:string[];events:ToolEvent[]}
export interface HandoffToolSummary{label:string;state?:'run'|'ok'|'err';target?:string;output?:string}
export interface HandoffTurn{role:'user'|'assistant';text:string;tools?:HandoffToolSummary[]}
export interface HandoffInput{agent:string;model?:string;effort?:string;mode?:PermissionMode;placement?:'tab'|'split';brief?:string;next_step?:string;transfer_workers?:boolean;pane?:string;window_key?:string;cwd?:string;source_agent?:string;transcript?:HandoffTurn[]}
export interface HandoffRecord{id:string;sourcePane:string;sourceWindowKey:string;sourceAgent?:string;targetPane?:string;targetWindowKey?:string;targetAgent:string;targetModel?:string;targetEffort?:string;targetMode?:string;placement:'tab'|'split';cwd:string;brief?:string;nextStep?:string;transcriptPath:string;turnsIncluded:number;turnsOmitted:number;totalTurns:number;workersTransferred:string[];parentHandoffId?:string;createdAt:number}
export function now(){return Date.now()}
export function rid(prefix:string){return `${prefix}_${crypto.randomUUID().replaceAll('-','').slice(0,16)}`}
