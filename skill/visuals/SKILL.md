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
- Compare a few values in a Markdown table with units in the headings (exact `high`, `medium` or `low` cells draw severity pills).
- Structure rich replies with Tern's native Markdown directives: callouts (`> [!NOTE]`/`[!TIP]`/`[!WARNING]`/`[!CAUTION]`/`[!INSIGHT]` or `:::insight Title … :::`), folds (`:::details Summary … :::` or `<details><summary>More</summary>…</details>`), tabs (`:::tabs` with `:::tab Title … :::`), equal-width columns (`:::columns` with `:::column Title … :::`), `[INFERENCE]` pills for inferred claims, and fenced `diff` blocks (which render side-by-side where wide).
- Embed existing pictures with `![alt](path)` and write clickable file paths with a directory or line (`dir/file.ext`, `[name](path:line)` — bare filenames like `clip.mp4` do not auto-link).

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

- `kind: "chart"` — `bars`/`spark`/`line`/`area`/`donut` take `series` (`[{value, label?, title?}]` or multi-series `[{label, values}]` with category `labels`; add `stacked: true` on `bars`, or `yLog: true` on `bars`/`line`/`area` for positive log scales), `scatter` takes `points` (`[{x, y, label?, group?, tag?, size?}]`), and `heatmap` takes `cells` (rows of `0–1`). Set `size: "lg"` for detailed plots.
- `kind: "table"` — let readers sort or select rows. Add sparklines for history, meters for progress, badges for status or buttons for row actions.
- `kind: "stats"` — group related headline KPIs in a strip.
- `kind: "carousel"` — let readers swipe through slides or mockups. Use `peek`, `arrows` or `strip` for navigation.
- `kind: "doc"` — review a Markdown plan or RFC in place with `edit: true` and inline line comments via `comment: true`.
- `kind: "media"` — show a video, audio, image, SVG, 3D model or PDF by path (`spec: {path}`, optional git `rev`). Proactively render newly produced or compared video/audio/PDF/3D outputs inline instead of only listing their filenames.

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

Use `render_widget` with `kind: "html"` when the user benefits from live controls, scenario presets, a clickable UI prototype, state/pipeline simulator, custom Canvas or SVG animation, or multi-step explorer.

- Use `placement: "auto"` (default) so Tern picks the sharpest surface (automatically opening beside chat in a Tern Browser split on Windows), or `"side"` for a full-height workspace beside chat.
- Use injected theme tokens via CSS `var()` (`--bg`, `--surface`, `--surface-2`, `--fg`, `--muted`, `--border`, `--border-strong`, `--accent`, `--accent-soft`, `--success`, `--warning`, `--error`, `--c1`–`--c6`). Range sliders, buttons, selects and tabular numbers are pre-styled automatically.
- Let the subject dictate the layout: bespoke `<canvas>` or `<svg>` scenes, spatial diagrams, playable simulations, split inspectors or interactive prototypes — with clear hierarchy, breathing room and direct pointer feedback (live hover readouts, drag handles or crisp state transitions).
- Optional pre-styled utilities are available when you want a structured frame: `.shell`, `.header`/`.subtitle`, `.card`, `.kpis`/`.kpi`, `.controls`/`.control`, `.pills`/`.pill.active` and `.tooltip.show`.
- Strict CSP requires self-contained markup with inline `<style>` and `<script>` (no external URLs or CDN scripts).
- Keep exploration local; call `window.ternWidget.send(event, data)` only when the user clicks an explicit action (such as Apply or Confirm) to return a compact choice to chat.

```json
{
  "kind": "html", "title": "Interactive widget", "placement": "auto",
  "html": "<style>main{display:grid;gap:12px;color:var(--fg)}</style><main><canvas id=\"scene\" width=\"640\" height=\"320\"></canvas><button class=\"primary\" id=\"apply\">Apply</button></main><script>document.querySelector('#apply').onclick=()=>window.ternWidget?.send('apply',{selected:true})</script>"
}
```
