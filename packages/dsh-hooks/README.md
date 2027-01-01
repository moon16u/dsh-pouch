# dsh-hooks

**English** | [中文](./README.zh-CN.md)

`@moon16u/dsh-hooks` executes command hooks that configuration files declare.
Every definition stays inert until it is approved explicitly, and the approval
page is read-only apart from the trust actions it exists to perform.

## Approval-only GUI

Open **Plugins > Installed > Built-in plugin configuration > Hooks**.
The page groups source files by project, user and profile. Open a source card
to see its event groups; expand a hook for its command, matcher, timeout and
execution mode. Additional read-only details include cwd, source, limits,
pinned files, environment names and the definition fingerprint.

Each event has compact numbered rows with an expand button and enable switch.
Expanded rows show hook type, command, matcher and timeout first; execution mode
and other details remain under Additional configuration. Revocation sits in the
expanded row rather than occupying the collapsed list.

Project and user files open in the default application on the DSH host through
`desktopFiles.open({ path })`. The page remains available without this service.
The icon is hidden for inline profile declarations and when the opener is missing.
If the desktop reports it cannot open files, the UI reports this without launching
an application. Opening a file leaves approvals unchanged.

The state-changing actions are approve, enable/disable and revoke. An unapproved
toggle expands the four basic fields together with the collapsed Additional
configuration; it does not enable the hook yet. Click **Approve** below those
fields to approve and enable it, with no duplicate review panel, checkbox or
second confirmation. Definition hashes and one-use review receipts are validated
before approval, and the file-only emergency and source gates stay in force.
Approval enables future matching events; it does not run the command now. There
is no Add, Edit, Delete, JSON editor or Save action.

Screenshots (isolated fixtures): [desktop](docs/approval-direct-desktop.png) / [mobile](docs/approval-direct-mobile.png).

## Definitions and safety

Maintain hooks in files:

- Project: `<nearest-git-root>/.dsh/hooks.json` (cwd without a Git ancestor).
- User: `$DSH_HOME/hooks.json`, defaulting to `~/.dsh/hooks.json`.
- Profile: `commandHooks` JSON string in the profile patch.

DSH supplies the current local working directory. Changing directories or
entering a worktree refreshes project discovery. Each canonical directory needs
its own approval, including for user and profile hooks. Sessions and tool calls
targeting a remote host skip local hooks and retain native tool policy.

`subagents: false` excludes subagent sessions. Side conversations and rewinds
remain eligible. A non-blocking `Stop` hook that returns context can cause the
running turn to take another model step. Use empty stdout for observation only.

Sources accumulate. No hook file can grant trust. Approval binds the exact
normalized definition, canonical execution cwd and explicitly pinned files.
New or changed definitions stay pending. The host-side enable state and trust
ledger are separate from source files, and approval UI operations never rewrite
the declarations. The ledger lives at
`$DSH_HOME/workspace-hooks/<profile-hash>.json` with POSIX mode `0600` or
inherited Windows directory ACLs;
run one DSH process per profile.

The engine is active by default, **but no unapproved command runs**. The
file-only setting `commandHooksEnabled: false` disables every command, including
approved ones. The GUI displays that state and cannot change it.

Commands run as the DSH OS user without a separate hook sandbox or per-tool
approval. Read [SECURITY.md](SECURITY.md) before approving them. Do not put
secrets in commands or `env` unless plaintext storage is acceptable.

See [command-hooks.md](docs/command-hooks.md) for event mapping, command schema,
JSON stdin/stdout, error policies, limits and compatibility exclusions.

## Installation

Published as `@moon16u/dsh-hooks`; the profile entry ID is `dsh-hooks`.

```bash
dsh plugin --profile web add @moon16u/dsh-hooks
```

For local development, link the package directory.

```bash
dsh plugin --profile web add "link:/path/to/dsh-pouch/packages/dsh-hooks"
```

Hot loading attaches observers to live agents without replaying `SessionStart`
or earlier events. Start or resume a session to trigger startup hooks.
DSH 0.4.0-rc.2 is the integration target on Linux/WSL, macOS and Windows.
`shell: "auto"` (default) uses Bash on Linux/macOS and PowerShell on Windows.
Windows probes PowerShell 7's standard installation, PATH, then Windows
PowerShell 5.1. `shell: "bash"` or `"pwsh"` explicitly selects a shell; it must
be installed in the subprocess execution environment. Existing Bash scripts on
Windows need `shell: "bash"` and Bash on PATH. Commands are not translated.
Later DSH versions are not guaranteed compatible. No DSH host patches are required.

When upgrading from a Bash-only release, review pending hooks again because
the normalized shell field changed their approval fingerprints. PowerShell commands
invoking a native executable must use `exit $LASTEXITCODE` to propagate its exit status (including exit 2).

## Tests

```bash
node --test test/*.test.mjs
DSH_RUNTIME_ROOT=/path/to/dsh/node_modules node test/official-runtime.mjs
```

Default tests include isolated native commands using the official subprocess
package. The `Hooks Native Platforms` CI matrix runs them on Ubuntu, Windows
and macOS, including JSON/Unicode transport, exit codes, cancellation, timeout
and descendant cleanup, environment scrubbing, trust and ledger persistence.
Windows additionally exercises Windows PowerShell 5.1 fallback.
No test uses the live DSH profile, credentials or model endpoints.

The explicit integration command uses the installed official subprocess service
and harmless temporary commands. Its adapter mapping group runs only when
`DSH_HOOK_TEST_FIXTURE` names a directory holding one `.mjs` adapter and one
`.sh` sibling; this older Bash fixture command requires Bash and explicitly
selects it. No project path is assumed. See [platforms.md](docs/platforms.md)
for official source references and platform limitations, and
[design.md](docs/design.md) for historical design notes.
