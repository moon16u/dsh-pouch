import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const directory = fileURLToPath(new URL("./", import.meta.url));
const linuxOnly = new Set(["linux-restart.test.mjs", "failure-path.test.mjs", "packaging.test.mjs", "scheduling-failure.test.mjs", "shell-integration.test.mjs", "smoke.test.mjs"]);
const files = readdirSync(directory).filter((file) => file.endsWith(".test.mjs")
  && (process.platform === "linux" || !linuxOnly.has(file))).sort();
// All suites inherit a disposable home and dry-run by default. Only fixtures
// with stubbed launchers or an isolated fake host opt into process execution.
const env = { ...process.env, DSH_HOME: mkdtempSync(join(tmpdir(), "dsh-restart-suite-")), DSH_RESTART_DRY_RUN: "1" };
const result = spawnSync(process.execPath, ["--test", ...files], { cwd: directory, stdio: "inherit", env });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
