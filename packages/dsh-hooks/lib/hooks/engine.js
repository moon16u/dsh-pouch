import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { discover, EVENTS, fingerprint, matches } from "./config.js";
import { bounded, parseOutput, runCommand } from "./runner.js";

const empty = () => ({ block: false, ask: false, contexts: [] });
const message = (error) => String(error?.message ?? error);

function reviewedEntry(entries, key, digest) {
  const entry = entries.find((item) => item.key === key);
  if (!entry || entry.error || entry.hash !== digest) throw new Error("Hook changed; refresh and review it again");
  return entry;
}

/** Process-local scheduling and at-most-once event dispatch; no automatic replay. */
export class HookEngine {
  constructor({ store, subprocess, workingDirectory, home, profile, getConfig, cwd, logger, execute = runCommand }) {
    Object.assign(this, { store, subprocess, workingDirectory, home, profile, getConfig, logger, execute });
    this.launchDirectory = realpathSync(cwd);
    this.workspaces = new Map();
    this.lifetime = new AbortController();
    this.pending = new Set();
    this.seen = new Map();
    this.active = 0;
    this.queue = [];
  }
  get roots() {
    return new Set([this.launchDirectory, ...this.workspaces.values()]);
  }
  localCwd(session) {
    // Any host target is non-local, even one whose id happens to be "local".
    if (this.workingDirectory?.host?.(session) != null) return;
    const cwd = this.workingDirectory?.get?.(session) ?? session.header.cwd;
    return cwd ? realpathSync(cwd) : undefined;
  }
  register(agent) {
    const session = agent?.session;
    if (!session?.header?.id) return;
    this.workspaces.delete(session.header.id);
    const cwd = this.localCwd(session);
    if (cwd) this.workspaces.set(session.header.id, cwd);
    return cwd;
  }
  unregister(agent) {
    this.workspaces.delete(agent.session.header.id);
  }
  config() {
    const raw = this.getConfig();
    return { enabled: raw.commandHooksEnabled !== false, profileConfig: raw.commandHooks ?? '{"version":1,"hooks":{}}' };
  }
  inspect(cwd) {
    const canonical = realpathSync(cwd);
    if (!this.roots.has(canonical)) throw new Error("Workspace is not attached to this host");
    return { ...this.#readWorkspace(canonical), roots: [...this.roots], events: EVENTS };
  }
  #readWorkspace(cwd) {
    const view = discover({ cwd, home: this.home, profile: this.profile, profileConfig: this.config().profileConfig });
    for (const entry of view.entries) {
      try {
        entry.hash = fingerprint(entry);
        entry.trusted = this.store.trusted(entry.key, entry.hash);
      } catch (error) { entry.error = message(error); entry.trusted = false; }
      entry.disabled = this.store.disabled(entry.key);
    }
    return { ...view, enabled: this.config().enabled };
  }
  current(cwd, key, digest) {
    return reviewedEntry(this.inspect(cwd).entries, key, digest);
  }
  change(action, cwd, key, digest) {
    if (action === "disable" || action === "revoke") {
      const entry = this.inspect(cwd).entries.find((item) => item.key === key);
      if (!entry) throw new Error("Hook no longer exists");
      this.store.change(action, entry.key, "");
      return;
    }
    const entry = this.current(cwd, key, digest);
    this.store.change(action, entry.key, entry.hash);
  }
  async slot(signal) {
    if (signal.aborted) throw signal.reason;
    if (this.active < 4) { this.active++; return; }
    if (this.queue.length >= 64) throw new Error("Hook execution queue is full");
    await new Promise((resolve, reject) => {
      const entry = { resolve, reject, signal };
      entry.abort = () => {
        const at = this.queue.indexOf(entry);
        if (at >= 0) this.queue.splice(at, 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", entry.abort, { once: true });
      this.queue.push(entry);
    });
  }
  release() {
    const queued = this.queue.shift();
    if (queued) {
      queued.signal.removeEventListener("abort", queued.abort);
      queued.resolve();
    } else this.active--;
  }
  dispatch(event, agent, extra = {}, identity, signal, modelSelection) {
    if (!this.config().enabled || this.lifetime.signal.aborted) return Promise.resolve(empty());
    const failure = (error) => {
      this.logger?.warn?.(`dsh-hooks: ${message(error)}`);
      // Configuration/infrastructure errors cannot silently execute a requested tool.
      return { block: EVENTS[event].block, reason: `Hook infrastructure error: ${message(error)}`, contexts: [] };
    };
    let cwd;
    try { cwd = this.register(agent); }
    catch (error) { return Promise.resolve(failure(error)); }
    if (!cwd) return Promise.resolve(empty());
    const key = JSON.stringify([agent.session.header.id, cwd, event, identity]);
    if (this.seen.has(key)) return this.seen.get(key);
    const task = this.dispatchOnce(event, agent, cwd, extra, identity, signal, modelSelection).catch(failure);
    this.seen.set(key, task);
    // Entries are scoped to event instances; repeat Stop checks intentionally use new identities.
    if (this.seen.size > 2048) this.seen.delete(this.seen.keys().next().value);
    return task;
  }
  async dispatchOnce(event, agent, cwd, extra, identity, signal, modelSelection) {
    const view = this.#readWorkspace(cwd);
    const invalid = view.sources.filter((source) => source.error);
    if (invalid.length) throw new Error(invalid.map((source) => `${source.id}: ${source.error}`).join("; "));
    const { id, origin, parentSession, version } = agent.session.header;
    // In v4 an absent origin means an ordinary session, including historical forks.
    const subagent = origin === "subagent" || (origin == null && (version ?? 0) < 4 && !!parentSession);
    const matchInput = extra.tool_name ?? extra.source ?? extra.trigger ?? "";
    const selected = [];
    for (const entry of view.entries) {
      if (entry.event !== event || !entry.enabled || entry.disabled || (subagent && !entry.subagents) ||
          !matches(entry.matcher, matchInput)) continue;
      if (entry.trusted && !entry.error) selected.push(entry);
      else this.finishRecord(this.createRecord(entry, id, identity, extra), entry.error ? "invalid" : "untrusted",
        entry.error ?? "Not executed: review and trust this definition in the Hooks UI.");
    }
    if (!selected.length) return empty();

    const model = modelSelection?.model ?? agent.model?.current?.()?.model ?? agent.options?.model ?? null;
    const input = { ...extra, hook_event_name: event, session_id: id, cwd, event_id: String(identity), model };
    if (Buffer.byteLength(JSON.stringify(input)) > 1024 * 1024) throw new Error("Hook input exceeds 1 MiB");
    const jobs = [];
    for (const entry of selected) {
      const job = this.run(entry, input, signal, agent.session);
      this.pending.add(job);
      void job.finally(() => this.pending.delete(job)).catch(() => {});
      if (!entry.async && !EVENTS[event].observe) jobs.push(job);
    }
    const results = await Promise.all(jobs);
    return {
      block: results.some((result) => result.block),
      ask: results.some((result) => result.ask),
      reason: results.filter((result) => result.block || result.ask).map((result) => result.reason).join("\n").slice(0, 8192),
      contexts: limitContexts(results.flatMap((result) => result.contexts)),
    };
  }
  createRecord(entry, sessionId, identity, extra) {
    return { id: randomUUID(), hookId: entry.id, event: entry.event, eventId: String(identity),
      key: entry.key, hash: entry.hash, source: entry.source, cwd: entry.cwd,
      sessionId, startedAt: new Date().toISOString(), status: "running",
      ...(extra.parent_session_id ? { parentSessionId: extra.parent_session_id, childSessionId: extra.agent_id } : {}) };
  }
  finishRecord(record, status = record.status, error = record.error) {
    Object.assign(record, { status, error, endedAt: new Date().toISOString() });
    try { this.store.record(record); }
    catch (error) { this.logger?.warn?.(`dsh-hooks: cannot persist execution status: ${message(error)}`); }
  }
  async run(entry, input, signal, session) {
    const record = this.createRecord(entry, input.session_id, input.event_id, input);
    const inWorkspace = () => this.localCwd(session) === entry.cwd;
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    let occupied = false;
    let parsed = empty();
    try {
      await this.slot(combined);
      occupied = true;
      // Recheck after waiting: editing/revoking a queued hook invalidates that launch.
      if (!inWorkspace()) {
        record.status = "skipped";
        record.error = "Working directory or execution host changed before execution.";
        return empty();
      }
      // SessionEnd may already have detached this workspace from the UI.
      const current = reviewedEntry(this.#readWorkspace(entry.cwd).entries, entry.key, entry.hash);
      if (!this.config().enabled || !current.trusted || current.disabled || !current.enabled) {
        record.status = "skipped";
        record.error = "Hook disabled, revoked or changed before execution.";
        return empty();
      }
      this.store.record(record);
      const result = await this.execute(this.subprocess, entry, input, combined, inWorkspace);
      Object.assign(record, { status: result.status, exitCode: result.exitCode, error: result.error,
        stderr: this.redact(bounded(result.stderr ?? "", 4096), entry), stderrTruncated: result.stderrTruncated });
      parsed = parseOutput(entry, result);
      if (parsed.block) record.status = "blocked";
      if (parsed.block || parsed.ask) record.decisionReason = this.redact(parsed.reason, entry);
      if (parsed.contexts.length) record.contextBytes = parsed.contexts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
      return entry.async || EVENTS[entry.event].observe ? empty() : parsed;
    } catch (error) {
      record.status = combined.aborted ? "cancelled" : "error";
      record.error = this.redact(message(error), entry);
      return { block: !combined.aborted && entry.onError === "block", reason: record.error, contexts: [] };
    } finally {
      if (occupied) this.release();
      this.finishRecord(record);
    }
  }
  redact(text, entry) {
    for (const value of Object.values(entry.env)) if (value) text = text.split(value).join("[redacted]");
    return text.replace(/(Bearer\s+)[\w./+=-]+/gi, "$1[redacted]");
  }
  async dispose() {
    this.lifetime.abort(new Error("Hook plugin disposed"));
    await Promise.allSettled([...this.pending]);
    this.seen.clear();
    this.workspaces.clear();
  }
}

function limitContexts(contexts) {
  let remaining = 262144;
  const boundedContexts = [];
  for (const text of contexts.slice(0, 64)) {
    const value = bounded(text, remaining);
    if (value) boundedContexts.push(value);
    remaining -= Buffer.byteLength(value);
    if (remaining <= 0) break;
  }
  return boundedContexts;
}
