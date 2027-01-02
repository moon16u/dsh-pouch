import { join } from "node:path";
import { currentDshHome, webLaunchPlan } from "./launch-plan.js";
import { constants, readFileSync, statSync } from "node:fs";
import { access, mkdir, open, readFile, stat, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { processStart } from "./linux-restart.js";
import { fileURLToPath } from "node:url";
import { defineTool } from "@deepseek-ai/dsh-tools";

export const name = "dsh-restart";
export const inject = ["commands", "tools"];

// Fixed restart delay: the user wants every restart to happen 3 seconds after
// the request. Even if a model passes delay_ms (e.g. 15000), it is ignored and
// replaced with this constant.
const FIXED_DELAY_MS = 3000;
const execFileAsync = promisify(execFile);
const SCRIPT = join(fileURLToPath(new URL("../scripts/", import.meta.url)), "dsh-restart.sh");
// Written by dsh-restart.sh's failure branches; removed by its success path.
const FAILURE_MARKER = "restart-failed.json";
// Stop surfacing a failure notice after this long — the marker may survive if
// the user never restarts successfully again, and an ancient failure is noise.
const FAILURE_NOTICE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

async function logTail(path) {
  try {
    const file = await open(path, "r");
    try {
      const { size } = await file.stat();
      const buffer = Buffer.alloc(Math.min(size, 2048));
      const offset = size - buffer.length;
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      let start = 0;
      if (offset > 0) {
        while (start < bytesRead && (buffer[start] & 0xc0) === 0x80) start++;
      }
      return buffer.toString("utf8", start, bytesRead).trim();
    } finally {
      await file.close();
    }
  } catch {
    return "";
  }
}

async function schedulingFailure(dshHome, attempt, reason, logPath, publish) {
  const failure = {
    source: "schedule",
    attemptId: attempt.id,
    sessionId: attempt.sessionId,
    time: new Date().toISOString(),
    reason,
    logPath,
    retryCount: 0,
  };
  // Keep the live GUI notification even if the home becomes unwritable.
  publish(failure);
  await writeFile(join(dshHome, FAILURE_MARKER), JSON.stringify(failure), { mode: 0o600 });
  return failure;
}

async function scheduleDetachedRestart(plan, delayMs, track, publish, signal) {
  const { home: dshHome, id, sessionId } = plan;
  const attempt = { id, sessionId };
  await access(SCRIPT, constants.R_OK);
  signal.throwIfAborted();
  await execFileAsync("/bin/bash", ["-n", SCRIPT]);
  const start = processStart(plan.ownerPid, await readFile(`/proc/${plan.ownerPid}/stat`, "utf8"));
  signal.throwIfAborted();
  const statusPath = join(dshHome, "dsh-restart.schedule.status");
  const scheduleLog = join(dshHome, "dsh-restart.schedule.log");
  const helperLog = join(dshHome, "dsh-restart-helper.log");
  const args = ["--profile-home", dshHome, "--target-plan", plan.executable, JSON.stringify({ ...plan, start, entryIndex: process.execArgv.length })]
    .map(shellQuote)
    .join(" ");
  const helper = `#!/usr/bin/env bash
# Detached restart helper written by @moon16u/dsh-restart.
# Record the launcher result even when bash cannot open the installed script.
set -e
ORIG_UMASK="$(umask)"
umask 077
report_exit() {
  code=$?
  printf '%s %s\\n' ${shellQuote(attempt.id)} "$code" > ${shellQuote(statusPath)}
}
trap report_exit EXIT
printf '%s running\\n' ${shellQuote(attempt.id)} > ${shellQuote(statusPath)}
sleep ${Math.max(0, Number(delayMs) || 0) / 1000}
(
  umask "$ORIG_UMASK"
  DSH_RESTART_DETACHED=1 exec /bin/bash ${shellQuote(SCRIPT)} ${args}
) >> ${shellQuote(scheduleLog)} 2>&1
`;
  const helperPath = join(dshHome, `dsh-restart-helper-${plan.ownerPid}.sh`);
  await mkdir(dshHome, { recursive: true, mode: 0o700 });
  await writeFile(helperPath, helper, { mode: 0o700 });
  signal.throwIfAborted();
  // Test/ops safety valve: with DSH_RESTART_DRY_RUN=1 the helper file is
  // written but never spawned. The smoke tests set this — their handler
  // invocations would otherwise schedule a REAL detached restart of whatever
  // DSH_HOME instance the test process inherited (this actually restarted
  // production once; see smoke.test.mjs).
  if (process.env.DSH_RESTART_DRY_RUN === "1") {
    return helperPath;
  }
  await writeFile(scheduleLog, "", { mode: 0o600 });
  await writeFile(helperLog, "", { mode: 0o600 });
  // Launch the helper through setsid+nohup so it is reparented to init
  // immediately and survives the DSH process being killed. A plain
  // spawn(detached) does not reparent while the parent DSH process is still
  // alive, so the helper would remain a child of DSH and die with it.
  const launch = `for dependency in nohup setsid env sleep; do
  command -v "$dependency" >/dev/null || { printf 'Missing restart dependency: %s\\n' "$dependency" >&2; exit 127; }
done
nohup setsid env DSH_RESTART_ALLOWED=1 DSH_HOME=${shellQuote(dshHome)} /bin/bash ${shellQuote(helperPath)} >>${shellQuote(helperLog)} 2>&1 < /dev/null &`;
  signal.throwIfAborted();
  await execFileAsync("/bin/bash", ["-c", launch]);
  const launchTime = Date.now();
  const startupDeadline = launchTime + delayMs + 5000;
  // Allow 10s for shutdown, 30s for readiness and 5s of margin. Repeated
  // observations of "running" must not keep moving the deadline forward.
  const workerDeadline = launchTime + delayMs + 45000;
  let acknowledged = false;
  let busy = false;
  let stopped = false;
  const timer = setInterval(async () => {
    if (busy || stopped) return;
    busy = true;
    try {
      const [statusId, code] = (await logTail(statusPath)).split(" ");
      if (stopped) return;
      if (statusId === attempt.id && code === "running") acknowledged = true;
      if (statusId === attempt.id && code === "0") {
        stop();
        return;
      }
      const failed = statusId === attempt.id && /^\d+$/.test(code);
      const deadline = acknowledged ? workerDeadline : startupDeadline;
      if (!failed && Date.now() < deadline) return;
      const launcherDetail = failed ? await logTail(scheduleLog) : "";
      const logPath = launcherDetail ? scheduleLog : helperLog;
      const detail = launcherDetail || await logTail(helperLog);
      if (stopped) return;
      const reason = failed
        ? `Restart launcher exited with code ${code}.`
        : "Restart helper did not report completion before the deadline.";
      await schedulingFailure(dshHome, attempt, detail ? `${reason}\n${detail}` : reason, logPath, publish);
      stop();
    } catch (error) {
      stop();
      console.error("[dsh-restart] cannot record scheduling failure:", error);
    } finally {
      busy = false;
    }
  }, 100);
  let untrack;
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    untrack?.();
  };
  untrack = track(stop);
  timer.unref();
  return helperPath;
}

function recentFailure(liveFailure) {
  const latest = liveFailure();
  return latest && Date.now() - Date.parse(latest.time) <= FAILURE_NOTICE_MAX_AGE_MS ? latest : null;
}

function readFailure(liveFailure, home) {
  const latest = recentFailure(liveFailure);
  if (latest) return latest;
  const path = join(home, FAILURE_MARKER);
  if (Date.now() - statSync(path).mtimeMs > FAILURE_NOTICE_MAX_AGE_MS) return null;
  return JSON.parse(readFileSync(path, "utf8"));
}

async function readFailureAsync(liveFailure, home) {
  const latest = recentFailure(liveFailure);
  if (latest) return latest;
  const path = join(home, FAILURE_MARKER);
  try {
    const info = await stat(path);
    if (!info.isFile() || Date.now() - info.mtimeMs > FAILURE_NOTICE_MAX_AGE_MS) return null;
    return JSON.parse(await readFile(path, "utf8"));
  } catch {
    // No marker, a partial write, or an unavailable home means no notice.
    return null;
  }
}

function registerFailureStatus(ctx, liveFailure, home) {
  ctx.inject(["connection"], (scope) => {
    const connection = scope.get ? scope.get("connection") : scope.connection;
    if (typeof connection?.fetch?.register !== "function") return;
    // connection.fetch authenticates requests; a raw webServer route would not.
    const dispose = connection.fetch.register({
      path: "/api/dsh-restart/status",
      methods: ["GET"],
      requestBody: "buffered",
      async fetch() {
        const marker = await readFailureAsync(liveFailure, home);
        const failure = marker?.source === "schedule" ? marker : null;
        return new Response(JSON.stringify({ failure }), {
          headers: {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
          },
        });
      },
    });
    if (typeof scope.effect === "function") scope.effect(() => dispose);
  });
}

// Failure-visibility notice: dsh-restart.sh writes restart-failed.json when a
// restart fails (the browser then sees the error page served by
// dsh-restart-error-server.js), and removes it on the next successful start.
// While the marker exists, surface it as a dynamic prompt section so the model
// tells the user about the failure at the start of the next conversation —
// this covers the "user fixed it manually, DSH came up much later" gap where
// nobody ever looked at the browser again. Returns "" (contributes nothing)
// whenever the marker is absent or stale; must never throw into assembly.
function failureNoticeSection(liveFailure, home) {
  return {
    name: "dsh-restart:failure-notice",
    order: 190,
    text: () => {
      try {
        const m = readFailure(liveFailure, home);
        if (!m) return "";
        if (m.source === "schedule") {
          return [
            "系统提示：上一次 DSH 重启调度失败。请在回复开头用一句话告知用户。",
            `失败时间 ${m.time ?? "未知"}；原因：${m.reason ?? "未知"}。`,
            `日志：${m.logPath ?? join(home, "dsh-restart.schedule.log")}。`,
          ].join("\n");
        }
        const retries = Number(m.retryCount) || 0;
        return [
          "系统提示：上一次 DSH 自动重启曾失败，且此后还没有一次成功的重启将其清除。",
          `失败时间 ${m.time ?? "未知"}；原因：${m.reason ?? "未知"}；报错页上的“重新启动”按钮已被按下 ${retries} 次。`,
          "请在回复的开头用一句话告知用户此事（例如提醒其浏览器里可能还开着报错页）。",
          `细节可查看 ${m.logPath ?? join(home, "dsh-restart-error-server.log")} 与同目录的 ${FAILURE_MARKER}；一次成功的重启会自动删除该标记。`,
        ].join("\n");
      } catch {
        return "";
      }
    },
  };
}

export function apply(ctx) {
  if (ctx.get?.("profileContext")?.name === "desktop") {
    throw new Error("dsh-restart is Web-only. DeepSeek Harness Desktop on Windows/macOS is not supported; quit and reopen the desktop application.");
  }
  const home = currentDshHome(ctx.get?.("profileContext")?.home);
  const monitors = new Set();
  const lifetime = new AbortController();
  let scheduling = false;
  let latestFailure = null;
  const liveFailure = () => latestFailure;
  if (typeof ctx.effect === "function") {
    ctx.effect(() => () => {
      lifetime.abort(new Error("DSH restart cancelled because the plugin was disposed."));
      for (const stop of monitors) stop();
      monitors.clear();
    });
  }
  // The notice is optional — a runtime without a prompt registry still gets
  // the commands and the tool. It must be registered through ctx.inject rather
  // than read with ctx.get at apply time: row order carries no load semantics,
  // so when the system-prompt row activates after this one, ctx.get returns
  // undefined and the section would be dropped for the whole process.
  if (typeof ctx.inject === "function") {
    registerFailureStatus(ctx, liveFailure, home);
    ctx.inject(["systemPrompt"], (scope) => {
      const systemPrompt = scope.get ? scope.get("systemPrompt") : scope.systemPrompt;
      if (systemPrompt) systemPrompt.section(failureNoticeSection(liveFailure, home));
    });
  } else {
    try {
      const systemPrompt = ctx.get ? ctx.get("systemPrompt") : undefined;
      if (systemPrompt) systemPrompt.section(failureNoticeSection(liveFailure, home));
    } catch {
      // Test doubles and exotic runtimes: the notice is best-effort.
    }
  }

  async function schedule(agent) {
    if (monitors.size || scheduling) return { ok: false, text: "A DSH restart is already scheduled; wait for its launcher to finish." };
    scheduling = true;
    try {
      lifetime.signal.throwIfAborted();
      const track = (stop) => {
        // The scope may have been disposed while the launcher was starting.
        if (lifetime.signal.aborted) return stop();
        monitors.add(stop);
        return () => monitors.delete(stop);
      };
      const publish = (failure) => { latestFailure = failure; };
      let helperPath;
      if (process.platform === "win32" || process.platform === "darwin") {
        const { scheduleNativeRestart } = await import("./native-restart.js");
        lifetime.signal.throwIfAborted();
        helperPath = await scheduleNativeRestart(ctx, home, agent?.session?.id, FIXED_DELAY_MS, track, publish);
      } else {
        const plan = webLaunchPlan(ctx, home, agent?.session?.id);
        helperPath = await scheduleDetachedRestart(plan, FIXED_DELAY_MS, track, publish, lifetime.signal);
      }
      return { ok: true, text: `DSH restart scheduled in ${FIXED_DELAY_MS / 1000}s. Helper: ${helperPath}` };
    } catch (error) {
      return {
        ok: false,
        text: `Failed to schedule DSH restart: ${errorText(error)}. Logs: ${join(home, "dsh-restart-helper.log")} and ${join(home, "dsh-restart.schedule.log")}`,
      };
    } finally {
      scheduling = false;
    }
  }
  const restartHandler = async (invocation) => {
    const result = await schedule(invocation?.agent);
    return { kind: result.ok ? "success" : "error", text: result.text };
  };

  ctx.commands.register({
    name: "restart",
    description: "在 3 秒后平滑重启 DSH 进程",
    handler: restartHandler,
  });

  ctx.commands.register({
    name: "dsh-restart",
    description: "在 3 秒后平滑重启 DSH 进程",
    handler: restartHandler,
  });

  ctx.tools.register(defineTool({
    name: "dsh_restart",
    description: "Schedule a DSH restart in exactly 3 seconds. Returns after scheduling. Conversation recovery after reload depends on host policy. Use this when the user asks to restart DSH/current process. This tool has no parameters; the delay is fixed at 3000ms (3s) and cannot be changed.",
    parameters: {},
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          ok: { type: "boolean", required: true },
          text: { type: "string", required: true },
        },
      },
      render: (args, value) => [{ type: "text", text: value.text }],
    },
    execute: (_args, exec) => Promise.resolve(schedule(exec?.agent)),
  }));
}
