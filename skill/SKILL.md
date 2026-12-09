---
name: tern-orchestration
description: Spawn and coordinate Tern ACP workers with the tern-orchestration MCP server. Use when the user asks to delegate to Codex, Claude, Copilot, Antigravity, custom agents configured in Tern, or a named model in Tern, or says "tern orchestration". Use the tern-orchestration MCP tools (`delegate_task`, `wait_for_workers`, `send_to_worker`, `read_worker`, `reply_to_worker`, `stop_worker`, `list_agents`).
---

# Tern Orchestration

Any Tern ACP agent can coordinate. Call the `tern-orchestration` MCP tools directly.

1. Call `list_agents` and check `available_agents` for ready agent IDs, including `codex`, `claude`, `copilot`, `agy`, and other custom agents configured in Tern. Delegate with `delegate_task({ agent: "codex", name: "codebase-audit", model: "gpt-6.2-sol", effort: "xhigh", mode: "read-only", task: "..." })`. The `agent` field defaults to `codex`. Model and effort values depend on the chosen agent. Use the default `mode: "full-access"` for edits, `"read-only"` for inspection, or `"auto"` or `"agent"` for interactive approvals.
2. End your turn after `delegate_task` so Tern can wake this chat automatically when workers finish. If your harness runs in an autopilot or loop mode that prevents ending your turn while workers run, such as GitHub Copilot Autopilot, call `wait_for_workers({ worker_ids: [...] })` once for the group. Never poll `read_worker`, rush running workers with `send_to_worker({ mode: "interrupt" })`, or call `stop_worker` just to end a turn.
3. Use `read_worker({ worker_id, view: "summary" | "transcript" | "tools" })` to inspect a worker. Pass `next_offset` as `offset` to read the next page. Use `send_to_worker` for follow-ups in the same live worker session.
4. Use `reply_to_worker` or `answer_worker` for blocking decisions, `list_agents` to see workers, and `stop_worker` to stop a worker.

Workers call `report_done` once per dispatch with the current `dispatch_id`, outcome `"done"` or `"failed"`, a short subject, and a 3–5 sentence summary up to 800 characters. Include `report_path` if you wrote a longer report.
