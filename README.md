![tern-orchestration](docs/screenshots/banner.png)

Native multi-agent orchestration, cross-agent session handoff, interactive visuals, chat passage pins, and UI parity with `omp` for [Tern](https://tern.sh). Delegate across providers (Antigravity, Codex, Claude Code, Copilot, Devin, custom ACP agents) and `omp`.

## Install

```bash
tern plugin install github.com/spiwar/tern-orchestration
```

Requires **Tern `0.9.55+`**, **[Bun](https://bun.sh) `1.4+`**, **Node.js**, and **Python 3**. Open a new Tern agent tab (`omp`, `codex`, `claude`, `copilot`, `agy`, or a custom ACP agent) to pick up the integration.

To uninstall: `tern plugin remove tern-orchestration`

## Features

### Multi-Agent Orchestration

Spin up external ACP workers directly from native `omp` or any ACP chat without opening extra tabs or splits — native subagents stay preferred when available, and external workers launch when you ask for a different agent, provider, or model. Workers appear as inline cards and merge directly into Tern's native subagent tray (`omp.tray`) with provider icons, live tool status, hover peeks, inherited permissions, optional git worktree isolation, and automatic completion wakes.

![Multi-Agent Orchestration & Unified Tray](docs/screenshots/orchestration-tray.png)

### Interactive Worker Chat & Steering

Click any worker card to inspect its live transcript, grouped reads, multi-hunk diffs, plan checklist, or attached images. Send queued follow-ups, mid-turn steers, tool-boundary steers, or interrupts without leaving your tab.

![Interactive Worker Chat](docs/screenshots/worker-chat.png)

### Workers Panel & Durable Broker

A detached broker survives reloads and reconnects workers automatically when you reopen or resume a conversation. Use the native **Workers** panel and status-bar widget to monitor live work across tabs, answer approvals, resume or recover interrupted sessions, and coordinate across live orchestrator tabs via `message_session`.

![Workers Panel & Status Bar Widget](docs/screenshots/workers-panel.png)

### Cross-Agent Session Handoff

Run **Orchestration: Handoff Session to Agent…** from Tern's command palette (or ask your agent to hand off) to continue in another provider or model with a budgeted transcript, full saved history, live git state, permission level, and optional worker transfer.

![Cross-Agent Session Handoff](docs/screenshots/session-handoff.png)

### Interactive Visuals (`render_widget`)

Agents receive compact theme-aware visual instructions (`tern-visuals`) for static `svg`, `mermaid`, `tikz`, LaTeX `math`, and rich blocks (callouts, folds, tabs, columns, side-by-side diffs). `render_widget` mounts native Tern charts (`bars`, `line`, `area`, `scatter`, `donut`, `heatmap`, `spark`), sortable tables, stats, carousels, inline-commentable docs, media, and CSP-sandboxed interactive HTML/JS artifacts directly in chat.

![Interactive Visuals](docs/screenshots/interactive-widgets.png)

### Chat Passage Pins & Delegation

Select any passage in chat to delegate it to a worker or send it to a peer tab with a live status pin anchored to the text, or attach verified/flagged notes via `annotate_chat`. Multiple pins on the same block stay individually clickable and collapse colliding margin pills into a grouped picker (`2 pins`).

![Chat Passage Pins & Grouped Badges](docs/screenshots/passage-pins.png)

### ACP UI Parity with `omp`

- **HUD & live progress:** Mirrored composer Todo HUD and build/test progress bars.
- **Rich tool & media display:** Tool access dots, diff `+N −N` badges, MCP heads, inline `Read` image previews, live inline ACP user-card image thumbnails on send, and composer image thumbnails with click-to-annotate.
- **Tool-boundary steering:** Agents without native mid-turn steering can wait for the active tool call to finish cleanly before interrupting and delivering your correction.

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
