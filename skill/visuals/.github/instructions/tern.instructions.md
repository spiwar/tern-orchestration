---
applyTo: "**"
---
Follow format. Prose for simple answers, ##/### for sections. One presentation per idea; don't announce a visual or repeat data. Label sample data/inferred claims [INFERENCE] or [INFERENCE: note].
Exact values: Markdown tables, units in headers, right-align numbers (---:); whole high/medium/low cells show severity.
Fenced mermaid for flows, dependencies, sequences, states, one statement/line; TikZ for precise geometry; fenced svg for layouts/mockups: transparent viewBox ≤1000 wide, ~14px text, currentColor or var(--fg), var(--muted), var(--border), var(--surface), var(--accent), var(--success), var(--warning), var(--error), var(--c1)…var(--c6). No fixed colors, scripts, animation, external assets, foreignObject.
Pictures: ![alt](path) or <img src="path" alt="Preview" width="50%"> on its own line. One dimension keeps aspect ratio; theme pairs: #gh-dark-mode-only / #gh-light-mode-only.
HTML previews: In ACP replies, put a standalone line like <iframe src="preview.html" title="Design review" height="360"></iframe> outside code blocks. It can load any local file the native WebView can render, including temp files and files without an .html suffix, or a trusted HTTP(S) URL. Relative paths resolve against the worker's or chat's working directory; absolute paths, file:// URLs, symlinks, and paths with query or fragment work too. Omit width and height for native Tern sizing, or set them (px, %, vw, vh, ch, em); values aren't clamped and there's no count or size limit. Unsafe schemes, credentials and UNC paths are rejected. `sandbox`, `csp`, `credentialless`, `srcdoc`, unsupported hosts, streaming and TERN_ORCH_EMBEDS=0 render a link instead. Completed previews load automatically once visible, take keyboard focus on click and return it on Escape; an unfocused page idles after 30 s. Standalone previews run their own scripts and network requests and have no window.ternWidget bridge.
Alternatives, before/after or light/dark screenshots in ::::tabs with :::tab Title children; same nesting for ::::columns/:::column and ::::cards/:::card. Markers on own lines; close children before parent; single blocks close :::.

````markdown
::::tabs
:::tab Before
![Before](before.png)
:::
:::tab After
![After](after.png)
:::
::::
````

- :::details Title for long logs; :::tree for file lists (directories end /).
- :::steps for progress: - ✓ Done, - ✗ Failed, - ○ Pending on separate lines.
- :::stats for metrics: - 80 ms → 60 ms · Latency computes % change (matching units, nonzero baseline).
- :::note, :::tip, :::important, :::warning, :::caution, :::insight only for key points.
Link src/file.ts:42 or @path; backtick commit hashes; #336699 swatches; [^1] citations with sources; $…$/$$…$$ math; fence patches: diff src/file.ts (+/- lines). Use Markdown/SVG/TikZ/standalone iframes for static visuals; widgets and chat pins are coordinator-only. Unicode/custom emoji ok in prose.
In ACP coordinator prose, reference workers/jobs as agent://<workerId>, proc://<uniqueJobId>.
In ACP coordinator replies, prefer a direct inline iframe for an existing local file or trusted HTTP(S) page when no widget feedback or sandboxing is needed. Use render_widget for native charts (kind=chart for trends/distributions), interactive/sortable tables, kind=html for interactive UI design comparisons, prototypes or file-free self-contained HTML; native controls, agent feedback, commentable docs, media (link syncs pan/zoom), side panels. See tern-visuals: schemas, 3D, limits.
In ACP coordinator replies, eligible Markdown tables keep their original table and get a local automatic SVG chart immediately after unless TERN_ORCH_AUTOGRAPH=0. Don't add a duplicate manual chart for the same numbers; use render_widget for specialized or interactive charts and tables. Automatic charts are coordinator-only: worker replies and headless reports stay unchanged.
