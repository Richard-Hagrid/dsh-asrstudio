// Runtime tests for the plugin's path resolution and MCP registration.
//
// They run without DSH: `ctx` is a two-method mock, and the checkout is a
// throwaway directory shaped like an ASRStudio install.
//
//   node --test test/
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { apply, resolveHome, resolvePython } from "../index.js";

const BASE = process.env.ASRSTUDIO_TEST_DIR || process.cwd();

// Keep every lookup inside the sandbox: a real service marker, a real DSH temp
// directory, or a real %LOCALAPPDATA% would otherwise decide the assertions.
process.env.USERPROFILE = mkdtempSync(join(BASE, "home-"));
process.env.LOCALAPPDATA = mkdtempSync(join(BASE, "localappdata-"));
process.env.TEMP = mkdtempSync(join(BASE, "temp-"));
process.env.TMP = process.env.TEMP;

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
  const disposers = [];
  const hostHandlers = new Map();
  const ctx = {
    commands: { register: (command) => commands.push(command) },
    inject: (deps, callback) => {
      assert.deepEqual(deps, ["mcpManager"]);
      callback({
        mcpManager: {
          register: (name, entry) => registered.push({ name, entry }),
          list: () => [],
        },
        on: (event, handler) => {
          assert.equal(event, "dispose");
          disposers.push(handler);
        },
      });
    },
    on: (event, handler) => {
      if (!hostHandlers.has(event)) hostHandlers.set(event, []);
      hostHandlers.get(event).push(handler);
    },
  };
  const emit = (event) => {
    for (const handler of hostHandlers.get(event) || []) handler();
  };
  return { ctx, commands, registered, disposers, emit, hostHandlers };
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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

test("a checkout that appears after load is registered by the poll", async () => {
  // DSH starts before the service has ever run; the marker lands later.
  const previous = process.env.ASRSTUDIO_HOME;
  delete process.env.ASRSTUDIO_HOME;
  const { ctx, registered } = makeCtx();
  apply(ctx, { projectRoot: join(BASE, "does-not-exist"), pollMs: 20 });
  assert.equal(registered.length, 0);

  const home = checkout();
  process.env.ASRSTUDIO_HOME = home;
  try {
    await new Promise((resolve) => setTimeout(resolve, 120));
    assert.equal(registered.length, 1);
    assert.equal(registered[0].entry.cwd, home);
  } finally {
    if (previous === undefined) delete process.env.ASRSTUDIO_HOME;
    else process.env.ASRSTUDIO_HOME = previous;
  }
});

test("/asr registers the server once the checkout is known", async () => {
  const home = checkout();
  const { ctx, commands, registered } = makeCtx();
  apply(ctx, { projectRoot: join(BASE, "does-not-exist") });
  assert.equal(registered.length, 0);

  // The command re-resolves on every call, so a moved marker heals it.
  const previous = process.env.ASRSTUDIO_HOME;
  process.env.ASRSTUDIO_HOME = home;
  try {
    const result = await commands[0].handler({ rawInput: "" });
    assert.equal(result.kind, "error"); // no service in this checkout
    assert.equal(registered.length, 1);
    assert.equal(registered[0].entry.env.ASRSTUDIO_HOME, home);
  } finally {
    if (previous === undefined) delete process.env.ASRSTUDIO_HOME;
    else process.env.ASRSTUDIO_HOME = previous;
  }
});

test("the startup poll stops after its window", async () => {
  const previous = process.env.ASRSTUDIO_HOME;
  delete process.env.ASRSTUDIO_HOME;
  const { ctx, registered } = makeCtx();
  apply(ctx, { projectRoot: join(BASE, "does-not-exist"), pollMs: 10, pollWindowMs: 30 });

  await delay(150); // the 30 ms window is long gone
  const home = checkout();
  process.env.ASRSTUDIO_HOME = home;
  try {
    await delay(80);
    assert.equal(registered.length, 0, "a bounded poll must not keep running");
  } finally {
    if (previous === undefined) delete process.env.ASRSTUDIO_HOME;
    else process.env.ASRSTUDIO_HOME = previous;
  }
});

test("a new session registers a checkout that appeared later", async () => {
  const previous = process.env.ASRSTUDIO_HOME;
  delete process.env.ASRSTUDIO_HOME;
  const { ctx, registered, emit, hostHandlers } = makeCtx();
  apply(ctx, { projectRoot: join(BASE, "does-not-exist"), pollWindowMs: 1 });
  assert.deepEqual([...hostHandlers.keys()].sort(), ["app-boot/config-reload", "session/created"]);
  assert.equal(registered.length, 0);

  const home = checkout();
  process.env.ASRSTUDIO_HOME = home;
  try {
    emit("session/created");
    assert.equal(registered.length, 1);
    assert.equal(registered[0].entry.cwd, home);
  } finally {
    if (previous === undefined) delete process.env.ASRSTUDIO_HOME;
    else process.env.ASRSTUDIO_HOME = previous;
  }
});

test("/asr debug reports what was checked and writes a state file", async () => {
  const home = checkout();
  const { ctx, commands } = makeCtx();
  apply(ctx, { projectRoot: home });
  const result = await commands[0].handler({ rawInput: "debug" });
  assert.equal(result.kind, "success");
  const snapshot = JSON.parse(result.text.split("\n\nstate file:")[0]);
  assert.equal(snapshot.checkout, home);
  assert.equal(snapshot.manager.present, true);
  assert.equal(snapshot.manager.registered, true);
  assert.ok(Array.isArray(snapshot.markers));
  assert.match(result.text, /state file: .*dsh-plugin-state\.json/);

  const stateFile = join(home, "runtime", "dsh-plugin-state.json");
  assert.equal(existsSync(stateFile), true);
  const written = JSON.parse(readFileSync(stateFile, "utf8"));
  assert.equal(written.checkout, home);
});