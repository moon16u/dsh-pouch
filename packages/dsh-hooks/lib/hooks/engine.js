import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { discover, EVENTS, fingerprint, matches } from "./config.js";
import { bounded, parseOutput, runCommand } from "./runner.js";

const empty = () => ({ block: false, ask: false, contexts: [] });
const message = (error) => String(error?.message ?? error);
const MAX_ACTIVE = 4;

function reviewedEntry(entry, digest) {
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
    const view = this.#readWorkspace(canonical, false);
    for (const entry of view.entries) {
      this.#checkTrust(entry);
      entry.disabled = this.store.disabled(entry.key);
    }
    return { ...view, roots: [...this.roots], events: EVENTS };
  }
  #readWorkspace(cwd, requireValid = true) {
    const { enabled, profileConfig } = this.config();
    const view = discover({ cwd, home: this.home, profile: this.profile, profileConfig });
    if (requireValid) {
      const invalid = view.sources.filter((source) => source.error);
      if (invalid.length) throw new Error(invalid.map((source) => `${source.id}: ${source.error}`).join("; "));
    }
    return { ...view, enabled };
  }
  #checkTrust(entry) {
    try {
      entry.hash = fingerprint(entry);
      entry.trusted = this.store.trusted(entry.key, entry.hash);
    } catch (error) { entry.error = message(error); entry.trusted = false; }
  }
  current(cwd, key, digest) {
    return reviewedEntry(this.inspect(cwd).entries.find((entry) => entry.key === key), digest);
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
    if (this.active < MAX_ACTIVE) { this.active++; return; }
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
  #track(task) {
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task)).catch(() => {});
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
    this.#track(task);
    this.seen.set(key, task);
    // Entries are scoped to event instances; repeat Stop checks intentionally use new identities.
    if (this.seen.size > 2048) this.seen.delete(this.seen.keys().next().value);
    return task;
  }
  async dispatchOnce(event, agent, cwd, extra, identity, signal, modelSelection) {
    const view = this.#readWorkspace(cwd);
    const { id, origin, parentSession, version } = agent.session.header;
    // In v4 an absent origin means an ordinary session, including historical forks.
    const subagent = origin === "subagent" || (origin == null && (version ?? 0) < 4 && !!parentSession);
    const matchInput = extra.tool_name ?? extra.source ?? extra.trigger ?? "";
    const selected = [];
    const skippedRecords = [];
    for (const entry of view.entries) {
      if (entry.event !== event || !entry.enabled || this.store.disabled(entry.key) || (subagent && !entry.subagents) ||
          !matches(entry.matcher, matchInput)) continue;
      this.#checkTrust(entry);
      entry.disabled = false;
      if (entry.trusted && !entry.error) selected.push(entry);
      else skippedRecords.push({
        ...this.createRecord(entry, id, identity, extra),
        status: entry.error ? "invalid" : "untrusted",
        error: entry.error ?? "Not executed: review and trust this definition in the Hooks UI.",
      });
    }

    // Capture the event before ledger I/O can yield to a model or session change.
    let input, stdinData;
    try {
      if (!selected.length) return empty();
      const model = modelSelection?.model ?? agent.model?.current?.()?.model ?? agent.options?.model ?? null;
      input = { ...extra, hook_event_name: event, session_id: id, cwd, event_id: String(identity), model };
      const rawInput = JSON.stringify(input);
      if (Buffer.byteLength(rawInput) > 1024 * 1024) throw new Error("Hook input exceeds 1 MiB");
      stdinData = rawInput + "\n";
    } finally {
      for (const record of skippedRecords) await this.finishRecordAsync(record);
    }
    const jobs = [];
    for (const entry of selected) {
      const background = entry.async || EVENTS[event].observe;
      // Preserve immediate background startup without waiting on queued slots or command completion.
      const started = background && this.active < MAX_ACTIVE ? Promise.withResolvers() : undefined;
      const job = this.run(entry, input, signal, agent.session, stdinData, started?.resolve);
      this.#track(job);
      if (started) jobs.push(started.promise);
      else if (!background) jobs.push(job);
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
  async finishRecordAsync(record) {
    record.endedAt = new Date().toISOString();
    try { await this.store.recordAsync(record); }
    catch (error) { this.logger?.warn?.(`dsh-hooks: cannot persist execution status: ${message(error)}`); }
  }
  async run(entry, input, signal, session, stdinData, started) {
    const record = this.createRecord(entry, input.session_id, input.event_id, input);
    const combined = signal ? AbortSignal.any([signal, this.lifetime.signal]) : this.lifetime.signal;
    let occupied = false;
    let infrastructure = false;
    let skippedReason;
    let parsed = empty();
    const verifyReady = () => {
      let view;
      try { view = this.#readWorkspace(entry.cwd); }
      catch (error) { infrastructure = true; throw error; }
      const current = view.entries.find((item) => item.key === entry.key);
      if (current) this.#checkTrust(current);
      reviewedEntry(current, entry.hash);
      if (!view.enabled || !current.trusted || this.store.disabled(current.key) || !current.enabled) {
        skippedReason = "Hook disabled, revoked or changed before execution.";
        return false;
      }
      return true;
    };
    const inWorkspace = () => {
      if (this.localCwd(session) !== entry.cwd) return false;
      if (!verifyReady()) throw new Error(skippedReason);
      return true;
    };
    try {
      await this.slot(combined);
      occupied = true;
      // Persist before launch, then recheck after both the queue and disk I/O.
      await this.store.recordAsync(record);
      combined.throwIfAborted();
      if (this.localCwd(session) !== entry.cwd) {
        record.status = "skipped";
        record.error = "Working directory or execution host changed before execution.";
        return empty();
      }
      // SessionEnd may already have detached this workspace from the UI.
      if (!verifyReady()) {
        record.status = "skipped";
        record.error = skippedReason;
        return empty();
      }
      if (started) {
        started(empty());
        started = undefined;
      }
      const result = await this.execute(this.subprocess, entry, input, combined, inWorkspace, stdinData);
      if (skippedReason) {
        record.status = "skipped";
        record.error = skippedReason;
        return empty();
      }
      if (infrastructure) throw new Error(result.error);
      Object.assign(record, { status: result.status, exitCode: result.exitCode, error: result.error,
        stderr: bounded(this.redact(result.stderr ?? "", entry), 4096), stderrTruncated: result.stderrTruncated });
      parsed = parseOutput(entry, result);
      if (parsed.block) record.status = "blocked";
      if (parsed.block || parsed.ask) record.decisionReason = bounded(this.redact(parsed.reason, entry), 4096);
      if (parsed.contexts.length) record.contextBytes = parsed.contexts.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
      return entry.async || EVENTS[entry.event].observe ? empty() : parsed;
    } catch (error) {
      if (skippedReason) {
        record.status = "skipped";
        record.error = skippedReason;
        return empty();
      }
      record.status = combined.aborted ? "cancelled" : "error";
      record.error = bounded(this.redact(message(error), entry), 4096);
      const gate = !entry.async && !EVENTS[entry.event].observe && ((infrastructure && EVENTS[entry.event].block) || entry.onError === "block");
      return { block: !combined.aborted && gate, reason: record.error, contexts: [] };
    } finally {
      started?.(empty());
      if (occupied) this.release();
      await this.finishRecordAsync(record);
    }
  }
  redact(text, entry) {
    for (const value of Object.values(entry.env)) if (value) text = text.split(value).join("[redacted]");
    return text.replace(/(Bearer\s+)[\w./+=-]+/gi, "$1[redacted]");
  }
  async dispose() {
    this.lifetime.abort(new Error("Hook plugin disposed"));
    await Promise.allSettled([...this.pending]);
    await this.store.idle?.();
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
