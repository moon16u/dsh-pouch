import { homedir } from "node:os";
import { isAbsolute, join, resolve, win32 } from "node:path";
import { randomUUID } from "node:crypto";
import { isSea } from "node:sea";

// Same selection and tilde rules as dsh-home-paths.resolveDshHome().
export function currentDshHome(configured, env = process.env, userHome = homedir(), cwd = process.cwd()) {
  const value = configured ?? (env.DSH_HOME?.trim() ? env.DSH_HOME : join(userHome, ".dsh"));
  if (value === "~") return userHome;
  if (/^~[\\/]/.test(value)) return resolve(join(userHome, value.slice(2)));
  return resolve(cwd, value);
}

export function checkRestartArgs(args) {
  // Reject instead of stripping: systemd would replay its own ExecStart.
  for (const [i, arg] of args.entries()) {
    if (/^--(?:from-default-profile|dump-config|dump-default-config|dump-config-schema)(?:=|$)/.test(arg)) {
      throw new Error(`Cannot replay one-shot DSH option ${arg.split("=")[0]}. Relaunch without it first.`);
    }
    const port = arg === "--port" ? args[i + 1] : arg.startsWith("--port=") ? arg.slice(7) : undefined;
    if (port !== undefined && /^0+$/.test(port)) {
      throw new Error("Dynamic --port 0 cannot be restarted safely. Relaunch with a fixed Web port first.");
    }
  }
}

export function webLaunchPlan(ctx, home, sessionId, runtime = process) {
  const profile = ctx.get?.("profileContext");
  if (["desktop", "headless", "acp", "sdk"].includes(profile?.name?.toLowerCase())) {
    throw new Error("Restart is Web-only. This profile is unsupported.");
  }
  const server = ctx.get?.("webServer");
  if (typeof server?.getOrigin !== "function") throw new Error("Restart requires a running Web server.");
  const origin = new URL(server.getOrigin());
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.port === "0") {
    throw new Error("Invalid Web server origin for restart.");
  }
  if (runtime.connected || runtime.versions?.electron || runtime.versions?.bun || runtime.pkg || (runtime === process && isSea())) {
    throw new Error("Restart requires a standalone Node.js CLI/Web host.");
  }
  const absolute = runtime.platform === "win32" ? win32.isAbsolute : isAbsolute;
  if (!runtime.argv[1] || !absolute(runtime.argv[1]) || !absolute(runtime.execPath)) {
    throw new Error("Restart requires absolute Node and CLI entry paths.");
  }
  const cli = runtime.argv.slice(2);
  checkRestartArgs(cli);
  if (ctx.get?.("webStartup")?.port === 0) throw new Error("Dynamic --port 0 requires a fixed Web port to restart.");
  const args = [...runtime.execArgv, ...runtime.argv.slice(1)];
  if (!cli.includes("--no-open")) args.push("--no-open");
  return {
    id: randomUUID(), sessionId, ownerPid: runtime.pid,
    executable: runtime.execPath, args,
    cwd: profile?.cwd || runtime.cwd(), home: profile?.home || home,
    origin: origin.origin, platform: runtime.platform,
  };
}
