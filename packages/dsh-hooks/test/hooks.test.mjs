import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import os from "node:os";
import path from "node:path";
import { parseConfig, matches, validateMatcher, discover, fingerprint, EVENTS } from "../lib/hooks/config.js";
import { HookStore } from "../lib/hooks/store.js";
import { HookEngine } from "../lib/hooks/engine.js";
import { parseOutput, runCommand, bounded } from "../lib/hooks/runner.js";
import { registerAdapters } from "../lib/hooks/adapters.js";
import { registerRoutes, API } from "../lib/hooks/routes.js";
import { Context } from "@deepseek-ai/cordis";
import { Config, apply } from "../lib/index.js";
import { resolveHooksHome } from "../lib/hooks/index.js";

const document = (hooks = [{ id: "test", type: "command", command: "printf hello" }], event = "SessionStart", matcher = "*") =>
  JSON.stringify({ version: 1, hooks: { [event]: [{ matcher, hooks }] } });
const definition = (overrides = {}, event = "SessionStart") => parseConfig(document([
  { id: "test", type: "command", command: "printf hello", ...overrides },
], event))[0];
function cleanup(root) {
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isDirectory()) cleanup(file);
    else fs.unlinkSync(file);
  }
  fs.rmdirSync(root);
}
function fixture(t, config = document(), execute, workingDirectory) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "_tmp_dsh-hooks-test-")));
  const cwd = path.join(root, "workspace");
  const home = path.join(root, "home");
  fs.mkdirSync(cwd); fs.mkdirSync(home); fs.mkdirSync(path.join(cwd, ".git"));
  const settings = { commandHooksEnabled: true, commandHooks: config };
  const store = new HookStore(path.join(home, "state.json"));
  const calls = [];
  const engine = new HookEngine({ store, cwd, home, workingDirectory, profile: "test", subprocess: {},
    getConfig: () => settings, logger: { warn() {} },
    execute: execute ?? (async (subprocess, entry, input) => {
      calls.push({ entry, input }); return { status: "completed", stdout: "context", exitCode: 0 };
    }) });
  const agent = { session: { header: { id: "session-1", cwd } }, options: { model: "offline" } };
  t.after(async () => { await engine.dispose(); cleanup(root); });
  return { root, cwd, home, settings, store, engine, agent, calls };
}
function trustAll(f) {
  for (const entry of f.engine.inspect(f.cwd).entries) f.engine.change("trust", f.cwd, entry.key, entry.hash);
}

test("native config defaults are bounded and command execution remains opt-in", () => {
  const entry = definition();
  assert.equal(entry.timeout, 30);
  assert.equal(entry.async, false);
  assert.equal(entry.maxOutputBytes, 65536);
  assert.equal(entry.onError, "continue");
  assert.equal(entry.shell, "auto");
  assert.equal(Config({}).commandHooksEnabled, true);
  assert.throws(() => parseConfig('{"hooks":{"PreCompact":[]}}'), /unsupported event/);
});
for (const [label, change] of [
  ["unknown event", { event: "PreCompact" }],
  ["MCP type", { type: "mcp_tool" }],
  ["Windows command", { commandWindows: "cmd.exe" }],
  ["unknown shell", { shell: "cmd" }],
  ["non-string shell", { shell: 123 }],
  ["empty command", { command: "" }],
  ["negative timeout", { timeout: -1 }],
  ["unbounded timeout", { timeout: 601 }],
  ["fraction timeout", { timeout: 0.5 }],
  ["unbounded output", { maxOutputBytes: 99999999 }],
  ["unlimited context", { contextBytes: 0 }],
  ["invalid env", { env: { BAD: 1 } }],
  ["array env", { env: [] }],
  ["NUL command", { command: "a\0b" }],
  ["bad watchFiles", { watchFiles: [""] }],
  ["bad enabled", { enabled: "yes" }],
  ["async failure block", { async: true, onError: "block" }],
]) {
  test(`config rejects ${label}`, () => {
    const { event = "SessionStart", ...rest } = change;
    assert.throws(() => definition(rest, event));
  });
}
test("duplicate ids, unsupported shapes and regex matchers are rejected", () => {
  assert.throws(() => parseConfig(document([{ id: "a", type: "command", command: ":" }, { id: "a", type: "command", command: ":" }])), /unique/);
  assert.throws(() => parseConfig('{"version":2,"hooks":{}}'), /version/);
  assert.throws(() => parseConfig('{"hooks":{},"trust":true}'), /unsupported/);
  for (const pattern of ["(a+)+$", "^Bash$", "["]) assert.throws(() => validateMatcher(pattern));
  assert.equal(matches("Bash|mcp__*", "mcp__files__read"), true);
  assert.equal(matches("tool-?", "tool-a"), true);
  assert.equal(matches("tool-?", "tool-ab"), false);
  assert.equal(matches("*", ""), true);
});
test("glob alternatives backtrack within a branch and retain empty and bounded input semantics", () => {
  for (const [pattern, input, expected] of [
    ["", "", true], ["", "x", false], ["*", null, true], ["?", "", false], ["?", "x", true],
    ["??", "🌙", true], ["a|b|c", "c", true], ["a||c", "", true], ["a|", "b", false],
    ["*ab?c", "abxabzc", true], ["*ab?c", "abxabc", false], ["a**b*c?", "aabbbcc", true],
    ["b*e|a*x|c?", "abce", false], ["*y", "x".repeat(512) + "y", false],
    ["*x", "x".repeat(512) + "y", true],
  ]) assert.equal(matches(pattern, input), expected, `${pattern} / ${input}`);
  assert.equal(validateMatcher(""), "*");
  assert.throws(() => validateMatcher("x".repeat(257)));
  assert.throws(() => validateMatcher(Array(17).fill("x").join("|")));
});

function trackReads(t) {
  const files = [];
  const original = fs.readFileSync;
  fs.readFileSync = (file, ...args) => { files.push(file); return original(file, ...args); };
  syncBuiltinESMExports();
  t.after(() => { fs.readFileSync = original; syncBuiltinESMExports(); });
  return files;
}

test("cached discovery refreshes source edits, failures, replacements and missing files immediately", (t) => {
  const f = fixture(t);
  const file = path.join(f.home, "hooks.json");
  const inspect = () => f.engine.inspect(f.cwd);
  const reads = trackReads(t);
  const count = () => reads.filter((name) => name === file).length;
  assert.equal(inspect().sources[1].present, false);
  fs.writeFileSync(file, document());
  const first = inspect().entries[1];
  first.env.SECRET = "changed";
  first.watchFiles.push("missing");
  assert.deepEqual(inspect().entries[1].env, {});
  assert.deepEqual(inspect().entries[1].watchFiles, []);
  assert.equal(count(), 1);
  fs.writeFileSync(file, document().replace("hello", "world"));
  assert.equal(inspect().entries[1].command, "printf world");
  assert.equal(count(), 2);
  for (const invalid of ["{", '{"hooks":[] }']) {
    fs.writeFileSync(file, invalid);
    const error = inspect().sources[1].error;
    assert.ok(error);
    assert.equal(inspect().sources[1].error, error);
  }
  assert.equal(count(), 4);
  fs.writeFileSync(file, " ".repeat(256 * 1024 + 1));
  assert.match(inspect().sources[1].error, /regular file/);
  assert.equal(count(), 4);
  fs.writeFileSync(file, document());
  assert.equal(inspect().entries.length, 2);
  fs.renameSync(file, file + ".backup");
  fs.symlinkSync(file + ".backup", file);
  assert.match(inspect().sources[1].error, /regular file/);
  fs.unlinkSync(file);
  assert.equal(inspect().sources[1].present, false);
  assert.equal(inspect().entries.length, 1);
});

test("three configuration sources accumulate with distinct identities; no implicit Codex import", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, ".dsh"));
  fs.mkdirSync(path.join(f.cwd, ".codex"));
  fs.writeFileSync(path.join(f.home, "hooks.json"), document());
  fs.writeFileSync(path.join(f.cwd, ".dsh/hooks.json"), document());
  fs.writeFileSync(path.join(f.cwd, ".codex/hooks.json"), document());
  const view = f.engine.inspect(f.cwd);
  assert.equal(view.entries.length, 3);
  assert.equal(new Set(view.entries.map((entry) => entry.key)).size, 3);
  assert.ok(view.entries.every((entry) => !entry.trusted));
});
test("invalid source is reported, never silently partially loaded", (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.home, "hooks.json"), '{"hooks":{"PreCompact":[]}}');
  const view = discover({ cwd: f.cwd, home: f.home, profileConfig: document() });
  assert.match(view.sources[1].error, /PreCompact/);
  assert.equal(view.entries.length, 1);
});
test("project discovery is bounded by Git root; symlink sources are rejected", (t) => {
  const f = fixture(t);
  fs.mkdirSync(path.join(f.cwd, ".dsh"));
  fs.writeFileSync(path.join(f.cwd, ".dsh/hooks.json"), document());
  const nested = path.join(f.cwd, "nested");
  fs.mkdirSync(nested);
  assert.equal(discover({ cwd: nested, home: f.home }).entries.length, 1);
  fs.mkdirSync(path.join(nested, ".git"));
  assert.equal(discover({ cwd: nested, home: f.home }).entries.length, 0);
  fs.symlinkSync(path.join(f.cwd, ".dsh/hooks.json"), path.join(f.home, "hooks.json"));
  assert.match(discover({ cwd: f.cwd, home: f.home }).sources[1].error, /regular file/);
});
test("fingerprints bind script bytes and canonical execution directory", (t) => {
  const f = fixture(t, document([{ id: "pin", type: "command", command: "bash script.sh", watchFiles: ["script.sh"] }]));
  fs.writeFileSync(path.join(f.cwd, "script.sh"), "printf first");
  const entry = f.engine.inspect(f.cwd).entries[0];
  trustAll(f);
  fs.writeFileSync(path.join(f.cwd, "script.sh"), "printf changed");
  assert.notEqual(f.engine.inspect(f.cwd).entries[0].hash, entry.hash);
  assert.equal(f.engine.inspect(f.cwd).entries[0].trusted, false);
  assert.throws(() => f.engine.current(f.cwd, entry.key, entry.hash), /changed/);
  const other = path.join(f.root, "other"); fs.mkdirSync(other);
  assert.throws(() => fingerprint({ ...entry, cwd: other }), /ENOENT/);
});
test("trust rollback on persistence failure, bounded history and crash status", (t) => {
  const f = fixture(t);
  const flush = f.store.flush;
  f.store.flush = () => { throw new Error("read only"); };
  assert.throws(() => f.store.change("trust", "key", "digest"), /read only/);
  assert.equal(f.store.trusted("key", "digest"), false);
  f.store.flush = flush;
  for (let i = 0; i < 205; i++) f.store.record({ id: String(i), cwd: f.cwd, status: "running" });
  const loaded = new HookStore(f.store.path);
  assert.equal(loaded.data.runs.length, 200);
  assert.ok(loaded.data.runs.every((run) => run.status === "interrupted"));
  if (process.platform !== "win32") assert.equal(fs.statSync(f.store.path).mode & 0o777, 0o600);
  else assert.ok(fs.statSync(f.store.path).isFile());
});
test("untrusted hooks never launch; trust, revoke, disable and definition changes are enforced", async (t) => {
  const f = fixture(t);
  await f.engine.dispatch("SessionStart", f.agent, { source: "startup" }, "a");
  assert.equal(f.calls.length, 0);
  trustAll(f);
  await f.engine.dispatch("SessionStart", f.agent, { source: "startup" }, "b");
  assert.equal(f.calls.length, 1);
  const entry = f.engine.inspect(f.cwd).entries[0];
  f.engine.change("disable", f.cwd, entry.key, entry.hash);
  await f.engine.dispatch("SessionStart", f.agent, {}, "c");
  assert.equal(f.calls.length, 1);
  f.engine.change("enable", f.cwd, entry.key, entry.hash);
  f.engine.change("revoke", f.cwd, entry.key, entry.hash);
  await f.engine.dispatch("SessionStart", f.agent, {}, "d");
  assert.equal(f.calls.length, 1);
  trustAll(f);
  f.settings.commandHooks = document([{ id: "test", type: "command", command: "printf changed" }]);
  await f.engine.dispatch("SessionStart", f.agent, {}, "e");
  assert.equal(f.calls.length, 1);
});
test("dispatch and launch only read matching pins, while inspection reads every pin", async (t) => {
  const hook = (id) => ({ id, type: "command", command: ":", watchFiles: [id] });
  const f = fixture(t, JSON.stringify({ hooks: {
    SessionStart: [{ matcher: "startup", hooks: [hook("selected"), { ...hook("off"), enabled: false }, hook("disabled")] },
      { matcher: "resume", hooks: [hook("other")] }],
    Stop: [{ hooks: [hook("stop")] }],
  } }));
  const names = ["selected", "off", "disabled", "other", "stop"];
  for (const name of names) fs.writeFileSync(path.join(f.cwd, name), "a");
  trustAll(f);
  const disabled = f.engine.inspect(f.cwd).entries.find((entry) => entry.id === "disabled");
  f.engine.change("disable", f.cwd, disabled.key);
  const reads = trackReads(t);
  const pins = () => reads.filter((file) => path.dirname(file) === f.cwd).map((file) => path.basename(file));
  const dispatch = (id) => f.engine.dispatch("SessionStart", f.agent, { source: "startup" }, id);
  await dispatch("first");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(pins(), ["selected", "selected"]);
  fs.writeFileSync(path.join(f.cwd, "selected"), "b");
  await dispatch("edited");
  assert.equal(f.store.history(f.cwd)[0].status, "untrusted");
  fs.unlinkSync(path.join(f.cwd, "selected"));
  await dispatch("deleted");
  assert.equal(f.store.history(f.cwd)[0].status, "invalid");
  assert.equal(f.calls.length, 1);
  assert.deepEqual(pins(), ["selected", "selected", "selected"]);
  fs.writeFileSync(path.join(f.cwd, "selected"), "a");
  reads.length = 0;
  f.engine.inspect(f.cwd);
  assert.deepEqual(pins(), names);
});

test("write-ahead record reaches disk before execute and a crash is never replayed", async (t) => {
  let disk, recovered;
  const f = fixture(t, document(), async () => {
    disk = JSON.parse(fs.readFileSync(f.store.path, "utf8")).runs;
    recovered = new HookStore(f.store.path).history(f.cwd);
    return { status: "completed", exitCode: 0 };
  });
  trustAll(f);
  await f.engine.dispatch("SessionStart", f.agent, {}, "audit");
  assert.equal(disk[0].status, "running");
  assert.equal(recovered[0].status, "interrupted");
  const final = new HookStore(f.store.path).history(f.cwd);
  assert.equal(final.length, 1);
  assert.equal(final[0].id, disk[0].id);
  assert.equal(final[0].status, "completed");
});

test("changes during the running write invalidate launch, including errors in another source", async (t) => {
  const f = fixture(t, document([{ id: "test", type: "command", command: ":", watchFiles: ["pin"] }]));
  const pin = path.join(f.cwd, "pin");
  fs.writeFileSync(pin, "a");
  trustAll(f);
  const record = f.store.recordAsync.bind(f.store);
  f.store.recordAsync = async (run) => {
    if (run.eventId === "failure" && run.status === "running") throw new Error("audit failed");
    await record(run);
    if (run.status !== "running") return;
    if (run.eventId === "edit") fs.writeFileSync(pin, "b");
    if (run.eventId === "invalid") fs.writeFileSync(path.join(f.home, "hooks.json"), '{"hooks":[]}');
  };
  for (const id of ["failure", "edit", "invalid"]) {
    fs.writeFileSync(pin, "a");
    await f.engine.dispatch("SessionStart", f.agent, {}, id);
    assert.equal(f.store.history(f.cwd)[0].status, "error");
  }
  assert.equal(f.calls.length, 0);
});

test("multiple commands share one serialized stdin while execute still receives the input object", async (t) => {
  const inputs = [], payloads = [];
  let serializations = 0;
  const extra = { prompt: { toJSON() { serializations++; return "hello"; } } };
  const f = fixture(t, document(["one", "two"].map((id) => ({ id, type: "command", command: ":" }))),
    async (...args) => { inputs.push(args[2]); return runCommand(...args); });
  f.engine.subprocess = {
    terminalEnvironment: async () => ({ platform: "posix" }),
    resolveExecutable: async () => "/bin/bash",
    spawn({ stdio }) {
      payloads.push(stdio.stdin.data);
      const stream = { readFrom: () => ({ text: "" }) };
      return { done: Promise.resolve({ exitCode: 0 }), collected: { stdout: stream, stderr: stream },
        terminate() {}, waitForExit: async () => true };
    },
  };
  trustAll(f);
  await f.engine.dispatch("SessionStart", f.agent, extra, "shared");
  assert.equal(serializations, 1);
  assert.equal(inputs[0].prompt, extra.prompt);
  assert.equal(inputs[1], inputs[0]);
  assert.equal(payloads.length, 2);
  assert.equal(payloads[0], payloads[1]);
  assert.ok(payloads[0].endsWith("\n"));
  assert.equal(JSON.parse(payloads[0]).prompt, "hello");
});

test("same event identity executes once, but new event identities execute again", async (t) => {
  const f = fixture(t); trustAll(f);
  const [one, two] = await Promise.all([
    f.engine.dispatch("SessionStart", f.agent, {}, "same"),
    f.engine.dispatch("SessionStart", f.agent, {}, "same"),
  ]);
  assert.deepEqual(one, two); assert.equal(f.calls.length, 1);
  await f.engine.dispatch("SessionStart", f.agent, {}, "different");
  assert.equal(f.calls.length, 2);
});
test("master switch, matcher and subagent policy gate dispatch", async (t) => {
  const f = fixture(t, document(undefined, "SessionStart", "resume")); trustAll(f);
  await f.engine.dispatch("SessionStart", f.agent, { source: "startup" }, 1);
  f.agent.session.header.parentSession = "parent";
  await f.engine.dispatch("SessionStart", f.agent, { source: "resume" }, 2);
  delete f.agent.session.header.parentSession;
  f.settings.commandHooksEnabled = false;
  await f.engine.dispatch("SessionStart", f.agent, { source: "resume" }, 3);
  assert.equal(f.calls.length, 0);
});
test("bounded parallel scheduling rechecks revocations of queued hooks", async (t) => {
  let active = 0; let maximum = 0;
  const finish = [];
  const started = Promise.withResolvers();
  const f = fixture(t, document(Array.from({ length: 6 }, (_, i) => ({
    id: `h${i}`, type: "command", command: ":",
  }))), async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise((resolve) => {
      finish.push(resolve);
      if (finish.length === 4) started.resolve();
    });
    active--;
    return { status: "completed", stdout: "", exitCode: 0 };
  });
  trustAll(f);
  const job = f.engine.dispatch("SessionStart", f.agent, {}, "one");
  await started.promise;
  assert.equal(f.engine.active, 4);
  for (const entry of f.engine.inspect(f.cwd).entries.slice(4)) f.engine.change("revoke", f.cwd, entry.key, entry.hash);
  for (const done of finish) done();
  await job;
  assert.equal(maximum, 4);
  assert.equal(f.store.history(f.cwd).filter((run) => run.status === "skipped").length, 2);
});
test("async commands cannot hold admission; disposal aborts and joins them", async (t) => {
  let aborted = false;
  const f = fixture(t, document([{ id: "async", type: "command", command: ":", async: true }]), async (subprocess, entry, input, signal) => {
    await new Promise((resolve) => signal.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
    return { status: "cancelled" };
  });
  trustAll(f);
  assert.deepEqual(await f.engine.dispatch("SessionStart", f.agent, {}, "one"), { block: false, ask: false, reason: "", contexts: [] });
  await f.engine.dispose();
  assert.equal(aborted, true);
});
test("invalid configuration fails closed on gating events and remains visible in UI", async (t) => {
  const f = fixture(t, '{"hooks":{"PreCompact":[]}}');
  const result = await f.engine.dispatch("PreToolUse", f.agent, { tool_name: "Bash" }, "tool1");
  assert.equal(result.block, true);
  assert.match(result.reason, /unsupported event/);
  assert.equal(f.calls.length, 0);
});
test("broken pinned file remains revocable and disableable", (t) => {
  const f = fixture(t, document([{ id: "test", type: "command", command: ":", watchFiles: ["gone.sh"] }]));
  const entry = f.engine.inspect(f.cwd).entries[0];
  assert.ok(entry.error);
  f.engine.change("disable", f.cwd, entry.key, entry.hash);
  f.engine.change("revoke", f.cwd, entry.key, entry.hash);
  assert.equal(f.store.disabled(entry.key), true);
});

test("output protocol maps context, decisions and exit 2 without accepting unsupported fields", () => {
  const entry = definition();
  const result = (stdout, exitCode = 0) => ({ status: "completed", stdout, stderr: "stop", exitCode });
  assert.deepEqual(parseOutput(entry, result("hello")).contexts, ["hello"]);
  assert.equal(parseOutput(entry, result("", 2)).block, true);
  assert.equal(parseOutput(entry, result('{"continue":false,"stopReason":"no"}')).reason, "no");
  assert.throws(() => parseOutput(entry, result('{"hookSpecificOutput":{"updatedInput":{}}}')), /input rewriting/);
  assert.throws(() => parseOutput(entry, result('{"hookSpecificOutput":{"hookEventName":"Stop"}}')), /mismatch/);
  assert.throws(() => parseOutput(entry, result("{bad")), /Malformed/);
  assert.throws(() => parseOutput(entry, result('{"continue":"false"}')), /boolean/);
  assert.throws(() => parseOutput(entry, result('{"systemMessage":"ignored"}')), /Unsupported/);
});
test("observation-only output cannot block or inject; cancelled hooks never deny", () => {
  for (const entry of [definition({ async: true }), definition({}, "SessionEnd"), definition({}, "SubagentStop")]) {
    assert.throws(() => parseOutput(entry, { status: "completed", stdout: "context", exitCode: 0 }));
    assert.throws(() => parseOutput(entry, { status: "completed", stdout: "", exitCode: 2 }));
  }
  assert.equal(parseOutput(definition({ onError: "block" }), { status: "cancelled" }).block, false);
  assert.equal(parseOutput(definition({ onError: "block" }), { status: "timeout", error: "timeout" }).block, true);
  assert.equal(parseOutput(definition(), { status: "error", error: "error" }).block, false);
  assert.ok(Buffer.byteLength(bounded("\u6708".repeat(100), 11)) <= 11);
});
test("native subprocess contract uses JSON stdin, no ambient startup injection, bounded output and cleanup", async () => {
  let spec; let terminated = false; let waited = false;
  const subprocess = {
    terminalEnvironment: async () => ({ platform: "posix" }),
    resolveExecutable: async () => "/bin/bash",
    spawn: (value) => {
      spec = value;
      return { done: Promise.resolve({ exitCode: 0, signal: null }), collected: {
        stdout: { readFrom: () => ({ text: "hello", lossy: false }) },
        stderr: { readFrom: () => ({ text: "", lossy: false }) },
      }, terminate: () => { terminated = true; }, waitForExit: async () => { waited = true; return true; } };
    },
  };
  const entry = { ...definition(), cwd: "/fixture" };
  assert.equal((await runCommand(subprocess, entry, { prompt: "'; touch /nope; '" })).stdout, "hello");
  assert.deepEqual(spec.argv, ["/bin/bash", "--noprofile", "--norc", "-c", entry.command]);
  assert.equal(JSON.parse(spec.stdio.stdin.data).prompt, "'; touch /nope; '");
  assert.equal(spec.env.BASH_ENV, undefined);
  assert.equal(spec.env.DSH_HOOK_ACTIVE, "1");
  assert.equal(terminated && waited, true);
});
test("cancelled native launch does not spawn, truncated stdout is not parsed", async () => {
  const abort = new AbortController(); abort.abort();
  const entry = { ...definition(), cwd: "/tmp" };
  assert.equal((await runCommand({ spawn: () => assert.fail() }, entry, {}, abort.signal)).status, "cancelled");
  const result = await runCommand({
    terminalEnvironment: async () => ({ platform: "posix" }),
    resolveExecutable: async () => "/bin/bash",
    spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), terminate() {}, waitForExit: async () => true,
      collected: { stdout: { readFrom: () => ({ text: "tail", lossy: true }) }, stderr: { readFrom: () => ({ text: "" }) } } }),
  }, entry, {});
  assert.equal(result.status, "error");
  assert.match(result.error, /truncated/);
});

function adapters(dispatch) {
  const handlers = {};
  registerAdapters({ on: (name, handler) => { handlers[name] = handler; } }, { register() {}, dispatch });
  return handlers;
}
test("tool hook allow never overrides native denial; ask delegates; post-hook preserves downstream block", async () => {
  let result = { block: false, ask: false, contexts: [] };
  const h = adapters(async () => result);
  const exec = { agent: {}, name: "Bash", callId: "1", arguments: {}, signal: new AbortController().signal };
  assert.deepEqual(await h["tools/pre-execute"](exec, async () => ({ kind: "deny", reason: "native" })), { kind: "deny", reason: "native" });
  result = { block: false, ask: true, reason: "ask", contexts: [] };
  assert.equal((await h["tools/pre-execute"](exec, async () => ({ kind: "allow" }))).kind, "ask");
  const native = { kind: "block", feedback: [{ type: "text", text: "native" }] };
  result = { block: true, reason: "hook", contexts: ["context"] };
  const post = await h["tools/post-execute"](exec, {}, async () => native);
  assert.equal(post.feedback, native.feedback);
  assert.equal(post.additionalContexts.length, 1);
});
test("permission hooks never grant authority over native answerer", async () => {
  const h = adapters(async () => ({ block: false, contexts: [] }));
  assert.equal(await h["approval/request"]({ agent: {}, toolName: "Bash" }, async () => "rejected"), "rejected");
  const deny = adapters(async () => ({ block: true, contexts: [] }));
  assert.equal(await deny["approval/request"]({ agent: {}, toolName: "Bash" }, () => assert.fail()), "rejected");
});
test("startup and real user prompts inject at admission, not tool or hook messages", async () => {
  const seen = [];
  const h = adapters(async (event) => { seen.push(event); return { block: false, contexts: [event] }; });
  const agent = { session: {} };
  await h["agent/created"]({ agent, source: "startup" });
  const human = { id: "p1", source: { kind: "user" }, content: [{ type: "text", text: "hello" }] };
  const own = { id: "p2", source: { kind: "dsh-command-hooks" }, content: [] };
  const decision = await h["agent/pre-step"]({ agent, messages: [human, own], turn: 1 },
    async () => ({ kind: "enter", messages: [human] }));
  assert.deepEqual(seen, ["SessionStart", "UserPromptSubmit"]);
  assert.equal(decision.messages.length, 3);
  assert.equal(decision.messages[1].source.kind, "dsh-command-hooks");
});
test("a rejected prompt retains startup context for the next admitted prompt", async () => {
  let reject = true;
  const h = adapters(async (event) => event === "SessionStart"
    ? { block: false, contexts: ["startup context"] }
    : { block: reject, contexts: [] });
  const agent = { session: {} };
  await h["agent/created"]({ agent, source: "startup" });
  const human = { id: "first", source: { kind: "user" }, content: [] };
  const admit = async () => ({ kind: "enter", messages: [human] });
  assert.equal((await h["agent/pre-step"]({ agent, messages: [human], turn: 1 }, admit)).kind, "reject");
  reject = false;
  const result = await h["agent/pre-step"]({ agent, messages: [{ ...human, id: "second" }], turn: 2 }, admit);
  assert.equal(result.messages[1].content[0].text, "startup context");
  const next = await h["agent/pre-step"]({ agent, messages: [], turn: 2 }, admit);
  assert.equal(next.messages.length, 1);
});
test("cancellation after prompt hooks retains startup context without rerunning it", async () => {
  const abort = new AbortController();
  let starts = 0;
  let cancel = true;
  const h = adapters(async (event) => {
    if (event === "SessionStart") { starts++; return { block: false, contexts: ["startup"] }; }
    if (cancel) abort.abort();
    return { block: false, contexts: [] };
  });
  const agent = { session: {} };
  const human = { id: "p1", source: { kind: "user" }, content: [] };
  await h["agent/created"]({ agent, source: "startup" });
  await h["agent/pre-step"]({ agent, messages: [human], signal: abort.signal }, async () => ({ kind: "enter", messages: [human] }));
  cancel = false;
  const result = await h["agent/pre-step"]({ agent, messages: [{ ...human, id: "p2" }] }, async () => ({ kind: "enter", messages: [human] }));
  assert.equal(result.messages[1].content[0].text, "startup");
  assert.equal(starts, 1);
});
test("PostCompact work is awaited at the immediate request retry; failed compaction does nothing", async () => {
  const seen = [];
  const h = adapters(async (event) => { seen.push(event); return { block: false, contexts: event === "PostCompact" ? ["restored"] : [] }; });
  const appended = [];
  const agent = { session: { append: (...args) => appended.push(args) } };
  await h["agent/created"]({ agent, source: "startup" });
  h["session/event"](agent.session, { type: "compaction/end", data: { compactionId: "1", turn: 1 } });
  const config = {};
  assert.equal(await h["agent/request"]({ agent }, async () => config), config);
  assert.equal(appended.length, 1);
  h["session/event"](agent.session, { type: "compaction/end", data: { error: "no" } });
  await h["agent/request"]({ agent }, async () => config);
  assert.equal(appended.length, 1);
});
test("Stop steering is capped to three checks per turn", async () => {
  const h = adapters(async () => ({ block: true, reason: "continue", contexts: [] }));
  let steered = 0;
  const agent = { steer: () => steered++ };
  for (let i = 0; i < 7; i++) await h["agent/turn-stopping"]({ agent, turn: 1 });
  assert.equal(steered, 3);
});

function apiFixture(f) {
  const routes = new Map();
  registerRoutes({ connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => {}; } } },
    effect: (setup) => setup() }, f.engine);
  return async (endpoint, body, headers = {}) => {
    assert.equal(routes.get(API + endpoint.split("?")[0]).requestBody, body === undefined ? "buffered" : "streaming");
    const req = new Request(`http://localhost:3080${API}${endpoint}`, body === undefined ? {} : {
      method: "POST", headers: { origin: "http://localhost:3080", "content-type": "application/json", "x-dsh-hook-ui": "1", ...headers },
      body: JSON.stringify(body),
    });
    const response = await routes.get(API + endpoint.split("?")[0]).fetch(req);
    return { status: response.status, data: await response.json() };
  };
}
test("owner API adds same-origin fencing, one-use review and exact-hash trust", async (t) => {
  const f = fixture(t); const api = apiFixture(f);
  const entry = f.engine.inspect(f.cwd).entries[0];
  const body = { cwd: f.cwd, key: entry.key, hash: entry.hash };
  assert.equal((await api("/review", body, { origin: "https://evil.example" })).status, 400);
  assert.equal((await api("/review", body, { "x-dsh-hook-ui": "" })).status, 400);
  assert.equal((await api("/action", { ...body, action: "trust" })).status, 400);
  const review = await api("/review", body);
  const grant = { ...body, action: "trust", nonce: review.data.nonce, confirmation: "RUN AS DSH USER" };
  assert.equal((await api("/action", grant)).status, 200);
  assert.equal((await api("/action", grant)).status, 400);
  assert.equal(f.engine.inspect(f.cwd).entries[0].trusted, true);
});

test("approval binds canonical cwd while accepting a native directory alias", async (t) => {
  const f = fixture(t); const api = apiFixture(f);
  const alias = path.join(f.root, "workspace-alias");
  fs.symlinkSync(f.cwd, alias, process.platform === "win32" ? "junction" : "dir");
  const entry = f.engine.inspect(alias).entries[0];
  const body = { cwd: alias, key: entry.key, hash: entry.hash };
  const review = await api("/review", body);
  assert.equal(review.status, 200);
  const result = await api("/action", { ...body, action: "trust", nonce: review.data.nonce, confirmation: "RUN AS DSH USER" });
  assert.equal(result.status, 200, JSON.stringify(result.data));
  assert.equal(f.engine.inspect(f.cwd).entries[0].trusted, true);
});

test("DSH bridge internal URL uses authenticated Host for origin checking", async (t) => {
  const f = fixture(t);
  const routes = new Map();
  registerRoutes({ connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => {}; } } },
    effect: (setup) => setup() }, f.engine);
  assert.deepEqual([...routes.keys()].sort(), ["/action", "/review", "/status"].map((suffix) => API + suffix).sort());
  const entry = f.engine.inspect(f.cwd).entries[0];
  const route = routes.get(API + "/review");
  const request = new Request("http://dsh.internal" + API + "/review", {
    method: "POST", headers: { host: "127.0.0.1:3086", origin: "http://127.0.0.1:3086",
      "content-type": "application/json", "x-dsh-hook-ui": "1" }, body: JSON.stringify({ cwd: f.cwd, key: entry.key, hash: entry.hash }),
  });
  assert.equal((await route.fetch(request)).status, 200);
});

test("Desktop forwarded approval requests accept the dsh-app proxy shape", async (t) => {
  const f = fixture(t);
  const routes = new Map();
  registerRoutes({ connection: { fetch: { register: (route) => { routes.set(route.path, route); return () => {}; } } },
    effect: (setup) => setup() }, f.engine);
  const entry = f.engine.inspect(f.cwd).entries[0];
  const route = routes.get(API + "/review");
  const payload = JSON.stringify({ cwd: f.cwd, key: entry.key, hash: entry.hash });
  const send = (headers) => route.fetch(new Request("http://dsh.internal" + API + "/review", {
    method: "POST", headers: { "content-type": "application/json", "x-dsh-hook-ui": "1", ...headers }, body: payload,
  }));
  // The Desktop shell forwards /api requests after stripping Origin and Sec-Fetch-Site.
  assert.equal((await send({ host: "127.0.0.1:44891" })).status, 200);
  // A retained Desktop document origin is accepted for a loopback Host as well.
  assert.equal((await send({ host: "127.0.0.1:44891", origin: "dsh-app://app" })).status, 200);
  // A browser-shaped request without Origin is not the Desktop proxy.
  assert.equal((await send({ host: "127.0.0.1:44891", "sec-fetch-site": "same-origin" })).status, 400);
  // The Desktop shape on a non-loopback Host is refused.
  assert.equal((await send({ host: "example.test" })).status, 400);
  assert.equal((await send({ host: "example.test", origin: "dsh-app://app" })).status, 400);
  // Other custom origins and cross-site requests remain refused.
  assert.equal((await send({ host: "127.0.0.1:44891", origin: "dsh-app://evil" })).status, 400);
  assert.equal((await send({ host: "127.0.0.1:44891", origin: "http://127.0.0.1:44891",
    "sec-fetch-site": "cross-site" })).status, 400);
});
test("per-event combined context is bounded even when many handlers return large context", async (t) => {
  const f = fixture(t, document(Array.from({ length: 4 }, (_, i) => ({
    id: `large-${i}`, type: "command", command: ":", contextBytes: 262144,
  }))), async () => ({ status: "completed", stdout: "a".repeat(262144), exitCode: 0 }));
  trustAll(f);
  const result = await f.engine.dispatch("SessionStart", f.agent, {}, "bounded");
  assert.equal(result.contexts.reduce((size, text) => size + Buffer.byteLength(text), 0), 262144);
});
test("concurrent handler results retain declaration order and denial dominates allow", async (t) => {
  const f = fixture(t, document([
    { id: "first", type: "command", command: ":" },
    { id: "second", type: "command", command: ":" },
  ]), async (subprocess, entry) => {
    if (entry.id === "first") await new Promise((r) => setTimeout(r, 10));
    return { status: "completed", exitCode: 0, stdout: JSON.stringify({
      continue: entry.id !== "first", hookSpecificOutput: { additionalContext: entry.id },
    }) };
  });
  trustAll(f);
  const result = await f.engine.dispatch("SessionStart", f.agent, {}, "order");
  assert.equal(result.block, true);
  assert.deepEqual(result.contexts, ["first", "second"]);
});
test("execution output diagnostics redact explicit environment values", async (t) => {
  const f = fixture(t, document([{ id: "redact", type: "command", command: ":", env: { SECRET: "test-secret-value" } }]),
    async () => ({ status: "error", error: "failure", stderr: "test-secret-value Bearer abcDEF123", exitCode: 1 }));
  trustAll(f);
  await f.engine.dispatch("SessionStart", f.agent, {}, "redact");
  assert.equal(f.store.history(f.cwd)[0].stderr, "[redacted] Bearer [redacted]");
});
test("stale review cannot authorize edited commands, review never launches", async (t) => {
  const f = fixture(t); const api = apiFixture(f);
  const entry = f.engine.inspect(f.cwd).entries[0];
  const body = { cwd: f.cwd, key: entry.key, hash: entry.hash };
  const review = await api("/review", body);
  f.settings.commandHooks = document([{ id: "test", type: "command", command: "changed" }]);
  assert.equal((await api("/action", { ...body, action: "trust", nonce: review.data.nonce, confirmation: "RUN AS DSH USER" })).status, 400);
  assert.equal(f.calls.length, 0);
});
test("status masks explicit environment values and rejects arbitrary filesystem workspaces", async (t) => {
  const f = fixture(t, document([{ id: "test", type: "command", command: ":", env: { SECRET: "hidden" } }]));
  const api = apiFixture(f);
  const response = await api("/status");
  assert.deepEqual(response.data.entries[0].env, ["SECRET"]);
  assert.ok(!JSON.stringify(response.data).includes("hidden"));
  assert.equal((await api("/status?cwd=/")).status, 400);
});

test("home expansion follows dsh-home-paths including blank and space-bearing overrides", () => {
  for (const blank of ["", "  "]) assert.equal(resolveHooksHome(blank), path.join(os.homedir(), ".dsh"));
  assert.equal(resolveHooksHome("~"), os.homedir());
  for (const prefix of ["~/", "~\\"]) assert.equal(resolveHooksHome(prefix + "月 见"), path.join(os.homedir(), "月 见"));
  for (const literal of ["~other", "  spaced path  "]) assert.equal(resolveHooksHome(literal), path.resolve(literal));
});

test("worktree changes refresh project discovery and require fresh cwd-bound approvals", async (t) => {
  let current;
  const f = fixture(t, document(), undefined, {
    get(session) { assert.equal(session, f.agent.session); return current; },
  });
  const h = {};
  registerAdapters({ on(name, handler) { h[name] = handler; } }, f.engine);
  const makeWorktree = (name) => {
    const tree = path.join(f.root, name);
    fs.mkdirSync(tree);
    fs.writeFileSync(path.join(tree, ".git"), "gitdir: elsewhere");
    fs.mkdirSync(path.join(tree, ".dsh"));
    fs.writeFileSync(path.join(tree, ".dsh", "hooks.json"), document());
    const dir = path.join(tree, "src");
    fs.mkdirSync(dir);
    return dir;
  };
  const first = makeWorktree("first");
  const second = makeWorktree("second");
  current = first;
  delete f.agent.session.header.cwd;
  await h["agent/created"]({ agent: f.agent, source: "startup" });
  const entries = f.engine.inspect(first).entries;
  assert.deepEqual(entries.map((entry) => entry.sourceLabel), ["profile", "project"]);
  for (const entry of entries) f.engine.change("trust", first, entry.key, entry.hash);
  await f.engine.dispatch("SessionStart", f.agent, {}, "before");
  assert.deepEqual(f.calls.map(({ input }) => input.cwd), [first, first]);
  const alias = path.join(f.root, "alias");
  fs.symlinkSync(second, alias, process.platform === "win32" ? "junction" : "dir");
  current = alias;
  f.agent.session.header.cwd = first;
  h["session/event"](f.agent.session, { type: "workspace-root/change" });
  assert.throws(() => f.engine.inspect(first), /not attached/);
  const view = f.engine.inspect(alias);
  assert.equal(view.cwd, second);
  assert.ok(view.entries.every((entry) => !entry.trusted));
  assert.equal(view.entries[1].source, path.join(path.dirname(second), ".dsh", "hooks.json"));
  assert.throws(() => f.engine.change("trust", second, entries[0].key, entries[0].hash), /changed/);
  await f.engine.dispatch("SessionStart", f.agent, {}, "after");
  assert.equal(f.calls.length, 2);
  const project = view.entries[1];
  f.engine.change("trust", second, project.key, project.hash);
  await f.engine.dispatch("SessionStart", f.agent, {}, "approved");
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls.at(-1).entry.cwd, second);
  assert.equal(f.calls.at(-1).input.cwd, second);
});

test("remote session selection skips cwd lookup, discovery and local commands, including queued work", async (t) => {
  let host;
  let reads = 0;
  const f = fixture(t, document(), undefined, {
    host: () => host,
    get(session) { reads++; return session.header.cwd; },
  });
  trustAll(f);
  const pending = f.engine.dispatch("SessionStart", f.agent, {}, "local");
  host = { id: "local", cwd: f.cwd };
  await pending;
  assert.equal(f.store.history(f.cwd)[0].status, "skipped");
  const before = reads;
  f.settings.commandHooks = "invalid";
  const result = await f.engine.dispatch("PreToolUse", f.agent, {}, "remote");
  assert.equal(result.block, false);
  assert.equal(reads, before);
  assert.equal(f.calls.length, 0);
  host = undefined;
  f.settings.commandHooks = document();
  await f.engine.dispatch("SessionStart", f.agent, {}, "back");
  assert.equal(f.calls.length, 1);
});

test("remote tool calls delegate pre, approval and post without suppressing other agents' hooks", async () => {
  const seen = [];
  const h = adapters(async (event) => { seen.push(event); return { block: true, contexts: [] }; });
  const exec = { agent: {}, host: { id: "ssh", cwd: "/remote" }, callId: "call", name: "Bash" };
  const request = { agent: exec.agent, callId: exec.callId, toolName: exec.name };
  const ask = { kind: "ask" };
  assert.equal(await h["tools/pre-execute"](exec, () => ask), ask);
  assert.equal(await h["approval/request"](request, () => "allowed-once"), "allowed-once");
  const post = { kind: "accept" };
  assert.equal(await h["tools/post-execute"](exec, {}, () => post), post);
  assert.deepEqual(seen, []);
  assert.equal(await h["approval/request"]({ ...request, agent: {} }, () => assert.fail()), "rejected");
  h["tools/result"](exec);
  assert.equal(await h["approval/request"](request, () => assert.fail()), "rejected");
  assert.deepEqual(seen, ["PermissionRequest", "PermissionRequest"]);
});

test("origin distinguishes side and rewind sessions from subagents and handles legacy headers", async (t) => {
  const f = fixture(t);
  trustAll(f);
  const header = f.agent.session.header;
  header.parentSession = "parent";
  for (const origin of ["side", "rewind", "subagent", undefined]) {
    header.origin = origin;
    await f.engine.dispatch("SessionStart", f.agent, { source: origin }, origin ?? "legacy");
  }
  header.version = 4;
  await f.engine.dispatch("SessionStart", f.agent, { source: "ordinary" }, "v4");
  delete header.parentSession;
  header.origin = "subagent";
  await f.engine.dispatch("SessionStart", f.agent, {}, "subagent");
  assert.deepEqual(f.calls.map(({ input }) => input.source), ["side", "rewind", "ordinary"]);
});

test("Cordis waterfall runs PermissionRequest before ordinary native forwarders in either order", async (t) => {
  for (const before of [true, false]) {
    const ctx = new Context();
    t.after(() => ctx.fiber.dispose());
    const seen = [];
    const forward = () => ctx.on("approval/request", () => { seen.push("native"); return "allowed-once"; });
    if (before) forward();
    let block = true;
    registerAdapters(ctx, { async dispatch(event) { seen.push(event); return { block }; } });
    if (!before) forward();
    const ask = (signal) => ctx.waterfall("approval/request", { agent: {}, signal }, () => assert.fail());
    assert.equal(await ask(), "rejected");
    assert.equal(await ask(AbortSignal.abort()), "cancelled");
    block = false;
    assert.equal(await ask(), "allowed-once");
    assert.deepEqual(seen, ["PermissionRequest", "PermissionRequest", "native"]);
  }
});

for (const event of ["PreToolUse", "PostToolUse"]) {
  test(`${event} serializes large inputs only for approved, enabled, matching hooks`, async (t) => {
    const f = fixture(t, document(undefined, event, "Bash"));
    const extra = { tool_name: "Bash", [event === "PreToolUse" ? "tool_input" : "tool_response"]: "月".repeat(350000) };
    f.agent.model = { current() { assert.fail("must not read a model without selected hooks"); } };
    const run = async (id, data = extra) => {
      const result = await f.engine.dispatch(event, f.agent, data, id);
      assert.equal(result.block, false, result.reason);
    };
    await run("untrusted");
    assert.equal(f.store.history(f.cwd)[0].status, "untrusted");
    trustAll(f);
    await run("matcher", { ...extra, tool_name: "Read" });
    const [entry] = f.engine.inspect(f.cwd).entries;
    f.engine.change("disable", f.cwd, entry.key, entry.hash);
    await run("disabled");
    f.engine.change("enable", f.cwd, entry.key, entry.hash);
    delete f.agent.model;
    const result = await f.engine.dispatch(event, f.agent, extra, "matched");
    assert.equal(result.block, true);
    assert.match(result.reason, /1 MiB/);
    assert.equal(f.calls.length, 0);
    f.settings.commandHooks = '{"hooks":{}}';
    await run("empty");
  });
}

test("SubagentStart captures the model before persisting an untrusted match", async (t) => {
  const calls = [];
  const f = fixture(t, document([
    { id: "pending", type: "command", command: ":" },
    { id: "approved", type: "command", command: ":" },
  ], "SubagentStart"), async (subprocess, entry, input, signal, inWorkspace, stdin) => {
    calls.push([entry.id, input.model, JSON.parse(stdin).model]);
    return { status: "completed", exitCode: 0 };
  });
  const [, approved] = f.engine.inspect(f.cwd).entries;
  f.engine.change("trust", f.cwd, approved.key, approved.hash);
  let currentModel = "original";
  f.agent.model = { current: () => ({ model: currentModel }) };
  const dispatch = f.engine.dispatch("SubagentStart", f.agent, {}, "start");
  currentModel = "next";
  await dispatch;
  await Promise.all(f.engine.pending);
  assert.deepEqual(calls, [["approved", "original", "original"]]);
  assert.equal(f.store.history(f.cwd).find((run) => run.hookId === "pending").status, "untrusted");
});

test("rejected event input still persists skipped matches", async (t) => {
  const f = fixture(t, document([
    { id: "invalid", type: "command", command: ":", watchFiles: ["missing"] },
    { id: "pending", type: "command", command: ":" },
    { id: "approved", type: "command", command: ":" },
  ]));
  const approved = f.engine.inspect(f.cwd).entries[2];
  f.engine.change("trust", f.cwd, approved.key, approved.hash);
  const result = await f.engine.dispatch("SessionStart", f.agent, { data: "x".repeat(1024 * 1024) }, "large");
  assert.match(result.reason, /Hook input exceeds 1 MiB/);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(new HookStore(f.store.path).data.runs.map((run) => run.status), ["invalid", "untrusted"]);
});

function eventsDocument(events, options = {}) {
  return JSON.stringify({ hooks: Object.fromEntries(events.map((name) =>
    [name, [{ hooks: [{ id: name, type: "command", command: ":", ...options }] }]])) });
}

test("hot loading observes live agents and attributes tree events to the direct parent", async (t) => {
  const f = fixture(t, eventsDocument(["SessionStart", "SubagentStart", "SubagentStop", "PostCompact"], { subagents: true }));
  const handlers = {};
  const scoped = new Map();
  const root = f.agent;
  root.ctx = { on(name, listener) {
    assert.ok(!scoped.has(name));
    scoped.set(name, listener);
    return () => scoped.delete(name);
  } };
  const parentCwd = path.join(f.root, "parent");
  fs.mkdirSync(parentCwd);
  const parent = { session: { header: { id: "parent", origin: "subagent", cwd: parentCwd } } };
  trustAll(f);
  registerAdapters({
    agents: { list: () => [root, parent] },
    on(name, listener) { handlers[name] = listener; },
  }, f.engine);
  assert.equal(f.calls.length, 0, "never replay SessionStart on hot load");
  assert.equal(f.store.history(parentCwd).length, 0);
  for (const entry of f.engine.inspect(parentCwd).entries) f.engine.change("trust", parentCwd, entry.key, entry.hash);
  const info = { id: "child", parentSessionId: "parent", provider: "local", runId: "nested" };
  scoped.get("subagent/start")(info);
  scoped.get("subagent/end")({ ...info, stopReason: "completed" });
  scoped.get("subagent/start")({ ...info, runId: "orphan", parentSessionId: "missing" });
  scoped.get("subagent/start")({ id: "direct-child", provider: "legacy", runId: "direct" });
  await Promise.all(f.engine.pending);
  assert.deepEqual(f.calls.map(({ input }) => [input.hook_event_name, input.session_id, input.parent_session_id,
    input.agent_id, input.cwd, input.run_id, input.stop_reason]), [
    ["SubagentStart", "parent", "parent", "child", parentCwd, "nested", undefined],
    ["SubagentStop", "parent", "parent", "child", parentCwd, "nested", "completed"],
    ["SubagentStart", "session-1", "session-1", "direct-child", f.cwd, "direct", undefined],
  ]);
  const [run] = f.store.history(parentCwd);
  assert.equal(run.parentSessionId, "parent");
  assert.equal(run.childSessionId, "child");

  handlers["session/event"](parent.session, { type: "compaction/end", data: { compactionId: "after-load" } });
  const messages = [{ source: { kind: "tool" } }];
  const decision = await handlers["agent/pre-step"]({ agent: parent, messages }, () => ({ kind: "enter", messages }));
  assert.equal(decision.messages[1].content[0].text, "context");
  handlers["agent/disposed"]({ agent: root });
  assert.equal(scoped.size, 0);
  handlers["agent/disposed"]({ agent: parent });
  assert.throws(() => f.engine.inspect(parentCwd), /not attached/);
});

test("pre-step uses its captured model for prompts and compactions, other events use the live selection", async (t) => {
  const f = fixture(t, eventsDocument(["UserPromptSubmit", "SessionStart", "PostCompact"]));
  trustAll(f);
  const h = {};
  registerAdapters({ on(name, handler) { h[name] = handler; } }, f.engine);
  const agent = f.agent;
  agent.model = { current: () => ({ provider: "host", model: "switched" }) };
  await h["agent/created"]({ agent, source: "resume" });
  h["session/event"](agent.session, { type: "compaction/end", data: { compactionId: "model" } });
  const messages = [{ id: "1", source: { kind: "user" }, content: [] }];
  await h["agent/pre-step"]({ agent, messages, turn: 1, modelSelection: { provider: "host", model: "captured" } },
    () => ({ kind: "enter", messages }));
  agent.model.current = () => undefined;
  await f.engine.dispatch("SessionStart", agent, {}, "fallback");
  delete agent.options;
  await f.engine.dispatch("SessionStart", agent, {}, "none");
  assert.deepEqual(f.calls.map(({ input }) => input.model), ["switched", "captured", "captured", "offline", null]);
});

test("non-blocking Stop context queues next-step messages and shares the three-check cap", async () => {
  const queued = [];
  const h = adapters(async () => ({ block: false, contexts: ["next step"] }));
  const agent = { inject: (message) => queued.push(message.content[0].text), steer: () => assert.fail() };
  for (let i = 0; i < 4; i++) await h["agent/turn-stopping"]({ agent, turn: 1 });
  assert.deepEqual(queued, ["next step", "next step", "next step"]);
  await h["agent/turn-stopping"]({ agent, turn: 2 });
  assert.equal(queued.length, 4);
});

test("Origin uses HTTP(S) default ports and normalized Host while rejecting other authorities", async (t) => {
  const f = fixture(t);
  const api = apiFixture(f);
  const { key, hash } = f.engine.inspect(f.cwd).entries[0];
  for (const [origin, host, status] of [
    ["https://EXAMPLE.test", "Example.TEST:443", 200],
    ["http://example.test:80", "EXAMPLE.test", 200],
    ["https://[::1]", "[::1]:443", 200],
    ["http://example.test", "example.test:443", 400],
    ["https://example.test", "example.test:8443", 400],
    ["https://example.test", "other@example.test", 400],
    ["https://example.test", "example.test/path", 400],
    ["https://user@example.test", "example.test", 400],
    ["null", "example.test", 400],
  ]) {
    const result = await api("/review", { cwd: f.cwd, key, hash }, { origin, host });
    assert.equal(result.status, status, origin + " vs " + host);
  }
});

test("a remote host selected during shell resolution cancels the pending local spawn", async (t) => {
  let host;
  let spawns = 0;
  const f = fixture(t, document(), runCommand, {
    host: () => host,
    get: (session) => session.header.cwd,
  });
  f.engine.subprocess = {
    terminalEnvironment: async () => ({ platform: "posix" }),
    resolveExecutable: async () => { host = { id: "ssh", cwd: "/remote" }; return "/bin/bash"; },
    spawn() { spawns++; },
  };
  trustAll(f);
  const result = await f.engine.dispatch("SessionStart", f.agent, {}, "late-host");
  assert.equal(spawns, 0);
  assert.equal(result.block, false);
  assert.equal(f.store.history(f.cwd)[0].status, "cancelled");
});

test("plugin unload detaches hot-loaded child observers without waiting for agent disposal", async (t) => {
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const agent = { session: { header: { id: "hot" } }, ctx: new Context() };
  t.after(() => agent.ctx.fiber.dispose());
  ctx.provide("agents", { list: () => [agent], get: () => agent });
  const seen = [];
  const fiber = ctx.plugin((scope) => registerAdapters(scope, {
    register() {},
    dispatch(event) { seen.push(event); },
  }));
  await fiber.await();
  agent.ctx.emit("subagent/start", { id: "child", runId: "run", parentSessionId: "hot" });
  await fiber.dispose();
  agent.ctx.emit("subagent/end", { id: "child", runId: "run", parentSessionId: "hot" });
  assert.deepEqual(seen, ["SubagentStart"]);
});

test("Cordis mount uses the profile home and live workingDirectory for an already attached session", async (t) => {
  const f = fixture(t);
  const ctx = new Context();
  t.after(() => ctx.fiber.dispose());
  const routes = new Map();
  const agent = { session: { header: { id: "attached", cwd: path.join(f.root, "gone") } } };
  ctx.provide("agents", { list: () => [agent] });
  ctx.provide("subprocess", {});
  ctx.provide("profileContext", { name: "isolated", home: f.home });
  ctx.provide("workingDirectory", { host: () => undefined, get: () => f.cwd });
  ctx.provide("connection", { fetch: { register(route) {
    routes.set(route.path, route);
    return () => routes.delete(route.path);
  } } });
  const fiber = ctx.plugin(apply, { commandHooks: document() });
  await fiber.await();
  const status = routes.get(API + "/status");
  const response = await status.fetch(new Request("http://dsh.internal" + API + "/status?cwd=" + encodeURIComponent(f.cwd)));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.cwd, f.cwd);
  assert.equal(data.sources.find((source) => source.label === "user").path, path.join(f.home, "hooks.json"));
  assert.equal(data.sources.find((source) => source.label === "profile").id, "profile:isolated");
  assert.deepEqual(data.history, []);
  await fiber.dispose();
  assert.equal(routes.size, 0);
});
