# Native command hooks contract

This contract targets DSH 0.4.0-rc.2 on Linux/WSL, macOS and Windows.

## Configuration and activation

Maintain definitions in configuration files. The approval page shows read-only
details and supports approval, enable/disable, revoke and refresh. The optional
Cordis service `remote:desktopFiles` opens project and user files on the host.
When available, `canOpen()` must confirm support before `open({ path })` runs.
The web client resolves API requests under `document.baseURI`. Write requests
retain same-origin checks, including HTTP(S) default-port normalization.
The DSH Desktop shell serves the UI from `dsh-app://app` and forwards its API
requests through the Electron main process, which strips `Origin` and
`Sec-Fetch-Site`. Approval writes therefore also accept that origin-less proxy
shape and the `dsh-app://app` document origin for a loopback Host; the DSH
`/api` route still requires owner authentication and applies its own
Host/Origin fence, and cross-site requests remain refused.

`commandHooksEnabled` is a file-only emergency gate, true by default. False
pauses every command without deleting approvals. `commandHooks` is the optional
file-managed profile JSON string. Neither field has a volatile GUI editor.

Three sources accumulate in this order, without precedence replacement:

1. Profile `commandHooks`.
2. `$DSH_HOME/hooks.json` (default home: `~/.dsh`).
3. Nearest Git root's `.dsh/hooks.json`; without a Git ancestor, cwd's file.

The host's `profileContext.home` selects the home directory. Without that value
the plugin follows `dsh-home-paths`. Blank `DSH_HOME` values use the default.
Nonblank paths retain spaces and expand `~`, `~/` and `~\` against the OS home.

Project discovery starts at `workingDirectory.get(session)`. Each directory or
worktree change updates the local roots shown on refresh. A non-local
`workingDirectory.host(session)` skips all command hooks before path lookup.
A non-local `exec.host` skips pre/post hooks and the native approval hook for
that call. DSH retains its own policy and approval flow. The plugin correlates
approvals by agent and call ID because DSH omits the target from the approval
request. A standalone approval with no matching call uses the session host.

Regular UTF-8 files are required; symlink source files are rejected. Codex
configuration/trust is not imported. IDs are unique within each source.
Definitions are validated on every dispatch. No file can grant trust; newly
created and changed definitions are pending until explicitly approved.

```json
{
  "version": 1,
  "hooks": {
    "SessionStart": [{
      "matcher": "startup|resume",
      "hooks": [{
        "id": "project-context",
        "type": "command",
        "command": "bash .agents/hook/project-context.sh",
        "watchFiles": [".agents/hook/project-context.sh"],
        "statusMessage": "Load project context",
        "timeout": 30,
        "contextBytes": 65536
      }]
    }]
  }
}
```

This is an illustrative declaration, not a trusted command. Review the script
before approving it. The engine does not interpret Markdown as executable hooks.

## Handler fields

| Field | Default | Contract |
| --- | --- | --- |
| `id` | Required | Unique per source; 1..64 letters/digits/underscore/dot/hyphen, starts alphanumeric |
| `type` | Required | Only `command` |
| `command` | Required | Nonempty selected-shell command, at most 16384 characters, no NUL |
| `shell` | `auto` | `auto`, `bash` or `pwsh`; auto selects Bash on POSIX, PowerShell on Windows |
| `timeout` | 30 seconds | Integer 1..600; observation events default 3, maximum 10 |
| `maxOutputBytes` | 65536 | Per stdout/stderr stream, integer 256..1048576 |
| `contextBytes` | 16384 | Model-context cap, integer 1..262144; no unlimited mode |
| `async` | `false` | Background observation; cannot return decisions or context |
| `enabled` | `true` | Declaration-level switch; UI also has a separate host-side disable |
| `subagents` | `false` | Include sessions with `origin: "subagent"`. Side and rewind sessions are eligible by default |
| `onError` | `continue` | `continue` or `block`; block only for synchronous gating events |
| `env` | `{}` | At most 32 explicit environment strings, up to 8192 characters each |
| `watchFiles` | `[]` | At most 16 paths resolved from execution cwd; included in trust hash |
| `statusMessage` | `""` | Optional descriptive metadata, up to 256 characters |

Matchers support `*`, `?` and `|` alternatives, with limits of 256 characters and
16 alternatives. Patterns such as `^Bash$` are rejected, not interpreted as regex.
Input is matched against the DSH tool name/source, not a Codex alias.

## Event semantics

| Event | DSH seam | Matching field | Synchronous result |
| --- | --- | --- | --- |
| `SessionStart` | `agent/created` | `source` | Run at creation; context enters first admitted step; block rejects that first admission |
| `UserPromptSubmit` | `agent/pre-step` | Empty | Only claimed source-kind `user` messages; context or rejection before admission |
| `PreToolUse` | `tools/pre-execute` | `tool_name` | Deny/cancel/ask; never rewrite logged arguments |
| `PostToolUse` | `tools/post-execute` | `tool_name` | Add context or turn the result into corrective feedback; cannot undo tool side effects |
| `PermissionRequest` | `approval/request` | `tool_name` | Runs before ordinary forwarders. Reject, cancel or delegate to native approval |
| `Stop` | `agent/turn-stopping` | Empty | A block steers corrective context. Additional context alone can also continue the turn. At most 3 checks per turn |
| `PostCompact` | successful `compaction/end`, drained at pre-step/request | `manual` or `auto` | Context before next request, including same-step overflow retry; no veto |
| `SessionEnd` | `agent/disposed` | Empty | Observation only; registry disposal, not every idle turn |
| `SubagentStart` | tree-root `subagent/start` | provider name | Observation only |
| `SubagentStop` | tree-root `subagent/end` | provider name | Observation only |

DSH delivers nested child events to the tree root. The direct parent named by
`parentSessionId` owns the hook, its cwd and its approvals. When that parent
is itself a subagent, set `subagents: true` to observe the nested run. An
unavailable named parent causes the event to be skipped. Older events without
this field use the receiving agent. For v4 headers, absent `origin` means an
ordinary session. Earlier headers without `origin` use `parentSession` as a
compatibility fallback.

Cordis registers the approval listener with `prepend: true`. A later prepended
listener can still run first. DSH can reject before emitting the event, for
example under `approval: never`. A hook can never grant native permission.

A blocking `Stop` calls `steer()`. Non-blocking context calls `inject()`, which
queues a next-step message without waking an idle agent. The active loop checks
that queue after the stopping event and may continue. Return empty stdout to
observe without extending the turn.

Hot loading uses `ctx.agents.list()` to attach workspace, compaction and child
observers to live agents. It does not replay startup or past events. An idle
manual compaction waits for the next request. SessionEnd and both child events
are best-effort observations. Shutdown or plugin disposal can interrupt them.

All context output is owned by `dsh-command-hooks`. The independent
`dsh-workspace-context` memory producer is retired; historical messages are not deleted.

## Execution and input

Commands use official `ctx.subprocess`. The provider's `terminalEnvironment()`
selects the OS family, not the browser's platform. Bash runs with
`--noprofile --norc -c`; PowerShell runs with
`-NoLogo -NoProfile -NonInteractive -Command` and UTF-8 input/output pinning.
Windows probes the PowerShell 7 standard location, PATH and Windows PowerShell
5.1. Explicit `bash` requires Bash on PATH; explicit `pwsh` on POSIX requires
PowerShell on PATH. No syntax translation or silent Bash fallback is performed.
Commands run in the current canonical local directory. Queued commands are
skipped if the host or directory changes. Event data travels as one JSON
object on stdin and is never interpolated into shell code.

Every input includes `hook_event_name`, `session_id`, `cwd`, `event_id` and
`model`. The model ID comes from the captured pre-step selection for prompts
and compactions drained at that step, otherwise from `agent.model.current()`.
The fallback is `agent.options.model`, then `null`.

- SessionStart: `source`.
- UserPromptSubmit: `prompt` (text blocks), `turn_id`.
- Pre/PostToolUse: `tool_name`, `tool_input`, `tool_use_id`; Post adds `tool_response`.
- PermissionRequest: `tool_name`, optional `tool_use_id` and `reason`.
- Stop: `turn_id`, `stop_hook_active`.
- PostCompact: `trigger`.
- SessionEnd: `reason: "agent-disposed"`.
- SubagentStart and SubagentStop include `source` (provider), `run_id`,
  `parent_session_id` (also `session_id`) and `agent_id` (child session).
  SubagentStop adds `stop_reason`.

No Codex transcript path or permission-mode emulation is provided.
`DSH_HOOK_ACTIVE=1` and `DSH_HOOK_EVENT` are explicit child environment facts.
Ambient `BASH_ENV`, `ENV` and `NODE_OPTIONS` are removed unless deliberately
supplied in the trusted `env`; the official provider scrubs credential-shaped
parent variables.
PowerShell native-process commands must explicitly propagate
`exit $LASTEXITCODE`; a terminating PowerShell error is an execution error.

## Output and decisions

- Exit 0: empty output succeeds. Plain stdout is additional context only for
  synchronous context-capable events. JSON stdout is parsed strictly.
- Exit 2: synchronous gating events block using stderr as the reason.
- Other exits, timeout, malformed/unsupported output or oversized stdout: execution
  error, then the handler's `onError` policy. Cancelled hooks do not return a denial.
- Async/observation hooks cannot block or inject context. Use empty stdout or `{}`;
  diagnostic text may go to stderr. Unsupported result semantics become errors.

```json
{
  "hookSpecificOutput": {
    "hookEventName": "SessionStart",
    "additionalContext": "Project-specific context."
  }
}
```

```json
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "This operation is not permitted."
  }
}
```

Common output fields: `continue` (boolean), `stopReason`, `decision: "block"`,
`reason`, `hookSpecificOutput`. Specific fields: `hookEventName`,
`additionalContext`, `permissionDecision`, `permissionDecisionReason`.
Permission decisions allow `allow`, `deny`, `ask` for PreToolUse; PermissionRequest
cannot recursively ask. `allow` delegates rather than overriding native policy.
Other fields are rejected, including `updatedInput` and `systemMessage`.

## Trust and failure behavior

The unapproved switch opens the existing details with Additional configuration
collapsed. The **Approve** button is the explicit approval and enable action;
there is no second configuration block or checkbox. Approval does not execute
the command immediately. File-defined disable and the emergency gate still apply.

Trust is per source/ID/canonical cwd and normalized definition hash. Review
includes `shell`, defaulted to `auto`; upgrading from the Bash-only version
invalidates previous fingerprints and requires reapproval. Review
nonces expire after five minutes and are single-use. The command definition is
re-read after queueing and before launch; definition edits or pinned-file changes
invalidate authorization. Revocation and disable apply to queued/future launches.
Editing a different hook does not revoke unchanged definitions.

Untrusted hooks are skipped and recorded; they do not deny a tool. Invalid source
documents cause a visible infrastructure failure and block gating events while
the command master switch is on. `onError` applies to valid handlers, not to an
unparseable source. Set the file-only `commandHooksEnabled` gate to false or repair the source to recover.

The shared ledger is profile-specific, under
`$DSH_HOME/workspace-hooks/<sha256(profile)[0:16]>.json`. Only one host should write
one profile's ledger. Corrupt state prevents the command engine mounting but
has no fallback loader; consult host logs. Editing settings cannot grant
trust because trust is not a profile or project declaration field.
POSIX ledger files use mode `0600`; Windows files inherit the parent directory
ACL, which the operator must restrict. Windows transient `EACCES`, `EBUSY` and
`EPERM` replacement failures retry at most eight times, without deleting the
previous ledger. Persistent failure rolls back the requested trust change.

This is not a sandbox or a same-OS-user security boundary. See [SECURITY.md](../SECURITY.md).

## Limits and durability

- Each source has a 256 KiB limit and at most 64 handlers. The 1 MiB JSON input
  limit applies only after an enabled, approved hook matches the event, session
  and matcher. Oversized input then fails before launch on gating events.
- At most 4 running commands across this engine and 64 queued executions.
  Matching handlers run concurrently; returned contexts retain declaration order.
  No guarantee of serial shell side effects is provided.
- Per-event combined context is capped at 256 KiB and 64 chunks.
- Output exceeding stdout capture capacity is rejected, never parsed as a partial
  JSON response. Stderr overflow keeps a bounded tail and an overflow flag.
- Hooks are finite processes, not daemon launchers. Completion/cancellation
  terminates and joins the official provider's managed process range.
  macOS uses the official provider's weaker process-group/direct-parent fallback;
  deliberately detached descendants are outside its cleanup guarantee.
- Event-result deduplication is process-local and retains 2048 event identities.
  There is no crash-time command replay or exactly-once external-side-effect
  guarantee. A resumed session has a new SessionStart lifecycle.
- Execution history retains 200 runs per profile; status returns the selected
  cwd's latest 100, and the UI shows the latest matching execution inside read-only details. Refresh
  updates that status; it is not a streaming log. Stdout is not retained, only its accepted context byte count.
- A previously running record reads as interrupted after restart. Side effects
  completed before interruption cannot be rolled back.

Unsupported: strict PreCompact veto, Interrupt, input rewriting, cmd.exe command
syntax, MCP/prompt/agent handlers, enterprise-managed hooks, Codex trust import,
arbitrary regex matching, and automatic retries of failed commands.
