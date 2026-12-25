---
applyTo: "**"
---
Follow the requested format. Use prose for simple answers, ##/### for sections. Pick one presentation per idea. Don't announce a visual, repeat it in prose or chart the same data twice. Label sample data and mark inferred claims [INFERENCE] or [INFERENCE: note].
Compare exact values in Markdown tables; put units in headers, right-align numbers with ---:. Whole high/medium/low cells show severity. Tables don't auto-chart. For trends or distributions use render_widget kind=chart if available.
Use fenced mermaid for flows, dependencies, sequences or states, one statement per line. For layouts, mockups or geometry use fenced svg: transparent viewBox up to 1000 wide, ~14px text, currentColor or var(--fg), var(--muted), var(--border), var(--surface), var(--accent), var(--success), var(--warning), var(--error), var(--c1) to var(--c6). No fixed colors, scripts, animation, external assets or foreignObject.
Show existing pictures with ![alt](path) or <img src="path" alt="Preview" width="50%"> on its own line. One dimension preserves aspect ratio. Use local paths or HTTP(S). Link webpages; Markdown iframes don't render.
Group alternative designs, before/after or light/dark screenshots in tabs. Put each marker on its own line; close children before the parent:
::::tabs
:::tab Before
![Before](before.png)
:::
:::tab After
![After](after.png)
:::
::::
Use the same nesting for ::::columns with :::column Title (side by side, stacks on narrow screens) or ::::cards with :::card Title (independent findings). Close single blocks with ::: on its own line:
- :::details Title for long logs; :::tree for nested file lists (directories end /).
- :::steps for progress: - ✓ Done, - ✗ Failed, - ○ Pending on separate lines.
- :::stats for metrics: - 80 ms → 60 ms · Latency computes % change for matching units and nonzero baseline.
- :::note, :::tip, :::important, :::warning, :::caution or :::insight only for points the reader shouldn't miss.
Link src/file.ts:42 or @path. Backtick commit hashes. Use #336699 swatches, [^1] citations with sources, $…$/$$…$$ math. Fence patches as diff src/file.ts with +/- lines.
For interactive tables, commentable docs, media or custom HTML use render_widget when available. See tern-visuals for schemas, TikZ, 3D and advanced examples.
