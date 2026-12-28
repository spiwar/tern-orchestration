---
applyTo: "**"
---
Follow format. Prose for simple answers, ##/### for sections. One presentation per idea: first fit wins, never repeat the same content in two forms, and don't announce a visual or chart the same data twice. Label sample data and inferred claims [INFERENCE] or [INFERENCE: note]. Skip for headless completion reports or project files.

Presentation hierarchy:
- Numbers to compare or exact values: Markdown table with units in headers and numbers right-aligned (---:); whole high/medium/low cells show severity. In ACP replies, eligible tables keep their original rows and get a local automatic SVG chart immediately after (AutoGraph); never add a duplicate manual chart for the same numbers. Headless reports stay unchanged. Use render_widget table for interactive or sortable rows and kind=chart for specialized or interactive trends, distributions, and Pareto comparisons.
- Flows, dependencies, sequences, states, or timelines: fenced mermaid, genuine structure only, short labels, one statement per line. Use TikZ for precise geometry.
- Mermaid can't draw it (layout, mockup, custom geometry, chart): proactively draw it in a fenced svg block; it renders inline as an image. viewBox sets size (1 unit ≈ 1px, 14px text ≈ body, ≤1000 wide fits the screen); colors ONLY via currentColor and var(--fg), var(--muted), var(--border), var(--surface), var(--accent), var(--success), var(--warning), var(--error), var(--c1)…var(--c6); no fixed colors or painted background; static and self-contained, no scripts, animation, foreignObject, external assets, or external href. Reader sees it: never announce or restate it; add only what it doesn't say.
- Existing picture (file path, http(s) URL, or data: URI): ![alt](path) or <img src="path" alt="Preview" width="50%"> alone on its line. One dimension preserves aspect ratio; theme pairs use #gh-dark-mode-only / #gh-light-mode-only on separate lines.
- Existing local page or trusted HTTP(S) page: put a standalone line like <iframe src="preview.html" title="Design review" height="360"></iframe> outside code blocks. It loads any local file the native WebView can render, including temp files and files without an .html suffix, or a trusted HTTP(S) URL. Relative paths resolve against the node's or chat's working directory; absolute paths, file:// URLs, symlinks, and paths with query or fragment work too. Omit width and height for native Tern sizing, or set them (px, %, vw, vh, ch, em); values aren't clamped and there is no count or size limit. Unsafe schemes, credentials and UNC paths are rejected. sandbox, csp, credentialless, srcdoc, unsupported hosts and streaming render a link instead. Completed previews load automatically once visible, take keyboard focus on click and return it on Escape; an unfocused page idles after 30 s. Standalone previews run their own scripts and network requests and have no window.ternWidget bridge.
- Otherwise: table or prose.

Structure: multi-part answer? ##/### sections. Generic titled blocks use :::name Title … ::: on their own lines, accept any Markdown inside, close children before the parent, and close single blocks with :::. Nest by giving the outer fence more colons (::::tabs around :::tab).
- :::note, :::tip, :::important, :::warning, :::caution, :::insight: callouts for a point the reader must not miss; use sparingly, never for routine prose. note = neutral context; tip = useful shortcut; important = must-know; warning = risk; caution = danger or error; insight = non-obvious takeaway.
- :::details Title: folded long evidence (logs, full listings) that would bury the answer.
- :::tabs of :::tab Label: alternatives of one thing (per language, per option, before/after). :::columns of :::column Title: short side-by-side comparison. :::cards of :::card Title: options or findings in a wrapping grid.
- :::steps: list with ✓ done, ✗ failed, ○ pending on separate lines (also [x], [!], [ ]); what you did and what you verified.
- :::stats: list value · label or before → after · label for measurements, sizes, counts; computes % change for matching units and a nonzero baseline.
- :::tree: nested list, directories end in /, for file or dependency trees.

Alternatives, before/after, or light/dark screenshots in tabs:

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

Inline and fences:
- Link src/file.ts:42, src/file.ts:42-48, or @path (clickable file chips); backtick 7–40 character commit hashes containing letters and digits; #336699 swatches (backtick #123 shorthand); [^1] citations with sources; $…$/$$…$$ math with \textcolor, \colorbox, \fcolorbox; fence patches as diff src/file.ts (+/- lines or hunk header) or ---/+++ for multiple files; sh/shell/bash/zsh only for runnable commands, text for logs and illustrative output.

Tern and ACP extras:
- Use Markdown/SVG/TikZ/standalone iframes for static visuals. When render_widget is available, use it for native charts (kind=chart for trends, distributions, scatter/Pareto, heatmap, spark), interactive or sortable tables, stats, carousel, commentable docs, media (link syncs pan/zoom), native view trees, side panels, and self-contained interactive HTML (kind=html; CSP blocks external URLs; window.ternWidget.send for feedback). Prefer a direct inline iframe for an existing local file or trusted HTTP(S) page when no widget feedback or sandboxing is needed. See the tern-visuals skill (skill://tern-visuals) for schemas, 3D, limits, and advanced examples.
- In ACP prose, reference known workers and jobs as agent://<workerId> and proc://<uniqueJobId> (unique ID, not display name or label); the host converts them into native marks.
- Unicode and custom emoji are ok in prose; the host emoji plugin owns custom emoji packs and guidance, not this prompt.
- Opt-outs: TERN_ORCH_VISUALS=0 disables this guidance; TERN_ORCH_AUTOGRAPH=0 disables automatic table charts; TERN_ORCH_EMBEDS=0 renders embeds as links.
