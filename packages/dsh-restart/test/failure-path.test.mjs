import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

// The failure branch (`serve_error_page_and_fail`) is the only code that makes a
// failed restart visible, and it has no other coverage: the rest of the suite
// exercises registration and copy only. A `set -e` abort inside it exits before
// the marker is written, which silently disables the whole error page + notice
// chain — so the branch is executed here for real, with node stubbed out.

const here = dirname(fileURLToPath(import.meta.url));
const script = join(here, "..", "scripts", "dsh-restart.sh");

/**
 * Extract the one function under test from the shipped script.
 * Heredoc bodies are skipped while looking for the closing brace: the JSON
 * template this function writes has a bare `}` line of its own.
 */
function failureFunction() {
  const lines = readFileSync(script, "utf8").split("\n");
  const start = lines.findIndex((line) => line.startsWith("serve_error_page_and_fail() {"));
  assert.notEqual(start, -1, "serve_error_page_and_fail must exist in dsh-restart.sh");
  let heredoc = false;
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (heredoc) {
      if (line === "EOF") heredoc = false;
      continue;
    }
    if (/<<-?'?EOF'?$/.test(line)) {
      heredoc = true;
      continue;
    }
    if (line === "}") return lines.slice(start, i + 1).join("\n");
  }
  assert.fail("serve_error_page_and_fail must be a complete function");
}

const shellQuote = (value) => `'${String(value).replaceAll("'", "'\\''")}'`;

/** Run the branch in a throwaway home; the port is closed so the probe cannot pass. */
function runFailureBranch(home, extraEnv = {}, reason = "test failure") {
  const runner = join(home, "run.sh");
  // Record exactly what the fallback invokes without binding a listener.
  writeFileSync(join(home, "dsh-restart-error-server.js"), "");
  const nodeBin = join(home, "fake node");
  writeFileSync(nodeBin, '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o700 });
  writeFileSync(runner, [
    "#!/usr/bin/env bash",
    "set -euo pipefail",
    "umask 000",
    'MODE=prod',
    'PORT_ARG=""',
    // Port 1 is never served: the "already answering" guard must not short-circuit.
    "PORT=1",
    `PROFILE_HOME=${shellQuote(home)}`,
    `NODE_BIN=${shellQuote(nodeBin)}`,
    "curl() { return 1; }",
    "sleep() { wait; }",
    failureFunction(),
    `serve_error_page_and_fail ${shellQuote(reason)}`,
    "",
  ].join("\n"));
  try {
    execFileSync("/bin/bash", ["run.sh"], {
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, DSH_HOME: home, ...extraEnv },
    });
    return 0;
  } catch (error) {
    return error.status ?? -1;
  }
}

function assertPrivateFiles(home) {
  for (const name of ["restart-failed.json", "dsh-restart-error-server.log"]) {
    assert.equal(statSync(join(home, name)).mode & 0o777, 0o600, name);
  }
  const args = readFileSync(join(home, "dsh-restart-error-server.log"), "utf8").trimEnd().split("\n");
  assert.deepEqual(args, [join(home, "dsh-restart-error-server.js"), "--config", join(home, "restart-failed.json")]);
}

test("first failure writes the marker and starts the fallback (no set -e abort)", () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "dsh-restart-fail-"));
  try {
    const status = runFailureBranch(home);
    // The stub node cannot serve the page, so the branch ends with exit 1 —
    // never 2 (an unhandled `set -e` abort) and never 0.
    assert.equal(status, 1);
    const marker = JSON.parse(readFileSync(join(home, "restart-failed.json"), "utf8"));
    assert.equal(marker.reason, "test failure");
    assert.equal(marker.scriptPath, join(home, "run.sh"));
    assert.equal(marker.retryCount, 0);
    assert.equal(marker.lastRetryAt, "");
    assertPrivateFiles(home);
  } finally {
    renameSync(home, `${home}.recovered`);
  }
});

test("a repeated failure preserves the retry counter and the last retry time", () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "dsh-restart-fail-"));
  try {
    writeFileSync(join(home, "restart-failed.json"), JSON.stringify({
      retryCount: 4,
      lastRetryAt: "2026-10-18T01:00:00",
    }));
    writeFileSync(join(home, "dsh-restart-error-server.log"), "old log");
    for (const name of ["restart-failed.json", "dsh-restart-error-server.log"]) {
      chmodSync(join(home, name), 0o644);
    }
    const status = runFailureBranch(home);
    assert.equal(status, 1);
    const marker = JSON.parse(readFileSync(join(home, "restart-failed.json"), "utf8"));
    assert.equal(marker.retryCount, 4);
    assert.equal(marker.lastRetryAt, "2026-10-18T01:00:00");
    assertPrivateFiles(home);
  } finally {
    renameSync(home, `${home}.recovered`);
  }
});

test("CDPATH and quotes or backslashes in paths still emit valid JSON and resolved retry args", () => {
  const base = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "dsh-restart-quote-\"\\-"));
  try {
    const status = runFailureBranch(base, { CDPATH: "." }, 'bad "quote" \\ line\nnext');
    assert.equal(status, 1);
    const marker = JSON.parse(readFileSync(join(base, "restart-failed.json"), "utf8"));
    assert.equal(marker.reason, 'bad "quote" \\ line\nnext');
    assert.equal(marker.profileHome, base);
    assert.equal(marker.scriptPath, join(base, "run.sh"));
    assert.deepEqual(marker.args, ["--profile-home", base]);
    assertPrivateFiles(base);
  } finally {
    renameSync(base, `${base}.recovered`);
  }
});
