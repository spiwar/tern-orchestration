---
name: tern-visuals
metadata:
  managed-by: tern-orchestration
description: Advanced Tern Markdown and SVG syntax, renderer limits, and render_widget schemas for charts, tables, documents, media and interactive HTML.
---

# Visuals in Tern

For user-facing Tern chat only. Skip for headless completion reports, project files or `TERN_ORCH_VISUALS=0`. Use Markdown for static output and as the fallback when `render_widget` is unavailable. Prefer native widgets over HTML for charts, interactive tables, documents and media.

## Markdown edge cases

- Severity dots appear only on unformatted `high`, `medium` or `low` body cells, case-insensitively.
- Swatches accept 3, 6 or 8 hex digits. Backtick numeric shorthand (`#123`) to distinguish it from an issue number. Commit chips require 7–40 lowercase hex characters, both letters and digits, in a code span outside a link.
- File chips need a directory or line. Ranges and anchors work: `src/file.ts:42-48`, `src/file.ts#L42`, `[name](path:line)`. Citation chips take 1–3 digits and don't generate a bibliography.

### Blocks

Use a longer outer delimiter for nested blocks, e.g. `::::tabs` around `:::tab Title` children. Keep markers on separate lines. Four spaces of indentation turn a marker into code.

- `:::grid`, `:::fold`, `:::timeline` and `:::metrics` alias `:::cards`, `:::details`, `:::steps` and `:::stats` respectively. `<details><summary>More</summary>…</details>` also works.
- Callouts accept `> [!NOTE] Title` with `>` on each following line. Aliases include `info` for `note`, `hint` for `tip`, `warn` for `warning`, and `danger` or `error` for `caution`.
- In `:::tree`, the first paragraph labels the node and the first nested list supplies its children.
- `:::steps` also accepts `[x]`, `[!]` and `[ ]` for done, failed and pending. Leave a space after each marker. Ordinary task boxes aren't interactive controls.
- `:::stats` also accepts `->`. Keep spaces around the arrow and `·`. `1200 ms → 900 ms` yields −25%; `1,200 ms → 900 ms` doesn't. A zero baseline, mismatched units or a change that rounds to zero hides the percentage.

### Images

Relative paths resolve against the Markdown node's working directory or the pane's directory. `<img>` accepts bare pixels, `px`, `%`, `vw`, `vh`, `ch` and `em`. Percentage width refers to the column, percentage height to the window. Setting both dimensions fits the image inside the box without stretching.

To show only the screenshot matching the reader's theme, put these on separate lines:

```markdown
![Dark](dark.png#gh-dark-mode-only)
![Light](light.png#gh-light-mode-only)
```

### Math and fences

- LaTeX: `$…$`, `\(…\)` inline; `$$…$$`, `\[…\]`, `math` or math-only `tex`/`latex` fences for display. Emphasis: `\textcolor{teal}{x}`, `{\color{teal}x+y}`, `\colorbox{yellow}{$x$}`, `\fcolorbox{teal}{white}{$x$}`, `\boxed`, `\cancel`, `\bcancel`, `\xcancel`, `\underbrace`, `\overbrace`.
- `mermaid`: short labels, one statement per line. Flowcharts, sequence, state, class, ER, C4, architecture, block, requirement, Git graphs, Gantt, timelines, journeys, Kanban, mindmaps, pie, quadrant, XY, Sankey, radar, treemap, packet. Use `tikz` for precise geometry.
- `diff src/file.ts` or `patch src/file.ts`: the second word names the first file. Include real `+`/`-` lines or a hunk header. Use `---`/`+++` paths for multiple files. Side by side when space allows.
- `tikz`: use `\begin{tikzpicture}` … `\end{tikzpicture}` for precise paths, nodes and labels. Avoid package-dependent `pgfplots`, `tikz-cd` and `circuitikz`. Mermaid, TikZ and math may look like code until the closing fence arrives.
- Use `sh`, `shell`, `bash` or `zsh` only for commands intended to run: the host can offer a Run button. Use `text` for logs and illustrative output.
- Text 3D models: `obj`, `ply`, `stl`, `gltf`, `usd`, `usda`, `wrl`, `vrml`, `x3dv`. Keep buffers and textures self-contained, e.g. data URIs in glTF. Use `media` for binary or existing files.

### Static `svg` layouts and mockups

- Aim for a `viewBox` width of 360–480 for one panel or 640–800 for two. Stack rather than shrink. Allow 16 units of padding, 8-unit gaps and 20–24 units between baselines. Right-align numbers with `text-anchor="end"` and wrap labels manually with `tspan`.
- For selected controls, tint `var(--surface)` lightly with `var(--accent)` behind `currentColor` labels. Pair status colors with text. Escape XML and keep the drawing self-contained.

```svg
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 384 56" font-family="system-ui" font-size="14" fill="currentColor">
  <rect x="1" y="1" width="382" height="54" rx="10" fill="var(--surface)" stroke="var(--border)"/>
  <text x="16" y="33">Built-in display</text>
  <circle cx="276" cy="28" r="4" fill="var(--success)"/>
  <text x="368" y="33" text-anchor="end">Connected</text>
</svg>
```

## Native `render_widget`

Pass `kind`, short `title` and object `spec`. JSON-encode `spec` once if the host expects a string. Native widgets inherit the theme and emit events. Use `placement: "side"` for full height.

### Tables

Use column objects with unique `id` and `head`, and row objects with unique `id` and `cells` keyed by column ID. Flat arrays of strings or positional values can silently disappear. Give essential columns higher `priority` so they stay visible on narrow screens.

```json
{"kind":"table","title":"Build results","spec":{
  "cols":[{"id":"job","head":"Job","priority":2},{"id":"state","head":"Status","priority":1},{"id":"time","head":"Duration (s)"}],
  "rows":[
    {"id":"a","cells":{"job":"Compile","state":{"badge":{"text":"Passed","tone":"success"}},"time":{"spark":{"values":[12,10,9]}}}},
    {"id":"b","cells":{"job":"Test","state":{"badge":{"text":"Failed","tone":"error"}},"time":{"spark":{"values":[18,21,20]}}}}
  ]
}}
```

Use `selectable: true` for row selection. Other cell forms include `{"meter":{"value":0.75}}` and `{"button":{"text":"Review","act":"review"}}`. A `sortable: true` header moves the indicator and emits `sort` with `{col, dir}`; the host must reorder and resend the rows with updated `sort`. Pre-sort one-off tables.

### Other widgets

- `kind: "stats"`: `items: [{label: "Requests", value: "240"}]`.
- `kind: "carousel"`: native nodes in `slides`; `variant` is `peek`, `arrows` or `strip`.
- `kind: "doc"`: Markdown `text`. Double-click to edit, select passages to comment when enabled:

```json
{"kind":"doc","title":"Migration plan","placement":"side",
 "spec":{"text":"# Cutover\n1. Mirror reads.\n2. Compare results before switching.","edit":true,"comment":true,"comments":[]}}
```

### Native views and media

`kind: "view"` takes one root node `{k,p,c}`: kind, optional props, optional child array. IDs are assigned automatically. Limit: 32 levels, 2,000 nodes.

The table lists allowed kinds, not their props. Check unfamiliar `p` fields and events in the [Tern SDK Elements reference](https://docs.stencil.so/tern/elements/index.html). If unavailable, use a documented example or Markdown rather than guessing.

| Group | Allowed kinds |
| --- | --- |
| Layout | `col`, `row`, `card`, `section`, `rule`, `spacer`, `split`, `scroll`, `empty` |
| Content | `text`, `md`, `doc`, `code`, `diff`, `math` |
| Data | `kv`, `stats`, `table`, `tree`, `json`, `badge`, `kbd`, `icon`, `avatar`, `avatars`, `media`, `carousel` |
| Navigation | `list`, `item`, `tabs`, `menu`, `menubar`, `nav`, `breadcrumb`, `pager` |
| Motion | `spinner`, `shimmer`, `skeleton`, `elapsed`, `rate`, `progress`, `meter`, `chart` |
| Controls | `button`, `buttons`, `select`, `switch`, `slider`, `calendar`, `date`, `field`, `checklist` |

Use `strike` in a `text` node’s `p.spans` for superseded values, e.g. `[{"t":"5 days","s":"strike"}," 3 days"]`. It keeps the span’s text color. Leave critical error and status labels unstruck.

Clickable `diff`: put the unified patch in `p.text` and an action name in `p.actions.line`. Events include `side` (`old` or `new`) and applicable 1-based `old`/`new` line numbers.

Preview newly produced or compared video, audio, PDF and 3D files inline with `kind: "media"` rather than just listing paths. Pass file `path` and optional Git `rev`. Images and SVG work too. Share `link` on one surface to sync pan and zoom:

```json
{"kind":"view","title":"Header before and after","spec":{"k":"row","c":[
  {"k":"media","p":{"path":"assets/header.png","rev":"HEAD","link":"header","grow":1}},
  {"k":"media","p":{"path":"assets/header.png","link":"header","grow":1}}
]}}
```

### Charts

Use native `kind: "chart"` over HTML for standalone plots, including Pareto comparisons. Reserve HTML for custom behavior such as simulation sliders. Set `spec.kind` to the plot type, `summary` to the takeaway, `size: "lg"` for detail. In a view use the same props in `p`.

- `bars`, `spark`, `line`, `area`, `donut`: `series: [3,5,8]` or objects with `value`, optional `label` and tooltip `title`. Use `unit` except on sparks. Donut `total` overrides the center sum; `caption` goes below.
- `bars`, `line`, `area`: multiple series share `labels` by index, e.g. `series: [{label:"A",values:[3,5]},{label:"B",values:[4,7]}]`. Bars group unless `stacked: true`. `yLog: true` plots positive values only.
- Those three and `spark` accept dashed targets: `marks: [{value:80,tone:"warning",title:"Budget"}]`.
- `heatmap`: `cells` matrix of 0–1 intensities and matching tooltip strings in `tips`.
- `scatter`: `points` with `x`, `y`, optional `label`, `group`, `tag`, `size`, `title`. Set `xLabel`/`yLabel`, `xUnit`/`yUnit`, `xLog: true` for positive x. Pareto `frontier` dims dominated points: `up-left` favors lower cost and higher score, `down-left` minimizes both; also `up-right`, `down-right`.

```json
{"kind":"chart","title":"Price vs score","spec":{"kind":"scatter","frontier":"up-left",
 "xLabel":"USD per million tokens","yLabel":"Score","points":[
  {"label":"A","x":1,"y":75},{"label":"B","x":2,"y":86},{"label":"C","x":3,"y":82}]}}
```

## Interactive HTML/CSS/JS

Use `kind: "html"` only for interactive prototypes, scenario controls, simulations, Canvas, SVG animation or multi-step explorers where interactivity or browser-only rendering materially helps. Never wrap a static image or SVG in `kind: "html"` solely for display. Default `placement: "auto"` opens a Browser split on Windows; `"side"` requests full height.

- Self-contained inline `<style>` and `<script>` only. CSP blocks external URLs and CDNs.
- Use CSS `var()` with the SVG tokens plus `--bg`, `--surface-2`, `--border-strong`, `--accent-soft`. Sliders, buttons, selects and tabular numbers are pre-styled.
- Helpers: `.shell`, `.header`/`.subtitle`, `.card`, `.kpis`/`.kpi`, `.controls`/`.control`, `.pills`/`.pill.active`, `.tooltip.show`.
- Give direct hover, drag or state feedback. Keep exploration local. Only send compact choices to chat on explicit Apply or Confirm via `window.ternWidget.send(event, data)`.

```json
{"kind":"html","title":"Choose a limit","html":"<input id='limit' type='range' aria-label='Limit'><button id='apply'>Apply</button><script>document.querySelector('#apply').onclick=()=>window.ternWidget?.send('apply',{limit:document.querySelector('#limit').valueAsNumber})</script>"}
```
