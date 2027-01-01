import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { apply } from "../lib/index.js";

test("manifest declares the unsupported Desktop profile, not Windows/macOS operating systems", () => {
  const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.dsh.unsupportedProfiles, ["desktop"]);
  assert.equal(manifest.os, undefined);
});

test("a bypassed Desktop install fails before registering commands, tools or effects", () => {
  const unexpected = () => assert.fail("Desktop must never activate restart behavior");
  assert.throws(() => apply({
    get: (name) => name === "profileContext" ? { name: "desktop" } : undefined,
    commands: { register: unexpected },
    tools: { register: unexpected },
    inject: unexpected,
    effect: unexpected,
  }), /Web-only.*Desktop on Windows\/macOS is not supported/);
});

test("commands and tool reject non-Web profiles and a missing or unbound listener before scheduling", async () => {
  for (const name of ["headless", "acp", "sdk", "web", "custom"]) {
    let command, tool;
    const services = {
      profileContext: { name },
      appExit: assert.fail,
      webServer: name === "web" ? undefined : {
        getOrigin() {
          if (name === "custom") throw new Error("listener has not bound");
          return "http://127.0.0.1:12345";
        },
      },
    };
    apply({
      get: key => services[key],
      commands: { register: spec => { command = spec; } },
      tools: { register: spec => { tool = spec; } },
    });
    const result = await command.handler({});
    assert.equal(result.kind, "error");
    assert.match(result.text, /Web-only|running Web server|listener has not bound/);
    assert.equal((await tool.execute({}, {})).ok, false);
  }
});
