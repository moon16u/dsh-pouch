import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { endianness, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { manualTarget, ownsPort, processStart, restartLinux } from "../lib/linux-restart.js";
import { currentDshHome, webLaunchPlan } from "../lib/launch-plan.js";

const script = fileURLToPath(new URL("../scripts/dsh-restart.sh", import.meta.url));
const sandbox = () => mkdtempSync(join(tmpdir(), "dsh-restart-linux-"));

test("DSH home follows explicit, tilde, blank and relative path rules", () => {
  const home = sandbox();
  for (const [value, expected] of [
    ["~", home], ["~/a/../dev", join(home, "dev")], ["~\\work", join(home, "work")],
    ["    ", join(home, ".dsh")], ["./a/../b", join(home, "project/b")],
  ]) {
    assert.equal(currentDshHome(undefined, { DSH_HOME: value }, home, join(home, "project")), expected);
  }
  assert.equal(currentDshHome(home, { DSH_HOME: "wrong" }), home);
});

async function fakeHost(t, home, cli, execArgv = []) {
  const entry = join(home, "dsh/lib/bin.js");
  mkdirSync(join(home, "dsh/lib"), { recursive: true });
  writeFileSync(entry, "setInterval(() => {}, 1000)");
  const child = spawn(process.execPath, [...execArgv, entry, ...cli], {
    cwd: home, env: { ...process.env, DSH_HOME: home }, stdio: "ignore",
  });
  await once(child, "spawn");
  t.after(() => child.kill());
  const services = {
    profileContext: { name: "custom", cwd: home, home },
    webServer: { getOrigin: () => "https://[::1]:4343" },
  };
  const runtime = {
    platform: "linux", pid: child.pid, execPath: process.execPath,
    execArgv, argv: [process.execPath, entry, ...cli],
  };
  const plan = webLaunchPlan({ get: key => services[key] }, "wrong", "session", runtime);
  return { ...plan, start: processStart(child.pid), entryIndex: execArgv.length };
}

test("Linux replays the exact custom Web invocation, skipping an unrelated dsh.service", async (t) => {
  const home = sandbox();
  const cli = ["--profile", "custom", "--patch", "空 格 ' $.yml", "--patch=two.yml", "--host", "::1",
    "--port=4343", "--public-url", "https://app.example/ui/", "--trusted-host", "app.example",
    "--tls-cert", "cert.pem", "--tls-key", "key.pem"];
  const plan = await fakeHost(t, home, cli, ["--no-warnings"]);
  const calls = [];
  await restartLinux(plan, {
    listener: (pid, origin) => pid === plan.ownerPid && origin === "https://[::1]:4343",
    control: (op) => { calls.push(op); return String(plan.ownerPid + 1); },
    signal: (...args) => calls.push(args),
    replace: (replacement) => calls.push(replacement),
  });
  assert.deepEqual(calls, ["is-active", "show", [plan.ownerPid, "SIGTERM"], plan]);
  assert.deepEqual(plan.args, ["--no-warnings", join(home, "dsh/lib/bin.js"), ...cli, "--no-open"]);
  assert.equal(plan.executable, process.execPath);
  assert.equal(plan.cwd, home);
  assert.equal(plan.home, home);
});

test("manual node .../dsh/lib/bin.js web selects only the listener in the requested home", async (t) => {
  const home = sandbox();
  const first = await fakeHost(t, home, ["web", "--port", "3100"]);
  const other = await fakeHost(t, home, ["--profile", "web", "--port", "3200"]);
  const ids = [first.ownerPid, other.ownerPid];
  const listener = (pid, origin) => pid === first.ownerPid && origin === "http://127.0.0.1:3100";
  const target = manualTarget(home, "3100", ids, listener);
  assert.equal(target.ownerPid, first.ownerPid);
  assert.deepEqual(target.args, first.args);
  assert.equal(manualTarget(sandbox(), "3100", ids, listener), undefined);
  assert.throws(() => manualTarget(home, "3100", ids, () => true), /does not match/);
  const duplicate = await fakeHost(t, home, ["web", "--port=3100"]);
  assert.throws(() => manualTarget(home, "3100", [first.ownerPid, duplicate.ownerPid], () => true), /Ambiguous/);
});

test("Linux refuses stale PID, changed argv and unverified port without signalling or starting", async (t) => {
  const plan = await fakeHost(t, sandbox(), ["web"]);
  for (const changes of [{ start: "invalid" }, { args: [...plan.args, "--patch", "bad"] }, {}]) {
    await assert.rejects(restartLinux({ ...plan, ...changes }, {
      listener: () => Object.keys(changes).length > 0, control: () => "0",
      signal: assert.fail, replace: assert.fail,
    }), /Cannot verify|command line changed/);
  }
});

test("systemd handoff checks MainPID again before restart and waits for a different PID", async (t) => {
  const plan = await fakeHost(t, sandbox(), ["web"]);
  const calls = [];
  const options = {
    listener: () => true, signal: assert.fail, replace: assert.fail,
    control: (op) => {
      calls.push(op);
      return String(calls.includes("restart") ? 901 : plan.ownerPid);
    },
    ready: (_plan, pid) => calls.push(pid),
  };
  await restartLinux(plan, options);
  assert.equal(statSync(join(plan.home, "dsh-restart.pid")).mode & 0o777, 0o600);
  assert.deepEqual(calls, ["is-active", "show", "show", "restart", "show", 901]);
  let count = 0;
  await assert.rejects(restartLinux(plan, {
    ...options,
    control: op => {
      if (op === "restart") assert.fail("MainPID changed");
      if (op === "show") return String(++count === 1 ? plan.ownerPid : 0);
    },
  }), /MainPID changed/);
});

test("manual --port 0 and unsafe launch plans are rejected before process control", async () => {
  const home = sandbox();
  const result = spawnSync("/bin/bash", [script, "--port", "0"], {
    env: { ...process.env, DSH_HOME: home, DSH_RESTART_ALLOWED: "1" },
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /fixed Web port/);
  for (const flags of [["--from-default-profile", "web"], ["--from-default-profile=web"], ["--port", "0"], ["--port=0"]]) {
    const plan = { id: "fake", ownerPid: 1, cwd: home, home, executable: process.execPath,
      origin: "http://127.0.0.1:12345", args: ["fake.js", "custom", ...flags] };
    await assert.rejects(restartLinux(plan, { signal: assert.fail, control: assert.fail, replace: assert.fail }), /one-shot|fixed Web port/);
  }
});

test("proc listener verification requires the right IPv4 or IPv6 address, port and owned socket", () => {
  const proc = sandbox();
  const root = join(proc, "42");
  mkdirSync(join(root, "net"), { recursive: true });
  mkdirSync(join(root, "fd"));
  const row = (host, inode) => ` 0: ${host}:0C08 00000000:0000 0A 0 0 0 1000 0 ${inode}\n`;
  const ipv4 = endianness() === "LE" ? "0100007F" : "7F000001";
  const ipv6 = "0".repeat(24) + (endianness() === "LE" ? "01000000" : "00000001");
  writeFileSync(join(root, "net/tcp"), row(ipv4, 123));
  writeFileSync(join(root, "net/tcp6"), row(ipv6, 456));
  symlinkSync("socket:[123]", join(root, "fd/5"));
  assert.equal(ownsPort(42, "http://127.0.0.1:3080", proc), true);
  assert.equal(ownsPort(42, "http://127.0.0.2:3080", proc), false);
  assert.equal(ownsPort(42, "http://127.0.0.1:3081", proc), false);
  assert.equal(ownsPort(42, "https://[::1]:3080", proc), false);
  symlinkSync("socket:[456]", join(root, "fd/6"));
  assert.equal(ownsPort(42, "https://[::1]:3080", proc), true);
});
