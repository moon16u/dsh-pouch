import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { packedFixture, packageRoot } from "./package-fixture.mjs";

async function waitFor(path, predicate = () => true) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    if (existsSync(path) && predicate(readFileSync(path, "utf8"))) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`isolated shell restart did not produce ${path}`);
}

test("packed shell restart supports legacy execution and current 0644 Bash execution", { timeout: 25000 }, async (t) => {
  const fixture = packedFixture();
  const keys = ["HOME", "PATH", "DSH_HOME", "DSH_BIN", "DSH_SHELL", "DSH_RESTART_DRY_RUN", "DSH_RESTART_DETACHED"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const disposers = [];
  t.after(() => {
    for (const dispose of disposers) dispose();
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fixture.cleanup();
  });

  const bin = join(fixture.dir, "bin");
  mkdirSync(bin);
  // The real worker can only discover our fake process and receive fake
  // readiness responses. It cannot enumerate/kill a live DSH or contact HTTP.
  for (const [name, body] of Object.entries({
    pgrep: 'printf "process discovery blocked\\n" >> "$DSH_HOME/isolation.log"\nexit 1',
    systemctl: 'printf "service operation blocked\\n" >> "$DSH_HOME/isolation.log"\nexit 1',
    curl: 'printf "readiness stub; no network request\\n" >> "$DSH_HOME/isolation.log"\n[[ "$DSH_BIN" != /bin/false && "$*" == *http_code* ]] || exit 7\nprintf 401',
    dsh: 'umask > "$DSH_HOME/fake-dsh-umask"\nprintf "%s\\n" "$@" > "$DSH_HOME/fake-dsh-argv"\n/bin/sleep 1\nprintf "exited\\n" > "$DSH_HOME/fake-dsh-exited"',
  })) {
    const path = join(bin, name);
    writeFileSync(path, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  }
  symlinkSync(join(packageRoot, "node_modules"), join(fixture.pkg, "node_modules"), "dir");
  process.env.HOME = fixture.dir;
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  process.env.DSH_BIN = join(bin, "dsh");
  delete process.env.DSH_SHELL;
  delete process.env.DSH_RESTART_DRY_RUN;
  delete process.env.DSH_RESTART_DETACHED;
  const script = join(fixture.pkg, "scripts", "dsh-restart.sh");

  const homeFor = (name) => {
    const home = join(fixture.dir, name);
    mkdirSync(join(home, "profiles", "web"), { recursive: true });
    process.env.DSH_HOME = home;
    return home;
  };
  const assertRestarted = async (home, expected = "--profile\nweb\n--no-open\n") => {
    await waitFor(join(home, "dsh-restart.log"), (text) => text.includes("DSH is up"));
    await waitFor(join(home, "fake-dsh-exited"));
    for (const name of ["dsh-restart.log", "dsh-web.out.log", "dsh-restart.pid"]) {
      assert.equal(statSync(join(home, name)).mode & 0o777, 0o600, name);
    }
    assert.equal(readFileSync(join(home, "fake-dsh-argv"), "utf8"), expected);
    const isolation = readFileSync(join(home, "isolation.log"), "utf8");
    assert.match(isolation, /process discovery blocked/);
    assert.match(isolation, /no network request/);
  };
  const legacyCall = (home) => execFileSync("/bin/bash", [
    "-c", 'umask 0022; exec "$1" --profile-home "$2"', "legacy-helper", script, home,
  ], { env: { ...process.env, DSH_RESTART_ALLOWED: "1" }, stdio: ["ignore", "pipe", "pipe"] });

  await t.test("the shipped 0755 script runs through a retained legacy direct-exec caller", async () => {
    const home = homeFor("legacy");
    for (const name of ["dsh-restart.log", "dsh-web.out.log", "dsh-restart.pid"]) {
      writeFileSync(join(home, name), "");
      chmodSync(join(home, name), 0o644);
    }
    legacyCall(home);
    await assertRestarted(home);
    assert.equal(readFileSync(join(home, "fake-dsh-umask"), "utf8").trim(), "0022");
    assert.equal(statSync(join(home, "fake-dsh-umask")).mode & 0o777, 0o644);
  });

  await t.test("the launcher creates a private profile directory and worker log", async () => {
    const home = join(fixture.dir, "new-profile");
    legacyCall(home);
    await waitFor(join(home, "dsh-restart.log"), (text) => text.includes("profile directory not found"));
    assert.equal(statSync(home).mode & 0o777, 0o700);
    assert.equal(statSync(join(home, "dsh-restart.log")).mode & 0o777, 0o600);
  });

  await t.test("manual dev and explicit port keep their launch defaults", async () => {
    for (const [name, args, expected] of [
      ["dev", ["dev"], "web\n--no-open\n--port\n18888\n"],
      ["explicit", ["--port", "8090"], "--profile\nweb\n--no-open\n--port\n8090\n"],
    ]) {
      const home = homeFor(name);
      execFileSync(script, ["--profile-home", home, ...args], { stdio: "ignore" });
      await assertRestarted(home, expected);
    }
  });

  await t.test("a relative worker path still resolves the fallback and retry script after cd", () => {
    const home = homeFor("relative-worker");
    const nodeBin = join(bin, "fallback-node");
    writeFileSync(nodeBin, '#!/bin/bash\numask\nprintf "%s\\n" "$@"\n', { mode: 0o755 });
    assert.throws(() => execFileSync("/bin/bash", [
      "-c", "umask 0027; exec bash scripts/dsh-restart.sh",
    ], {
      cwd: fixture.pkg, stdio: ["ignore", "pipe", "pipe"], timeout: 5000,
      env: {
        ...process.env, DSH_RESTART_DETACHED: "1", DSH_BIN: "/bin/false",
        DSH_WORKSPACE: home, NODE_BIN: nodeBin,
      },
    }), { status: 1 });
    const marker = join(home, "restart-failed.json");
    assert.equal(JSON.parse(readFileSync(marker, "utf8")).scriptPath, script);
    const log = join(home, "dsh-restart-error-server.log");
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n"), [
      "0027", join(fixture.pkg, "scripts", "dsh-restart-error-server.js"), "--config", marker,
    ]);
    for (const file of [marker, log, join(home, "dsh-web.out.log"), join(home, "dsh-restart.pid")]) {
      assert.equal(statSync(file).mode & 0o777, 0o600);
    }
  });

  chmodSync(script, 0o644);
  await t.test("the original direct-exec failure is reproduced when the executable bit is lost", () => {
    const home = homeFor("legacy-without-exec");
    assert.throws(() => legacyCall(home), (error) => {
      assert.equal(error.status, 126);
      assert.match(String(error.stderr), /Permission denied/);
      return true;
    });
    assert.equal(existsSync(join(home, "fake-dsh-argv")), false);
  });

  await t.test("the current handler still runs the real 0644 script through Bash", async () => {
    const home = homeFor("current ' & 中文");
    const original = process.argv;
    t.after(() => { process.argv = original; });
    process.argv = [process.execPath, join(home, "dsh/lib/bin.js"), "--profile", "custom", "--patch", "ab' $HOME.yml", "--port", "4500"];
    // The packed Bash entry delegates to this inert worker, which cannot
    // signal the test runner, call systemctl or spawn the captured command.
    writeFileSync(join(fixture.pkg, "lib", "linux-restart.js"), `
      import { writeFileSync } from "node:fs";
      export function processStart() { return "123"; }
      if (import.meta.main) {
        writeFileSync(process.env.DSH_HOME + "/worker-umask", String(process.umask()));
        writeFileSync(process.env.DSH_HOME + "/target.json", process.argv[4]);
      }
    `);
    const commands = [];
    const { apply } = await import(pathToFileURL(join(fixture.pkg, "lib", "index.js")));
    apply({
      get: name => name === "webServer" ? { getOrigin: () => "http://127.0.0.1:4500" } : undefined,
      commands: { register: (command) => commands.push(command) },
      tools: { register() {} },
      effect: (fn) => { disposers.push(fn()); },
    });
    const previousMask = process.umask(0o027);
    try {
      const result = await commands.find((command) => command.name === "restart").handler({});
      assert.equal(result.kind, "success");
    } finally {
      process.umask(previousMask);
    }
    await waitFor(join(home, "target.json"));
    assert.equal(Number(readFileSync(join(home, "worker-umask"), "utf8")), 0o027);
    for (const name of ["dsh-restart.schedule.log", "dsh-restart-helper.log", "dsh-restart.schedule.status"]) {
      assert.equal(statSync(join(home, name)).mode & 0o777, 0o600);
    }
    const plan = JSON.parse(readFileSync(join(home, "target.json")));
    assert.equal(plan.ownerPid, process.pid);
    assert.equal(plan.origin, "http://127.0.0.1:4500");
    assert.equal(plan.home, home);
    assert.deepEqual(plan.args, [...process.execArgv, ...process.argv.slice(1), "--no-open"]);
    assert.equal(existsSync(join(home, "isolation.log")), false);
    await waitFor(join(home, "dsh-restart.schedule.status"), (text) => / 0\n$/.test(text));
  });
});
