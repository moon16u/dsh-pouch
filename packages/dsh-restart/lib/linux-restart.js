import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, constants, readFileSync, readdirSync, readlinkSync, writeFileSync } from "node:fs";
import { endianness } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { currentDshHome } from "./launch-plan.js";
import { runNativeRestart, validateNativePlan, waitForWeb } from "./native-worker.js";

export function processStart(pid) {
  // Field 22 follows the parenthesized comm, which itself may contain ')' or spaces.
  const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (!/^\d+$/.test(start)) throw new Error("Cannot verify Linux process start time.");
  return start;
}

function nulList(pid, file) {
  return readFileSync(`/proc/${pid}/${file}`, "utf8").split("\0").slice(0, -1);
}

// /proc/net/tcp{,6} prints each 32-bit address word in host byte order.
function socketHost(hex) {
  const bytes = Buffer.from(hex, "hex");
  if (endianness() === "LE") bytes.swap32();
  if (bytes.length === 4) return [...bytes].join(".");
  const groups = bytes.toString("hex").match(/.{4}/g);
  return new URL(`http://[${groups.join(":")}]`).hostname;
}

// Match the address and port, then tie the listening inode to this PID.
// A response from an unrelated server or an inspector port isn't sufficient.
export function ownsPort(pid, origin, proc = "/proc") {
  const url = new URL(origin);
  const port = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  const sockets = new Set();
  const root = join(proc, String(pid));
  const table = url.hostname.startsWith("[") ? "tcp6" : "tcp";
  for (const row of readFileSync(join(root, "net", table), "utf8").split("\n")) {
    const fields = row.trim().split(/\s+/);
    if (fields[3] !== "0A") continue;
    const [host, hexPort] = fields[1].split(":");
    if (parseInt(hexPort, 16) === port && socketHost(host) === url.hostname) {
      sockets.add(`socket:[${fields[9]}]`);
    }
  }
  const dir = join(root, "fd");
  return readdirSync(dir).some((fd) => {
    try { return sockets.has(readlinkSync(join(dir, fd))); }
    catch (error) { if (error.code !== "ENOENT") throw error; return false; }
  });
}

function processHome(pid, cwd) {
  const env = Object.fromEntries(nulList(pid, "environ").filter(v => /^(HOME|DSH_HOME)=/.test(v))
    .map(v => [v.slice(0, v.indexOf("=")), v.slice(v.indexOf("=") + 1)]));
  if (!env.HOME && !env.DSH_HOME?.startsWith("/")) throw new Error("Cannot determine target DSH home.");
  return currentDshHome(undefined, env, env.HOME, cwd);
}

function systemctl(...args) {
  return execFileSync("systemctl", ["--user", ...args, "dsh.service"], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function mainPid(control) {
  return Number(control("show", "--property", "MainPID", "--value"));
}

function verifyTarget(plan, listener) {
  const pid = plan.ownerPid;
  if (pid <= 1 || pid === process.pid || processStart(pid) !== plan.start
      || readlinkSync(`/proc/${pid}/exe`) !== plan.executable || !listener(pid, plan.origin)) {
    throw new Error("Cannot verify target PID, executable and Web listener. Refusing to stop it.");
  }
  if (processHome(pid, plan.cwd) !== plan.home) throw new Error("Target DSH home mismatch.");
  const [, ...args] = nulList(pid, "cmdline");
  // Node normalizes a relative entry path in process.argv[1].
  if (!Number.isInteger(plan.entryIndex) || !args[plan.entryIndex]) throw new Error("Invalid CLI entry.");
  args[plan.entryIndex] = resolve(plan.cwd, args[plan.entryIndex]);
  if (!args.includes("--no-open")) args.push("--no-open");
  if (JSON.stringify(args) !== JSON.stringify(plan.args)) throw new Error("Target command line changed.");
  accessSync(plan.cwd, constants.X_OK);
  accessSync(plan.args[plan.entryIndex], constants.R_OK);
}

export async function restartLinux(plan, {
  control = systemctl, listener = ownsPort, signal = process.kill,
  replace = runNativeRestart, ready = waitForWeb,
} = {}) {
  validateNativePlan(plan);
  let active = false;
  try { control("is-active", "--quiet"); active = true; } catch {}
  const managed = active && mainPid(control) === plan.ownerPid;
  verifyTarget(plan, listener);
  if (!managed) {
    signal(plan.ownerPid, "SIGTERM");
    return replace(plan, { ownsPort: listener });
  }
  // Never fall back to a competing manual launch after a service operation.
  if (mainPid(control) !== plan.ownerPid) throw new Error("dsh.service MainPID changed.");
  control("restart");
  for (let n = 0; n < 40; n++) {
    const pid = mainPid(control);
    if (Number.isSafeInteger(pid) && pid > 1 && pid !== plan.ownerPid) {
      writeFileSync(join(plan.home, "dsh-restart.pid"), String(pid));
      await ready(plan, pid, { ownsPort: listener });
      return true;
    }
    await sleep(250);
  }
  throw new Error("dsh.service did not report a new MainPID.");
}

// Manual calls have no host snapshot. Only accept a single unambiguous Web
// CLI with a readable environment, matching home and actual listening port.
export function manualTarget(home, port, candidates, listener = ownsPort) {
  const matches = [];
  for (const pid of candidates) {
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) continue;
    const [, entry, ...cli] = nulList(pid, "cmdline");
    if (!/(?:^|\/)dsh(?:\/lib\/bin\.js)?$/.test(entry)) continue;
    if (!(cli[0] === "web" || cli[0] === "--profile=web" || (cli[0] === "--profile" && cli[1] === "web"))) continue;
    const cwd = readlinkSync(`/proc/${pid}/cwd`);
    if (processHome(pid, cwd) !== home) continue;
    const origin = `http://127.0.0.1:${port}`;
    if (!listener(pid, origin)) continue;
    const portOption = cli.findLastIndex(arg => /^--port(?:=|$)/.test(arg));
    if (portOption !== -1 && Number(cli[portOption].split("=")[1] ?? cli[portOption + 1]) !== Number(port)) {
      throw new Error("The requested port does not match the Web CLI port.");
    }
    if (cli.some(arg => /^--(?:host|tls-cert|tls-key)(?:=|$)/.test(arg))) {
      throw new Error("Use the in-app command for a custom host or TLS listener.");
    }
    matches.push({
      id: randomUUID(), ownerPid: pid, start: processStart(pid), entryIndex: 0,
      executable: readlinkSync(`/proc/${pid}/exe`), platform: "linux", home, cwd, origin,
      args: [resolve(cwd, entry), ...cli, ...(cli.includes("--no-open") ? [] : ["--no-open"])],
    });
  }
  if (matches.length > 1) throw new Error("Ambiguous DSH listener. Refusing to stop multiple hosts.");
  return matches[0];
}

if (import.meta.main) {
  const [mode, home, value, ...pids] = process.argv.slice(2);
  const plan = mode === "--manual" ? manualTarget(resolve(home), value, pids.map(Number)) : JSON.parse(value);
  if (!plan) process.exitCode = 3; // Manual start with no matching process.
  else if (plan.home !== resolve(home)) throw new Error("Target home mismatch.");
  else if (await restartLinux(plan)) console.log(`DSH is up at ${plan.origin}/`);
  else process.exitCode = 1;
}
