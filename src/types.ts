import type {BackgroundJob} from './background-jobs'
import type {WidgetSpec} from './widget-nodes'
import type {AnnotationInput} from './annotations'

export type WidgetKind = 'html' | 'chart' | 'table' | 'stats' | 'carousel' | 'doc' | 'media' | 'view'
export type WidgetPlacement = 'inline' | 'side' | 'auto'
export interface WidgetRecord {
 id: string
 coordinatorId?: string
 pane: string
 windowKey: string
 kind: WidgetKind
 title: string
 summary?: string
 placement: WidgetPlacement
 height?: number
 url?: string
 htmlPath?: string
 spec?: Record<string, any>
 actionToken?: string
 createdAt: number
 workerId?: string
 dispatchId?: string
 promoted?: boolean
 generation?: number
 brokerEpoch?: string
}
export type WorkerStatus='queued'|'running'|'done'|'failed'|'stopped';
export type NativeAgent={id:string;name:string;status:'running'|'queued';model?:string;doing?:string;startedAt?:number;toolCount?:number}
export type WorkerOutcome='done'|'failed'|'stopped';
export type NormalizedPermissionMode='full-access'|'auto'|'accept-edits'|'ask'|'read-only';
export type PermissionMode=NormalizedPermissionMode|'agent-full-access'|'agent';
export function normalizePermissionMode(mode:PermissionMode):NormalizedPermissionMode
export function normalizePermissionMode(mode:unknown):NormalizedPermissionMode|undefined
export function normalizePermissionMode(mode:unknown):NormalizedPermissionMode|undefined{
 switch(mode){
  case 'full-access':case 'agent-full-access':return 'full-access'
  case 'auto':case 'accept-edits':case 'read-only':return mode
  case 'ask':case 'agent':return 'ask'
 }
}
export type CatalogModel={id:string;name?:string;efforts?:string[]}
export type AgentCatalogEntry={agentId:string;models:CatalogModel[];efforts:string[];modes:string[];capabilities:{loadSession?:boolean;fork?:boolean};updatedAt:number}
export type PlanStep={content:string;status:'pending'|'in_progress'|'completed';priority?:string}
export type ToolDiff={path:string;oldText?:string;newText?:string}
export interface CoordinatorBinding{id:string;provider:string;sessionId?:string;pane:string;windowKey:string;connection:string;generation:number;readOnly:boolean;cwd?:string;model?:string}
export type CoordinatorSummary=Pick<CoordinatorBinding,'id'|'provider'|'sessionId'|'generation'|'cwd'|'model'>&{pane?:string;windowKey?:string;state:'attached'|'detached'|'unbound';activeCount:number;waitingCount:number;unreadCount:number;interruptedCount:number;viewers:string[]}
export interface PeerSession{id:string;name:string;provider:string;model?:string;cwd?:string;mode?:NormalizedPermissionMode}
export interface PeerMessageRecord{id:string;threadId:string;hop:number;fromCoordinatorId:string;toCoordinatorId:string;replyTo?:string;body:string;createdAt:number}
export interface MessageSessionInput{to?:string;message:string;reply_to?:string;client_request_id?:string}
export type WorkerImage={id:string;name:string;mime:string;data:string;width:number;height:number}
export type WorkerThumbnail={id:string;mime:string;width:number;height:number;sourceHash:string;path:string}
export type WorkerPin=Required<AnnotationInput>&{workerId:string;dispatchId:string;target:'self'|'coordinator';workerName:string}
export type PlanRequest={questionId:string;dispatchId:string;document:string}
export interface WorkerRecord{supportsImages?:boolean;id:string;name:string;windowKey:string;pane:string;task:string;agent:string;model?:string;effort?:string;mode:PermissionMode;status:WorkerStatus;dismissed:boolean;createdAt:number;updatedAt:number;startedAt?:number;settledAt?:number;interruptedAt?:number;summary?:string;output?:string;error?:string;reportPath?:string;filesModified:string[];toolCount:number;tokens?:number;contextPct?:number;currentDoing?:string;acpSessionId?:string;executedModel?:string;executedEffort?:string;worktreePath?:string;worktreeBranch?:string;cwd:string;plan?:PlanStep[];currentMode?:string;sessionTitle?:string;coordinatorId?:string}
export type DispatchUsage={tokens?:number;inputTokens?:number;outputTokens?:number;cost?:number;currency?:string}
export interface DispatchRecord{images?:WorkerImage[];id:string;workerId:string;task:string;status:'running'|'done'|'failed'|'stopped';createdAt:number;finishedAt?:number;followUpOf?:string;clientRequestId?:string;reported:boolean;usage?:DispatchUsage}
export type ToolReview={action?:string;status?:string;risk?:string;authorization?:string;rationale?:string}
export type ToolDetails={
 changes?:{added:number;removed:number}
 truncated?:boolean
 totalChars?:number
 rawOutput?:unknown
 content?:unknown
 locations?:{path:string;line?:number;endLine?:number}[]
 startLine?:number
 intent?:string
 commandTruncated?:boolean
 review?:ToolReview
}
export interface ToolEvent extends ToolDetails{id?:number;toolCallId?:string;workerId:string;dispatchId:string;label:string;state:'run'|'ok'|'err'|'cancelled';t0:number;t1?:number;target?:string;files?:string[];output?:string;kind?:string;diffs?:ToolDiff[];cwd?:string;exitCode?:number;thumbnail?:WorkerThumbnail}
export type ToolUpdate=Omit<ToolEvent,'id'|'state'|'thumbnail'>&{state?:ToolEvent['state'];outputMode?:'snapshot'|'delta'}
export type QuestionValue=string|number|boolean
export type QuestionField={
 id:string;title:string;description?:string;type:string;required:boolean;multi:boolean
 enum?:QuestionValue[];oneOf?:{const:QuestionValue;title?:string}[]
 minimum?:number;maximum?:number;minLength?:number;maxLength?:number;minItems?:number;maxItems?:number
 items?:Omit<QuestionField,'id'|'title'|'required'|'multi'>
}
export interface QuestionRecord{id:string;workerId:string;dispatchId:string;question:string;kind?:'permission'|'question';options?:string[];fields?:QuestionField[];status:'pending'|'answered'|'cancelled';answer?:string;createdAt:number;answeredAt?:number}
export type Compaction={id?:string;chunk:boolean;status?:string}
export type WorkerPeerMessage={id:string;from:string;fromName:string;to:string;toName:string;body:string;at:number;replyTo?:string;automatic?:boolean}
export interface TranscriptEntry{id?:number;afterToolId?:number;workerId:string;dispatchId:string;kind:'message'|'thought'|'tool'|'report'|'system'|'peer';text:string;createdAt:number;report?:Pick<ReportDoneInput,'files_modified'|'report_path'>;compaction?:Compaction}
export type QueuedWorkerMessage={images?:WorkerImage[];id:string;workerId:string;task:string;status:'queued'|'delivered'|'cancelled';createdAt:number;deliveredAt?:number;dispatchId?:string}
export type FollowUpMode='queue'|'steer'|'steer_after_tool'|'interrupt'
export type PendingSteer={state:'waiting_for_tool'|'interrupting';tool?:string}
export interface WorkerView{planRequest?:PlanRequest;worker:WorkerRecord&{pendingSteer?:PendingSteer};dispatches:DispatchRecord[];tools:ToolEvent[];transcript:TranscriptEntry[];plan?:PlanStep[];queuedMessages?:QueuedWorkerMessage[];questions?:QuestionRecord[];widgets?:WidgetSpec[];annotations?:WorkerPin[]}
export interface WakeRecord{id:string;windowKey:string;pane:string;workerId?:string;coordinatorId?:string;kind:string;text:string;status:'pending'|'delivered'|'cancelled';createdAt:number;deliveredAt?:number}
export interface ReportDoneInput{outcome:WorkerOutcome;subject:string;summary:string;files_modified?:string[];report_path?:string;annotations?:import('./annotations').AnnotationInput[]}
export interface DelegateInput{task:string;pane?:string;cwd?:string;agent?:string;model?:string;effort?:string;mode?:PermissionMode;isolation?:'worktree'|'current';client_request_id?:string;name?:string;window_key?:string;quiet_grace_ms?:number}
export interface TrayWorkerSnapshot{pendingSteer?:PendingSteer;supportsImages?:boolean;jobs?:BackgroundJob[];waiting?:boolean;retryDispatchId?:string|null;dispatchId?:string;id:string;name:string;agent:string;status:WorkerStatus;elapsedMs:number;createdAt?:number;startedAt?:number;activityAt?:number;toolCount:number;doing?:string;model?:string;effort?:string;mode?:string;tokens?:number;contextPct?:number;cost?:number;stats?:string;error?:string;task:string;summary?:string;output?:string;filesModified:string[];events:ToolEvent[];planDone?:number;queuedCount?:number}
export interface HandoffToolSummary{label:string;state?:'run'|'ok'|'err';target?:string;output?:string}
export interface HandoffTurn{role:'user'|'assistant';text:string;tools?:HandoffToolSummary[]}
export interface HandoffInput{agent:string;model?:string;effort?:string;mode?:PermissionMode;placement?:'tab'|'split';brief?:string;next_step?:string;transfer_workers?:boolean;pane?:string;window_key?:string;cwd?:string;source_agent?:string;transcript?:HandoffTurn[];client_request_id?:string}
export type HandoffState='prepared'|'launching'|'verified'|'committed'|'delivered'|'failed'
export interface HandoffRecord{id:string;sourcePane:string;sourceWindowKey:string;sourceAgent?:string;sourceCoordinatorId?:string;targetPane?:string;targetWindowKey?:string;targetCoordinatorId?:string;targetAgent:string;targetModel?:string;targetEffort?:string;targetMode?:string;placement:'tab'|'split';cwd:string;brief?:string;nextStep?:string;transcriptPath:string;turnsIncluded:number;turnsOmitted:number;totalTurns:number;workersTransferred:string[];parentHandoffId?:string;state?:HandoffState;error?:string;createdAt:number}
export function now(){return Date.now()}
export function rid(prefix:string){return `${prefix}_${crypto.randomUUID().replaceAll('-','').slice(0,16)}`}
