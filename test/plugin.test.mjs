// Runtime tests for the plugin's path resolution and MCP registration.
//
// They run without DSH: `ctx` is a two-method mock, and the checkout is a
// throwaway directory shaped like an ASRStudio install.
//
//   node --test test/
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { apply, resolveHome, resolvePython } from "../index.js";

const BASE = process.env.ASRSTUDIO_TEST_DIR || process.cwd();

function checkout({ python = "", marker = false } = {}) {
  const home = mkdtempSync(join(BASE, "asrstudio-"));
  mkdirSync(join(home, "src", "sensevoice_batch"), { recursive: true });
  mkdirSync(join(home, "runtime"), { recursive: true });
  if (python) {
    writeFileSync(join(home, "runtime", "service.json"), JSON.stringify({ port: 1, token: "t", python }));
  }
  if (marker) writeFileSync(join(home, "runtime", "service.json"), JSON.stringify({ port: 2, token: "u" }));
  return home;
}

function makeCtx() {
  const commands = [];
  const registered = [];
  const ctx = {
    commands: { register: (command) => commands.push(command) },
    inject: (deps, callback) => {
      assert.deepEqual(deps, ["mcpManager"]);
      callback({ mcpManager: { register: (name, entry) => registered.push({ name, entry }) } });
    },
  };
  return { ctx, commands, registered };
}

test("resolveHome ignores candidates that are not an ASRStudio checkout", () => {
  assert.equal(resolveHome({ projectRoot: join(BASE, "nope") }), "");
});

test("resolveHome prefers the row config over the environment", () => {
  const configured = checkout();
  const other = checkout();
  const previous = process.env.ASRSTUDIO_HOME;
  process.env.ASRSTUDIO_HOME = other;
  try {
    assert.equal(resolveHome({ projectRoot: configured }), configured);
  } finally {
    if (previous === undefined) delete process.env.ASRSTUDIO_HOME;
    else process.env.ASRSTUDIO_HOME = previous;
  }
});

test("resolvePython prefers explicit config, then the recorded interpreter", () => {
  const home = checkout({ python: join(BASE, "recorded", "python.exe") });
  assert.equal(resolvePython({ python: "/opt/py" }, home), "/opt/py");
  // The recorded path does not exist here, so the resolver falls through to
  // "python" rather than returning a path that cannot be executed.
  assert.equal(resolvePython({}, home), "python");
});

test("apply registers the MCP server with the resolved checkout", () => {
  const home = checkout();
  const { ctx, commands, registered } = makeCtx();
  apply(ctx, { projectRoot: home });

  assert.equal(commands.length, 1);
  assert.equal(commands[0].name, "asr");

  assert.equal(registered.length, 1);
  const { name, entry } = registered[0];
  assert.equal(name, "asrstudio");
  assert.equal(entry.transport, "stdio");
  assert.deepEqual(entry.args, ["-m", "sensevoice_batch.mcp_stdio"]);
  assert.equal(entry.cwd, home);
  assert.equal(entry.env.ASRSTUDIO_HOME, home);
  assert.ok(entry.startupTimeoutMs >= 45000);
  assert.ok(entry.toolCallTimeoutMs >= 120000);
});

test("apply skips registration when the checkout cannot be found", () => {
  const { ctx, commands, registered } = makeCtx();
  apply(ctx, { projectRoot: join(BASE, "does-not-exist") });
  assert.equal(commands.length, 1);
  assert.equal(registered.length, 0);
});

test("apply tolerates a null row config", () => {
  const { ctx, commands, registered } = makeCtx();
  apply(ctx, null);
  assert.equal(commands.length, 1);
  assert.equal(registered.length, 0);
});

test("/asr explains how to make the checkout discoverable", async () => {
  const { ctx, commands } = makeCtx();
  apply(ctx, { projectRoot: join(BASE, "does-not-exist") });
  const result = await commands[0].handler({ rawInput: "" });
  assert.equal(result.kind, "error");
  assert.match(result.text, /ASRStudio checkout not found/);
});