import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdtempSync, mkdirSync, readFileSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import childProcess, { execFileSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, dirname } from "node:path";
import { verifyRestartPackage } from "../../../scripts/verify-restart-package.mjs";
import { packedFixture } from "./package-fixture.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

test("restart shell script ships next to the module and parses with bash", () => {
  const script = join(root, "scripts", "dsh-restart.sh");
  assert.equal(statSync(script).isFile(), true);
  execFileSync("/bin/bash", ["-n", script], { stdio: "ignore" });
});

test("Git records the restart script's executable bit even when core.fileMode is false", () => {
  const entry = execFileSync("git", ["ls-files", "--stage", "--", "scripts/dsh-restart.sh"], {
    cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  });
  assert.match(entry, /^100755 /);
});

// Some sandboxes deny shutdown(2) on the unused stdin pipe of spawnSync.
// The workspace guard still runs the real tar against the real archive.
function verifyArchive(archive) {
  try {
    return verifyRestartPackage(archive);
  } catch (error) {
    if (error.code !== "EPERM" || error.status !== 0) throw error;
  }
  const run = childProcess.execFileSync;
  try {
    childProcess.execFileSync = (file, args, options) => run(file, args, { stdio: ["ignore", "pipe", "pipe"], ...options });
    syncBuiltinESMExports();
    return verifyRestartPackage(archive);
  } finally {
    childProcess.execFileSync = run;
    syncBuiltinESMExports();
  }
}

test("the actual npm tarball preserves mode 0755 for legacy callers", () => {
  const fixture = packedFixture();
  try {
    assert.match(verifyArchive(fixture.archive), /^-rwxr-xr-x /);
    assert.equal(statSync(join(fixture.pkg, "scripts", "dsh-restart.sh")).mode & 0o777, 0o755);
  } finally {
    fixture.cleanup();
  }
});

test("the publish guard rejects an actual npm tarball containing a 0644 script", () => {
  const fixture = packedFixture(0o644);
  try {
    assert.throws(() => verifyArchive(fixture.archive), /mode 0755/);
  } finally {
    fixture.cleanup();
  }
});

test("error page server ships next to the module", () => {
  const server = join(root, "scripts", "dsh-restart-error-server.js");
  assert.equal(statSync(server).isFile(), true);
});

test("commands and tool launch a readable 0644 script without an executable bit", async () => {
  const fixture = mkdtempSync(join(tmpdir(), "_tmp_dsh-restart-permissions-"));
  const oldHome = process.env.DSH_HOME;
  const oldDryRun = process.env.DSH_RESTART_DRY_RUN;
  try {
    const pkg = join(fixture, "installed package");
    const home = join(fixture, "instance home");
    mkdirSync(join(pkg, "lib"), { recursive: true });
    mkdirSync(join(pkg, "scripts"));
    cpSync(join(root, "lib"), join(pkg, "lib"), { recursive: true });
    writeFileSync(join(pkg, "package.json"), '{"type":"module"}\n');
    symlinkSync(join(root, "node_modules"), join(pkg, "node_modules"), "dir");

    // Never run the real restart worker: this inert stand-in only records argv.
    const script = join(pkg, "scripts", "dsh-restart.sh");
    writeFileSync(script, '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > "$DSH_HOME/received-args"\n');
    chmodSync(script, 0o644);
    process.env.DSH_HOME = home;
    process.env.DSH_RESTART_DRY_RUN = "1";
    const commands = [];
    let tool;
    const { apply } = await import(pathToFileURL(join(pkg, "lib", "index.js")).href);
    apply({
      get: name => name === "webServer" ? { getOrigin: () => "https://[::1]:4343" } : undefined,
      commands: { register: (command) => commands.push(command) },
      tools: { register: (def) => { tool = def; } },
    });
    assert.deepEqual(commands.map(({ name }) => name), ["restart", "dsh-restart"]);
    assert.equal(tool.name, "dsh_restart");

    for (const invoke of [
      ...commands.map((command) => () => command.handler({ rawInput: "" })),
      () => tool.execute({}, {}),
    ]) {
      const result = await invoke();
      assert.match(result.text, /scheduled in 3s/);
      const helperPath = join(home, `dsh-restart-helper-${process.pid}.sh`);
      const helper = readFileSync(helperPath, "utf8");
      assert.match(helper, /^sleep 3$/m);
      // Keep the generated exec line intact; remove only the grace-period wait.
      writeFileSync(helperPath, helper.replace(/^sleep 3$/m, "sleep 0"));
      execFileSync("/bin/bash", [helperPath], {
        env: { ...process.env, DSH_RESTART_ALLOWED: "1" },
        timeout: 5000,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const args = readFileSync(join(home, "received-args"), "utf8").trimEnd().split("\n");
      assert.deepEqual(args.slice(0, 4), ["--profile-home", home, "--target-plan", process.execPath]);
      const plan = JSON.parse(args[4]);
      assert.equal(plan.ownerPid, process.pid);
      assert.equal(plan.origin, "https://[::1]:4343");
      assert.deepEqual(plan.args, [...process.execArgv, ...process.argv.slice(1), "--no-open"]);
      unlinkSync(join(home, "received-args"));
      assert.equal(statSync(script).mode & 0o777, 0o644, "must not chmod installed files");
    }
  } finally {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    if (oldDryRun === undefined) delete process.env.DSH_RESTART_DRY_RUN;
    else process.env.DSH_RESTART_DRY_RUN = oldDryRun;
    renameSync(fixture, `${fixture}.recovered`);
  }
});
