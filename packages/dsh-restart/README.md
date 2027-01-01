# @moon16u/dsh-restart

**English** | [中文](./README.zh-CN.md)

Use `/restart`, `/dsh-restart` or the `dsh_restart` agent tool to schedule a restart of the current DSH Web host. The Web menu groups both names under one localized entry. The helper waits three seconds before requesting shutdown. A successful command confirms scheduling. Reconnection and conversation recovery depend on host policy and may require a reload or a new message.

## Supported hosts

DSH 0.4.0-rc.2 does not enforce the package's `dsh.unsupportedProfiles` metadata at installation time. The plugin rejects Desktop at activation. Quit and reopen the desktop app to restart it. Scheduling requires a running `webServer` and rejects headless, ACP and SDK profiles. Custom Web profiles are supported.

- **Linux and WSL** use Bash and Node. The worker checks the PID, process start time, executable, command line, DSH home and listening socket through `/proc`. It refuses to stop an unverified target. It delegates to the user unit `dsh.service` only when its `MainPID` matches the requesting host. The unit controls its own launch configuration. Otherwise the worker sends SIGTERM only to the verified host.
- **Windows and macOS** use the official launcher's `appExit` service and a detached Node helper. The launcher's five-second timeout covers disposal. Open handles may delay actual exit. The helper allows ten seconds for exit before cancelling the replacement. Use a standalone Node CLI host. Electron, IPC-managed hosts, Bun and embedded executables are unsupported.

The replacement retains the Node executable and flags, CLI entry, profile, overlays, Web options, working directory and DSH home. It adds `--no-open` when needed. **Use a fixed port.** The plugin refuses `--port 0` because a new random port would invalidate the old readiness URL. It also refuses `--from-default-profile` to avoid overwriting a custom profile. Relaunch manually without that option before using restart. The helper probes the actual bound HTTP or HTTPS origin, including local TLS, and accepts 2xx or 401. The external Linux script still accepts `dev`, `--port` and `--profile-home` for standard loopback Web instances.

## Failure and recovery

Scheduling errors appear in the command or tool result. While DSH is reachable the Web client polls the authenticated status endpoint under the page's base path. It shows a scheduling failure once in the originating chat. A recent `restart-failed.json` can supply context to later model requests. It does not initiate a turn.

After a failed launch the helper may serve a standalone HTTP error page on a free `127.0.0.1` port. The page displays log excerpts and offers a retry. It has no DSH authentication, TLS or reverse-proxy support. **A bound error page holds the port** until you retry or stop the page process. Before a manual start, stop that specific process. If the page is unavailable, inspect `restart-failed.json` and the restart and Web logs under the DSH home.

## Installation

Install this plugin as its own DSH bundle:

```bash
dsh plugin --profile web add @moon16u/dsh-restart
```

**Restart the host from its external terminal or service manager after installing or updating.** Without HMR, an installed update waits for that restart and the previous command handler remains active. No manual `cordis.patch.yml` edits are needed — the package carries its own patch.

When migrating from `@moon16u/dsh-plugin-restart`, remove the old package before adding this one:

```bash
dsh plugin --profile web remove @moon16u/dsh-plugin-restart
dsh plugin --profile web add @moon16u/dsh-restart
```

Do not keep both packages installed. Use the external terminal or service manager for the first restart after migration.

## Testing
```bash
npm test
```
Smoke tests use a temporary `DSH_HOME` and `DSH_RESTART_DRY_RUN=1` to write the helper without launching it. Packaging tests inspect actual offline npm tarballs and reject a missing executable bit. Shell integration tests run the complete packed script with inert stubs for process and network operations. They cover legacy direct execution and current Bash execution. Scheduling-failure tests execute inert scripts in temporary package copies. The client bundle is tested with fake RPC outcomes and status responses. Outside these isolated fixtures, omitting the flag schedules a REAL detached restart.

The test runner selects platform-appropriate suites. Native tests run on Linux, Windows and macOS and use disposable Node/HTTP hosts. If a sandbox denies loopback listening, the test stubs the HTTP transport and keeps the real IPC handoff. Linux-only shell suites are omitted elsewhere. The `Restart Native Platforms` workflow runs the dependency-free native suites on all three operating systems. Native error-page retry uses Node instead of Bash.

## License
[MIT](../../LICENSE)
