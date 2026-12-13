---
name: tern-visuals
metadata:
  managed-by: tern-orchestration
description: Draw theme-aware UI mockups, wireframes and diagrams directly in Tern ACP chats with the tern-orchestration tools. Use for visual design or layout requests in that environment, not ordinary code changes or other terminals.
---

# Visuals in Tern

Use this guidance only in a Tern ACP chat with the tern-orchestration coordinator tools. Skip it in native omp, headless worker reports, other hosts, or when `TERN_ORCH_VISUALS=0`. Respect the user's requested format. Never run a shell command just to draw a mockup.

## Choose a format

- UI mockup, architecture layout, geometry: fenced `svg`, not a box made of characters. Write the SVG in the answer, not in a file. It is a picture, not a working UI.
- Flow, state transitions or sequence: fenced `mermaid` with short labels and one statement per line. For example, `flowchart LR` followed by `Draft --> Review` and `Review --> Published`.
- Comparable values: a Markdown table with units in the column headings. Use LaTeX for a formula. Don't duplicate the same data as a diagram.
- Existing picture: use `![Description](path)` rather than tracing it. Link files using `[name](path)` or a `path:line` reference. If the user wants an interactive prototype, build it in the requested project instead of embedding executable HTML in a reply.

## Design the SVG for the chat column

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
