export interface ChartCell {
 readonly text: string
}

export interface ChartTable {
 readonly raw: string
 readonly rows: readonly (readonly ChartCell[])[]
}

export type ChartSegment =
 | {readonly kind:'markdown';readonly text:string}
 | {readonly kind:'chart';readonly table:ChartTable}

export type ChartLookup = string | null | Promise<unknown>

export function hasChartTable(markdown:string):boolean
export function splitTableCharts(markdown:string,streaming:boolean):ChartSegment[]
export function lookupTableChart(table:ChartTable):ChartLookup
export function chartFence(svg:string):string
