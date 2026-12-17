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
import { existsSync, readFileSync } from "node:fs";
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

export function apply(ctx, config = {}) {
  const locate = () => {
    const home = resolveHome(config);
    return { home, python: resolvePython(config, home) };
  };

  ctx.commands.register({
    name: "asr",
    description: "ASRStudio: model status and MCP cloud exposure.",
    input: { hint: "status | cloud on | cloud off" },
    async handler({ rawInput }) {
      const { home, python } = locate();
      const info = serviceInfo(home);
      if (!info) {
        return {
          kind: "error",
          text:
            (home
              ? `ASRStudio service is not running in ${home}.`
              : "ASRStudio checkout not found: set ASRSTUDIO_HOME, or start the service once so %USERPROFILE%\\.asrstudio\\home is written.") +
            " Start it with scripts\\run_gui.ps1, then load models in the GUI.",
        };
      }
      const argument = String(rawInput || "").trim().toLowerCase();
      try {
        if (argument === "" || argument === "status") {
          const state = await call(info, "GET", "/api/models");
          return { kind: "success", text: `${locationLine(home, python)}\n${formatStatus(state)}` };
        }
        const match = argument.match(/^cloud\s+(on|off)$/);
        if (match) {
          const enabled = match[1] === "on";
          const state = await call(info, "POST", "/api/mcp/cloud", { enabled });
          return {
            kind: "success",
            text:
              `MCP cloud ${enabled ? "enabled" : "disabled"}\n` +
              `${locationLine(home, python)}\n` +
              formatStatus(state),
          };
        }
        return {
          kind: "error",
          text: "usage: /asr [status | cloud on | cloud off]",
        };
      } catch (error) {
        return { kind: "error", text: String(error && error.message ? error.message : error) };
      }
    },
  });

  // Optional: profiles without the MCP manager keep the command and stay quiet.
  ctx.inject(["mcpManager"], (scope) => {
    const { home, python } = locate();
    if (!home) return;
    scope.mcpManager.register(SERVER_NAME, {
      transport: "stdio",
      command: python,
      args: MCP_ARGS,
      cwd: home,
      env: {
        PYTHONUTF8: "1",
        PYTHONIOENCODING: "utf-8",
        ASRSTUDIO_HOME: home,
      },
      startupTimeoutMs: STARTUP_TIMEOUT_MS,
      toolCallTimeoutMs: TOOL_TIMEOUT_MS,
    });
  });
}