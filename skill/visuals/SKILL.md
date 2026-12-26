---
name: tern-visuals
metadata:
  managed-by: tern-orchestration
description: Advanced Tern Markdown and SVG syntax, renderer limits, and render_widget schemas for charts, tables, documents, media and interactive HTML.
---

# Visuals in Tern

For user-facing Tern chat only. Skip for headless completion reports, project files or `TERN_ORCH_VISUALS=0`. Use Markdown for static output and as the fallback when `render_widget` is unavailable. Prefer native widgets over HTML for charts, interactive tables, documents and media.

## Choose the presentation

- **Diagrams:** fenced `mermaid` for flows, dependencies, sequences, states and timelines; fenced `svg` for layouts, mockups and custom geometry; `tikz` only for precise mathematical geometry. Don't wrap a static diagram or image in HTML.
- **Exact values vs plots:** Markdown tables for exact values; `render_widget` `table` (`selectable`, `sortable`) for interactive rows; `kind: "chart"` for trends, distributions and Pareto comparisons. Don't chart the same numbers twice.
- **Automatic table charts (AutoGraph):** in main ACP coordinator replies, eligible Markdown tables keep their original rows and get a local automatic SVG chart immediately after the table once streaming finishes. Don't add a duplicate manual chart for the same numbers; use `render_widget` for specialized or interactive charts and tables. Worker replies, headless reports and `TERN_ORCH_AUTOGRAPH=0` are left unchanged. Charts are generated locally with no extra model calls.
- **Comparisons:** `::::tabs` for alternatives, before/after or light/dark screenshots; `#gh-dark-mode-only` / `#gh-light-mode-only` image pairs when only one screenshot should show; `kind: "media"` for video, audio, PDF, 3D and linked pan/zoom comparisons.
- **Existing pages vs new interactivity:** a standalone `<iframe ...>` for an existing local file the native WebView can render, including temp files and files without an `.html` suffix, or a trusted HTTP(S) page, used directly when no widget feedback or sandboxing is needed; `render_widget` `kind: "html"` for file-free, self-contained HTML, interactive UI design comparisons, agent feedback or a dedicated side panel.

## Markdown edge cases

- Severity dots appear only on unformatted `high`, `medium` or `low` body cells, case-insensitively.
- Swatches accept 3, 6 or 8 hex digits. Backtick numeric shorthand (`#123`) to distinguish it from an issue number. Commit chips require 7–40 lowercase hex characters, both letters and digits, in a code span outside a link.
- File chips need a directory or line. Ranges and anchors work: `src/file.ts:42-48`, `src/file.ts#L42`, `[name](path:line)`. Citation chips take 1–3 digits and don't generate a bibliography.

### Worker and job mentions

In ACP coordinator prose, reference known workers and jobs with explicit `agent://<workerId>` or `proc://<uniqueJobId>` URIs (the unique worker or job ID, not a bare name or display label). The host converts them into native marks.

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

Preview newly produced or compared video, audio, PDF and 3D files inline with `kind: "media"` rather than just listing paths. Pass file `path` and optional Git `rev`. Images and SVG work too. Share `link` on one surface to sync pan and zoom; use this for linked before/after media instead of separate previews:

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

### Standalone iframe previews

For an existing page in an ACP reply, put a standalone line like `<iframe src="preview.html" title="Design review" height="360"></iframe>` outside code blocks. No MCP call is needed. It loads any local file the native WebView can render, including temp files and files without an `.html` suffix, or a trusted HTTP(S) URL without credentials. Relative paths resolve against the worker's or chat's working directory; absolute paths, `file://` URLs, symlinks, and paths with query or fragment are accepted. Unsafe schemes, credentials and UNC paths are rejected. Don't embed untrusted pages.

- Quote attributes; `src`, `width`, `height` and `title` are used. Omit `width` and `height`, or pass an invalid value, to use native Tern sizing. Both accept `px`, `%`, `vw`, `vh`, `ch` and `em`; dimensions aren't clamped, and there's no count or size limit per Markdown block. `sandbox`, `csp`, `credentialless` and `srcdoc` turn the embed into a link.
- Unsupported hosts, `TERN_ORCH_EMBEDS=0`, and streaming output render a link instead (or a pending caption for an incomplete tag). Completed previews load automatically once visible, take the keyboard on click, and return it on Escape. An unfocused page goes idle after 30 s (keeping a still or a Click to load card); click to reload. Hosts without a web view get a link.
- Standalone iframes have no `window.ternWidget` bridge and are not sandboxed like HTML widgets: their own scripts and network requests run normally. Set `TERN_ORCH_EMBEDS=0` to disable embedding and render links instead.
- Prefer a direct inline iframe for existing local pages or trusted HTTP(S) pages when you don't need widget controls, feedback or sandboxing. Use `render_widget` instead for native controls, feedback to the agent, self-contained HTML without creating a file, or a dedicated side panel.

### Sandboxed HTML widgets

Use `kind: "html"` only for interactive prototypes, UI design comparisons, scenario controls, simulations, Canvas, SVG animation or multi-step explorers where interactivity or browser-only rendering materially helps. Never wrap a static image or SVG in `kind: "html"` solely for display. Default `placement: "auto"` opens a Browser split on Windows; `"side"` requests full height.

- Self-contained inline `<style>` and `<script>` only. The widget CSP is `default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'self'; form-action 'none'; base-uri 'none'`: external URLs, CDNs, remote images and form submission are blocked. Use buttons or inputs with `window.ternWidget.send` instead of forms.
- Limits: `html` up to 512 KB; `spec` up to 256 KB; `title` 1–200 characters; `summary` up to 500; `height` 120–500 (default 360); native `view` trees up to 32 levels and 2,000 nodes.
- Use CSS `var()` with the SVG tokens plus `--bg`, `--surface-2`, `--border-strong`, `--accent-soft`. Sliders, buttons, selects and tabular numbers are pre-styled.
- Helpers: `.shell`, `.header`/`.subtitle`, `.card`, `.kpis`/`.kpi`, `.controls`/`.control`, `.pills`/`.pill.active`, `.tooltip.show`.
- Give direct hover, drag or state feedback. Keep exploration local. `window.ternWidget.send(event, data)` posts an event to the agent and returns a promise; send only compact choices on an explicit Apply or Confirm button, never on every input change.
- Native widget events: button cells send their `act`; `sortable: true` emits `sort` with `{col, dir}` (the host reorders and resends rows with updated `sort`); `selectable: true` emits row selection; commentable docs emit edit and comment events.

```json
{"kind":"html","title":"Choose a limit","html":"<input id='limit' type='range' aria-label='Limit'><button id='apply'>Apply</button><script>document.querySelector('#apply').onclick=()=>window.ternWidget?.send('apply',{limit:document.querySelector('#limit').valueAsNumber})</script>"}
```
