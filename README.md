# tern-orchestration

Native multi-agent orchestration, cross-agent session handoff, interactive visuals, and UI parity with `omp` for [Tern](https://tern.sh). Delegate across providers (Antigravity, Codex, Claude Code, Devin) and `omp`.

## Requirements

- **Tern** `0.9.55+`
- **[Bun](https://bun.sh)** `1.4+`
- **Node.js**
- **Python 3**

## Install

```bash
tern plugin install github.com/spiwar/tern-orchestration
```

Open a new Tern agent tab (`omp`, `codex`, `claude`, `copilot`, `agy`, or a custom ACP agent) to pick up the integration.

To uninstall:

```bash
tern plugin remove tern-orchestration
```

## What You Get

### Multi-Agent Orchestration
- **Delegate to any provider or model:** Spin up external ACP workers directly from native `omp` or any ACP chat without opening extra tabs or splits. Native subagents stay preferred when available; external workers launch when you ask for a different agent, provider, or model.
- **Unified native tray & inline cards:** Workers appear as native Tern cards and merge directly into `omp`'s and Tern 0.9.55's native ACP subagent tray (`omp.tray`) with provider icons, live tool status, hover peeks, and automatic completion wakes.
- **Interactive worker chat:** Click any worker card to inspect its live transcript, grouped reads, multi-hunk diffs, plan checklist, or attached images. Send queued follow-ups, live steers, tool-boundary steers, or interrupts without leaving your tab.
- **Durable detached broker:** Reopening or resuming a conversation reconnects to its workers automatically. Add the **Workers** status widget to monitor, answer approvals, resume, or recover work across windows.
- **Inherited permissions & worktree isolation:** Workers inherit your chat's permission level and can run in the current workspace or an isolated git worktree.

### Cross-Agent Session Handoff
- Run **Orchestration: Handoff Session to Agent…** from Tern's command palette (or ask your agent to hand off) to continue in another agent or model with a budgeted transcript, full saved history, live git state, permission level, and optional worker transfer.

### ACP UI Parity with `omp`
- **HUD & live progress:** Mirrored composer Todo HUD and build/test progress bars.
- **Rich tool & media display:** Tool access dots, diff `+N −N` badges, MCP heads, inline `Read` image previews, and ACP composer image thumbnails with click-to-annotate.
- **Tool-boundary steering:** Agents without native mid-turn steering can wait for the active tool call to finish cleanly before interrupting and delivering your correction.

### Interactive Visuals (`render_widget`)
- **Rich Markdown out of the box:** Agents receive compact theme-aware visual instructions (`tern-visuals`) for static `svg`, `mermaid`, `tikz`, LaTeX `math`, and rich blocks (callouts, folds, tabs, columns, side-by-side diffs).
- **Native & HTML widgets:** `render_widget` renders native Tern charts (`bars`, `line`, `area`, `scatter`, `donut`, `heatmap`, `spark`), sortable tables, stats, carousels, inline-commentable docs, media, and CSP-sandboxed interactive HTML/JS artifacts.

## Optional Configuration

| Variable | Effect |
| --- | --- |
| `TERN_ORCH_VISUALS=0` | Disable automatic visual guidance injection. |
| `TERN_ORCH_NO_WRAP_AGENTS` | Comma-separated agent IDs to skip `tsp-wrap` (e.g. `codex,claude`). |
| `TERN_ORCH_BUN` / `TERN_ORCH_PYTHON` | Override the Bun or Python executable paths. |
| `TERN_CODEX_ACP` / `CODEX_PATH` | Override Codex ACP entry point or native Codex binary path. |
| `CODEX_CONFIG` | JSON overrides merged into Codex config (e.g. `model_context_window`). |

## License

[MIT](LICENSE)
