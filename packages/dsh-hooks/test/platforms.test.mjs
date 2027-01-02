import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { commandSpec, POWERSHELL_ENCODING } from "../lib/hooks/shell.js";
import { parseConfig, discover, fingerprint } from "../lib/hooks/config.js";
import { runCommand } from "../lib/hooks/runner.js";
import { HookStore, replaceState, replaceStateAsync } from "../lib/hooks/store.js";

const definition = (changes = {}) => parseConfig(JSON.stringify({ hooks: { SessionStart: [{ hooks: [
  { id: "platform", type: "command", command: "echo test", ...changes },
] }] } }))[0];
const missing = () => Object.assign(new Error("not on PATH"), { name: "SubprocessExecutableNotFoundError" });
const signal = () => new AbortController().signal;

for (const [platform, shell] of [["posix", "bash"], ["windows", "pwsh"]]) {
  test(`auto selects ${shell} from provider ${platform} facts and preserves one command argument`, async () => {
    const entry = definition({ command: "'; & echo untouched", env: { PATH: "trusted-path", VALUE: "a b" } });
    const calls = [];
    const spec = await commandSpec({
      terminalEnvironment: async () => ({ platform, defaultShell: "must-not-be-used" }),
      resolveExecutable: async (name, env, cancellation) => {
        calls.push(name);
        assert.equal(env.PATH, "trusted-path");
        assert.equal(env.VALUE, "a b");
        assert.ok(cancellation);
        return "resolved executable with spaces";
      },
    }, entry, signal());
    assert.equal(calls.length, 1);
    assert.equal(spec.argv[0], "resolved executable with spaces");
    assert.equal(spec.argv.at(-1), shell === "pwsh" ? POWERSHELL_ENCODING + entry.command : entry.command);
    assert.equal(spec.env.DSH_HOOK_ACTIVE, "1");
    assert.equal(spec.env.DSH_HOOK_EVENT, "SessionStart");
    for (const name of ["BASH_ENV", "ENV", "NODE_OPTIONS"]) assert.equal(spec.env[name], undefined);
  });
}

for (const [platform, shell] of [["windows", "bash"], ["posix", "pwsh"]]) {
  test(`explicit ${shell} overrides ${platform} auto selection`, async () => {
    const calls = [];
    const spec = await commandSpec({
      terminalEnvironment: async () => ({ platform }),
      resolveExecutable: async (name) => { calls.push(name); return name; },
    }, definition({ shell }), signal());
    assert.deepEqual(calls, [shell]);
    assert.equal(spec.argv.includes("-Command"), shell === "pwsh");
  });
}

test("shell lookups are isolated by provider and shell, and explicit paths always bypass the cache", async () => {
  for (const platform of ["posix", "windows"]) {
    let probes = 0;
    const calls = [];
    const subprocess = {
      terminalEnvironment: async () => { probes++; return { platform }; },
      resolveExecutable: async (name, env) => { calls.push({ name, env }); return `exe-${calls.length}`; },
    };
    for (const shell of ["bash", "pwsh"]) {
      const launch = async (env = {}) => (await commandSpec(subprocess, definition({ shell, env }), signal())).argv[0];
      const first = await launch();
      assert.equal(await launch({ OTHER: "x" }), first);
      for (const key of ["PATH", "Path"]) {
        const custom = await launch({ [key]: "private" });
        assert.notEqual(custom, first);
        assert.notEqual(await launch({ [key]: "private" }), custom);
        assert.equal(calls.at(-1).env[platform === "windows" ? "PATH" : key], "private");
      }
      assert.equal(await launch(), first);
    }
    assert.equal(probes, 1);
    assert.equal(calls.length, 10);
    await assert.rejects(commandSpec(subprocess, definition(), AbortSignal.abort()), /abort/i);
    await commandSpec({ ...subprocess }, definition(), signal());
    assert.equal(probes, 2);
    assert.equal(calls.length, 11);
  }
});

test("PATHEXT overrides bypass Windows executable caching only, regardless of casing", async () => {
  for (const platform of ["windows", "posix"]) {
    const lookups = [];
    const subprocess = {
      terminalEnvironment: async () => ({ platform }),
      resolveExecutable: async (name, env) => { lookups.push(env); return `exe-${lookups.length}`; },
    };
    const launch = async (env) => (await commandSpec(subprocess, definition({ env }), signal())).argv[0];
    const original = await launch({});
    for (const key of ["PATHEXT", "PathExt", "pathext"]) {
      const env = { [key]: ".EXE;.CMD" };
      const first = await launch(env);
      if (platform === "windows") {
        assert.notEqual(first, original);
        assert.notEqual(await launch(env), first);
        assert.equal(lookups.at(-1).PATHEXT, env[key]);
      } else assert.equal(first, original);
      assert.equal(await launch({}), original);
    }
  }
});

test("a missing executable evicts the failed shell for the next launch without replay", async () => {
  for (const error of [missing(), Object.assign(new Error("gone"), { code: "ENOENT" })]) {
    let lookups = 0;
    const spawns = [];
    const subprocess = {
      terminalEnvironment: async () => ({ platform: "posix" }),
      resolveExecutable: async () => `exe-${++lookups}`,
      spawn({ argv }) {
        spawns.push(argv[0]);
        if (spawns.length === 1) throw error;
        const stream = { readFrom: () => ({ text: "" }) };
        return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: stream, stderr: stream },
          terminate() {}, waitForExit: async () => true };
      },
    };
    await commandSpec(subprocess, definition(), signal());
    const other = definition({ shell: "pwsh" });
    await commandSpec(subprocess, other, signal());
    assert.equal((await runCommand(subprocess, definition(), {})).status, "error");
    assert.deepEqual(spawns, ["exe-1"]);
    assert.equal((await commandSpec(subprocess, other, signal())).argv[0], "exe-2");
    assert.equal((await runCommand(subprocess, definition(), {})).status, "completed");
    assert.deepEqual(spawns, ["exe-1", "exe-3"]);
  }
});

test("aborted and missing provider lookups retry on the next call", async () => {
  let probes = 0, resolutions = 0;
  const platformAbort = new AbortController();
  const shellAbort = new AbortController();
  const subprocess = {
    terminalEnvironment: async () => {
      if (++probes === 1) platformAbort.abort();
      return { platform: "posix" };
    },
    resolveExecutable: async () => {
      if (++resolutions === 1) throw missing();
      if (resolutions === 2) shellAbort.abort();
      return `exe-${resolutions}`;
    },
  };
  await assert.rejects(commandSpec(subprocess, definition(), platformAbort.signal), /abort/i);
  await assert.rejects(commandSpec(subprocess, definition(), signal()), /not on PATH/);
  await assert.rejects(commandSpec(subprocess, definition(), shellAbort.signal), /abort/i);
  assert.equal((await commandSpec(subprocess, definition(), signal())).argv[0], "exe-3");
  assert.equal(probes, 2);
});

test("Windows PowerShell fallback probes installation, PATH and legacy executable in order", async () => {
  const calls = [];
  const spec = await commandSpec({
    terminalEnvironment: async () => ({ platform: "windows" }),
    resolveExecutable: async (name) => { calls.push(name); if (calls.length < 3) throw missing(); return name; },
  }, definition(), signal());
  assert.equal(calls.length, 3);
  assert.match(calls[0], /PowerShell\\7\\pwsh\.exe$/);
  assert.equal(calls[1], "pwsh");
  assert.match(calls[2], /WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.equal(spec.argv[0], calls[2]);
  assert.ok(spec.argv.at(-1).includes("UTF8Encoding"));
});

test("missing PowerShell produces an actionable failure without silently switching syntax", async () => {
  await assert.rejects(commandSpec({
    terminalEnvironment: async () => ({ platform: "windows" }),
    resolveExecutable: async () => { throw missing(); },
  }, definition(), signal()), /PowerShell is unavailable/);
});

test("permission and infrastructure lookup errors do not trigger a shell fallback", async () => {
  let calls = 0;
  await assert.rejects(commandSpec({
    terminalEnvironment: async () => ({ platform: "windows" }),
    resolveExecutable: async () => { calls++; throw Object.assign(new Error("denied"), { code: "EACCES" }); },
  }, definition(), signal()), /denied/);
  assert.equal(calls, 1);
});

test("cancellation during executable resolution prevents spawning and fallback", async () => {
  const abort = new AbortController();
  let calls = 0;
  const result = await runCommand({
    terminalEnvironment: async () => ({ platform: "windows" }),
    resolveExecutable: async () => { calls++; abort.abort(); throw missing(); },
    spawn: () => assert.fail("cancelled resolution must not spawn"),
  }, { ...definition(), cwd: os.tmpdir() }, {}, abort.signal);
  assert.equal(result.status, "cancelled");
  assert.equal(calls, 1);
});

test("unknown provider platforms fail before executable lookup or spawn", async () => {
  const result = await runCommand({
    terminalEnvironment: async () => ({ platform: "unknown" }),
    resolveExecutable: () => assert.fail(),
    spawn: () => assert.fail(),
  }, definition(), {});
  assert.equal(result.status, "error");
  assert.match(result.error, /platform/);
});

test("Windows explicit env case normalization preserves scrub and owned recursion markers", async () => {
  const spec = await commandSpec({
    terminalEnvironment: async () => ({ platform: "windows" }),
    resolveExecutable: async () => "pwsh.exe",
  }, definition({ env: { node_options: "--trusted", path: "custom", dsh_hook_active: "0", dsh_hook_event: "spoof" } }), signal());
  assert.equal(spec.env.NODE_OPTIONS, "--trusted");
  assert.equal(spec.env.PATH, "custom");
  assert.equal(spec.env.DSH_HOOK_ACTIVE, "1");
  assert.equal(spec.env.DSH_HOOK_EVENT, "SessionStart");
  assert.ok(Object.keys(spec.env).every((key) => key === key.toUpperCase()));
});

test("shell changes revoke exact-definition trust; explicit auto matches default normalization", () => {
  const base = { ...definition(), cwd: "/fixture" };
  const digest = fingerprint(base);
  assert.equal(fingerprint({ ...definition({ shell: "auto" }), cwd: base.cwd }), digest);
  for (const shell of ["bash", "pwsh"]) assert.notEqual(fingerprint({ ...base, shell }), digest);
  for (const shell of [null, "", "cmd.exe", false, {}]) assert.throws(() => definition({ shell }));
});

for (const code of ["EACCES", "EBUSY", "EPERM"]) {
  test(`Windows atomic replacement retries ${code} and preserves the same temp path`, () => {
    const calls = [];
    const delays = [];
    replaceState("temp", "target", { platform: "win32",
      rename: (...args) => { calls.push(args); if (calls.length < 4) throw Object.assign(new Error("busy"), { code }); },
      wait: (delay) => delays.push(delay),
    });
    assert.deepEqual(calls, Array(4).fill(["temp", "target"]));
    assert.deepEqual(delays, [20, 40, 80]);
  });
}

test("Windows atomic retries are bounded and POSIX or permanent failures never retry", () => {
  let attempts = 0;
  const delays = [];
  assert.throws(() => replaceState("temp", "target", { platform: "win32",
    rename: () => { attempts++; throw Object.assign(new Error("busy"), { code: "EPERM" }); },
    wait: (delay) => delays.push(delay),
  }), /busy/);
  assert.equal(attempts, 9);
  assert.deepEqual(delays, [20, 40, 80, 160, 200, 200, 200, 200]);
  for (const [platform, code] of [["darwin", "EPERM"], ["linux", "EBUSY"], ["win32", "ENOENT"]]) {
    let calls = 0;
    assert.throws(() => replaceState("temp", "target", { platform,
      rename: () => { calls++; throw Object.assign(new Error("failure"), { code }); },
      wait: () => assert.fail("unexpected retry"),
    }), /failure/);
    assert.equal(calls, 1);
  }
});

test("Windows async replacement yields during bounded sharing retries without Atomics.wait", async (t) => {
  t.mock.method(Atomics, "wait", () => assert.fail("blocking retry"));
  let yielded = false, attempts = 0;
  await replaceStateAsync("temp", "target", { platform: "win32", rename: async () => {
    if (++attempts === 1) {
      setTimeout(() => { yielded = true; }, 0);
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    }
    assert.ok(yielded);
  } });
  assert.equal(attempts, 2);
  for (const code of ["EACCES", "EBUSY", "EPERM"]) {
    const delays = [];
    await assert.rejects(replaceStateAsync("temp", "target", { platform: "win32",
      rename: async () => { throw Object.assign(new Error("busy"), { code }); },
      wait: async (ms) => delays.push(ms),
    }), /busy/);
    assert.deepEqual(delays, [20, 40, 80, 160, 200, 200, 200, 200]);
  }
});

function ledger(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "_tmp_hooks-store-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return new HookStore(path.join(root, "state.json"));
}

test("rollback restores only the affected trust or disable key", (t) => {
  const store = ledger(t);
  store.change("trust", "key", "original");
  store.change("disable", "key");
  store.record({ id: "one", status: "completed" });
  const { data } = store;
  const { runs, trust, disabled } = data;
  const original = trust.key;
  store.flush = () => { throw new Error("read only"); };
  for (const [action, key] of [["trust", "key"], ["revoke", "key"], ["enable", "key"],
    ["disable", "new"], ["trust", "new"]]) {
    assert.throws(() => store.change(action, key, "edited"), /read only/);
    assert.equal(store.data, data);
    assert.equal(store.data.runs, runs);
    assert.equal(store.data.trust.key, original);
    assert.deepEqual(trust, { key: original });
    assert.deepEqual(disabled, { key: true });
  }
});

test("an older async record cannot overwrite a synchronous completion", async (t) => {
  const store = ledger(t);
  const pending = store.recordAsync({ id: "one", status: "running" });
  assert.equal(store.data.runs[0].status, "running");
  store.record({ id: "one", status: "completed" });
  await pending;
  const expected = [{ id: "one", status: "completed" }];
  assert.deepEqual(store.data.runs, expected);
  assert.deepEqual(JSON.parse(fs.readFileSync(store.path, "utf8")).runs, expected);
});

test("async writes serialize and cannot overwrite a synchronous revocation during rename", async (t) => {
  const store = ledger(t);
  store.change("trust", "key", "hash");
  const rename = fs.promises.rename;
  const reached = Promise.withResolvers(), resume = Promise.withResolvers();
  let concurrent = 0, peak = 0;
  fs.promises.rename = async (...args) => {
    peak = Math.max(peak, ++concurrent);
    reached.resolve();
    try { await resume.promise; return await rename(...args); }
    finally { concurrent--; }
  };
  syncBuiltinESMExports();
  try {
    const first = store.recordAsync({ id: "first", status: "running" });
    await reached.promise;
    store.change("revoke", "key");
    resume.resolve();
    await first;
    assert.equal(new HookStore(store.path).trusted("key", "hash"), false);
    const writes = Array.from({ length: 12 }, (_, i) => store.recordAsync({ id: String(i), status: "completed" }));
    writes.push(store.recordAsync({ id: "first", status: "completed" }));
    await store.idle();
    const disk = new HookStore(store.path);
    assert.equal(disk.data.runs.length, 13);
    assert.deepEqual(disk.data, store.data);
    assert.equal(peak, 1);
    assert.deepEqual(fs.readdirSync(path.dirname(store.path)), ["state.json"]);
    if (process.platform !== "win32") assert.equal(fs.statSync(store.path).mode & 0o777, 0o600);
    await Promise.all(writes);
  } finally {
    resume.resolve();
    fs.promises.rename = rename;
    syncBuiltinESMExports();
  }
});

test("failed async replacements remove their temp file and leave the queue usable", async (t) => {
  const store = ledger(t);
  const file = store.path;
  store.path = path.join(path.dirname(file), "directory");
  fs.mkdirSync(store.path);
  await assert.rejects(store.flushAsync());
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["directory"]);
  store.path = file;
  await store.recordAsync({ id: "retry", status: "completed" });
  assert.deepEqual(new HookStore(file).data, store.data);
});

test("native spaced paths keep discovery, repeated ledger replacement and permissions platform-correct", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "_tmp_hooks paths-"));
  t.after(() => {
    fs.unlinkSync(path.join(root, ".dsh", "hooks.json"));
    fs.rmdirSync(path.join(root, ".dsh"));
    fs.unlinkSync(path.join(root, "state.json"));
    fs.rmdirSync(path.join(root, ".git"));
    fs.rmdirSync(root);
  });
  fs.mkdirSync(path.join(root, ".git"));
  fs.mkdirSync(path.join(root, ".dsh"));
  fs.writeFileSync(path.join(root, ".dsh", "hooks.json"), JSON.stringify({ hooks: {} }));
  assert.equal(discover({ cwd: root, home: root }).sources[2].path, path.join(fs.realpathSync(root), ".dsh", "hooks.json"));
  const store = new HookStore(path.join(root, "state.json"));
  store.change("trust", "key", "one");
  store.change("trust", "key", "two");
  assert.equal(new HookStore(store.path).trusted("key", "two"), true);
  assert.equal(fs.readdirSync(root).filter((name) => name.endsWith(".tmp")).length, 0);
  if (process.platform !== "win32") assert.equal(fs.statSync(store.path).mode & 0o777, 0o600);
});

test("failed ledger replacement retains old data, rolls back trust and removes only its own temp file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "_tmp_hooks-write-failure-"));
  const target = path.join(root, "directory-target");
  fs.mkdirSync(target);
  const store = new HookStore(path.join(root, "state.json"));
  store.path = target;
  t.after(() => { fs.rmdirSync(target); fs.rmdirSync(root); });
  assert.throws(() => store.change("trust", "key", "digest"));
  assert.equal(store.trusted("key", "digest"), false);
  assert.deepEqual(fs.readdirSync(root), ["directory-target"]);
});
