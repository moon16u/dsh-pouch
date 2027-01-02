import { spawn } from "node:child_process";
import { closeSync, existsSync, fchmodSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { checkRestartArgs } from "./launch-plan.js";
import { nativeEnvironment } from "./native-restart.js";

const ERROR_SERVER = fileURLToPath(new URL("../scripts/dsh-restart-error-server.js", import.meta.url));
const WORKER = fileURLToPath(new URL("../scripts/dsh-restart-worker.mjs", import.meta.url));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if (error.code === "ESRCH") return false;
    throw error; // Unreadable is not proof that the old host has exited.
  }
}

export function webResponds(origin, readiness = false, transport) {
  return new Promise((resolve) => {
    const url = new URL(origin);
    const request = transport ?? (url.protocol === "https:" ? httpsRequest : httpRequest);
    // This credential-free probe addresses the application's own listener,
    // including local TLS configurations using a self-signed certificate.
    const req = request(url, { method: "GET", agent: false, timeout: 1000, rejectUnauthorized: false }, (res) => {
      res.resume();
      // Any response blocks a second launch. A 503 error page is never ready.
      resolve(!readiness || res.statusCode === 401 || (res.statusCode >= 200 && res.statusCode < 300));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(false));
    req.end();
  });
}

export function validateNativePlan(plan) {
  if (!plan || typeof plan.id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(plan.id) || !Number.isInteger(plan.ownerPid) || plan.ownerPid <= 0
    || typeof plan.executable !== "string" || !Array.isArray(plan.args) || !plan.args.every((arg) => typeof arg === "string")
    || typeof plan.home !== "string" || typeof plan.cwd !== "string" || typeof plan.origin !== "string") {
    throw new Error("Invalid native restart plan.");
  }
  const origin = new URL(plan.origin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.port === "0") {
    throw new Error("Invalid native restart origin.");
  }
  checkRestartArgs(plan.args);
  return plan;
}

// The worker inherits the caller's umask for the replacement host. Restrict
// restart files explicitly, including files left behind by earlier versions.
function openPrivate(path, flags) {
  const fd = openSync(path, flags, 0o600);
  try {
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function writePrivate(path, content) {
  const fd = openPrivate(path, "w");
  try {
    writeFileSync(fd, content);
  } finally {
    closeSync(fd);
  }
}

export function writeRestartPid(home, pid) {
  writePrivate(join(home, "dsh-restart.pid"), String(pid));
}

function persistFailure(plan, reason, previousPid) {
  const path = join(plan.home, "restart-failed.json");
  let old = {};
  try { old = JSON.parse(readFileSync(path, "utf8")); } catch {}
  const origin = new URL(plan.origin);
  const failure = {
    source: "schedule",
    attemptId: plan.id,
    sessionId: plan.sessionId,
    time: new Date().toISOString(),
    reason,
    logPath: join(plan.home, "dsh-web.out.log"),
    profileHome: plan.home,
    port: Number(origin.port || (origin.protocol === "https:" ? 443 : 80)),
    mode: "native",
    scriptPath: WORKER,
    nativePlan: { ...plan, ownerPid: previousPid },
    retryCount: old.retryCount || 0,
    lastRetryAt: old.lastRetryAt || "",
  };
  mkdirSync(plan.home, { recursive: true, mode: 0o700 });
  writePrivate(path, JSON.stringify(failure));
  return path;
}

export async function runNativeRestart(plan, internals = {}) {
  validateNativePlan(plan);
  const alive = internals.alive || processAlive;
  const responds = internals.responds || webResponds;
  const pause = internals.sleep || sleep;
  const spawnChild = internals.spawn || spawn;
  let previousPid = plan.ownerPid;
  const env = nativeEnvironment(process.env, plan.home, plan.platform);
  try {
    // appExit calls shutdown.shutdown(code). Its 5s timer bounds disposal only.
    // Successful disposal sets exitCode and leaves Node to drain open handles.
    // Our independent deadline prevents launching while the owner is still alive.
    for (let n = 0; n < 40 && alive(plan.ownerPid); n++) await pause(250);
    if (alive(plan.ownerPid)) throw new Error("The original DSH host did not exit within 10 seconds; no replacement was started.");
    if (await responds(plan.origin)) throw new Error("The Web port is already occupied; no competing DSH instance was started.");
    const fd = openPrivate(join(plan.home, "dsh-web.out.log"), "a");
    let child;
    try {
      child = spawnChild(plan.executable, plan.args, {
        cwd: plan.cwd, env, detached: true, windowsHide: true,
        stdio: ["ignore", fd, fd],
      });
    } finally {
      closeSync(fd);
    }
    let ended = false;
    let spawnError;
    child.once("exit", () => { ended = true; });
    child.once("error", (error) => { spawnError = error; });
    await new Promise((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    previousPid = child.pid;
    child.unref();
    writeRestartPid(plan.home, child.pid);
    await waitForWeb(plan, child.pid, { ...internals, alive: (pid) => {
      if (spawnError) throw spawnError;
      return !ended && alive(pid);
    } });
    return true;
  } catch (error) {
    const marker = persistFailure(plan, error.message, previousPid);
    console.error("[dsh-restart]", error.message);
    // An existing host/foreign listener must never be displaced by an error page.
    const origin = new URL(plan.origin);
    if (internals.errorPage !== false && origin.protocol === "http:" && origin.hostname === "127.0.0.1" && !alive(previousPid) && !await responds(plan.origin)) {
      const fd = openPrivate(join(plan.home, "dsh-restart-error-server.log"), "a");
      try {
        const child = spawnChild(plan.executable, [ERROR_SERVER, "--config", marker], {
          env, detached: true, windowsHide: true, stdio: ["ignore", fd, fd],
        });
        child.on("error", (failure) => console.error("[dsh-restart] error page:", failure.message));
        child.unref();
      } finally { closeSync(fd); }
    }
    return false;
  }
}

export async function waitForWeb(plan, pid, { alive = processAlive, responds = webResponds, sleep: pause = sleep, ownsPort } = {}) {
  for (let n = 0; n < 60; n++) {
    if (!alive(pid)) throw new Error("The replacement DSH process exited during startup.");
    if (await responds(plan.origin, true) && (!ownsPort || ownsPort(pid, plan.origin))) {
      if (!alive(pid)) throw new Error("The replacement DSH process exited during startup.");
      const marker = join(plan.home, "restart-failed.json");
      if (existsSync(marker)) renameSync(marker, join(plan.home, `restart-failed.${plan.id}.resolved.json`));
      return;
    }
    await pause(500);
  }
  throw new Error("The replacement DSH Web server did not become ready within 30 seconds.");
}
