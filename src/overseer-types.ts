export type Mode='observe'|'advise'|'steer'
export type Rule=string
export type Config={scope:'session'|'worker'|'fleet';workerId?:string;mode:Mode;cadence:'manual'|'completion'|'checkpoints'|'continuous';backend:'acp';model:string;agent:string;workspace?:true;effort?:string;maxCalls?:number}
export type ChatMessage={role:'user'|'assistant';text:string;at:number;target?:string;delivery?:string}
export type Evidence={kind:'intent'|'assignment'|'tool'|'completion'|'interrupted'|'compaction'|'permission';text?:string;tool?:string;path?:string;status?:string;key?:string;workerId?:string;dispatchId?:string;operation?:string;exitCode?:number;output?:string;at?:number}
export type Usage={calls:number;tokens:number;cost:number|null;latencyMs:number;costUnknown?:boolean;tokensUnknown?:boolean}
export type Finding={rule:Rule;message:string;evidence:string;workerId?:string;dispatchId?:string}
export type Decision=Finding & {id:string;coordinatorId:string;operation?:string;revision:number;generation:number;at:number;model:string;action:string;usage:Usage}
export type Snapshot={coordinatorId:string;generation:number;pane:string;provider:string;workers:{id:string;name:string}[];state:string;config?:Config;usage:Usage;history:Decision[];pendingCount?:number;error?:string;delivery?:string}
export type Action={action:'configure'|'pause'|'resume'|'disable'|'review'|'dismiss'|'send'|'interrupt';coordinatorId:string;generation:number;config?:Config;id?:string;text?:string;confirmed?:boolean}
export type ReadTranscript=(input:{target:string;view?:'transcript'|'tools';offset?:number;dispatchId?:string})=>Promise<unknown>
