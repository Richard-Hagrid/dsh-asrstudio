// DSH plugin for ASRStudio: a human-only /asr command plus the stdio MCP server.
//
// The package carries no absolute paths. The ASRStudio checkout is located at
// runtime, in this order:
//
//   1. the row's `projectRoot` config (cordis.patch.yml of the profile),
//   2. the ASRSTUDIO_HOME environment variable,
//   3. %USERPROFILE%\.asrstudio\home, written by a running ASRStudio service.
//
// The MCP process is still `python -m sensevoice_batch.mcp_stdio` from that
// checkout: this plugin translates no protocol itself, loads no model and never
// starts the service. It registers the server with @deepseek-ai/dsh-mcp-manager,
// which owns reconnects and the connection status shown in DSH.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const name = "dsh-asrstudio";
export const inject = ["commands"];

/** serverName DSH uses for the tools: `mcp__asrstudio__<tool>`. */
const SERVER_NAME = "asrstudio";
/** Marker a running service writes; see `service/runtime.py:write_home_file`. */
const HOME_MARKER = join(homedir(), ".asrstudio", "home");
const MCP_ARGS = ["-m", "sensevoice_batch.mcp_stdio"];
/** A cold model start is 21–27 s, and the MCP poller reports within 2 s. */
const STARTUP_TIMEOUT_MS = 45000;
const TOOL_TIMEOUT_MS = 120000;

function readText(path) {
  try {
    return String(readFileSync(path, "utf8")).trim();
  } catch {
    return "";
  }
}

function readJson(path) {
  try {
    const data = JSON.parse(readFileSync(path, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

/**
 * The ASRStudio checkout, or "" when it cannot be located.
 * @param {{ projectRoot?: string }} config the plugin row's config.
 */
export function resolveHome(config = {}) {
  const candidates = [config?.projectRoot, process.env.ASRSTUDIO_HOME, readText(HOME_MARKER)];
  for (const value of candidates) {
    const home = typeof value === "string" ? value.trim() : "";
    if (home && existsSync(join(home, "src", "sensevoice_batch"))) return home;
  }
  return "";
}

/**
 * An interpreter that can import `sensevoice_batch`; "python" when nothing
 * better is known, so a broken setup still shows a connection error in DSH
 * instead of registering nothing at all.
 * @param {{ python?: string }} config the plugin row's config.
 * @param {string} home the resolved checkout.
 */
export function resolvePython(config = {}, home = "") {
  for (const value of [config?.python, process.env.ASRSTUDIO_PYTHON]) {
    const python = typeof value === "string" ? value.trim() : "";
    if (python) return python;
  }
  const recorded = home ? readJson(join(home, "runtime", "service.json")) : null;
  const candidates = [recorded && typeof recorded.python === "string" ? recorded.python : ""];
  if (home) {
    candidates.push(
      join(home, ".venv", "Scripts", "python.exe"),
      join(home, ".venv", "bin", "python"),
    );
  }
  for (const candidate of candidates) {
    if (!candidate) continue;
    // pythonw.exe has no console; the child only needs stdio, but its console
    // twin keeps tracebacks visible in the MCP log.
    const consolePython = candidate.replace(/pythonw(\.exe)?$/i, (_, ext) => `python${ext || ""}`);
    if (existsSync(consolePython)) return consolePython;
    if (existsSync(candidate)) return candidate;
  }
  return "python";
}

function serviceInfo(home) {
  const info = home ? readJson(join(home, "runtime", "service.json")) : null;
  if (!info || !info.port || !info.token) return null;
  return info;
}

async function call(info, method, path, body) {
  const response = await fetch(`http://127.0.0.1:${info.port}${path}`, {
    method,
    headers: {
      "X-SenseVoice-Token": String(info.token),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : {};
}

function formatStatus(state) {
  const lines = ["ASRStudio service: running"];
  const models = state.models || [];
  if (!models.length) {
    lines.push("models: none (load them in the ASRStudio GUI)");
  } else {
    lines.push("models:");
    for (const model of models) {
      const detail =
        model.state === "loaded"
          ? `loaded (load ${Number(model.load_s || 0).toFixed(1)}s, warmup ${Number(
              model.warmup_s || 0,
            ).toFixed(1)}s)`
          : model.state === "error"
            ? `error: ${model.error || "unknown"}`
            : model.state;
      lines.push(`- ${model.name}: ${detail}`);
    }
  }
  const cloud = state.cloud || {};
  lines.push(
    `mcp cloud: ${cloud.enabled_for_mcp ? "enabled" : "disabled"} ` +
      `(${cloud.key_configured ? "key configured" : "no key"})`,
  );
  const ready = state.ready_backends || [];
  lines.push(
    `mcp tools: ${ready.length ? ready.join(", ") : "hidden until a model is loaded"}`,
  );
  return lines.join("\n");
}

function locationLine(home, python) {
  return `checkout: ${home || "not found"} | python: ${python}`;
}

/**
 * Where the plugin records its own state so a human — or an agent driving the
 * same session — can read what it resolved without typing a command.
 * The checkout copy is preferred; the temp copy covers "no checkout" runs.
 */
function statePaths(home) {
  const paths = [];
  if (home) paths.push(join(home, "runtime", "dsh-plugin-state.json"));
  const temp = (process.env.TEMP || process.env.TMP || "").trim();
  if (temp) paths.push(join(temp, "dsh-asrstudio-state.json"));
  return paths;
}

function writeStateFile(home, payload) {
  const text = JSON.stringify(payload, null, 2);
  for (const path of statePaths(home)) {
    try {
      writeFileSync(path, text, "utf8");
      return path;
    } catch {
      /* try the next candidate */
    }
  }
  return "";
}

export function apply(ctx, config = {}) {
  const row = config && typeof config === "object" ? config : {};
  const state = { manager: null, withdraw: null, timer: null, failed: false, error: "" };

  const locate = () => {
    const home = resolveHome(row);
    return { home, python: resolvePython(row, home) };
  };

  const stopPolling = () => {
    if (state.timer) {
      clearInterval(state.timer);
      state.timer = null;
    }
  };

  const positive = (value, fallback) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : fallback;
  };

  // Registering is idempotent and may happen late: DSH often starts before the
  // service has ever run, and the checkout marker appears only once it has.
  const register = () => {
    if (state.withdraw || state.failed || !state.manager) return false;
    const { home, python } = locate();
    if (!home) return false;
    try {
      state.withdraw = state.manager.register(SERVER_NAME, {
        transport: "stdio",
        command: python,
        args: MCP_ARGS,
        cwd: home,
        env: {
          PYTHONUTF8: "1",
          PYTHONIOENCODING: "utf-8",
          ASRSTUDIO_HOME: home,
          // Diagnostic pass-through: the bisection switch must reach the child.
          ...(process.env.SENSEVOICE_MCP_ALWAYS_TOOLS
            ? { SENSEVOICE_MCP_ALWAYS_TOOLS: process.env.SENSEVOICE_MCP_ALWAYS_TOOLS }
            : {}),
        },
        startupTimeoutMs: STARTUP_TIMEOUT_MS,
        toolCallTimeoutMs: TOOL_TIMEOUT_MS,
      });
      state.error = "";
    } catch (error) {
      state.failed = true; // a taken name or an invalid entry will not heal by retrying
      state.error = String(error && error.message ? error.message : error);
    }
    stopPolling();
    record();
    return Boolean(state.withdraw);
  };

  // Everything bisection needs to know, in one object: what was checked, what
  // was resolved, whether registration happened, and the manager's own view.
  const describe = () => {
    const { home, python } = locate();
    const markers = [HOME_MARKER].map((path) => ({
      path,
      exists: existsSync(path),
      content: readText(path),
    }));
    let servers = [];
    try {
      servers = state.manager
        ? state.manager.list().filter((server) => server.name === SERVER_NAME)
        : [];
    } catch (error) {
      servers = [{ error: String(error && error.message ? error.message : error) }];
    }
    return {
      time: new Date().toISOString(),
      process: { pid: process.pid, execPath: process.execPath },
      checkout: home,
      python,
      markers,
      env: {
        ASRSTUDIO_HOME: process.env.ASRSTUDIO_HOME || "",
        ASRSTUDIO_PYTHON: process.env.ASRSTUDIO_PYTHON || "",
        SENSEVOICE_MCP_ALWAYS_TOOLS: process.env.SENSEVOICE_MCP_ALWAYS_TOOLS || "",
      },
      manager: {
        present: Boolean(state.manager),
        registered: Boolean(state.withdraw),
        failed: state.failed,
        error: state.error,
      },
      servers,
    };
  };

  const record = () => {
    const snapshot = describe();
    const path = writeStateFile(snapshot.checkout, snapshot);
    return path;
  };

  // Only the startup race needs waiting: DSH may boot seconds before the
  // service writes its marker. Waiting is bounded so the plugin never holds a
  // timer for the whole Host life; later arrivals use the triggers below.
  const armBoundedPoll = () => {
    if (state.timer || state.withdraw || state.failed) return;
    const interval = positive(row.pollMs, 5000);
    const windowMs = positive(row.pollWindowMs, 60000);
    const startedAt = Date.now();
    state.timer = setInterval(() => {
      if (register()) return;
      if (Date.now() - startedAt >= windowMs) stopPolling();
    }, interval);
    state.timer.unref?.(); // never keep the Host alive just to look for the checkout
  };

  ctx.commands.register({
    name: "asr",
    description: "ASRStudio: model status and MCP cloud exposure.",
    input: { hint: "status | debug | cloud on | cloud off" },
    async handler({ rawInput }) {
      register(); // "/asr" is the obvious first move when the tools are missing
      const { home, python } = locate();
      const argument = String(rawInput || "").trim().toLowerCase();

      // Bisection aid: the same facts the human sees, as JSON on disk too, so
      // an agent in this session can read them without a human typing.
      if (argument === "debug") {
        const snapshot = describe();
        const path = writeStateFile(snapshot.checkout, snapshot);
        return {
          kind: "success",
          text: `${JSON.stringify(snapshot, null, 2)}\n\nstate file: ${path || "(none writable)"}`,
        };
      }

      const info = serviceInfo(home);
      if (!info) {
        record();
        return {
          kind: "error",
          text:
            (home
              ? `ASRStudio service is not running in ${home}.`
              : "ASRStudio checkout not found: set ASRSTUDIO_HOME, or start the service once so %USERPROFILE%\\.asrstudio\\home is written.") +
            " Start it with scripts\\run_gui.ps1, then load models in the GUI. (/asr debug shows what was checked.)",
        };
      }
      try {
        if (argument === "" || argument === "status") {
          const payload = await call(info, "GET", "/api/models");
          return { kind: "success", text: `${locationLine(home, python)}\n${formatStatus(payload)}` };
        }
        const match = argument.match(/^cloud\s+(on|off)$/);
        if (match) {
          const enabled = match[1] === "on";
          const payload = await call(info, "POST", "/api/mcp/cloud", { enabled });
          return {
            kind: "success",
            text:
              `MCP cloud ${enabled ? "enabled" : "disabled"}\n` +
              `${locationLine(home, python)}\n` +
              formatStatus(payload),
          };
        }
        return {
          kind: "error",
          text: "usage: /asr [status | debug | cloud on | cloud off]",
        };
      } catch (error) {
        return { kind: "error", text: String(error && error.message ? error.message : error) };
      }
    },
  });

  // Optional: profiles without the MCP manager keep the command and stay quiet.
  ctx.inject(["mcpManager"], (scope) => {
    state.manager = scope.mcpManager;
    if (!register()) armBoundedPoll();
    scope.on("dispose", () => {
      stopPolling();
      state.manager = null;
      state.withdraw = null; // a re-provided manager must be able to register again
    });
  });

  // Triggers that need no timer: a new session is when the tools are wanted,
  // and a profile reload is when a moved checkout usually lands.
  if (typeof ctx.on === "function") {
    ctx.on("session/created", () => register());
    ctx.on("app-boot/config-reload", () => register());
  }

  // Leave a first snapshot even if nothing ever runs the command.
  record();
}