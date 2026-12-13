#!/usr/bin/env node
"use strict";
// spor-hook — host-agnostic hook entry point (dec-cc-portable-core-
// adapters). Node port of the bash dispatcher: same I/O contract
// (Claude-shaped JSON on stdin, {hookSpecificOutput: {hookEventName,
// additionalContext}} on stdout), same host normalizations (cursor/copilot
// payload mapping, tool_input.path -> file_path fold), same debounce spool
// for turn-scoped hosts — but the engines run in-process and the watcher is
// a detached Node child, so the whole path needs no bash, jq, curl, or
// setsid and runs natively on Windows, macOS, and Linux.
//
// Usage (from a host's hooks config; see adapters/):
//   spor-hook session-start  [--host claude-code|codex|gemini|cursor|copilot|opencode]
//   spor-hook prompt-context [--host ...]
//   spor-hook pre-tool       [--host ...]
//   spor-hook post-tool      [--host ...]
//   spor-hook distill        [--host ...] [--debounce SECONDS]
//   spor-hook agents-md      [--cwd DIR]    # AGENTS.md floor; no stdin
//   spor-hook doctor         [--cwd DIR]    # client health report; no stdin
//
// Fail-open contract (dec-cc-fail-open-hooks): any failure exits 0 with no
// output — a Spor problem never costs the user their session.

const fs = require("fs");
const path = require("path");
const u = require(path.join(__dirname, "..", "scripts", "engines", "util"));

const ENGINES = {
  "session-start": () => require("../scripts/engines/session-start").sessionStart,
  "prompt-context": () => require("../scripts/engines/prompt-context").promptContext,
  "pre-tool": () => require("../scripts/engines/pre-tool").preTool,
  "post-tool": () => require("../scripts/engines/post-tool").postTool,
  distill: () => require("../scripts/engines/distill").distill,
};

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (c) => (data += c));
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(""));
  });
}

// Payload normalization. The fields the engines consume (cwd, session_id,
// prompt, tool_name, tool_input, transcript_path) are identical across
// claude-code / codex / gemini; cursor and copilot rename them and are
// mapped onto the canonical shape here.
function normalize(payload, host) {
  if (host === "cursor") {
    // conversation_id is the stable per-session key; afterFileEdit carries a
    // bare file_path, synthesized into a tool_input for the journal engine.
    payload.cwd = payload.cwd ?? payload.workspace_roots?.[0] ?? null;
    payload.session_id = payload.conversation_id ?? payload.session_id ?? null;
    if (payload.hook_event_name === "afterFileEdit" && payload.file_path != null) {
      payload.tool_name = payload.tool_name ?? "edit";
      payload.tool_input = { file_path: payload.file_path };
    }
  } else if (host === "copilot") {
    payload.session_id = payload.session_id ?? payload.sessionId ?? null;
    payload.tool_name = payload.tool_name ?? payload.toolName ?? null;
    payload.tool_input = payload.tool_input ?? payload.toolArgs ?? null;
    payload.transcript_path = payload.transcript_path ?? payload.transcriptPath ?? null;
  }
  // Some hosts' file tools carry the path as tool_input.path (Codex
  // apply_patch, Copilot toolArgs); fold it into the canonical file_path.
  if (
    payload.tool_input &&
    typeof payload.tool_input === "object" &&
    !Array.isArray(payload.tool_input) &&
    payload.tool_input.file_path == null &&
    payload.tool_input.path != null
  ) {
    payload.tool_input.file_path = payload.tool_input.path;
  }
  return payload;
}

// True (after journaling a warning to remote.log) when the cascade REFUSED to
// resolve a tenant — see Config.tenantError(). Every hook then no-ops.
function tenantRefused(cfg) {
  const te = cfg.tenantError();
  if (!te) return false;
  try {
    // Throttled to one line an hour PER refusal (kind/org/origin/server): a
    // refused repo refuses EVERY hook call (each tool call fires post-tool),
    // and one line says it all — but one stamp per home would let a second,
    // different refusal hide behind the first.
    const journal = path.join(u.graphHome(), "journal");
    u.ensureDir(journal);
    const key = require("crypto")
      .createHash("sha256")
      .update([te.kind, te.org, te.origin, te.server].map((x) => String(x ?? "")).join("\n"))
      .digest("hex")
      .slice(0, 12);
    const stamp = path.join(journal, `tenant-refused-${key}.stamp`);
    let last = 0;
    try {
      last = fs.statSync(stamp).mtimeMs;
    } catch {
      /* first refusal */
    }
    if (Date.now() - last < 3600000) return true;
    fs.writeFileSync(stamp, "");
    const log = u.makeLogger(path.join(journal, "remote.log"), "config: ");
    if (te.kind === "server-mismatch") log(`${require("../lib/config.js").describeTenantRefusal(te)} — hook skipped; run 'spor auth login' for that server or override it`);
    else if (te.kind === "agent-org" || te.kind === "agent-no-token") log(`${require("../lib/config.js").describeTenantRefusal(te)} — hook skipped; an agent run never selects the person's stored credential`);
    else log(`org '${te.org}' (from ${te.origin}) has no stored credential — hook skipped; run 'spor auth login --org ${te.org}' or fix the selector`);
  } catch {
    /* logging must never break fail-open */
  }
  return true;
}

async function main() {
  const argv = process.argv.slice(2);
  const event = argv.shift() ?? "";
  let host = "claude-code";
  let debounce = 0;
  const args = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--host") {
      host = argv[++i] ?? "claude-code";
    } else if (argv[i] === "--debounce") {
      debounce = Number(argv[++i] ?? 0) || 0;
    } else {
      args.push(argv[i]);
    }
  }

  if (event === "agents-md") {
    const { agentsMd } = require("../scripts/engines/agents-md");
    // Wired as a host's session-start hook the payload arrives on stdin;
    // standalone runs (TTY) take --cwd or $PWD without waiting on stdin.
    let payload = null;
    if (!process.stdin.isTTY && !args.includes("--cwd")) {
      const raw = await readStdin();
      if (raw) {
        try {
          payload = JSON.parse(raw);
        } catch {}
      }
    }
    // Active config (dec-spor-client-config-cascade): a per-repo `enabled:false`
    // / `mode:off` makes the plugin a no-op in unrelated side projects.
    let amdCwd = process.cwd();
    const ci = args.indexOf("--cwd");
    if (ci >= 0 && args[ci + 1]) amdCwd = args[ci + 1];
    else if (payload && payload.cwd) amdCwd = payload.cwd;
    const amdCfg = u.useConfig({ cwd: amdCwd });
    if (!amdCfg.enabled() || tenantRefused(amdCfg)) return;
    await agentsMd(payload, args);
    return;
  }

  // `spor-hook doctor` (task-cc-client-hook-operability-diagnostics piece 3):
  // an operator-run diagnostic, not a host hook — it takes no stdin and prints a
  // human-readable health report. It runs even when the plugin is disabled for
  // the repo (a disabled plugin is exactly what you'd want doctor to tell you).
  // Write the report with fs.writeSync(1) so the full body flushes before the
  // crash handler's process.exit(0) can truncate a piped stdout.
  if (event === "doctor") {
    const { doctor } = require("../scripts/engines/doctor");
    let dCwd = process.cwd();
    const ci = args.indexOf("--cwd");
    if (ci >= 0 && args[ci + 1]) dCwd = args[ci + 1];
    u.useConfig({ cwd: dCwd });
    const report = await doctor();
    fs.writeSync(1, report);
    return;
  }

  if (!(event in ENGINES)) {
    process.stderr.write(`spor-hook: unknown event '${event}'\n`);
    return;
  }

  const raw = await readStdin();
  if (!raw) return;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return;
  }
  if (!payload || typeof payload !== "object") return;
  payload = normalize(payload, host);

  // Active config (dec-spor-client-config-cascade), anchored at the session
  // cwd so the nearest-ancestor .spor.json is in scope. A per-repo
  // `enabled:false` / `mode:off` makes every hook a no-op (exit 0, no output)
  // so an unrelated side project doesn't pollute the shared graph neighborhood;
  // default-enabled, so a repo without config is byte-identical to before.
  // These overrides live only in this hook process and its debounce watcher.
  // Live replaces both paid capture paths, while lease and journal work continues.
  const live = host === "codex" && process.env.SPOR_LIVE === "1" &&
    process.features.typescript && !u.isSystemSession() && payload.session_id;
  if (live) {
    process.env.SPOR_DISTILL = "0";
    process.env.SPOR_NUDGE = "0";
  }
  const cfg = u.useConfig({ cwd: payload.cwd || process.cwd(), host });
  if (cfg.warnings.length) {
    try {
      const log = u.makeLogger(path.join(u.graphHome(), "journal", "remote.log"), "config: ");
      for (const w of cfg.warnings) log(w);
    } catch {
      /* logging must never break fail-open */
    }
  }
  if (!cfg.enabled()) {
    // A repo disabled purely by the opt-in DEFAULT that this machine has prior
    // Spor history for gets a one-time discovery hint instead of silence
    // (issue-spor-opt-in-silent-disable-no-indication) — session-start only,
    // evidence-gated, once per repo; see scripts/engines/enable-hint.js.
    if (event === "session-start") {
      const { enableHint } = require("../scripts/engines/enable-hint");
      const hint = enableHint(payload);
      if (hint) emit(hint, payload, host);
    }
    return;
  }

  // A bound org this box holds no credential for (SPOR_ORG, a repo `.spor`
  // org: marker) is a REFUSAL, not a hint (issue-spor-ambient-org-selector-
  // silent-fallback): inject nothing and write nothing to EITHER graph — the
  // null tenant would otherwise resolve LOCAL mode and quietly distill into the
  // personal graph home. Journaled, since a hook can only fail silently.
  if (tenantRefused(cfg)) return;

  let pointers;
  if (live) {
    try {
      pointers = require("../adapters/codex/live/store").hook(cfg, event, payload);
    } catch { /* Live is optional. Preserve normal hook behavior on failure. */ }
  }

  // Debounced distill: spool the payload and hand off to a per-session
  // watcher (one at a time — the lock holds the watcher's pid; stale locks
  // from a dead watcher are reclaimed). The watcher fires after quiesce.
  if (event === "distill" && debounce > 0) {
    const graph = u.graphHome();
    const session = payload.session_id ?? "unknown";
    const pend = path.join(graph, "journal", "pending-distill");
    if (!u.ensureDir(pend)) return;
    const pendingFile = path.join(pend, `${session}.json`);
    // Mark the spooled payload as a debounce-approximated firing (turn-scoped
    // quiescence on Codex/Copilot/OpenCode, not a genuine host session-end
    // signal — a mid-session pause can trip it just as easily as a real
    // goodbye) so the SessionEnd lease branch skips it
    // (task-cc-client-sessionend-reserve-hook): reserving/releasing a still-
    // live claim on a false positive would silently strand active work.
    payload.spor_debounced = true;
    try {
      u.writeSpoolFile(pendingFile, JSON.stringify(payload));
    } catch {
      return;
    }
    const lock = path.join(pend, `${session}.lock`);
    try {
      const pid = Number(fs.readFileSync(path.join(lock, "pid"), "utf8"));
      try {
        process.kill(pid, 0);
      } catch {
        fs.rmSync(lock, { recursive: true, force: true }); // stale lock
      }
    } catch {}
    try {
      fs.mkdirSync(lock);
    } catch {
      return; // a live watcher holds the lock
    }
    u.spawnDetached([
      path.join(__dirname, "..", "scripts", "engines", "debounce-watcher.js"),
      pendingFile,
      lock,
      String(debounce),
    ]);
    return;
  }

  const engine = ENGINES[event]();
  let out = await engine(payload);
  if (pointers) {
    out ??= {};
    out.hookSpecificOutput ??= {};
    const output = out.hookSpecificOutput;
    output.additionalContext = [output.additionalContext, pointers].filter(Boolean).join("\n");
  }
  if (!out) return;
  emit(out, payload, host);
}

// Write an engine's output envelope to stdout in the host's dialect.
function emit(out, payload, host) {
  // Cursor speaks a flat snake_case output: {additional_context} only.
  // (jq -c framing: compact JSON with a trailing newline.)
  if (host === "cursor") {
    const ctx = out.hookSpecificOutput?.additionalContext;
    if (ctx !== undefined) process.stdout.write(JSON.stringify({ additional_context: ctx }) + "\n");
    return;
  }

  // Envelope: echo the host's own event name back into hookEventName. Every
  // current host sends hook_event_name; the bash dispatcher compacted the
  // envelope through jq -c on this path, and that compact-plus-newline form
  // is the wire contract this port preserves.
  const ev = payload.hook_event_name;
  if (ev && out.hookSpecificOutput) out.hookSpecificOutput.hookEventName = ev;
  process.stdout.write(JSON.stringify(out) + "\n");
}

// Degradation telemetry (issue-cc-fail-open-degradation-telemetry-gap,
// task-cc-client-hook-operability-diagnostics piece 1): the fail-open contract
// (dec-cc-fail-open-hooks) says a crashing engine and a quiet success look
// identical from the outside — a symptom-free hook is also what a black hole
// looks like. Before honoring that contract (exit 0, no output), append ONE
// best-effort line to journal/remote.log so an operator can tell a crash apart
// from healthy silence after the fact. Wrapped so a logging failure can never
// itself break the exit-0 guarantee.
function logCrash(err) {
  try {
    const event = process.argv[2] || "?";
    const graph = u.graphHome();
    u.ensureDir(path.join(graph, "journal"));
    const log = u.makeLogger(path.join(graph, "journal", "remote.log"), `dispatcher ${event}: `);
    const msg = (err && (err.stack || err.message)) || String(err);
    log(`crashed (fail-open, exit 0): ${String(msg).split("\n")[0]}`);
  } catch {
    /* logging must never break fail-open */
  }
}

// Run only when invoked as the entry point; `require()` (the crash-handler
// test) just gets logCrash without spawning the dispatcher.
if (require.main === module) {
  main()
    .catch((err) => logCrash(err))
    .finally(() => {
      process.exitCode = 0;
    });
}

module.exports = { logCrash, main };
