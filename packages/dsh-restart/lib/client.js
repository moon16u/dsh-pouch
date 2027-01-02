window.__ModuleLoader__.load({
  id: "@moon16u/dsh-restart",
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    var primitives = require("@deepseek-ai/dsh-client-ui-primitives/client");
    var IconRefresh = primitives.IconRefreshOutlineRegular || primitives.IconRefreshOutline16;

    var inject = ["commandUi", "locale"];

    var NS = "dsh-restart";
    var zh = {
      label: "重启",
      desc: "在 3 秒后平滑重启 DSH 进程",
      fail: "重启调度失败",
      logs: "日志",
    };
    var en = {
      label: "Restart",
      desc: "Smoothly restart DSH process in 3 seconds",
      fail: "Failed to schedule restart",
      logs: "Logs",
    };

    function apply(ctx) {
      if (ctx.locale && typeof ctx.locale.register === "function") {
        ctx.effect(function () {
          return ctx.locale.register(NS, { zh: zh, en: en });
        }, "dsh-restart: dictionaries");
      }
      var t = (ctx.locale && typeof ctx.locale.bind === "function") ? ctx.locale.bind(NS) : function (k) { return zh[k] || k; };

      // Cordis traces borrowed CommandUi calls through this caller's scope.
      ctx.inject(["commandUi", "remote.commands"], function (scope) {
        var commandUi = scope.get ? scope.get("commandUi") : scope.commandUi;
        if (!commandUi) return;

        // Poll only for detached failures; a broken connection during a normal
        // restart is not itself a failure. The host identifies the owning chat.
        var startBurst;
        if (typeof fetch === "function" && typeof scope.effect === "function") {
          scope.effect(function () {
            var stopped = false;
            var busy = false;
            var queued = false;
            var seen = null;
            var controller;
            var timeout;
            var burstUntil = 0;
            var timer = setInterval(poll, 30000);
            startBurst = function () {
              if (stopped) return;
              burstUntil = Date.now() + 15000;
              clearInterval(timer);
              timer = setInterval(poll, 1000);
            };
            async function poll() {
              if (stopped) return;
              if (burstUntil && Date.now() >= burstUntil) {
                burstUntil = 0;
                clearInterval(timer);
                timer = setInterval(poll, 30000);
              }
              if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
              if (busy) {
                queued = true;
                return;
              }
              busy = true;
              controller = new AbortController();
              if (typeof setTimeout === "function") {
                timeout = setTimeout(controller.abort.bind(controller), 5000);
              }
              try {
                var url = typeof document !== "undefined" && document.baseURI
                  ? new URL("api/dsh-restart/status", document.baseURI)
                  : "/api/dsh-restart/status";
                var response = await fetch(url, {
                  credentials: "same-origin",
                  cache: "no-store",
                  signal: controller.signal,
                });
                if (response.status === 404 || response.status === 401) {
                  stopped = true;
                  clearInterval(timer);
                  return;
                }
                if (!response.ok) return;
                var failure = (await response.json()).failure;
                if (stopped || !failure || !failure.sessionId || !failure.attemptId || seen === failure.attemptId) return;
                if (typeof commandUi.scopeFor === "function" && !commandUi.scopeFor(failure.sessionId)) return;
                if (typeof commandUi.noticeFor === "function") {
                  commandUi.noticeFor(failure.sessionId, "error",
                    t("fail") + ": " + failure.reason + (failure.logPath ? "\n" + t("logs") + ": " + failure.logPath : ""));
                  seen = failure.attemptId;
                }
              } catch (_) {
                // Reconnects are expected while DSH restarts.
              } finally {
                if (typeof clearTimeout === "function") clearTimeout(timeout);
                busy = false;
                if (queued && !stopped) {
                  queued = false;
                  poll();
                }
              }
            }
            var listen = typeof document !== "undefined" && typeof document.addEventListener === "function";
            if (listen) document.addEventListener("visibilitychange", poll);
            poll();
            return function () {
              stopped = true;
              clearInterval(timer);
              if (listen) document.removeEventListener?.("visibilitychange", poll);
              if (typeof clearTimeout === "function") clearTimeout(timeout);
              if (controller) controller.abort();
            };
          });
        }

        // Preserve prototype methods as well as own descriptors across HMR.
        // Keep the marker on the temporary function, never on the service.
        function wrap(target, key, make) {
          if (!target || typeof target[key] !== "function") return;
          scope.effect(function () {
            var previous = Object.getOwnPropertyDescriptor(target, key);
            if (previous && previous.value && previous.value.__dsh_restart_wrapped__) return function () {};
            var wrapper = make(target[key].bind(target));
            wrapper.__dsh_restart_wrapped__ = true;
            target[key] = wrapper;
            return function () {
              var current = Object.getOwnPropertyDescriptor(target, key);
              if (!current || current.value !== wrapper) return;
              if (previous) Object.defineProperty(target, key, previous);
              else delete target[key];
            };
          });
        }

        // rc.2 CommandDecoration controls bare invocation only. It cannot
        // style a host row or merge the two aliases in the candidate list.
        wrap(commandUi, "candidates", function (origCandidates) {
          return async function (session, req) {
            var rows = await origCandidates(session, req);
            var seen = false;
            var result = [];
            for (var i = 0; i < rows.length; i++) {
              var row = rows[i];
              if (row.name === "restart" || row.name === "dsh-restart") {
                if (seen) continue;
                seen = true;
                result.push(Object.assign({}, row, {
                  name: "restart",
                  label: t("label"),
                  description: t("desc"),
                  icon: IconRefresh,
                  hint: undefined,
                }));
              } else {
                result.push(row);
              }
            }
            return result;
          };
        });

        if (typeof commandUi.decorate === "function" && typeof commandUi.execute === "function") {
          ["restart", "dsh-restart"].forEach(function (name) {
            scope.effect(function () {
              return commandUi.decorate({
                name: name,
                available: function () { return true; },
                ui: {
                  kind: "action",
                  run: function (session) { void commandUi.execute(session, "/" + name); },
                },
              });
            });
          });
        }

        wrap(commandUi, "execute", function (origExecute) {
          return async function (session, line, attachments) {
            if (typeof line === "string") {
              var tok = line.split(/\s/)[0];
              if (tok === "/restart" || tok === "/dsh-restart") {
                if (startBurst) startBurst();
                var outcome;
                // The RPC envelope can be ok while the command result is an
                // error. Use the host command lifecycle, not obsolete session.command.
                var off = typeof scope.on === "function" ? scope.on("command/executed", function (id, name, result) {
                  if (id === session.sessionId && (name === "restart" || name === "dsh-restart")) outcome = result;
                }) : null;
                try {
                  var result = await origExecute(session, line, attachments);
                  if (outcome && outcome.kind === "error") throw new Error(outcome.text);
                  if (result && result.kind === "error") throw new Error(result.text || t("fail"));
                  return result;
                } catch (e) {
                  var text = t("fail") + ": " + (e.message || String(e));
                  if (typeof commandUi.noticeFor === "function") {
                    commandUi.noticeFor(session.sessionId, "error", text);
                  }
                  return { kind: "error", text: text };
                } finally {
                  if (typeof off === "function") off();
                }
              }
            }
            return origExecute(session, line, attachments);
          };
        });

        // The official directory only supplies localized aliases for built-ins.
        wrap(commandUi.directory, "resolve", function (origResolve) {
          return function (sessionId, name) {
            if (name === t("label") || name === "重启") {
              return origResolve(sessionId, name) || origResolve(sessionId, "restart") || origResolve(sessionId, "dsh-restart");
            }
            return origResolve(sessionId, name);
          };
        });
      });
    }

    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
