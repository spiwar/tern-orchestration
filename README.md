# tern-orchestration

Native multi-agent orchestration and cross-agent session handoff for [Tern](https://tern.sh), across `omp` and ACP chats (`codex`, `claude`, `copilot`, `agy`, and custom ACP agents).

## Requirements

- Tern `0.9.50` or newer
- [Bun](https://bun.sh) `1.4+`
- Node.js (for Tern's bundled Codex and Claude ACP adapters)
- Python 3

## Install

```bash
tern plugin install github.com/spiwar/tern-orchestration
```

Open a new Tern tab (`omp`, `agy`, `claude`, `copilot`, `codex`, or any custom ACP agent) to start using orchestration and session handoff.

To uninstall:

```bash
tern plugin remove tern-orchestration
```

## What It Does

- **Delegate across any agent or model:** Orchestrate external ACP workers from native `omp` or from any ACP chat (`agy`, `codex`, `claude`, `copilot`, or custom ACP agents) without spawning extra splits or tabs. Native subagents stay preferred when available; external workers spin up when you ask for another agent, provider, or model.
- **Native in-pane worker UI:** Workers appear right inside your chat as native Tern cards and tray items with provider icons, live tool progress, hover peek, merging cleanly alongside `omp`'s own native subagents in a single tray.
- **Interactive worker chat:** Click any worker card to inspect its live transcript, plan checklist, and diffs, or type directly to steer, interrupt, or send follow-up tasks in the same worker session without leaving your tab.
- **Non-blocking async workflow:** Workers run in the background while you keep chatting. Completed tasks wake your chat automatically with concise summaries, and blocking questions are routed straight to your coordinator.
- **Cross-agent session handoff:** Run **Orchestration: Handoff Session to Agent…** from Tern's command palette (or ask your agent to hand off) to continue your conversation in any other agent, carrying over your transcript, git state, permission level, and active workers.
- **Consistent permissions & workspace isolation:** Workers automatically inherit your active chat's permission level (including a unified `Ask for approval` / `Auto` / `Full access` picker for Copilot), and can run in your current workspace or an isolated git worktree.

## License

[MIT](LICENSE)
