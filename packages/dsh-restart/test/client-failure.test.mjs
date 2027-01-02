import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";

const source = readFileSync(new URL("../lib/client.js", import.meta.url), "utf8");
const flush = () => new Promise((resolve) => setImmediate(resolve));

function fixture({ outcome, rejection, failure, baseURI, document = { baseURI }, status = 200, fetchStatus } = {}) {
  const notices = [];
  const calls = [];
  const listeners = new Set();
  const intervals = new Set();
  const timeouts = new Map();
  const disposers = [];
  let now = 0;
  let requests = 0;
  let request;
  let registration;
  const sandbox = {
    window: { __ModuleLoader__: { load: (spec) => { registration = spec; } } },
    AbortController, URL, document, Date: { now: () => now },
    setInterval: (fn, ms) => {
      const timer = Object.assign(() => fn(), { ms });
      intervals.add(timer);
      return timer;
    },
    clearInterval: (fn) => intervals.delete(fn),
    setTimeout: (fn, ms) => { timeouts.set(fn, ms); return fn; },
    clearTimeout: fn => timeouts.delete(fn),
    fetch: async (_url, init) => {
      requests++;
      request = { ...init, url: String(_url) };
      if (fetchStatus) return fetchStatus(init.signal);
      return { ok: status === 200, status, json: async () => ({ failure }) };
    },
  };
  runInNewContext(source, sandbox);
  const decorations = new Map();
  const commandUi = {
    candidates: async () => [{ name: "restart" }],
    directory: Object.create({ resolve(_id, name) { return { name }; } }),
    decorate(spec) {
      decorations.set(spec.name, spec);
      return () => decorations.delete(spec.name);
    },
    noticeFor: (...args) => notices.push(args),
    consumeVia() {},
    dispatch: () => "original",
    execute: async (session, line, attachments) => {
      calls.push({ session, line, attachments });
      if (rejection) throw rejection;
      for (const listener of listeners) listener(session.sessionId, line.slice(1), outcome);
      // Mirrors the real command UI: the envelope succeeds even on a handler error.
      return { kind: "success" };
    },
  };
  const originals = Object.getOwnPropertyDescriptors(commandUi);
  const scope = {
    commandUi,
    effect: (fn) => disposers.push(fn()),
    on: (name, fn) => {
      assert.equal(name, "command/executed");
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
  const bundle = registration.factory(() => ({}));
  bundle.apply({
    inject: (_names, fn) => fn(scope),
    locale: { bind: () => (key) => ({ fail: "Failed to schedule restart", logs: "Logs" })[key] || key },
  });
  return {
    commandUi, notices, calls, listeners, intervals, timeouts, originals, decorations,
    get requests() { return requests; },
    async tick(ms) {
      assert.deepEqual([...intervals].map((timer) => timer.ms), [ms]);
      now += ms;
      await [...intervals][0]();
    },
    get request() { return request; },
    dispose: () => disposers.forEach((fn) => fn()),
  };
}

test("polls immediately and every 30s when visible, resuming on visibilitychange", async (t) => {
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  const remove = t.mock.method(document, "removeEventListener");
  const f = fixture({ document });
  await flush();
  assert.equal(f.requests, 1);
  await f.tick(30000);
  assert.equal(f.requests, 2);
  document.visibilityState = "hidden";
  document.dispatchEvent(new Event("visibilitychange"));
  await f.tick(30000);
  assert.equal(f.requests, 2);
  document.visibilityState = "visible";
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(f.requests, 3);
  f.dispose();
  assert.equal(remove.mock.calls[0].arguments[0], "visibilitychange");
  assert.equal(f.intervals.size, 0);
  document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(f.requests, 3);
});

test("only restart commands start a single 15s burst, renewed by menu actions", async () => {
  const f = fixture();
  await flush();
  const session = { sessionId: "chat-a" };
  await f.commandUi.execute(session, "/restart-other");
  await f.tick(30000);
  await f.commandUi.execute(session, "/restart");
  for (let i = 0; i < 14; i++) await f.tick(1000);
  assert.equal(f.requests, 16);
  f.decorations.get("dsh-restart").ui.run(session);
  await flush();
  for (let i = 0; i < 15; i++) await f.tick(1000);
  await f.tick(30000);
  assert.equal(f.requests, 32);
  f.dispose();
  assert.equal(f.intervals.size, 0);
});

test("a stalled request times out after 5s and coalesces burst ticks into one catch-up", async () => {
  const f = fixture({
    fetchStatus: signal => new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason));
    }),
  });
  const original = f.request.signal;
  await f.commandUi.execute({ sessionId: "chat-a" }, "/restart");
  for (let i = 0; i < 5; i++) await f.tick(1000);
  assert.equal(f.requests, 1);
  assert.deepEqual([...f.timeouts.values()], [5000]);
  const [expire] = f.timeouts.keys();
  expire();
  await flush();
  assert.equal(original.aborted, true);
  assert.equal(f.requests, 2);
  assert.equal(f.request.signal.aborted, false);
  assert.deepEqual([...f.timeouts.values()], [5000]);
  await f.tick(1000);
  f.dispose();
  await flush();
  assert.equal(f.request.signal.aborted, true);
  assert.equal(f.requests, 2);
  assert.equal(f.timeouts.size, 0);
});

test("visibility changes queue one poll while busy and suppress it if hidden again", async () => {
  const document = Object.assign(new EventTarget(), { visibilityState: "visible" });
  let finish;
  const f = fixture({ document, fetchStatus: () => new Promise(resolve => { finish = resolve; }) });
  document.dispatchEvent(new Event("visibilitychange"));
  document.dispatchEvent(new Event("visibilitychange"));
  finish({ status: 503, ok: false });
  await flush();
  assert.equal(f.requests, 2);
  document.dispatchEvent(new Event("visibilitychange"));
  document.visibilityState = "hidden";
  finish({ status: 503, ok: false });
  await flush();
  assert.equal(f.requests, 2);
  assert.equal(f.timeouts.size, 0);
  f.dispose();
});

test("a hidden tab skips startup and lets the burst expire without fetching", async () => {
  const f = fixture({ document: { visibilityState: "hidden" } });
  await f.commandUi.execute({ sessionId: "chat-a" }, "/dsh-restart");
  for (let i = 0; i < 15; i++) await f.tick(1000);
  await f.tick(30000);
  assert.equal(f.requests, 0);
  f.dispose();
});

test("typed command shows the host error and does not retry the alias", async () => {
  const f = fixture({ outcome: { kind: "error", text: "EACCES: helper log" } });
  try {
    const result = await f.commandUi.execute({ sessionId: "chat-a" }, "/restart", []);
    assert.equal(result.kind, "error");
    assert.match(result.text, /EACCES: helper log/);
    assert.equal(f.calls.length, 1);
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0][0], "chat-a");
    assert.match(f.notices[0][2], /EACCES: helper log/);
    assert.equal(f.listeners.size, 0);
  } finally {
    f.dispose();
  }
});

test("menu action uses the same error path without an unhandled rejection", async () => {
  const f = fixture({ rejection: new Error("RPC disconnected") });
  try {
    assert.equal(f.commandUi.dispatch(), "original");
    f.decorations.get("restart").ui.run({ sessionId: "chat-b" });
    await flush();
    assert.equal(f.calls.length, 1);
    assert.equal(f.notices[0][0], "chat-b");
    assert.match(f.notices[0][2], /RPC disconnected/);
    assert.equal(f.listeners.size, 0);
  } finally {
    f.dispose();
  }
});

test("successful and unrelated commands preserve the original result", async () => {
  const f = fixture({ outcome: { kind: "success" } });
  try {
    for (const line of ["/restart", "/dsh-restart", "/restart-other"]) {
      const result = await f.commandUi.execute({ sessionId: "chat-a" }, line, []);
      assert.equal(result.kind, "success");
    }
    assert.equal(f.notices.length, 0);
    assert.equal(f.calls.length, 3);
  } finally {
    f.dispose();
  }
});

test("detached failure poll notifies only the owning session and deduplicates", async () => {
  const f = fixture({ failure: { attemptId: "attempt-a", sessionId: "chat-tool", reason: "exit 23", logPath: "/tmp/schedule.log" } });
  try {
    await flush();
    assert.equal(f.notices.length, 1);
    assert.equal(f.notices[0][0], "chat-tool");
    assert.match(f.notices[0][2], /exit 23/);
    assert.match(f.notices[0][2], /schedule\.log/);
    for (const poll of f.intervals) await poll();
    assert.equal(f.notices.length, 1);
    assert.equal(f.request.credentials, "same-origin");
    assert.equal(f.request.cache, "no-store");
  } finally {
    f.dispose();
  }
  assert.equal(f.intervals.size, 0);
  assert.equal(f.request.signal.aborted, true);
});

test("unavailable endpoints stop polling without inventing a restart failure", async () => {
  for (const status of [401, 404]) {
    const f = fixture({ status });
    await flush();
    await f.commandUi.execute({ sessionId: "chat-a" }, "/restart");
    assert.equal(f.intervals.size, 0);
    assert.equal(f.notices.length, 0);
    f.dispose();
  }
  const f = fixture({ status: 503 });
  await flush();
  assert.equal(f.notices.length, 0);
  assert.equal(f.intervals.size, 1);
  f.dispose();
});

test("status polling respects the Web base path and falls back at the root", () => {
  for (const [baseURI, url] of [
    [undefined, "/api/dsh-restart/status"],
    ["https://app.example/ui/", "https://app.example/ui/api/dsh-restart/status"],
  ]) {
    const f = fixture({ baseURI });
    assert.equal(f.request.url, url);
    f.dispose();
  }
});

test("unload restores exact own and inherited methods and releases both decorations", () => {
  const f = fixture();
  assert.deepEqual([...f.decorations.keys()], ["restart", "dsh-restart"]);
  assert.notEqual(f.commandUi.execute, f.originals.execute.value);
  assert.ok(Object.hasOwn(f.commandUi.directory, "resolve"));
  f.dispose();
  assert.equal(f.decorations.size, 0);
  assert.deepEqual(Object.getOwnPropertyDescriptors(f.commandUi), f.originals);
  assert.deepEqual(Reflect.ownKeys(f.commandUi.directory), []);
});
