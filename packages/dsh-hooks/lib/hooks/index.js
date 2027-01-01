import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { HookStore } from "./store.js";
import { HookEngine } from "./engine.js";
import { registerAdapters } from "./adapters.js";
import { registerRoutes } from "./routes.js";
import { hash } from "./config.js";

const value = (field) => field && typeof field.get === "function" ? field.get() : field;

// Mirror dsh-home-paths when the host has no resolved profile context.
export function resolveHooksHome(path = process.env.DSH_HOME) {
  if (!path?.trim()) return join(homedir(), ".dsh");
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) return resolve(join(homedir(), path.slice(2)));
  return resolve(path);
}

export function mountCommandHooks(ctx, config) {
  if (typeof ctx.inject !== "function" || process.env.DSH_HOOK_ACTIVE === "1") return;
  ctx.inject(["subprocess", "workingDirectory"], (scope) => {
    // No command engine is mounted until the host-owned ledger is readable.
    let engine;
    try {
      const profileContext = scope.get?.("profileContext");
      const home = profileContext?.home ?? resolveHooksHome();
      const profile = profileContext?.name ?? "default";
      // Keep the existing ledger location so renaming the plugin preserves approvals.
      const store = new HookStore(join(home, "workspace-hooks", `${hash(profile).slice(0, 16)}.json`));
      engine = new HookEngine({
        store, subprocess: scope.subprocess, workingDirectory: scope.workingDirectory,
        home, profile, cwd: process.cwd(), logger: scope.logger,
        getConfig: () => ({
          commandHooksEnabled: value(config?.commandHooksEnabled),
          commandHooks: value(config?.commandHooks),
        }),
      });
      registerAdapters(scope, engine);
      scope.effect(() => () => engine.dispose());
      scope.inject(["connection"], (web) => registerRoutes(web, engine));
    } catch (error) {
      scope.logger?.warn?.(`dsh-hooks not mounted: ${error.message}`);
      if (engine) void engine.dispose();
    }
  });
}
