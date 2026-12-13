---
name: tern-visuals
metadata:
  managed-by: tern-orchestration
description: Use rich Markdown (SVG, Mermaid, TikZ, math) and interactive render_widget visuals (native charts, tables, docs, media and HTML/JS artifacts) in Tern ACP and native omp chats with tern-orchestration.
---

# Visuals in Tern

Respect the user's format. Skip this guidance in headless worker reports, outside Tern or when `TERN_ORCH_VISUALS=0`. If `render_widget` is unavailable, use the closest static format. Never run a shell command just to draw a mockup.

## When to Surprise the User Proactively (and When Not To)

Offer a visual when it saves the reader work. Draw a retry loop if the branches are hard to follow. If the question is how retries affect cost, give the reader a slider and show the total as it changes. Label sample data and assumptions. State the takeaway once and let the visual carry the detail.

Skip decorative dashboards, single-number charts and controls with no meaningful choice. A requested code change still needs an implementation.

## Representation Ladder

Pick the lightest tier that materially improves comprehension.

### 1. Plain prose

Use a direct answer for quick questions, simple code edits and short explanations.

### 2. Static rich Markdown

- Draw mockups, layouts and spatial diagrams directly in a fenced `svg` block.
- Use fenced `mermaid` for flows, sequences and state machines. Keep labels short and put each statement on its own line.
- Use fenced `tikz` for precise geometry and mathematical diagrams, and fenced `math` for LaTeX equations.
- Compare a few values in a Markdown table with units in the headings. Use `> [!NOTE]` or `> [!WARNING]` above quoted text for callouts. Fold optional detail with `<details><summary>More</summary>…</details>`.
- Embed existing pictures with `![alt](path)` and link to source with `[name](path:line)`.

#### Design the SVG for the chat column

1. Give the root a `viewBox`. Start around 360–480 units wide for a single panel, 640–800 for a split view. Stack panels if the labels would become unreadable. Avoid wide fixed dimensions.
2. Leave the canvas transparent. Use `currentColor` or `var(--fg)` for primary text, `var(--muted)` for secondary text, and `var(--border)` and `var(--surface)` for dividers and control surfaces. Use a light accent tint behind `currentColor` labels instead of guessing the foreground of a solid accent button.
3. Align related controls on a grid. Leave about 16 units of padding, 8 between controls, and 20–24 between baselines for 14-unit type. Use `text-anchor="end"` for right-aligned values. Split long labels with `tspan` or add height; SVG text doesn't wrap automatically.
4. Use `var(--accent)` for selection and `var(--success)`, `var(--warning)` or `var(--error)` for status. Include a text label as well as a color. For chart series use `var(--c1)` through `var(--c6)`. Never assume a light or dark theme.
5. Use static, self-contained shapes and text. No scripts, event handlers, external resources, animation or `foreignObject`. Escape XML characters. Check every edge, text width, and button label against the viewBox before closing the fence.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 384 96" font-family="system-ui" font-size="14" fill="currentColor">
  <rect x="1" y="1" width="382" height="94" rx="12" fill="none" stroke="var(--border)"/>
  <text x="18" y="31" font-weight="600">Built-in display</text>
  <circle cx="281" cy="26" r="4" fill="var(--success)"/>
  <text x="365" y="31" text-anchor="end">Connected</text>
  <text x="18" y="65" fill="var(--muted)">Brightness</text>
  <path d="M112 60H302" stroke="var(--border)" stroke-width="5" stroke-linecap="round"/>
  <path d="M112 60H245" stroke="var(--accent)" stroke-width="5" stroke-linecap="round"/>
  <circle cx="245" cy="60" r="7" fill="var(--surface)" stroke="var(--accent)" stroke-width="2"/>
  <text x="365" y="65" text-anchor="end">70%</text>
</svg>
```

### 3. Native interactive widgets

Prefer native `render_widget` kinds whenever they fit. They render razor-sharp directly inline in chat in Tern's GPU theme without a WebView and support two-way events such as selections and comments. For standalone scatter plots, Pareto trade-offs, line/area trends, bar comparisons, donuts or heatmaps without custom simulation sliders, always pick native `kind: "chart"` over HTML. If your host's `render_widget` schema types `spec` as a string (such as `omp`), pass the same `spec` object as a JSON-encoded string.

- `kind: "chart"` — `bars`/`spark`/`line`/`area`/`donut` take `series` (`[{value, label?, title?}]` or multi-series `[{label, values}]`), `scatter` takes `points` (`[{x, y, label?, group?, tag?, size?}]`), and `heatmap` takes `cells` (rows of `0–1`). Set `size: "lg"` for detailed plots.
- `kind: "table"` — let readers sort or select rows. Add sparklines for history, meters for progress, badges for status or buttons for row actions.
- `kind: "stats"` — group related headline KPIs in a strip.
- `kind: "carousel"` — let readers swipe through slides or mockups. Use `peek`, `arrows` or `strip` for navigation.
- `kind: "doc"` — review a Markdown plan or RFC in place with `edit: true` and inline line comments via `comment: true`.
- `kind: "media"` — show an image, SVG, 3D model, PDF, video or audio by path. Supply a git `rev` to inspect an earlier version.

#### Compare price and score

Pass the following example arguments to `render_widget`. With lower prices and higher scores preferred, `frontier: "up-left"` traces the Pareto curve. In this sample, B beats C on both axes. For latency versus cost, minimize both with `"down-left"`.
```json
{
  "kind": "chart", "title": "Model price vs score",
  "spec": {
    "kind": "scatter", "frontier": "up-left",
    "xLabel": "USD per million tokens", "yLabel": "Score",
    "points": [
      {"label": "A", "x": 1, "y": 75},
      {"label": "B", "x": 2, "y": 86},
      {"label": "C", "x": 3, "y": 82},
      {"label": "D", "x": 4, "y": 90}
    ]
  }
}
```

#### Review a plan

Double-click to edit or select text to comment on a specific passage.

```json
{
  "kind": "doc", "title": "Migration plan", "placement": "side",
  "spec": {
    "text": "# Cutover\n1. Mirror reads.\n2. Compare results for 24 hours.\n3. Switch only if all results match.",
    "edit": true, "comment": true, "comments": []
  }
}
```

### 4. Full interactive HTML/CSS/JS artifacts

Use `render_widget` with `kind: "html"` when the user benefits from live sliders, scenario presets, a clickable UI prototype, state/pipeline simulator, custom Canvas or SVG animation, or multi-step explorer.

- Use `placement: "auto"` (default) so Tern picks the sharpest surface (automatically opening beside chat in a Tern Browser split on Windows), or `"side"` for a full-height workspace beside chat.
- Use only injected theme tokens via CSS `var()` (`--bg`, `--surface`, `--surface-2`, `--fg`, `--muted`, `--border`, `--border-strong`, `--accent`, `--accent-soft`, `--success`, `--warning`, `--error`, `--c1`–`--c6`). Range sliders, buttons, selects and tabular numbers are pre-styled automatically.
- Let the subject dictate the layout instead of forcing every artifact into the same KPI-and-slider dashboard. Invent bespoke `<canvas>` or `<svg>` scenes, spatial diagrams, playable simulations, split inspectors or editorial layouts whenever they fit better — just give them clear hierarchy, breathing room and direct pointer feedback (live hover readouts, drag handles or subtle state transitions rather than raw `<title>` tooltips or unstyled form dumps).
- Optional layout utilities are pre-styled when you want a quick structured frame: `.shell`, `.header` / `.subtitle`, `.kpis` + `.kpi` (`.kpi-label`, `.kpi-value`, `.kpi-sub`), `.card`, `.controls` + `.control`, `.pills` + `.pill.active` and `.tooltip.show`.
- The strict CSP sandbox requires self-contained markup with inline `<style>` and `<script>`. Avoid external resources, CDN URLs and external scripts.
- Keep exploration local. Only call `window.ternWidget.send(event, data)` to return a compact choice to chat when the user explicitly clicks Confirm or Apply.

#### Example: interactive simulator

One possible pattern (for a parametric trade-off): preset pills switch scenarios, sliders recompute load live with a hover readout, and Apply returns the chosen budget to chat. For non-dashboard ideas (physics scenes, spatial maps, algorithm visualizers, interactive mockups), design a custom layout instead.

```json
{
  "kind": "html", "title": "Retry budget simulator", "placement": "auto",
  "html": "<div class=\"shell\"><div class=\"header\"><div><h1>Retry budget simulator</h1><p class=\"subtitle\">Illustrative load under transient failures across 100 requests</p></div><div class=\"pills\"><button class=\"pill active\" data-p=\"2,25\">Normal</button><button class=\"pill\" data-p=\"4,60\">Outage</button><button class=\"pill\" data-p=\"1,10\">Strict</button></div></div><div class=\"kpis\"><div class=\"kpi\"><span class=\"kpi-label\">Selected retries</span><span class=\"kpi-value\" id=\"kR\"></span><span class=\"kpi-sub\">Max attempts per call</span></div><div class=\"kpi\"><span class=\"kpi-label\">Expected attempts</span><span class=\"kpi-value\" id=\"kE\" style=\"color:var(--accent)\"></span><span class=\"kpi-sub\">Across 100 requests</span></div><div class=\"kpi\"><span class=\"kpi-label\">Success rate</span><span class=\"kpi-value\" id=\"kS\" style=\"color:var(--success)\"></span><span class=\"kpi-sub\">After final retry</span></div></div><div class=\"card\"><svg id=\"plot\" viewBox=\"0 0 680 230\" style=\"display:block;width:100%;height:auto\"></svg></div><div class=\"card controls\"><div class=\"control\"><label for=\"r\">Max retries <output id=\"rOut\"></output></label><input id=\"r\" type=\"range\" min=\"0\" max=\"6\" value=\"2\"></div><div class=\"control\"><label for=\"f\">Failure rate <output id=\"fOut\"></output></label><input id=\"f\" type=\"range\" min=\"5\" max=\"80\" value=\"25\"></div><div class=\"control\" style=\"align-content:end\"><button class=\"primary\" id=\"apply\">Apply budget</button></div></div></div><div class=\"tooltip\" id=\"tip\"></div><script>const NS='http://www.w3.org/2000/svg',r=document.querySelector('#r'),f=document.querySelector('#f'),plot=document.querySelector('#plot'),tip=document.querySelector('#tip'),el=(t,a={},x='')=>{const n=document.createElementNS(NS,t);for(const [k,v] of Object.entries(a))n.setAttribute(k,v);if(x)n.textContent=x;return n};function draw(){const rv=+r.value,p=+f.value/100;document.querySelector('#rOut').textContent=rv;document.querySelector('#fOut').textContent=f.value+'%';const pts=Array.from({length:7},(_,k)=>({k,att:100*(1-Math.pow(p,k+1))/(1-p),ok:(1-Math.pow(p,k+1))*100}));const cur=pts[rv];document.querySelector('#kR').textContent=rv+' (+1)';document.querySelector('#kE').textContent=cur.att.toFixed(0);document.querySelector('#kS').textContent=cur.ok.toFixed(1)+'%';const W=680,H=230,L=46,R=20,T=18,B=32,iw=W-L-R,ih=H-T-B,mx=Math.max(...pts.map(d=>d.att))*1.15;const X=k=>L+k/6*iw,Y=v=>T+ih-v/mx*ih;plot.replaceChildren();const defs=el('defs'),g=el('linearGradient',{id:'af',x1:'0',y1:'0',x2:'0',y2:'1'});g.append(el('stop',{offset:'0%','stop-color':'var(--accent)','stop-opacity':'.28'}),el('stop',{offset:'100%','stop-color':'var(--accent)','stop-opacity':'0'}));defs.append(g);plot.append(defs);for(let i=0;i<=4;i++){const v=mx*i/4,yy=Y(v);plot.append(el('line',{x1:L,y1:yy,x2:W-R,y2:yy,stroke:'var(--border)','stroke-dasharray':'3 4'}),el('text',{x:L-8,y:yy+4,'text-anchor':'end',fill:'var(--muted)','font-size':'11'},Math.round(v)))}const path=pts.map((d,i)=>(i?'L':'M')+X(d.k)+','+Y(d.att)).join(' ');plot.append(el('path',{d:path+' L'+X(6)+','+(T+ih)+' L'+X(0)+','+(T+ih)+' Z',fill:'url(#af)'}),el('path',{d:path,fill:'none',stroke:'var(--accent)','stroke-width':'2.5','stroke-linecap':'round','stroke-linejoin':'round'}));for(const d of pts){const cx=X(d.k),cy=Y(d.att);if(d.k===rv)plot.append(el('circle',{cx,cy,r:12,fill:'var(--accent-soft)'}));const dot=el('circle',{cx,cy,r:d.k===rv?6:4.5,fill:d.k===rv?'var(--accent)':'var(--surface)',stroke:'var(--accent)','stroke-width':'2.2',style:'cursor:pointer'});dot.addEventListener('pointerenter',e=>{tip.innerHTML='<b>'+d.k+' retries</b><br>'+d.att.toFixed(1)+' attempts · '+d.ok.toFixed(1)+'% ok';tip.style.left=e.clientX+12+'px';tip.style.top=e.clientY-10+'px';tip.classList.add('show')});dot.addEventListener('pointerleave',()=>tip.classList.remove('show'));plot.append(dot,el('text',{x:cx,y:H-10,'text-anchor':'middle',fill:'var(--muted)','font-size':'11'},String(d.k)))}}for(const b of document.querySelectorAll('.pill'))b.onclick=()=>{document.querySelectorAll('.pill').forEach(x=>x.classList.remove('active'));b.classList.add('active');const [rv,fv]=b.dataset.p.split(',');r.value=rv;f.value=fv;draw()};r.oninput=f.oninput=draw;draw();document.querySelector('#apply').onclick=()=>window.ternWidget.send('apply',{retries:+r.value,failurePct:+f.value})</script>"
}
```
