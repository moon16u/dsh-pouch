import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { mkdir, open, rename as renameFile, unlink } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

/** Bounded Windows sharing-violation retries, as in dsh-atomic-write. */
function retryDelay(error, platform, retries) {
  if (platform !== "win32" || !["EACCES", "EBUSY", "EPERM"].includes(error.code) || retries >= 8) throw error;
  return Math.min(20 * 2 ** retries, 200);
}

export function replaceState(temp, path, {
  platform = process.platform, rename = renameSync,
  wait = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
} = {}) {
  for (let retries = 0;; retries++) {
    try { rename(temp, path); return; } catch (error) {
      wait(retryDelay(error, platform, retries));
    }
  }
}

export async function replaceStateAsync(temp, path, {
  platform = process.platform, rename = renameFile, wait = sleep,
} = {}) {
  for (let retries = 0;; retries++) {
    try { await rename(temp, path); return; } catch (error) {
      await wait(retryDelay(error, platform, retries));
    }
  }
}

/** Small host-owned ledger. Never accepts trust declarations from project files. */
export class HookStore {
  #pendingFlush = Promise.resolve();
  #revision = 0;
  #publishing;

  constructor(path) {
    this.path = path;
    this.data = { version: 1, trust: {}, disabled: {}, runs: [] };
    if (existsSync(path)) {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 4 * 1024 * 1024) throw new Error("hook state must be a regular file under 4 MiB");
      const data = JSON.parse(readFileSync(path, "utf8"));
      if (data.version !== 1 || !data.trust || Array.isArray(data.trust) || !data.disabled ||
          Array.isArray(data.disabled) || !Array.isArray(data.runs) || data.runs.length > 200 ||
          data.runs.some((run) => !run || typeof run !== "object" || typeof run.id !== "string")) throw new Error("invalid hook state");
      this.data = data;
      for (const run of data.runs) if (run.status === "running") {
        run.status = "interrupted";
        run.error = "Host stopped before completion; commands are not replayed.";
      }
    }
  }
  flush() {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    let created = false;
    try {
      const fd = openSync(temp, "wx", 0o600);
      created = true;
      try { writeFileSync(fd, JSON.stringify(this.data, null, 2) + "\n"); } finally { closeSync(fd); }
      // An async rename already submitted to libuv must either have won the
      // race (ENOENT) or lose its source before we publish a newer decision.
      if (this.#publishing) {
        try { unlinkSync(this.#publishing); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
      replaceState(temp, this.path);
      this.#revision++;
    } catch (error) {
      if (created) unlinkSync(temp);
      throw error;
    }
  }
  async #writeAsync() {
    await mkdir(dirname(this.path), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${randomUUID()}.tmp`;
    const file = await open(temp, "wx", 0o600);
    const revision = this.#revision;
    let published = false;
    try {
      try { await file.writeFile(JSON.stringify(this.data, null, 2) + "\n"); }
      finally { await file.close(); }
      // A successful synchronous flush already includes this run.
      if (revision !== this.#revision) return;
      this.#publishing = temp;
      try {
        await replaceStateAsync(temp, this.path);
        published = true;
      } catch (error) {
        if (revision === this.#revision || error.code !== "ENOENT") throw error;
      }
    } finally {
      this.#publishing = undefined;
      if (!published) {
        try { await unlink(temp); }
        catch (error) { if (error.code !== "ENOENT") throw error; }
      }
    }
  }
  flushAsync() {
    const write = this.#pendingFlush.then(() => this.#writeAsync());
    this.#pendingFlush = write.catch(() => {});
    return write;
  }
  recordAsync(run) {
    // Synchronous and asynchronous callers share a single mutation order.
    this.#upsert({ ...run });
    return this.flushAsync();
  }
  idle() { return this.#pendingFlush; }
  trusted(key, digest) { return this.data.trust[key]?.hash === digest; }
  disabled(key) { return this.data.disabled[key] === true; }
  change(action, key, digest) {
    const target = action === "trust" || action === "revoke" ? this.data.trust : this.data.disabled;
    const existed = Object.hasOwn(target, key);
    const before = target[key];
    if (action === "trust") target[key] = { hash: digest, at: new Date().toISOString() };
    else if (action === "disable") target[key] = true;
    else if (action === "revoke" || action === "enable") delete target[key];
    else throw new Error("unknown hook action");
    try { this.flush(); } catch (error) {
      if (existed) target[key] = before;
      else delete target[key];
      throw error;
    }
  }
  #upsert(run) {
    const existing = this.data.runs.findIndex((item) => item.id === run.id);
    if (existing < 0) this.data.runs.push(run);
    else this.data.runs[existing] = run;
    while (this.data.runs.length > 200) {
      const done = this.data.runs.findIndex((item) => item.status !== "running");
      this.data.runs.splice(done >= 0 ? done : 0, 1);
    }
  }
  record(run) {
    this.#upsert(run);
    this.flush();
  }
  history(cwd) { return this.data.runs.filter((run) => run.cwd === cwd).slice(-100).reverse(); }
}
