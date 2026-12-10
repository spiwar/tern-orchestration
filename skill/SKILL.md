---
name: tern-orchestration
description: Spawn and coordinate Tern ACP workers and hand off Tern sessions with the tern-orchestration MCP server. Use when the user asks to delegate to a Tern agent or model, hand off a Tern session, or says "tern orchestration".
---

# Tern Orchestration

Any Tern ACP agent can coordinate. Call the `tern-orchestration` MCP tools directly.

1. Call `list_agents` and check `available_agents` for ready agent IDs and their discovered `models` and `efforts`. Pass `refresh: true` to refresh the catalog, with `agent` to refresh a single agent. Delegate with `delegate_task({ agent: "codex", name: "codebase-audit", model: "gpt-6.2-sol", effort: "xhigh", mode: "read-only", task: "..." })`. With `agent` omitted, delegation selects the unique ready agent advertising the requested model when there is one and defaults to `codex` otherwise. Use the default `mode: "full-access"` for edits, `"read-only"` for inspection, or `"auto"` or `"agent"` for interactive approvals.
2. Always delegate asynchronously (omit `wait` or leave `wait: false`) and end your turn so the user can keep chatting while workers run. Completions wake this chat automatically. Only use `wait_for_workers` or `wait: true` if the user explicitly asks you to wait or your harness cannot end a turn for async wakes, such as GitHub Copilot Autopilot. Prefer one `wait_for_workers({ worker_ids: [...] })` call for the group. Never poll `read_worker`, rush running workers with `send_to_worker({ mode: "interrupt" })`, or call `stop_worker` just to end a turn.
3. Use `read_worker({ worker_id, view: "summary" | "transcript" | "tools" })` to inspect a worker. Pass `next_offset` as `offset` to read the next page. Use `send_to_worker` for follow-ups in the same live worker session. Default `mode: "queue"` combines messages sent during a busy turn into one follow-up turn. `mode: "steer"` delivers mid-turn when the agent supports it and queues otherwise. `mode: "interrupt"` cancels the current turn and delivers the follow-up after cancellation settles.
4. Use `reply_to_worker` or `answer_worker` for blocking decisions, `list_agents` to see workers, and `stop_worker` to stop a worker.
5. Use `handoff_session({ agent, model?, effort?, brief?, next_step? })` to continue this session with another Tern agent. It defaults to `placement: "tab"` and `transfer_workers: true`. Use `placement: "split"` to open beside this session or `transfer_workers: false` to keep its workers here. The new session receives a transcript excerpt, workspace state, and your optional brief and next step.
6. Use `read_handoff({ handoff_id, offset? })` with the ID from the handoff receipt when more history is needed. Pass `next_offset` as `offset` for subsequent pages, or open the saved transcript file.

Workers call `report_done` once per dispatch with the current `dispatch_id`, outcome `"done"` or `"failed"`, a short subject, and a 3–5 sentence summary up to 800 characters. Include `report_path` if you wrote a longer report.
