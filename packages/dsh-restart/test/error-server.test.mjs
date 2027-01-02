import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { duplexPair } from "node:stream";
import { runInNewContext } from "node:vm";

const retry = "/__dsh_restart__/retry";
const form = "application/x-www-form-urlencoded";

async function fixture(t, port = 3080) {
  const home = fs.mkdtempSync(join(tmpdir(), "dsh-error-page-"));
  const config = join(home, "restart-failed.json");
  fs.writeFileSync(config, JSON.stringify({ port, profileHome: home, scriptPath: join(home, "unused") }));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // Exercise Node's HTTP parser even where loopback sockets are disallowed.
  let server;
  const listen = t.mock.method(http.Server.prototype, "listen", function (number, address) {
    assert.equal(number, port);
    assert.equal(address, "127.0.0.1");
    server = this;
    return this;
  });
  const argv = process.argv;
  const signals = ["SIGINT", "SIGTERM"].map(name => [name, process.listeners(name)]);
  try {
    process.argv = [...argv.slice(0, 2), "--config", config];
    const url = new URL("../scripts/dsh-restart-error-server.js", import.meta.url);
    url.searchParams.set("fixture", home);
    await import(url);
  } finally {
    process.argv = argv;
    listen.mock.restore();
    for (const [name, existing] of signals) {
      for (const fn of process.listeners(name)) if (!existing.includes(fn)) process.off(name, fn);
    }
  }
  // Suppress the post-flush callback that would exit and start a real launcher.
  server.prependListener("request", (_req, res) => {
    const end = res.end.bind(res);
    res.end = body => end(body);
  });

  function request({ path = "/", host = `localhost:${port}`, headers, body, chunked = false } = {}) {
    return new Promise((resolve, reject) => {
      const [client, socket] = duplexPair();
      server.emit("connection", socket);
      const req = http.request({
        path, method: body === undefined ? "GET" : "POST",
        createConnection: () => client, setHost: false,
        headers: { connection: "close", ...(host && { host }), ...headers },
      }, res => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", chunk => { text += chunk; });
        res.on("error", reject);
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
      });
      req.on("error", reject);
      if (chunked) req.write(body);
      req.end(chunked ? undefined : body);
    });
  }
  return { home, request, marker: () => JSON.parse(fs.readFileSync(config, "utf8")) };
}

test("every route requires a loopback Host on the configured port", async t => {
  const { request } = await fixture(t);
  for (const host of ["127.0.0.1:3080", "localhost:3080", "[::1]:3080"]) {
    assert.equal((await request({ path: "/healthz", host })).status, 200);
  }
  for (const host of [null, "example.org:3080", "localhost.example.org:3080", "localhost:3081", "127.0.0.1", "[::1]"]) {
    for (const path of ["/", "/healthz", retry]) {
      const res = await request({ path, host, body: path === retry ? "" : undefined });
      assert.equal(res.status, 403, String(host));
      assert.equal(res.headers["content-type"], "text/plain; charset=utf-8");
      assert.equal(res.text.trim(), "Forbidden");
    }
  }
});

test("port 80 also allows portless loopback Host values", async t => {
  const { request } = await fixture(t, 80);
  for (const host of ["127.0.0.1", "localhost", "[::1]", "localhost:80"]) {
    assert.equal((await request({ host })).status, 503);
  }
});

function pageToken(html) {
  const match = /<form[^>]*>\s*<input type="hidden" name="token" value="([0-9a-f]{48})">/.exec(html);
  assert.ok(match, "retry form has a 24-byte hex token");
  return match[1];
}

function assertStatusPage(html) {
  assert.equal(html.match(/<h1\b/g)?.length, 1);
  assert.match(html, /<h1><span aria-hidden="true">/);
  assert.match(html, /id="status" role="status" aria-live="polite"/);
}

test("retry requires a matching token, allowed origin and bounded body", async t => {
  const { request, marker } = await fixture(t);
  const token = pageToken((await request()).text);
  assert.equal(pageToken((await request()).text), token);
  const body = `token=${token}`;
  const submit = (data, headers, chunked) => request({
    path: retry, body: data, headers: { "content-type": form, ...headers }, chunked,
  });
  for (const [data, headers, chunked] of [
    [""], ["token=short"], [`token=${"0".repeat(48)}`],
    [body, { origin: "null" }], [body, { origin: "http://localhost:3081" }],
    [body, { origin: "https://example.org:3080" }], [body, { "sec-fetch-site": "cross-site" }],
    ["{", { "content-type": "application/json" }],
    [body.padEnd(2049, "&")], [body.padEnd(2049, "&"), {}, true],
  ]) {
    assert.equal((await submit(data, headers, chunked)).status, 403);
  }
  assert.equal(marker().retryCount, undefined);
  const accepted = await submit(body.padEnd(2048, "&"), { origin: "http://localhost:3080" });
  assert.equal(accepted.status, 200);
  assertStatusPage(accepted.text);
  assert.equal(marker().retryCount, 1);
});

test("a valid JSON token also permits retry", async t => {
  const { request } = await fixture(t);
  const token = pageToken((await request()).text);
  const res = await request({ path: retry, body: JSON.stringify({ token }), headers: {
    "content-type": "application/json; charset=utf-8", origin: "http://[::1]:3080",
  } });
  assert.equal(res.status, 200);
});

function retryBrowser(html) {
  const timers = new Map();
  const location = { href: retry };
  const elements = { dots: {}, status: {} };
  let response;
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  runInNewContext(script, {
    location, document: { getElementById: id => elements[id] },
    setTimeout: fn => fn(),
    setInterval: (fn, delay) => { timers.set(delay, fn); return delay; },
    clearInterval: id => timers.delete(id),
    fetch: async () => response,
  });
  assert.equal(timers.size, 2);
  return {
    location, timers, elements,
    async poll(res) {
      response = { ok: res.status === 200, status: res.status, headers: new Headers(res.headers) };
      timers.get(1200)();
      await new Promise(resolve => setImmediate(resolve));
    },
  };
}

test("retry redirects immediately to a new fallback and clears both timers on every exit", async t => {
  const first = await fixture(t);
  const page = await first.request();
  const accepted = await first.request({
    path: retry, body: `token=${pageToken(page.text)}`, headers: { "content-type": form },
  });
  const second = await fixture(t);
  const updated = await second.request();
  const header = "x-dsh-restart-fallback";
  assert.ok(page.headers[header]);
  assert.equal(accepted.headers[header], page.headers[header]);
  assert.ok(updated.headers[header]);
  assert.notEqual(updated.headers[header], page.headers[header]);
  const failed = retryBrowser(accepted.text);
  await failed.poll(page);
  assert.equal(failed.location.href, retry);
  await failed.poll(updated);
  assert.equal(failed.location.href, "/");
  assert.equal(failed.timers.size, 0);

  const ready = retryBrowser(accepted.text);
  await ready.poll({ status: 401 });
  assert.equal(ready.location.href, retry);
  await ready.poll({ status: 200 });
  assert.equal(ready.location.href, "/");
  assert.equal(ready.timers.size, 0);

  const expired = retryBrowser(accepted.text);
  for (let n = 0; n < 151; n++) await expired.poll(page);
  assert.equal(expired.location.href, retry);
  assert.match(expired.elements.status.textContent, /3 分钟/);
  assert.equal(expired.timers.size, 0);
});

test("log regions read only the last 64 KiB and show accurate line counts and UTF-8", async t => {
  const { home, request } = await fixture(t);
  const large = join(home, "dsh-restart.log");
  const exact = join(home, "dsh-web.out.log");
  // The first byte in the window is the final continuation byte of 界.
  const prefix = "日志<&>".padEnd(1999, "x") + "🔄";
  const suffix = prefix + "x".repeat(65535 - Buffer.byteLength(prefix));
  fs.writeFileSync(large, "old\n".repeat(500000) + "界" + suffix);
  const lines = Array.from({ length: 41 }, (_, i) => `line-${i + 1}\n`).join("");
  fs.writeFileSync(exact, lines.padStart(65536, "a"));

  const readFile = t.mock.method(fs, "readFileSync");
  const read = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  let page;
  try {
    page = await request();
  } finally {
    readFile.mock.restore();
    read.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal(page.status, 503);
  assert.ok(!readFile.mock.calls.some(call => [large, exact].includes(call.arguments[0])));
  assert.deepEqual(read.mock.calls.map(({ arguments: args }) => args.slice(3, 5)), [
    [65536, fs.statSync(large).size - 65536], [65536, 0],
  ]);
  assertStatusPage(page.text);
  assert.equal(page.text.match(/<th scope="row">/g)?.length, 5);
  assert.equal(page.text.match(/<h2><span aria-hidden="true">/g)?.length, 2);
  assert.match(page.text, /<button type="submit"><span aria-hidden="true">🔄<\/span>/);
  assert.match(page.text, /<pre tabindex="0" role="region" aria-label="dsh-restart.log">日志&lt;&amp;&gt;/);
  assert.doesNotMatch(page.text, /�|line-1\n/);
  assert.match(page.text, /x …\[截断\]<\/pre>/);
  assert.match(page.text, /重启 worker 输出 · 显示末尾 1 行/);
  assert.match(page.text, /共 41 行，显示末尾 40 行/);
  assert.match(page.text, /line-41<\/pre>/);
});
