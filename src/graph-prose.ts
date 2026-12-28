import {autoGraph} from './auto-graph'
import {matchesChart} from './chart-match'

export function graphProse(text:string,streaming:boolean,charts:readonly Record<string,any>[]){
 if(!charts.length)return autoGraph(text,streaming)
 return autoGraph(text,streaming,rows=>charts.some(chart=>matchesChart(rows,chart)))
}
