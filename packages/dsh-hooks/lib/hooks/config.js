import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

export const EVENTS = Object.freeze({
  SessionStart: { context: true, block: true },
  UserPromptSubmit: { context: true, block: true },
  PreToolUse: { context: false, block: true },
  PostToolUse: { context: true, block: true },
  PermissionRequest: { context: false, block: true },
  Stop: { context: true, block: true },
  PostCompact: { context: true, block: false },
  SessionEnd: { context: false, block: false, observe: true },
  SubagentStart: { context: false, block: false, observe: true },
  SubagentStop: { context: false, block: false, observe: true },
});
export const CONFIG_LIMIT = 256 * 1024;
export const MAX_HOOKS = 64;
export const hash = (value) => createHash("sha256").update(value).digest("hex");
const object = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
function keys(value, allowed, label) {
  if (!object(value)) throw new Error(`${label}: expected an object`);
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`${label}: unsupported field ${key}`);
}
function integer(value, fallback, min, max, label) {
  const result = value ?? fallback;
  if (!Number.isSafeInteger(result) || result < min || result > max) throw new Error(`${label}: expected ${min}..${max}`);
  return result;
}
function boolean(value, fallback, label) {
  if (value !== undefined && typeof value !== "boolean") throw new Error(`${label}: expected boolean`);
  return value ?? fallback;
}

/** Bounded glob alternatives, not arbitrary regular expressions. */
export function validateMatcher(pattern = "*") {
  if (typeof pattern !== "string" || pattern.length > 256 || pattern.split("|").length > 16 ||
      !/^[\w.*?:/-]*(?:\|[\w.*?:/-]+)*$/.test(pattern)) {
    throw new Error("matcher: use glob alternatives (*, ?, |), not regular expressions");
  }
  return pattern || "*";
}
export function matches(pattern, input) {
  const text = String(input ?? "");
  const length = Math.min(text.length, 512);
  let cursor = 0;
  while (true) {
    const separator = pattern.indexOf("|", cursor);
    const end = separator < 0 ? pattern.length : separator;
    let pos = 0, star = -1, retry = 0;
    while (pos < length) {
      if (cursor < end && pattern[cursor] === "*") {
        star = cursor++;
        retry = pos;
      } else if (cursor < end && (pattern[cursor] === "?" || pattern.codePointAt(cursor) === text.charCodeAt(pos))) {
        cursor++;
        pos++;
      } else if (star >= 0) {
        // Let the most recent star consume one more character and retry its suffix.
        cursor = star + 1;
        pos = ++retry;
      } else break;
    }
    while (cursor < end && pattern[cursor] === "*") cursor++;
    if (pos === length && cursor === end) return true;
    if (separator < 0) return false;
    cursor = separator + 1;
  }
}

export function parseConfig(text) {
  if (typeof text !== "string" || Buffer.byteLength(text) > CONFIG_LIMIT) throw new Error("hook document exceeds 256 KiB");
  const document = JSON.parse(text || '{"version":1,"hooks":{}}');
  keys(document, ["version", "description", "hooks"], "document");
  if (document.version !== undefined && document.version !== 1) throw new Error("unsupported hook document version");
  if (!object(document.hooks)) throw new Error("hooks: expected an event map");
  const entries = [];
  const ids = new Set();
  for (const [event, groups] of Object.entries(document.hooks)) {
    if (!Object.hasOwn(EVENTS, event)) throw new Error(`unsupported event: ${event}`);
    if (!Array.isArray(groups)) throw new Error(`${event}: expected matcher groups`);
    for (const group of groups) {
      keys(group, ["matcher", "hooks"], event);
      const matcher = validateMatcher(group.matcher);
      if (!Array.isArray(group.hooks)) throw new Error(`${event}: expected handlers`);
      for (const raw of group.hooks) {
        keys(raw, ["id", "type", "command", "shell", "timeout", "maxOutputBytes", "contextBytes",
          "async", "enabled", "subagents", "onError", "env", "watchFiles", "statusMessage"], event);
        if (raw.type !== "command") throw new Error("only type: command is supported");
        if (typeof raw.id !== "string" || !/^[a-zA-Z0-9][\w.-]{0,63}$/.test(raw.id) || ids.has(raw.id)) {
          throw new Error("each handler needs a unique id (1..64 letters, digits, _, . or -)");
        }
        ids.add(raw.id);
        if (typeof raw.command !== "string" || !raw.command.trim() || raw.command.length > 16384 || raw.command.includes("\0")) {
          throw new Error(`${raw.id}: command must contain 1..16384 characters without NUL`);
        }
        const shell = raw.shell === undefined ? "auto" : raw.shell;
        if (!["auto", "bash", "pwsh"].includes(shell)) throw new Error("shell: expected auto, bash or pwsh");
        const env = raw.env ?? {};
        keys(env, Object.keys(env), `${raw.id}.env`);
        if (Object.keys(env).length > 32) throw new Error("env: at most 32 explicit variables");
        for (const [key, value] of Object.entries(env)) {
          if (!/^[A-Za-z_]\w*$/.test(key) || typeof value !== "string" || value.length > 8192 || value.includes("\0")) {
            throw new Error(`invalid explicit environment: ${key}`);
          }
        }
        const watchFiles = raw.watchFiles ?? [];
        if (!Array.isArray(watchFiles) || watchFiles.length > 16 ||
            watchFiles.some((file) => typeof file !== "string" || !file || file.includes("\0") || file.length > 4096)) {
          throw new Error("watchFiles: at most 16 file paths");
        }
        const asynchronous = boolean(raw.async, false, "async");
        const onError = raw.onError ?? "continue";
        if (!["continue", "block"].includes(onError)) throw new Error("onError: expected continue or block");
        if (onError === "block" && (asynchronous || !EVENTS[event].block)) {
          throw new Error(`${event}: onError:block requires a synchronous blocking event`);
        }
        if (raw.statusMessage !== undefined && (typeof raw.statusMessage !== "string" || raw.statusMessage.length > 256)) {
          throw new Error("statusMessage: at most 256 characters");
        }
        entries.push({
          id: raw.id, type: "command", event, matcher, command: raw.command, shell,
          timeout: integer(raw.timeout, EVENTS[event].observe ? 3 : 30, 1, EVENTS[event].observe ? 10 : 600, "timeout"),
          maxOutputBytes: integer(raw.maxOutputBytes, 65536, 256, 1048576, "maxOutputBytes"),
          contextBytes: integer(raw.contextBytes, 16384, 1, 262144, "contextBytes"),
          async: asynchronous, enabled: boolean(raw.enabled, true, "enabled"),
          subagents: boolean(raw.subagents, false, "subagents"), onError,
          env: Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b))),
          watchFiles: [...new Set(watchFiles)].sort(), statusMessage: raw.statusMessage ?? "",
        });
        if (entries.length > MAX_HOOKS) throw new Error("at most 64 hooks per document");
      }
    }
  }
  return entries;
}

const roots = new Map();
const configs = new Map();
function remember(cache, key, value) {
  cache.set(key, value);
  if (cache.size > 64) cache.delete(cache.keys().next().value);
  return value;
}

function rootFor(start) {
  // A nested repository can appear, or the previous boundary can disappear.
  const cached = roots.get(start);
  if (cached && cached.markers.every((marker) => !existsSync(marker)) &&
      (!cached.git || existsSync(cached.git))) return cached.root;
  const markers = [];
  let path = start;
  while (true) {
    const git = join(path, ".git");
    if (existsSync(git)) return remember(roots, start, { markers, git, root: path }).root;
    markers.push(git);
    const parent = dirname(path);
    // A non-Git workspace is confined to cwd, not every ancestor of HOME.
    if (parent === path) return remember(roots, start, { markers, root: start }).root;
    path = parent;
  }
}
export function projectRoot(cwd) {
  return rootFor(realpathSync(cwd));
}

function sameFile(previous, current) {
  if (!previous || !current) return previous === current;
  // Nanoseconds retain edits that would round to the same mtimeMs/ctimeMs.
  return previous.dev === current.dev && previous.ino === current.ino && previous.size === current.size &&
    previous.mtimeNs === current.mtimeNs && previous.ctimeNs === current.ctimeNs;
}

function sourceConfig(source) {
  const cached = configs.get(source.id);
  let stat;
  if (source.path) {
    stat = lstatSync(source.path, { bigint: true, throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.size > CONFIG_LIMIT)) {
      throw new Error("hook source must be a regular file of at most 256 KiB");
    }
    source.present = !!stat;
    if (cached?.path === source.path && sameFile(cached.stat, stat)) return cached;
  } else {
    source.present = source.text !== null;
    if (cached && cached.path === null && cached.text === source.text) return cached;
  }
  let text = source.text;
  if (source.path) text = stat ? readFileSync(source.path, "utf8") : null;
  const config = { path: source.path, stat, text: source.text };
  try { config.definitions = text === null ? [] : parseConfig(text); }
  catch (error) {
    // Keep the cache bounded even when a profile supplies an oversized document.
    if (typeof text !== "string" || text.length > CONFIG_LIMIT) throw error;
    config.error = String(error.message);
  }
  return remember(configs, source.id, config);
}
export function discover({ cwd, home, profile = "web", profileConfig = "" }) {
  const canonical = realpathSync(cwd);
  if (!statSync(canonical).isDirectory()) throw new Error("cwd must be a directory");
  const user = join(home, "hooks.json");
  const project = join(rootFor(canonical), ".dsh", "hooks.json");
  const sources = [
    { id: `profile:${profile}`, label: "profile", path: null, text: profileConfig },
    { id: user, label: "user", path: user },
    { id: project, label: "project", path: project },
  ];
  const entries = [];
  for (const source of sources) {
    try {
      const config = sourceConfig(source);
      if (config.error) throw new Error(config.error);
      if (config.cwd !== canonical) {
        config.keys = config.definitions.map(({ id }) => hash(JSON.stringify([canonical, source.id, id])));
        config.cwd = canonical;
      }
      // UI annotations and caller mutations must never reach the cached definitions.
      source.entries = config.definitions.map((definition, index) => ({
        ...definition, env: { ...definition.env }, watchFiles: [...definition.watchFiles],
        key: config.keys[index], cwd: canonical, source: source.id, sourceLabel: source.label,
      }));
      entries.push(...source.entries);
    } catch (error) {
      source.error = String(error.message);
      source.entries = [];
    }
    delete source.text;
  }
  return { cwd: canonical, sources, entries };
}

/** Trust binds the normalized definition, execution directory and selected files. */
export function fingerprint(entry) {
  const pinned = entry.watchFiles.map((file) => {
    const path = resolve(entry.cwd, file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error("watchFiles must be regular files of at most 1 MiB");
    return [isAbsolute(file) ? path : file, hash(readFileSync(path))];
  });
  return hash(JSON.stringify({ ...entry, pinned }));
}
