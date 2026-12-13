---
name: tern-orchestration
description: Spawn and coordinate Tern ACP workers and hand off Tern sessions with the tern-orchestration MCP server. Use when the user asks to delegate to a Tern agent or model, hand off a Tern session, or says "tern orchestration".
---

# Tern Orchestration

Any Tern ACP agent can coordinate. Call the `tern-orchestration` MCP tools directly.

1. Prefer native subagents when available, unless the user asks for a specific external agent or provider, a model not offered natively, or Tern orchestration. Call `list_agents` and check `available_agents` for ready external agent IDs and their discovered `models` and `efforts` (`refresh: true` to refresh the catalog, with optional `agent`). If a requested agent or model is unavailable, tell the user, don't silently switch. Delegate with `delegate_task({ agent, name, model, effort, task })`. With `agent` omitted, delegation selects the unique ready agent advertising the requested model when there is one and falls back to the default agent otherwise. Make each `task` self-contained (workers have no parent chat history): include the target, constraints, deliverable, and the evidence that proves it is done.
2. Delegate asynchronously and end your turn so the user can keep chatting while workers run. Completions wake this chat automatically. When workers settle, report per worker: outcome, evidence, and any open blockers; rerun checks only for a gap or contradiction.
3. Use `read_worker({ worker_id, view: "summary" | "transcript" | "tools" })` to inspect a worker. Pass `next_offset` as `offset` to read the next page. Use `send_to_worker` for follow-ups. Default `mode: "queue"` combines busy-turn messages into one follow-up. For a live correction use `mode: "steer"` on Antigravity or a steering-capable Codex worker. Check `delivery`: only `steered` means the current turn accepted it. `queued` with `steer_fallback` means it will run later, not that the provider never supports steering. Do not send it twice. `mode: "interrupt"` cancels the current turn and delivers the follow-up after cancellation settles.
4. Use `reply_to_worker` or `answer_worker` for blocking decisions, `list_agents` to see workers, and `stop_worker` to stop a worker.
5. Use `handoff_session({ agent, model?, effort?, brief?, next_step? })` to continue this session with another Tern agent. It defaults to `placement: "tab"` and `transfer_workers: true`. Use `placement: "split"` to open beside this session or `transfer_workers: false` to keep its workers here. The new session receives a transcript excerpt, workspace state, and your optional brief and next step.
6. Use `read_handoff({ handoff_id, offset? })` with the ID from the handoff receipt when more history is needed. Pass `next_offset` as `offset` for subsequent pages, or open the saved transcript file.

Workers call `report_done` once per dispatch with the current `dispatch_id`, outcome `"done"` or `"failed"`, a short subject, and a 3–5 sentence summary up to 800 characters. Include `report_path` if you wrote a longer report.
