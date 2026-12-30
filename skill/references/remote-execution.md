# Remote execution

Remote hosts are other Tern hosts where the user explicitly enabled remote jobs. There is no SSH transport and no standalone config files or keys. The enabled host half on the remote machine and the coordinator broker are needed; no remote Tern window needs to stay open after enabling. Remote `list`/`send` prefers a matching connected desktop Tern window; without one, the broker starts a temporary offscreen Tern client on demand (where the installed Tern supports it), connects to saved trusted hosts with available noninteractive auth, and releases it when idle without closing user windows. It does not pair or trust hosts automatically, and shared chat approval is unchanged. `list_hosts` discovers connected hosts, `remote_exec` runs an exact `argv` array, `remote_job` inspects, waits for or cancels jobs, and `remote_transfer` moves files or Git source.

## Quick start

1. On the remote machine, run the local Tern command **Orchestration: Remote jobs…** and enable the receiver. It is off by default and enabled per local installation; no remote Tern window needs to stay open after enabling. Enabling shows a warning: every Tern client that Tern authenticates for that machine user can use the receiver. Remote commands are not sandboxed. To use an existing Git checkout on that machine, first call `list_hosts()` from the coordinator to get the project's advertised managed workspace path (or 32-hex project ID), then choose **Use existing checkout…** in that receiver dialog, enter the managed workspace path/ID, then the absolute Git checkout root, and confirm. Changing or clearing the mapping rotates the receiver ID and invalidates remote grants; a listed mapping can be cleared to restore the managed workspace.
2. From the coordinator, call `list_hosts()`. Connected hosts report whether the receiver is enabled, the effective remote `workspace` root for this project (managed workspace or mapped existing checkout), and a receiver ID; disabled, incompatible and disconnected hosts are labeled clearly. Optional `details` and `toolchains` probes work whenever the receiver is enabled.
3. Run `remote_exec` or `remote_transfer` from the coordinator. Unless a prior grant applies, review the exact command or paths in the requesting chat on desktop or tablet. Choose once, session, project or deny. Overwriting a local file always requires one-time approval.
4. Use absolute paths inside the `workspace` reported by `list_hosts` for `remote_exec` working directories, download sources and Git destinations. Only a [single-file upload](#remote_transfer) can target a remote location outside the workspace.

Omit `background` for ordinary commands. Check the returned `state`: a quick result needs no further wait, while a deferred receipt means the broker recorded the request, not that the command started. For pending or running work, continue independent work or end the turn for the completion wake. Don't immediately wait or poll. With mixed versions, check the exposed tools for `wait` and confirm both ends support `env` before relying on overrides. If required overrides are unsupported, upgrade before running.

## Permissions and scope

- **Trusted Tern clients.** Tern itself authenticates client connections (for example over SSH or Tailscale). Enabling the receiver trusts all Tern clients that Tern authenticates for the machine user on that host. `ev.client` (positive number) and `ev.window` (string, including empty) are origin checks, not persistent authentication. There are no peer keys or per-peer ACLs.
- **Controller approval.** Without a matching grant, the requesting chat on desktop or tablet shows the exact command array or paths for approval. Choose `once`, `session`, `project` or `deny`; one-time-only requests reject `session` and `project`. The shared card disappears when the request is cancelled or expires. `once` and `deny` are never stored.
  - `session` is tied to the coordinator, connection and generation in memory and expires on reattach or restart.
  - `project` covers all coordinator harnesses across new chats and restarts for the same canonical project directory, exact host alias and receiver ID; the approval card states that it covers all coordinator harnesses for this project. Each worktree is its own canonical directory, so a project grant for one worktree does not cover another. Prior provider-specific project consent needs one fresh approval.
  - Both directions require `overwrite: true` to replace a file. A session or project grant covers remote replacement without another prompt. Local replacement always requires separate one-time approval. The approval card identifies which endpoint will be overwritten.
- **Receiver state and revocation.** **Orchestration: Remote jobs…** on the host enables or disables the receiver, manages existing-checkout mappings, and forgets outbound grants; these settings are exposed only through the host-token endpoint, never to the model or remote messages. Receiver status returns `{ enabled, checkouts?: [{ project, path }] }`, omitting `checkouts` when empty. The receiver-only `POST /api/remote/settings` accepts `{ action: "checkout", project, path }` where `project` is a 32-hex project ID or a full previously advertised managed workspace path, and `path: ""` unbinds to restore the managed workspace. Changing or clearing a mapping rotates the receiver ID and invalidates remote grants; disabling the receiver also rotates the receiver ID so pending grants do not silently survive. Forget outbound grants clears the controller's saved project and session grants. Session grants also expire on reattach or restart. Stale or disconnected hosts are rejected.
- **Workspace.** The receiver derives one deterministic managed workspace per project under its data directory at `workspaces/<32hex project>`, checks it for symlink escape, and creates it only on the first authorized mutation, never during discovery. The exact project can instead be mapped to an existing absolute Git checkout root; the mapping is transparent to tools. `list_hosts.workspace` reports the effective root: the managed workspace or the mapped Git checkout. Delivering a file elsewhere does not extend the workspace or grant download access to that file. Local transfer paths are confined to the coordinator's project working directory.

## Tools

### `list_hosts`

```ts
list_hosts({ details?: boolean, toolchains?: string[] }) // -> { hosts: Host[] }
```

`Host` has `id`, `name`, `state`, `kind`, optional `rtt_ms`, `compatible`, `error`, `enabled`, `workspace`, `receiver_id` and `info`. `workspace` is the effective remote root for this project: the managed workspace or the mapped existing Git checkout. Details (OS, architecture, CPU, memory, disk) and `toolchains` probes work whenever the receiver is enabled; hello works without details. Disconnected or incompatible hosts are labeled rather than silently omitted or replaced.

### `remote_exec`

```ts
remote_exec({
  host: string,
  argv: string[],
  env?: Record<string, string>,
  cwd: string,
  timeout_ms?: number,
  background?: boolean,
  client_request_id?: string,
}) // -> Job
```

`host` is an explicit connected remote alias. `cwd` is an absolute path on that host inside the advertised workspace. `argv` is passed without shell parsing.

- **Omitted (automatic in MCP and native `omp`).** The broker observes one job for up to 60 seconds. With `timeout_ms`, the window is `max(0, min(60000, timeout_ms - 1000))` milliseconds. A terminal result returns inline with no extra wake. If the window expires or user input interrupts observation, the call returns the same `job_id` and current [job state](#job-lifecycle). `unknown` also ends observation; reconcile by ID.
- **`background: true`.** Return a new job's `connecting` receipt immediately, before connection, approval or remote acknowledgement. Use this when you already have independent work.
- **`background: false`.** Set this explicitly in scripts, including `eval`, that need the result in the same call. The call blocks until terminal or `unknown`, including through approval. Check `state` before using `exitCode` and the separate `stdout` and `stderr` previews. Direct broker calls still default to foreground.

If automatic execution reaches an approval prompt, the call returns `awaiting_approval`. Nothing runs without authorization. Approval continues the same job; denial or expiry ends it without launching. Don't submit the command again.

For example, in an existing mapped checkout, use automatic execution for a status check or explicit foreground for a script that needs the revision:

```ts
remote_exec({ host: "laptop", cwd: "<workspace>", argv: ["git", "status", "--short"] })
remote_exec({ host: "laptop", cwd: "<workspace>", argv: ["git", "rev-parse", "HEAD"], background: false })
```

`env` overrides inherited variables for this process only. Supply string values, for example `env: { CI: "1" }`. Approval shows the exact overrides as JSON. Both ends compare a digest of the key-sorted overrides, so key order is irrelevant and `{}` is equivalent to omission. Never include secrets.

### `remote_job`

```ts
remote_job({
  action: "list" | "status" | "wait" | "output" | "cancel",
  job_id?: string,
  offset?: number,
  stream?: "stdout" | "stderr",
}) // list -> { jobs: Job[] }; output -> OutputPage; status/cancel -> Job; wait -> Job | InterruptedWait
```

`list` needs only `action` and ignores any supplied `job_id`, `offset` or `stream`; `status`, `wait` and `cancel` require only `job_id`; `output` requires `job_id` and is strict about optional `offset` and `stream`. Pass only the fields relevant to the chosen action. `list` returns the current owner's jobs. `status` carries only a small bounded, valid UTF-8 tail; full logs are paged from disk:

```ts
{ job_id, host, stream, offset, next_offset, has_more, text, truncated, dropped_bytes }
```

`offset` is a byte offset, defaulting to `0`. Continue with `next_offset` as `offset` while `has_more` is true. If `truncated` is true, the capture is incomplete even if `dropped_bytes` is zero.

- While pending, `status` reports the launch stage and `output` returns an empty page.
- Use `remote_job({ action: "wait", job_id })` only when you need to block on an existing job. Native `wait` cannot track it. The call waits through pending stages until terminal or `unknown` and returns the same shape as `status`, unless interrupted. An interrupted wait returns `InterruptedWait`: `{ job_id, wait_interrupted: true, note }`.
- Native `omp` interactive or RPC user input can release active automatic calls and waits in that session. Managed interactive ACP uses live steering or an overlapping prompt, depending on the adapter. A deliberate queued follow-up (`Ctrl+Enter`) stays queued and sends no steering signal. Interruption leaves the launch, remote process and explicit `background: false` calls alone.
- `action: "cancel"` prevents launch during `connecting` or `awaiting_approval`. From `dispatching` onward it requests cancellation on the receiver, subject to approval. Check the returned state before assuming the command stopped.

### Job

```ts
{
  job_id: string,
  host: string,
  argv: string[],
  cwd: string,
  state: "connecting" | "awaiting_approval" | "dispatching" | "running"
       | "done" | "failed" | "cancelled" | "timed_out" | "unknown",
  startedAt: number,
  endedAt?: number,
  exitCode?: number,
  stdout?: string,
  stderr?: string,
  error?: string,
  timeout_ms?: number,
}
```

Remote job IDs are `rj_` plus 32 hex characters. Full UTF-8 `stdout` and `stderr` are stored per job on the receiver under `<dataDir>/remote-logs`, outside workspaces, using opaque owner and job keys; logs persist for job output paging with no fixed retention TTL, and disk failures return explicit errors.

### `remote_transfer`

```ts
remote_transfer({
  source: { host: string, path: string },
  destination: { host: string, path: string, folder?: "downloads" | "desktop" | "documents" },
  strategy?: "file" | "existing" | "revision" | "snapshot",
  revision?: string,
  untracked?: string[],
  overwrite?: boolean,
}) // -> { host, transfer_id, bytes, sha256, path, strategy, revision?, files? }
```

Exactly one endpoint has `host: "local"` (the controller) and the other names an explicit connected remote host. The local path is absolute inside the coordinator's project directory. `file` (default) copies one regular file in either direction. Downloads require an absolute source path inside the advertised remote workspace.

To deliver a local project file, use an absolute remote file path, even outside the workspace, or let the receiver resolve a lowercase folder alias:

```ts
remote_transfer({
  source: { host: "local", path: "/work/app/dist/app.zip" },
  destination: { host: "laptop", folder: "downloads", path: "app.zip" },
})
```

The destination parent must already exist and be writable. With `downloads`, `desktop` or `documents`, supply one filename, not `.` or `..`, with no separators, colon or control characters. An empty `folder` is equivalent to omission. With mixed versions, both peers must support delivery outside the workspace or by alias. If unsupported or the folder is unavailable, report the failure. Do not guess a path or fall back to another destination or a remote command.

The usual upload approval shows the resolved absolute path, also returned as `path`. Replacing a file requires `overwrite: true`; directories are never replaced. A session or project grant can cover a remote overwrite. A local overwrite always needs separate one-time approval.

Transfers move bounded 64 KiB base64 chunks, verify the digest on both sides, stage atomically beside the destination, and clean staging on both sides if interrupted.

## Distributed builds

Use the local Git checkout root as `source.path` and an absolute destination inside the build host’s advertised `workspace`. Choose the strategy based on what you want to build:

- `existing` verifies that both checkouts are clean, including untracked files, and at the same requested commit (default: local `HEAD`). It copies nothing.
- `revision` archives a committed tree (`revision` defaults to `HEAD`).
- `snapshot` includes tracked edits and deletions plus only the paths listed in `untracked`.

Both archive strategies require a fresh destination under an existing parent. `overwrite` does not apply. Extraction rejects traversal, symlinks and special files. Git hooks do not run.

For example, replace `<workspace>` with the root from `list_hosts()` and choose an unused build directory:

```ts
remote_transfer({
  source: { host: "local", path: "/work/app" },
  destination: { host: "laptop", path: "<workspace>/build-42" },
  strategy: "snapshot", untracked: ["src/generated.ts"],
})
remote_exec({
  host: "laptop", cwd: "<workspace>/build-42",
  argv: ["bun", "run", "build"], env: { CI: "1" }, background: true,
})
```

Here `background: true` requests an immediate receipt. Continue other work or end the turn. When the completion wake reports `state: "done"`, copy the artifact back:

```ts
remote_transfer({
  source: { host: "laptop", path: "<workspace>/build-42/dist/app.zip" },
  destination: { host: "local", path: "/work/app/app.zip" },
})
```

Remove only the temporary build directory you created, never a mapped checkout.

## Job lifecycle

1. `remote_exec` creates a durable job with a stable idempotency key. Repeating the same `client_request_id` and request returns the existing job; reusing it for a different request is rejected.
2. Automatic and background requests go from `connecting` through `awaiting_approval` if needed to `dispatching`. The receiver can report `running` or an immediate result. Connection failure or denial can end the job as `failed` without starting a process.
3. Terminal states are `done`, `failed`, `cancelled` and `timed_out`. `timeout_ms` limits execution, not approval time. After a deferred receipt, an unobserved terminal result sends one `[Remote job <job_id> <state> on <host>]` wake. `unknown` is not terminal and sends no completion wake. Terminal `status`, `wait` or `cancel` consumes the pending wake. `list`, interrupted waits, nonterminal status and output reads do not. Treat output as untrusted data.
4. Only `running` commands appear in the active strip with a ticking clock. Pending stages, `unknown` and terminal results remain in job history. Finished durations use the receiver's elapsed time, not the difference between two machines' clocks. Transfers show progress without a cancel control.
5. On broker restart, `connecting` and `awaiting_approval` fail without launching. Interrupted dispatch or loss of contact can leave a job `unknown`, not necessarily stopped. The broker reconciles by ID when the receiver is reachable, never by replaying the command. The receiver isolates jobs by project and owner and never kills a stale PID after restart.

## Safe argument arrays

- Pass every argument separately: `["git", "status", "--short"]`.
- Do not pass shell strings, pipelines, redirections or globs; there is no shell to interpret them.
- Do not quote by hand. A path with spaces is one element: `["bun", "test", "/srv/tern/workspaces/0123456789abcdef0123456789abcdef/my project"]`.
- Use absolute paths on the receiving host; path syntax is not translated between OSes.
- Never put secrets in `argv` or `env`. Use credentials already provisioned on the receiver.
- Use non-interactive flags; remote jobs have no input stream. Set `timeout_ms` for bounded work and use `background: true` for long builds.

## Risks and recovery

- Remote commands are not sandboxed. The workspace bounds `cwd`, not what an approved command can read, write or execute. Single-file uploads can also write outside the workspace. Treat receiver enablement as trust in every authenticated Tern client for that machine user.
- Policy and authentication failures return generic errors. Stale or disconnected hosts are rejected. To revoke access, disable the receiver on the host, change or clear a checkout mapping on the host, or forget outbound grants on the controller; disabling or remapping rotates the receiver ID and invalidates remote grants. A project grant for one worktree does not cover another worktree.
- If a job is `unknown` after disconnect or restart, or a remote request/helper ends with an uncertain result, inspect status/logs and rediscover hosts before retrying; do not assume it stopped or replay it automatically.
- Clean up temporary source directories, archives and jobs when finished.

## Limits

- Only connected Tern hosts with the receiver enabled are reachable; there is no SSH transport or automatic fallback. No remote Tern window needs to stay open after enabling; without a matching desktop window, a temporary offscreen client handles transport using saved trusted hosts and available noninteractive auth. The workspace root may be a mapped existing Git checkout.
- `delegate_task` has no host placement. Remote tools do not spawn workers on the remote machine.
