// kernel/gates.js — the FACTORY DEFINITION and its gate vocabulary
// (task-spor-work-gate-pipeline, derived-from dec-spor-software-factory-
// substrate).
//
// A factory definition is graph DATA: a `type: factory` node whose body carries
// a fenced JSON payload declaring an ORDERED list of gates, each one of three
// kinds — `command` (run a declared acceptance suite), `agent-review` (a
// profile-routed cross-model review whose structured verdict is applied in
// code), and `human` (a person approves, keyed on declared risk classes). The
// runner ENFORCES that list; nothing here is an instruction to an orchestrator
// agent, which is the correction the substrate decision exists to make.
//
// This file is the PURE half: parse a definition, resolve inline and referenced
// gates into one normalized list, match declared globs against a diff, and read
// a review's structured findings verdict. No I/O, no clock, no process — every
// side effect lives in shell/gate-runner.js, so the whole vocabulary is
// testable without a git checkout or a dispatch.
//
// Two shapes are supported and are deliberately INDISTINGUISHABLE downstream
// (an acceptance criterion): a gate may be written inline in the factory node,
// or referenced by id as a shareable `type: gate` node (`{"ref":
// "gate-security-review"}`) so an org can vet one gate and reuse it
// product-wide. `resolveGates()` folds both into the same normalized objects,
// and the runner has no "is this a reference?" branch.
//
// Zero deps; plain Node.
"use strict";

const crypto = require("crypto");
const { globToRegExp } = require("./coupling.js");
const { splitDocument } = require("./frontmatter.js");
// The one list of launch fields a graph write may never carry. It is the
// profile guard's (dec-spor-declarative-harness-machine-binds-execution) and
// the `implementation:` stage refuses on exactly it, so the two can only ever
// name the same set.
const { graphLaunchFields } = require("./satisfiability.js");

const GATE_KINDS = Object.freeze(["command", "agent-review", "human"]);

// The `integration:` block's vocabulary (dec-spor-factory-integration-step). It
// is deliberately NOT a fourth gate kind — the decision rejects that shape: a
// gate judges the branch, integration mutates the target ref, serializes
// globally, and cleans up, which is a STAGE, not a gate. So it parses beside
// the gate list, on the same factory payload, with its own vocabulary.
//
// `propose` (task-spor-integration-propose-mode) is for orgs whose policy
// forbids a worker pushing straight onto the target ref: the candidate suite
// still runs pre-PR so the PR is known-green, but landing means opening a PR
// from the gate-passed branch and PARKING the item — never mutating
// target_ref itself. See integration-runner.js's propose branch of
// runIntegrationStage and its checkProposal (the later "did it land" half).
const INTEGRATION_MODES = Object.freeze(["local", "push", "propose"]);
const INTEGRATION_STRATEGIES = Object.freeze(["merge", "squash", "rebase"]);

// The PIPELINE-state vocabulary a run record carries in `gate_state`
// (WORKERS.md §8). It lives here, in the pure gate module, because two layers
// that never require each other both have to agree on it: the run journal
// (shell/agent-dispatch-runner.js), which refuses to overwrite a settled
// verdict, and the worker loop (shell/work-loop.js), which decides from the
// same word whether a pipeline still owes a verdict and may be resumed. Two
// copies of this set drifting apart would either strand an orphan forever or
// let a refusal be overwritten by a later `passed`.
//
// SETTLED is the half that is FINAL for a given run: once a pipeline has said
// passed/failed/blocked about run R, nothing may say anything else about run R
// (a `--regate` after a person acts reopens it under a NEW lease and clears
// the field). Everything else a record can carry — nothing at all for a
// pipeline in flight (its lease and journals say so, WORKERS.md §10.8), a
// legacy `running`/`interrupted` from before the lease log — is a pipeline
// that started and never reported, which is exactly the state a later worker
// picks up. That half is deliberately NOT enumerated as its own set: the
// resumable test is "not settled", so an unrecognized value resumes rather
// than being silently treated as a verdict, which is the fail-closed direction.
//
// `Object.freeze` is not used here on purpose — it does not make a Set
// immutable (`add`/`delete` still work), so it would only advertise a
// guarantee this does not have.
// "parked" (task-spor-integration-propose-mode) joins the settled set: a
// `propose`-mode integration stage that opened a PR is DONE with this run —
// re-running it would open a duplicate PR — even though the item itself is
// not yet resolved. Whether the PR later lands is tracked separately (the
// blocker item's own status in the graph, checked by checkProposal), never by
// reopening this run's gate_state, which the settled-verdict guard in
// stampGateState would refuse anyway.
// "superseded" (issue-spor-work-adopts-orphaned-pipeline-of-hand-landed-run)
// is the fifth: a pipeline adopted after the fact found its item already
// resolved on the graph AND the run's head already contained in the trusted
// ref — landed by hand while no worker was watching. There is nothing left to
// judge (the trusted ref IS the tree) and re-offering the run would only make
// the next worker re-discover the same fact, so the pipeline settles without
// a gate fact, an escalation or a demotion.
// "scoped" (task-spor-factory-no-code-outcome-convention) is the sixth: the
// run declared a no-code outcome, the runner CHECKED it against the graph, and
// the check held — the item was rescoped or retired and there is no code to
// judge. Settled like a pass, and for the same reason: the gates have said
// everything they can about this run, and re-offering it would only make the
// next worker re-verify the same claim. It is deliberately NOT "passed" — no
// gate ran, nothing was reviewed, and the telemetry has to be able to tell the
// two apart (§10.11).
// "mismatch" (task-spor-integration-builds-candidate-from-pinned-commit) is the
// seventh, and the integration stage's own: the branch stopped carrying the
// pinned candidate its gates judged (FACTORY-IMPLEMENTATION-STAGE.md §4.2 M1).
// SETTLED because there is nothing a retry could change — the evidence, not the
// code, is what is wrong, so re-offering the run would re-refuse it on every
// pass — and deliberately not "failed": no gate failed, no fix cycle and no
// budget was spent, and the door back is a person or `spor work --regate`.
const SETTLED_GATE_STATES = new Set(["passed", "failed", "blocked", "parked", "superseded", "scoped", "mismatch"]);

// A terminal poll state can still need explicit re-judgement after repair.
// Live-worker and ownership checks remain the shell's responsibility.
function canRegateState(state) {
  return !["passed", "parked", "superseded", "scoped"].includes(state);
}

// A gate progress row that still OWES graph publication: a flake filing whose
// issue was not yet written, or occurrence evidence whose edges were not all
// paid. `complete !== true` on purpose — evidence journaled by a client that
// predates the flag is owed until something proves otherwise.
function owesGateEvidence(p) {
  return !!(p && (p.filingIntent || (p.evidence && p.evidence.complete !== true)));
}

// The attempt a `gate_progress.key` was written under (gate-runner's
// gateRunKey): `<run>#r<n>` is re-gate attempt n; a bare run id is the first
// judgement, whose ids read attempt 0 and 1 alike.
function progressKeyAttempt(key) {
  const m = /#r(\d+)$/.exec(String(key || ""));
  return m ? Number(m[1]) : 0;
}

// The obligations that SURVIVE an attempt rollover
// (task-spor-gate-regate-obligation-semantics). A re-gate opens a new attempt,
// and the progress stamp is keyed to its attempt so the new one starts with a
// fresh ledger, fresh rescue state and a fresh retry pool — but an unpaid
// occurrence is not attempt state, it is a debt to the graph, and dropping it
// with the rest left an issue no fact names (and, refused instead, left a
// settled refusal that could neither be re-gated nor resumed). So every owed
// row — of the prior attempt's gates, in every rescue pass, plus anything that
// attempt had itself carried and not yet paid — is lifted into `carried`,
// keyed `<prior key>|<row key>` and stamped with where it came from, so the
// new attempt's preflight replays it under its ORIGINAL attempt and pass (the
// same deterministic fact id, the same graph origin) before any new work. A
// paid row is left behind: its fact is the receipt. Pure; `progress` is the
// whole `gate_progress` stamp. Returns null when nothing is owed, so a
// rollover with no debt writes exactly what it wrote before.
function carriedGateObligations(progress) {
  if (!progress || typeof progress !== "object") return null;
  const out = {};
  for (const [k, p] of Object.entries(progress.carried || {})) if (owesGateEvidence(p)) out[k] = p;
  const attempt = progressKeyAttempt(progress.key);
  for (const [k, p] of Object.entries(progress.gates || {})) {
    if (!owesGateEvidence(p)) continue;
    const rescue = Number((/#x(\d+)$/.exec(k) || [])[1]) || 0;
    out[`${progress.key || ""}|${k}`] = { ...p, carried_from: { key: progress.key || null, row: k, attempt, rescue } };
  }
  return Object.keys(out).length ? out : null;
}

// Every owed row of a progress stamp as it would read to an attempt keyed
// `runKey`: its own rows and carried rows when the stamp IS that attempt's,
// else everything a rollover would carry. Each entry: {row, progress, carryKey,
// rescue, attempt} — `carryKey` null for the attempt's own rows.
function owedGateObligations(progress, runKey) {
  if (!progress || typeof progress !== "object") return [];
  const out = [];
  const carried = progress.key === runKey ? (progress.carried || {}) : (carriedGateObligations(progress) || {});
  if (progress.key === runKey) {
    for (const [k, p] of Object.entries(progress.gates || {})) {
      if (owesGateEvidence(p)) out.push({ row: k, progress: p, carryKey: null, rescue: Number((/#x(\d+)$/.exec(k) || [])[1]) || 0, attempt: null });
    }
  }
  for (const [k, p] of Object.entries(carried)) {
    if (!owesGateEvidence(p)) continue;
    const from = p.carried_from || {};
    out.push({ row: k, progress: p, carryKey: k, rescue: Number(from.rescue) || 0, attempt: Number(from.attempt) || 0 });
  }
  return out;
}


const GATE_DEFAULTS = Object.freeze({
  // A command gate's suite gets 15 minutes unless the definition says
  // otherwise — long enough for a real acceptance suite, short enough that a
  // hung one frees the worker's slot the same day.
  commandTimeoutMs: 900000,
  // How long the runner follows a review dispatch before calling the gate
  // unreviewed. A review is an ordinary dispatched run, so this is the same
  // order as the loop's own run watchdog, not a network timeout.
  reviewAwaitMs: 3600000,
  // How far ahead a reviewer outage's OWN stated reset ("try again at <date>")
  // may park the pipeline before the gate refuses instead
  // (task-spor-review-gate-quota-outage-reset-aware-pause-and-fallback-
  // reviewer). Two days covers a weekly-quota reset seen late in the window;
  // past it, a person is the better judge than a parked item.
  reviewerPauseMaxMs: 172800000,
  // How many no-verdict readings under the primary reviewer before a declared
  // `fallback_profile` is tried instead.
  fallbackAfter: 1,
  // The REVIEWER LADDER (`reviewer_retries`, dec-spor-review-gate-no-verdict-
  // is-an-outage-not-a-rejection): how long an agent-review gate that declares
  // it waits before each re-ask after a no-verdict reading — 5m, 15m, 45m.
  // Minutes, not seconds: a backend outage that clears does so on the order of
  // minutes, and a re-ask is a whole model dispatch, so a tight retry only
  // spends the ladder inside one bad minute. Its length is the most a gate may
  // declare.
  reviewerBackoffMs: Object.freeze([300000, 900000, 2700000]),
  // A human gate waits a day by default, polling every minute: an approval is
  // a person's working-hours act, and a worker that gave up in 30s would file
  // an approval item nobody could ever answer in time.
  approvalTimeoutMs: 86400000,
  approvalPollMs: 60000,
  // Fix cycles per gate. ZERO by default: re-dispatching an implementer at
  // work it already called done is a real cost, so a factory opts INTO it.
  cycles: 0,
  // Suite RERUNS per command gate (and per integration candidate suite)
  // before a failure counts. ZERO by default: a rerun hides a genuine
  // intermittent defect one more time, so a factory whose full suite is
  // known to flake under load opts INTO it (task-spor-factory-spor-flaky-
  // command-gate-needs-fix-cycle-or-rerun). A rerun is the SAME command on
  // the SAME tree — it costs a suite run, never a fix dispatch, and a pass
  // it produces is recorded WITH the first failure's evidence so the flake
  // stays visible in the gate telemetry instead of laundering into a clean
  // pass. Capped small: three reruns of a suite that keeps failing is a
  // defect, not a flake.
  reruns: 0,
  maxReruns: 3,
  // The OFF-DIFF isolation pass (task-spor-factory-flake-rescue-should-not-
  // burn-when-failure-is-off-diff): at most this many failing test files are
  // re-run on their own before a failure is charged. A suite where six files
  // failed at once is a breakage, not a load-sensitive flake, and running it
  // file-by-file would only be a slower way to say so.
  isolateMaxFiles: 5,
  trustedRef: "main",
  // The rescue lane (task-spor-factory-rescue-lane): ONE rescue attempt per
  // pipeline by default, followed for the same order of time as a review.
  rescueAttempts: 1,
  rescueAwaitMs: 3600000,
  // The implementation stage (FACTORY-IMPLEMENTATION-STAGE.md §2.1). ONE
  // implementation attempt: a blind re-run at the same item with the same
  // prompt is the least informative retry available. ONE infrastructure retry,
  // a minute apart: long enough to clear a transient auth/rate refusal, short
  // enough that a worker's slot is not parked on a guess.
  implementationAttempts: 1,
  implementationRetryAttempts: 1,
  implementationRetryBackoffMs: 60000,
  // The `ci` suite mode (dec-spor-command-gate-ci-mode): how often the runner
  // asks GitHub for the candidate's workflow run, and how long it waits for
  // that run to APPEAR after the push before calling CI unreachable. The
  // overall wait is the gate's own `timeout_ms`.
  ciPollMs: 30000,
  ciDiscoverMs: 300000,
});

// The branch namespace a `ci` suite pushes its candidate commit under
// (dec-spor-command-gate-ci-mode). The repo's CI workflow must trigger on a
// push to `spor/candidate/**`; the branch is deleted once the verdict is read.
const CI_BRANCH_PREFIX = "spor/candidate/";

// What a `ci` suite always treats as PROTECTED, on top of the factory's own
// declared paths: the CI definition that produces the verdict. A candidate that
// edited its own workflow would otherwise be judged by a workflow it wrote, so
// a change touching it fails closed exactly like one touching a declared test
// path, and the pushed candidate carries the trusted ref's copy of it.
const CI_PROTECTED_PATHS = Object.freeze([".github/**"]);

// A GitHub Actions run conclusion read as a gate verdict. Only `success` is a
// pass and only `failure`/`timed_out` are verdicts ON THE CHANGE (a suite that
// hangs on the runner is charged, as a local timeout is). Everything else —
// `cancelled`, `skipped`, `stale`, `neutral`, `action_required`,
// `startup_failure`, an unknown or empty word — says CI did not judge the
// change: an OUTAGE, never a rejection (dec-spor-command-gate-ci-mode).
function ciConclusionVerdict(conclusion) {
  const c = String(conclusion || "").trim().toLowerCase();
  if (c === "success") return "passed";
  if (c === "failure" || c === "timed_out") return "failed";
  return "outage";
}

// The candidate branch for one node and stage. The integration stage gets its
// own suffix: a git ref cannot be both `a` and `a/x`, and a gate's branch may
// still exist when the integration stage pushes.
function ciCandidateBranch(nodeId, stage = "gate") {
  const stem = String(nodeId || "item").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "") || "item";
  return `${CI_BRANCH_PREFIX}${stem}${stage === "integration" ? "-integration" : ""}`;
}

// The protected set a suite judges against: the factory's own, plus the CI
// definition when the suite runs on CI. `holder` is a parsed command gate or
// integration block.
function suiteProtectedPaths(holder, protectedPaths) {
  const base = arr(protectedPaths);
  if (!holder || !holder.ci) return base;
  return [...base, ...CI_PROTECTED_PATHS.filter((g) => !base.includes(g))];
}

// Parse a `ci:` block on a command gate or the integration block. Present
// means "run this suite on CI, not on this box". Keys:
//   workflow        the GitHub Actions workflow (file name or name) — required
//   remote          the git remote the candidate is pushed to (default origin)
//   repo            `owner/name` for gh, when the remote does not say it
//   poll_ms         how often the run is polled (default 30s, min 5s)
//   discover_ms     how long the run may take to appear (default 5min)
//   local_fallback  run the suite on this box when CI cannot be reached
//                   (default false: an unreachable CI fails closed)
function parseCi(raw, at) {
  const errors = [];
  if (!isPlainObject(raw)) return { ci: null, errors: [`${at}: must be a JSON object ({"workflow": "<file>"})`] };
  const known = new Set(["workflow", "remote", "repo", "poll_ms", "discover_ms", "local_fallback"]);
  for (const k of Object.keys(raw)) if (!known.has(k)) errors.push(`${at}: unknown key '${k}' (known: ${[...known].join(", ")})`);
  const workflow = typeof raw.workflow === "string" ? raw.workflow.trim() : "";
  if (!workflow) errors.push(`${at}: 'workflow' is required — the GitHub Actions workflow whose run is the verdict`);
  const remote = raw.remote == null ? "origin" : typeof raw.remote === "string" ? raw.remote.trim() : "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) errors.push(`${at}: remote '${raw.remote}' must be a git remote name`);
  const repo = raw.repo == null ? "" : typeof raw.repo === "string" ? raw.repo.trim() : null;
  if (repo === null || (repo && !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo))) errors.push(`${at}: repo '${raw.repo}' must be 'owner/name'`);
  if (raw.local_fallback !== undefined && typeof raw.local_fallback !== "boolean") errors.push(`${at}: local_fallback must be true or false`);
  const ci = {
    workflow,
    remote,
    ...(repo ? { repo } : {}),
    pollMs: countOr(raw.poll_ms, GATE_DEFAULTS.ciPollMs, { min: 5000 }),
    discoverMs: countOr(raw.discover_ms, GATE_DEFAULTS.ciDiscoverMs, { min: 10000 }),
    localFallback: raw.local_fallback === true,
  };
  return { ci: errors.length ? null : ci, errors };
}

// What a rescue agent may say went wrong (task-spor-factory-rescue-lane). The
// four the task named, plus `unknown` for a diagnosis the runner could not
// read — the escalation still opens with whatever prose it did get.
const RESCUE_CATEGORIES = Object.freeze(["reviewer-drift", "real-defect", "stale-premise", "environment", "unknown"]);

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function arr(v) {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string" && x.trim()).map((x) => x.trim());
  if (typeof v === "string" && v.trim()) return [v.trim()];
  return [];
}

function intOr(v, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

// `undefined`/`null` is the file's standing convention for "not specified" —
// every optional sub-key above treats them as absent — so only those two fall
// back to `fallback`. Anything else, INCLUDING an explicit falsy JSON value
// like `0` or `false`, is read as written and left for the caller's own
// vocabulary check to refuse: `raw.x || fallback` silently took the default
// for exactly that case instead of erroring on it.
function strOr(v, fallback) {
  return v === undefined || v === null ? fallback : v;
}

// The first fenced ```json block in a node body — the same payload convention
// schema nodes use (references/authoring-schemas.md), so a factory reads like
// every other declarative node in the graph.
const FENCE_RE = /^```(\w+)?[^\S\r\n]*\r?\n([\s\S]*?)^```[^\S\r\n]*$/gm;
function fencedJson(body) {
  FENCE_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(String(body || ""))) !== null) {
    const [, lang, src] = m;
    if ((lang || "").toLowerCase() !== "json") continue;
    try {
      return { ok: true, payload: JSON.parse(src) };
    } catch (e) {
      return { ok: false, error: `payload json block does not parse: ${String((e && e.message) || e)}` };
    }
  }
  return { ok: false, error: "no fenced ```json payload block in body" };
}

// Normalize ONE gate object — inline or unwrapped from a referenced gate node.
// Returns {gate, errors}; a gate with errors is never handed to the runner,
// because a factory whose gates don't parse must refuse loudly rather than let
// a worker run ungated (that is the whole point of enforcement in code).
function normalizeGate(raw, { index = 0, source = "inline" } = {}) {
  const errors = [];
  const at = `gate[${index}]`;
  if (!isPlainObject(raw)) return { gate: null, errors: [`${at}: must be a JSON object`] };
  const kind = String(raw.kind || "").trim().toLowerCase();
  if (!GATE_KINDS.includes(kind)) {
    errors.push(`${at}: kind '${raw.kind || ""}' must be one of: ${GATE_KINDS.join(", ")}`);
  }
  const id = String(raw.id || "").trim() || (source !== "inline" ? String(source).replace(/^gate-/, "") : `${kind || "gate"}-${index + 1}`);
  if (!/^[a-z0-9][a-z0-9-]*$/i.test(id)) errors.push(`${at}: id '${id}' must be kebab-case`);
  // A gate id becomes part of every node this gate mints; refuse a pathological
  // one at parse time rather than failing the write that carries the verdict.
  else if (id.length > 48) errors.push(`${at}: id '${id.slice(0, 24)}…' is ${id.length} chars — keep a gate id under 48`);
  // RESERVED: the no-code-outcome route files its fact under this id (see
  // NO_CODE_GATE_ID). A declared gate sharing it mints the same
  // `art-gate-scoping-…` id for the same run, and a remote write's
  // `if_exists: skip` would then let one verdict silently adopt the other's
  // node. Refuse at parse time — the factory does not start — rather than
  // discovering it in a fact nobody can trust.
  else if (id.toLowerCase() === NO_CODE_GATE_ID) errors.push(`${at}: id '${id}' is reserved for the no-code-outcome route (WORKERS.md §10.11) — name this gate something else`);
  else if (id.toLowerCase() === CANDIDATE_GATE_ID) errors.push(`${at}: id '${id}' is reserved for the candidate-submission check — name this gate something else`);

  const gate = {
    id,
    kind,
    source, // "inline" or the shareable gate node's id — provenance for the recorded fact
    cycles: countOr(raw.cycles, GATE_DEFAULTS.cycles, { max: 10 }),
    title: typeof raw.title === "string" ? raw.title.trim() : "",
  };

  if (kind === "command") {
    gate.command = typeof raw.command === "string" ? raw.command.trim() : "";
    if (!gate.command) errors.push(`${at}: a command gate needs a 'command'`);
    gate.timeoutMs = countOr(raw.timeout_ms, GATE_DEFAULTS.commandTimeoutMs, { min: 1000 });
    // Bounded same-tree reruns before a failure is charged (see GATE_DEFAULTS).
    gate.reruns = countOr(raw.reruns, GATE_DEFAULTS.reruns, { max: GATE_DEFAULTS.maxReruns });
    // A command gate runs the suite from the TRUSTED ref by construction (see
    // the runner); `dir` only says WHERE inside that tree, never which tree.
    gate.dir = typeof raw.dir === "string" ? raw.dir.trim() : "";
    // Risk classes ARM a command gate exactly as they arm a human one
    // (task-spor-command-gate-risk-arming): empty means "every change", a
    // non-empty list means the suite runs only when the change touched one of
    // those classes — a 30-minute database suite need not run for a CSS fix.
    gate.risk = arr(raw.risk !== undefined ? raw.risk : raw.risk_classes);
    // `serialize: repo` — this gate's suite owns a singleton per box (a local
    // database stack on a fixed port) and must never run twice at once for
    // the same repo (task-spor-gate-serialize-lease). The only scope, same
    // as integration.serialize.
    const serialize = raw.serialize == null ? "" : String(raw.serialize).trim().toLowerCase();
    if (serialize && serialize !== "repo") errors.push(`${at}: serialize '${raw.serialize}' must be 'repo' — the only declared lease scope`);
    gate.serialize = serialize === "repo" ? "repo" : null;
    // Acceptance is a property of the TIP (FACTORY-IMPLEMENTATION-STAGE.md
    // §3.3): a verdict on an ancestor tree is not a verdict on what completes,
    // so a command gate whose pass is on an ancestor is re-run on the tip by
    // default — a suite run, never a dispatch. Only an explicit `false` opts
    // out (the startup-logged stand-on-the-ancestor rule, WORKERS.md §10.4);
    // anything unreadable fails toward the extra suite run, the same way
    // `require_clean` fails toward the refusal. The runner reads this only
    // under `completion.by: controller` — under `agent` there is no tip to
    // re-judge — but a parse cannot see the boundary, so it is always carried.
    gate.rejudgeOnRepin = raw.rejudge_on_repin !== false;
    // `isolate` — the OPT-IN off-diff flake pass (task-spor-factory-flake-
    // rescue-should-not-burn-when-failure-is-off-diff). A whole-suite command
    // is a black box that says only "exited 1"; this says how to run a NAMED
    // subset of it, so a failure whose files the change never touched can be
    // re-run on its own before it is charged. Declaring nothing keeps the
    // pre-existing behaviour exactly (the runner's pass is gated on it).
    gate.isolate = typeof raw.isolate === "string" ? raw.isolate.trim() : "";
    if (gate.isolate && !gate.isolate.includes("{files}")) {
      errors.push(`${at}: isolate '${gate.isolate}' must carry a {files} token — it is where the failing file(s) go`);
    }
    // `ci` — run the suite on the repo's CI instead of this box (dec-spor-
    // command-gate-ci-mode). Set on the parsed gate ONLY when declared: the
    // parsed gate is what `definitionDigest` hashes, and every factory already
    // in service must keep its digest. The off-diff isolation pass re-runs
    // files on the local tree, which a CI suite does not have.
    if (raw.ci !== undefined && raw.ci !== null) {
      const parsed = parseCi(raw.ci, `${at}.ci`);
      errors.push(...parsed.errors);
      if (parsed.ci) gate.ci = parsed.ci;
      if (gate.isolate) errors.push(`${at}: isolate cannot be declared on a ci gate — the isolated re-run needs the local tree a CI suite does not have`);
    }
  } else if (kind === "agent-review") {
    // Profile-routed, and profile-routed ONLY: the profile names the review
    // lane (a cross-model one, by convention), and the machine's own declared
    // binding decides what that actually executes — a graph write must never
    // define what a box runs (dec-spor-declarative-harness-machine-binds-
    // execution). So there is deliberately no command/argv key here.
    gate.profile = String(raw.profile || "").trim();
    if (!gate.profile) errors.push(`${at}: an agent-review gate needs a 'profile' to route the review to`);
    gate.instructions = typeof raw.instructions === "string" ? raw.instructions.trim() : "";
    gate.awaitMs = countOr(raw.await_ms, GATE_DEFAULTS.reviewAwaitMs, { min: 1000 });
    // A reviewer OUTAGE (no verdict, §5.3) is not a rejection, and one that
    // names its own end is not a reason to page a person either
    // (task-spor-review-gate-quota-outage-reset-aware-pause-and-fallback-
    // reviewer). `pause_max_ms` bounds how far ahead that stated reset may
    // park the pipeline; `fallback_profile` names a SECOND review lane the
    // runner routes to after `fallback_after` no-verdict readings under
    // `profile`. The fallback is never a satisfiability-time substitution —
    // only a no-verdict outcome selects it — and its independence from the
    // implementer (a different declared `model_family`) is checked by the
    // runner before it is dispatched, since a parse cannot see the profiles.
    //
    // Each key lands on the parsed gate ONLY when declared: the parsed gate is
    // what `definitionDigest` hashes, so a default written onto every review
    // gate would re-digest every factory already in service. The runner reads
    // the defaults (`reviewerPauseMaxMs`, `reviewerFallbackAfter`) when absent.
    if (raw.pause_max_ms !== undefined) gate.pauseMaxMs = countOr(raw.pause_max_ms, GATE_DEFAULTS.reviewerPauseMaxMs, { min: 0 });
    const fallbackProfile = raw.fallback_profile == null ? "" : String(raw.fallback_profile).trim();
    if (fallbackProfile) {
      gate.fallbackProfile = fallbackProfile;
      gate.fallbackAfter = countOr(raw.fallback_after, GATE_DEFAULTS.fallbackAfter, { min: 1, max: 5 });
      if (fallbackProfile === gate.profile) {
        errors.push(`${at}: fallback_profile '${fallbackProfile}' is the gate's own profile — a fallback must be a different review lane`);
      }
    } else if (raw.fallback_after !== undefined) {
      errors.push(`${at}: fallback_after is set but no fallback_profile is declared`);
    }
    // `reviewer_retries` (0..3): this gate's OWN allowance of re-asks after a
    // no-verdict reading, each after the next step of the ladder
    // (`GATE_DEFAULTS.reviewerBackoffMs`) — in place of the factory's
    // `implementation.retry` pool, which is the only source of re-asks for a
    // gate that declares nothing (and a factory with no `implementation:` block
    // has none). `0` declares that a no-verdict reading escalates at once —
    // still charging no fix cycle. Declared-only, like the keys above, so an
    // undeclared gate's digest and behavior are byte-identical.
    if (raw.reviewer_retries !== undefined) {
      const v = raw.reviewer_retries;
      const n = typeof v === "number" || (typeof v === "string" && /^\s*\d+\s*$/.test(v)) ? Number(v) : NaN;
      const max = GATE_DEFAULTS.reviewerBackoffMs.length;
      if (!Number.isInteger(n) || n < 0 || n > max) errors.push(`${at}: reviewer_retries must be an integer from 0 to ${max}`);
      else gate.reviewerRetries = n;
    }
    // Risk classes ARM a review gate exactly as they arm a command or a human
    // one (task-spor-review-gate-risk-arming). The precedent's argument is
    // stronger here than anywhere else: an unarmed command gate saves a suite
    // run on the worker's own box, while an unarmed review saves a whole agent
    // dispatch — a model call, a lease, and an `await_ms` window up to the 1h
    // default — for a review that had no diff in its subject area to reason
    // about. The fail-closed boundaries it must NOT relax live in the runner.
    gate.risk = arr(raw.risk !== undefined ? raw.risk : raw.risk_classes);
    // No `rejudge_on_repin` here, and NAMED when written rather than dropped
    // (§2.4 E13): a review ALWAYS re-judges a moved tip — that is what keeps
    // it independent of every later fixer — and whether independent review of
    // what is accepted happens is not an operator's to relax. `false` is
    // refused the same way as `true`: the author believes either is doing
    // something.
    if (raw.rejudge_on_repin !== undefined) {
      errors.push(`${at}: rejudge_on_repin is not declarable on an agent-review gate — a review always re-judges a moved tip (§3.3)`);
    }
  } else if (kind === "human") {
    // Risk classes ARM the gate: an empty list means "always", a non-empty one
    // means the gate only applies when the change touched one of those classes.
    gate.risk = arr(raw.risk !== undefined ? raw.risk : raw.risk_classes);
    gate.approvalTimeoutMs = countOr(raw.approval_timeout_ms, GATE_DEFAULTS.approvalTimeoutMs, { min: 0 });
    gate.pollMs = countOr(raw.poll_ms, GATE_DEFAULTS.approvalPollMs, { min: 1000 });
    gate.instructions = typeof raw.instructions === "string" ? raw.instructions.trim() : "";
    // The knob is a command gate's only (§2.1): an approval is a person's act
    // on a change, not a suite that can be re-run on a tip.
    if (raw.rejudge_on_repin !== undefined) {
      errors.push(`${at}: rejudge_on_repin is not declarable on a human gate — it is a command-gate knob (§2.1)`);
    }
  }
  return { gate: errors.length ? null : gate, errors };
}

// Parse the `integration:` block. Absent is not an error — it means "no
// integration declared", the bare-adoption path (dec-spor-work-v1-bare-
// execution): `{integration: null, errors: []}`. Present-but-malformed IS an
// error, exactly like a gate — a factory that declares integration but gets it
// wrong must refuse to start the worker, not silently run bare.
function parseIntegration(payload) {
  if (!isPlainObject(payload) || payload.integration === undefined || payload.integration === null) {
    return { integration: null, errors: [] };
  }
  const raw = payload.integration;
  if (!isPlainObject(raw)) return { integration: null, errors: ["integration: must be a JSON object"] };
  const errors = [];

  const mode = String(raw.mode || "local").trim().toLowerCase();
  if (!INTEGRATION_MODES.includes(mode)) {
    errors.push(`integration.mode '${raw.mode}' must be one of: ${INTEGRATION_MODES.join(", ")}`);
  }

  // Defaults to the SAME source `factory.trustedRef` is built from (below in
  // parseFactory) — the whole point of "landed" defaulting to "trusted" is
  // that a factory declaring a non-default trusted_ref (e.g. "develop") gets
  // an integration stage that lands onto that ref too, not silently onto the
  // hardcoded fallback.
  const targetRef = String(raw.target_ref || "").trim() || String(payload.trusted_ref || "").trim() || GATE_DEFAULTS.trustedRef;

  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!command) errors.push("integration.command is required — the FULL suite to run on the merged candidate tree");

  const strategy = String(raw.strategy || "merge").trim().toLowerCase();
  if (!INTEGRATION_STRATEGIES.includes(strategy)) {
    errors.push(`integration.strategy '${raw.strategy}' must be one of: ${INTEGRATION_STRATEGIES.join(", ")}`);
  }

  const serialize = String(raw.serialize || "repo").trim().toLowerCase();
  if (serialize !== "repo") errors.push(`integration.serialize '${raw.serialize}' must be 'repo' — the only declared lease scope`);

  const cycles = countOr(raw.cycles, GATE_DEFAULTS.cycles, { max: 10 });
  const timeoutMs = countOr(raw.timeout_ms, GATE_DEFAULTS.commandTimeoutMs, { min: 1000 });
  // The candidate suite gets the same bounded rerun a command gate does: a
  // flake on the merged tree is the same flake, and a fix cycle at it is the
  // same waste.
  const reruns = countOr(raw.reruns, GATE_DEFAULTS.reruns, { max: GATE_DEFAULTS.maxReruns });

  // The candidate suite may run on CI too (dec-spor-command-gate-ci-mode) —
  // carried only when declared, for the same digest reason as a gate's.
  let ci = null;
  if (raw.ci !== undefined && raw.ci !== null) {
    const parsed = parseCi(raw.ci, "integration.ci");
    errors.push(...parsed.errors);
    ci = parsed.ci;
  }

  const integration = errors.length ? null : { targetRef, mode, command, strategy, serialize, cycles, timeoutMs, reruns, ...(ci ? { ci } : {}) };
  return { integration, errors };
}

// Parse the `rescue:` block (task-spor-factory-rescue-lane). Absent is not
// an error — it means "no rescue lane", and a factory without one behaves
// byte-identically to before the lane existed: `{rescue: null, errors: []}`.
// Present-but-malformed IS an error, exactly like a gate — a factory that
// declares a rescue but gets it wrong must refuse to start the worker.
//
// It is FACTORY-level rather than per-gate, so one rescue covers every
// gate's exhaustion: when any gate has spent its fix cycles (or refused
// unretried for a reason that is not already a person's item), the runner
// dispatches the declared strong-model profile at the refusal BEFORE the
// human escalation is filed, re-runs the whole gate list on what it
// committed under a fresh cycle budget, and only escalates — carrying the
// rescue's diagnosis — if that also refuses. Enforcement stays in code: the
// rescue agent diagnoses, fixes and files; it never marks anything passed.
function parseRescue(payload) {
  if (!isPlainObject(payload) || payload.rescue === undefined || payload.rescue === null) {
    return { rescue: null, errors: [] };
  }
  const raw = payload.rescue;
  if (!isPlainObject(raw)) return { rescue: null, errors: ["rescue: must be a JSON object"] };
  const errors = [];
  // Profile-routed, and profile-routed ONLY — the same rule an agent-review
  // gate keeps: the graph names the lane, the machine's own binding decides
  // what runs (dec-spor-declarative-harness-machine-binds-execution).
  const profile = String(raw.profile || "").trim();
  if (!profile) errors.push("rescue.profile is required — the (strong-model) profile the rescue dispatches under");
  // Bounded by construction: a rescue is a full implementer dispatch plus a
  // whole re-run of the gates, so the cap is small and explicit.
  const attempts = countOr(raw.attempts !== undefined ? raw.attempts : raw.max_attempts, GATE_DEFAULTS.rescueAttempts, { min: 1, max: 3 });
  const awaitMs = countOr(raw.await_ms, GATE_DEFAULTS.rescueAwaitMs, { min: 1000 });
  const instructions = typeof raw.instructions === "string" ? raw.instructions.trim() : "";
  const rescue = errors.length ? null : { profile, attempts, awaitMs, instructions };
  return { rescue, errors };
}

// --- the implementation stage and the completion boundary --------------------
//
// `implementation:` is a declared STAGE beside `integration:`
// (dec-spor-factory-implementation-stage-contract, FACTORY-IMPLEMENTATION-
// STAGE.md §2), not a fourth gate kind — the same argument the integration
// block settled: a gate JUDGES a candidate, a stage PRODUCES or MOVES one.
// Before it, implementation was the one step of the pipeline a factory could
// not describe: its budget was the worker's global watchdog and its only retry
// a machine-local cooldown, while every judging step was declared data.
//
// It routes by PROFILE and by nothing else, so this block declares no command
// line at all (§2.2): a bespoke implementer is a `dispatch.harness.<id>`
// declaration on the MACHINE (dec-spor-declarative-harness-machine-binds-
// execution), which is why the stage needs no new runner — start/observe/
// cancel/recover all map onto the dispatch path, the run record and the
// idle-stop that already own them.
//
// `completion:` is the second half: WHO writes the resolving edge that retires
// the item, and WHEN. Today the implementer writes it, so queue liveness —
// derived from that edge — releases every dependent before a single gate has
// run. Under `by: controller` the implementer submits a CANDIDATE instead and
// the runner writes the edge at the declared boundary, so a pending or refused
// pipeline releases nothing because nothing was written.
//
// Absent, both are inert: `{implementation: null, errors: []}` and a completion
// that says exactly what happens today (`by: agent`), the same no-cliff posture
// `parseIntegration`/`parseRescue` keep for a factory that declares neither.

const COMPLETION_BY = Object.freeze(["agent", "controller"]);
const COMPLETION_AFTER = Object.freeze(["gates", "integration"]);
// How a candidate's commit is made reachable to whatever judges it (§3.4). A
// candidate ALWAYS carries a portable reference — there is deliberately no
// `none` (§2.4 E11): a machine-local workspace path is recorded as provenance,
// never as the reference, because the reference is what a controller that does
// not share a filesystem with the implementer fetches by. `bundle` is the
// default because it is the one form that needs no credential and no network
// (`git bundle create` into the bundle store, one local git command); `branch`
// pushes an immutable candidate ref to a remote; `both` publishes both.
const CANDIDATE_PUBLISH = Object.freeze(["bundle", "branch", "both"]);
// Where a bundle is put so a reader can GET it by locator (§2.1
// `candidate.bundle_store`): a `file://` prefix (machine-local state under the
// graph home by default, or a shared filesystem the operator points at) or the
// `https://` hosted door. No other scheme — a zero-dependency client cannot
// sign an object-store request, and the design refuses at parse rather than at
// the first publish (§2.4 E12). `""` means "the per-mode default": a parse
// cannot know the mode, so the worker resolves it at startup, where E14 (an
// `https://` store in local mode) is also judged.
const BUNDLE_STORE_SCHEMES = Object.freeze(["file", "https"]);
const BUNDLE_STORE_RE = /^([a-z][a-z0-9+.-]*):\/\/(.+)$/i;

// Read a millisecond budget that INHERITS when it is not declared. `null` is
// the inherit signal rather than `0`, because `0` is itself a declared value
// for `run_idle_ms` (it disables idle detection for a lane whose steps
// genuinely run that long, WORKERS.md §8).
//
// Anything not READABLE as a ceiling inherits too, and that is the whole point
// of not reusing `intOr` here: `intOr` would run its clamp over
// `Number("")`/`Number(false)`/`Number([])`, all of which are a finite 0, and a
// 0 is what work-loop.js's `maxAgeMs > 0` / `idleMs > 0` read as NO CEILING AT
// ALL. A typo would then silently REMOVE a watchdog — the unbounded direction,
// and the exact failure §2.4 exists to make impossible. So a value below the
// floor is unreadable, never "no ceiling": only `run_idle_ms`, whose floor is
// 0, has a declared disabling value.
//
// The CEILING is bounded for the same reason the floor is, from the other end:
// an extra-zeros typo (`8.64e19`) is a ceiling no run ever reaches, which is
// the unbounded outcome again. Above the cap there IS a declared intent ("as
// long as possible"), so that end CLAMPS — the convention `cycles`/`reruns`
// keep — to the longest run `spor work --run-max` itself accepts.
const MS_CEILING_MAX = 2592000000; // 720h, the CLI's own --run-max/--run-idle cap

function msOrInherit(v, { min = 0 } = {}) {
  if (typeof v !== "number" && typeof v !== "string") return null;
  // A blank string is the same trap one level down: `Number("")` is 0, which on
  // `run_idle_ms` — whose floor IS 0 — would read as a declared disable.
  if (typeof v === "string" && !v.trim()) return null;
  const n = Number(v);
  // A fraction is not a declared millisecond count, and flooring one would
  // turn `run_idle_ms: 0.5` into the sanctioned disable. Unreadable inherits.
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return null;
  return Math.min(MS_CEILING_MAX, n);
}

// A bounded COUNT — or an ms duration with a real documented default, as
// opposed to `msOrInherit`'s two inherit-from-the-worker fields — that falls
// back to its default when the declared value is not readable as a number.
// `intOr` alone is the same trap `msOrInherit` exists to avoid, one type up:
// `Number("")`, `Number(null)`, `Number(false)` and `Number([])` are all a
// finite 0, so an unreadable value would run the clamp and land on the FLOOR
// — silently 0 infrastructure retries, a 1s backoff, or a zero approval
// timeout — rather than on the default §2.1 documents. A number that IS
// readable and out of range still clamps, which is §2.4's E5/E6
// (`attempts: 9` -> 3, `attempts: -1` -> 0) and the convention
// `cycles`/`reruns`/every other declared count-or-ms field in this file keep.
function countOr(v, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof v !== "number" && typeof v !== "string") return fallback;
  if (typeof v === "string" && !v.trim()) return fallback;
  return intOr(v, fallback, { min, max });
}

// A sub-block that must be an object if it is there at all. A `"budget":
// 5400000` silently ignored is the same hazard §2.2 refuses a `command` for:
// the author believes it is doing something.
function subBlock(raw, key, errors) {
  const v = raw[key];
  if (v === undefined || v === null) return {};
  if (!isPlainObject(v)) {
    errors.push(`implementation.${key}: must be a JSON object`);
    return {};
  }
  return v;
}

// Parse the `implementation:` stage and the `completion:` boundary. Both are
// optional and independent: a factory may adopt the completion boundary alone
// (§2.4 E10), leaving the stage's routing and budget at their defaults — which
// is what it gets back: a `by: controller` with no block returns the stage
// `"implementation": {}` would, never a null one.
//
// `gates` is the factory's ALREADY-RESOLVED gate list — `author_checks` names
// gate ids, so it can only be checked against them. A caller that passes none
// gets "not a declared gate id" for every name, which is the honest answer for
// a payload parsed without its gates.
function parseImplementation(payload, { gates = [] } = {}) {
  const p = isPlainObject(payload) ? payload : {};
  const declared = p.implementation !== undefined && p.implementation !== null;
  const hasIntegration = p.integration !== undefined && p.integration !== null;
  const errors = [];

  let implementation = null;
  if (declared) {
    const raw = p.implementation;
    if (!isPlainObject(raw)) {
      errors.push("implementation: must be a JSON object");
    } else {
      // §2.2: a graph write must never define what a machine executes. Named
      // key by key rather than dropped, and read through the profile guard's
      // OWN predicate rather than a second copy of it — the list and the
      // presence test both come from satisfiability.js, so tightening it there
      // tightens this by construction.
      for (const k of graphLaunchFields(raw)) {
        errors.push(
          `implementation: '${k}' is not declarable in the graph — route by 'profile' and bind the harness on the machine (dispatch.harness.<id>)`
        );
      }
      const budget = subBlock(raw, "budget", errors);
      const retry = subBlock(raw, "retry", errors);
      const candidate = subBlock(raw, "candidate", errors);

      // Deduped, the way `repos` is: the same id named twice is one check,
      // and one typo should be one error line. A shape that is not a list of
      // ids is NAMED, never quietly emptied: E3 exists so a typo in this key
      // is reported, and a wrong shape must not be the quieter mistake.
      if (raw.author_checks !== undefined && raw.author_checks !== null) {
        const ok = typeof raw.author_checks === "string"
          ? !!raw.author_checks.trim()
          : Array.isArray(raw.author_checks) && raw.author_checks.every((x) => typeof x === "string" && x.trim());
        if (!ok) errors.push("implementation.author_checks: must be a list of command gate ids");
      }
      const authorChecks = [...new Set(arr(raw.author_checks))];
      // `gates` is the factory's ALREADY-RESOLVED list, and `resolveGates`
      // guarantees unique ids for one built from a real factory payload — but
      // this function is also called directly (see the module doc comment
      // above), so a hand-built list is not guaranteed deduped. A `Map` built
      // straight off it would silently keep only the last entry for a
      // repeated id; name the collision instead; the byId Map still resolves
      // to that last entry, matching a factory-built list where a duplicate
      // was already refused and never made it this far.
      const dupeGateIds = [...new Set(gates.map((g) => g.id).filter((id, i, all) => all.indexOf(id) !== i))];
      if (dupeGateIds.length) {
        errors.push(`implementation: gate list has duplicate id(s) ${dupeGateIds.join(", ")} — pass a deduplicated gate list (resolveGates already guarantees this for a parsed factory)`);
      }
      const byId = new Map(gates.map((g) => [g.id, g]));
      for (const id of authorChecks) {
        const g = byId.get(id);
        // No expensive suite is prescribed twice: the gate re-runs the command
        // from the trusted ref regardless, so an author run of the same suite
        // buys an early failure and nothing else — worth it for a typecheck,
        // never for a browser suite. Only a COMMAND gate is a thing an author
        // can run at all; a review or an approval is not.
        if (!g) errors.push(`implementation.author_checks names '${id}', which is not a declared gate id`);
        else if (g.kind !== "command") {
          const article = /^[aeiou]/.test(g.kind) ? "an" : "a";
          errors.push(`implementation.author_checks may name command gates only — '${id}' is ${article} ${g.kind} gate`);
        }
      }

      const publish = String(strOr(candidate.publish, "bundle")).trim().toLowerCase();
      if (!CANDIDATE_PUBLISH.includes(publish)) {
        // `none` is the word an earlier draft of the stage accepted, and it is
        // refused with the same sentence as any other stranger to the
        // vocabulary (§2.4 E11): the reason there is no such value is the
        // reason the value is wrong.
        errors.push(
          `implementation.candidate.publish '${candidate.publish}' must be one of: ${CANDIDATE_PUBLISH.join(", ")} — a candidate always carries a portable reference (§3.4)`
        );
      }
      // Validated whenever it is WRITTEN, not only under a `bundle`/`both`
      // publish: an author who declared a store believes it is doing
      // something, and refusing the unreachable scheme at parse rather than
      // at the first publish is the whole point of E12.
      let bundleStore = "";
      if (candidate.bundle_store !== undefined && candidate.bundle_store !== null) {
        const store = typeof candidate.bundle_store === "string" ? candidate.bundle_store.trim() : "";
        const m = BUNDLE_STORE_RE.exec(store);
        if (!m) {
          const shown = typeof candidate.bundle_store === "string" ? `'${store}'` : JSON.stringify(candidate.bundle_store);
          errors.push(`implementation.candidate.bundle_store must be a file:// or https:// URI — ${shown} names no scheme`);
        } else if (!BUNDLE_STORE_SCHEMES.includes(m[1].toLowerCase())) {
          errors.push(`implementation.candidate.bundle_store must be a file:// or https:// URI — '${m[1]}://' cannot be reached without a signing dependency`);
        } else {
          // A URI PREFIX: the locator is `<store>/<key>` (§3.4), so a trailing
          // slash is dropped — but never the one that makes `file:///` a root.
          const rest = m[2].replace(/\/+$/, "");
          bundleStore = `${m[1].toLowerCase()}://${rest || m[2]}`;
        }
      }

      implementation = {
        // The LOWEST-precedence router (§2.3): a lane default never overrides
        // an explicit --profile, the item's own `profile:` frontmatter, or its
        // assigned agent.
        profile: String(raw.profile || "").trim(),
        // Appended to the worker contract, never replacing it — a factory may
        // add lane guidance; the commit-before-you-submit discipline is the
        // runner's, not an operator's to delete.
        instructions: typeof raw.instructions === "string" ? raw.instructions.trim() : "",
        authorChecks,
        budget: {
          // null = inherit the worker's own ceiling (work.runMaxMs /
          // work.runIdleMs). A factory that says nothing must not silently
          // shorten a worker's watchdog — nor remove it: §2.1 gives
          // `run_max_ms` no disabling value, so its floor is 1 and anything
          // under it inherits. `run_idle_ms` DOES have one (0 disables idle
          // detection for a lane whose steps genuinely run that long), so its
          // floor is 0 and a declared 0 is carried through as the "no ceiling"
          // work-loop.js's `idleMs > 0` already reads.
          runMaxMs: msOrInherit(budget.run_max_ms, { min: 1 }),
          runIdleMs: msOrInherit(budget.run_idle_ms),
          // A second attempt at the same item with the SAME prompt is the
          // least informative retry available — the fix cycle, which carries
          // the findings, is the mechanism that differs. So re-implementation
          // is opt-in and capped.
          attempts: countOr(budget.attempts, GATE_DEFAULTS.implementationAttempts, { min: 1, max: 3 }),
        },
        retry: {
          // The INFRASTRUCTURE pool (§5.3), spent on an outage rather than on
          // the code: one immediate retry covers a blip, and a real outage
          // outlives any backoff.
          attempts: countOr(retry.attempts, GATE_DEFAULTS.implementationRetryAttempts, { min: 0, max: 3 }),
          backoffMs: countOr(retry.backoff_ms, GATE_DEFAULTS.implementationRetryBackoffMs, { min: 1000, max: 600000 }),
        },
        candidate: {
          // Only an explicit `false` relaxes it: a gate already refuses a tree
          // with uncommitted tracked changes, so anything unreadable here
          // fails toward the refusal that would happen one step later anyway.
          requireClean: candidate.require_clean !== false,
          publish,
          // A `branch` publish with no remote is NOT a parse error (§2.4 E9):
          // a parse cannot read a checkout, so the missing-remote case is
          // skipped before claim beside the `gh` capability check.
          remote: String(candidate.remote || "").trim(),
          // "" = the per-mode default (§2.1): `file://<SPOR_HOME>/candidates`
          // in local mode, the server's candidate door in remote mode. The
          // scheme is judged here; whether the store is WRITABLE, and whether
          // an `https://` store is configured in remote mode (E14), is the
          // worker's check: malformed configuration refuses startup, runtime
          // unavailability skips affected items before claim.
          bundleStore,
        },
      };
    }
  }
  // Every error pushed so far came from the `implementation:` block — the
  // completion checks run below — so this is exactly "the declared stage did
  // not parse".
  const implementationFailed = declared && errors.length > 0;

  // The completion boundary. `by` defaults off the block being DECLARED and
  // READABLE: the block is the opt-in, and a factory that adopted a stage has
  // asked for the stage's semantics, of which controller-written completion is
  // the load-bearing one. A stage that did NOT parse has adopted nothing — the
  // return value already says so (`implementation: null`) — so it must not also
  // move the boundary: a caller that ignored `errors` would otherwise hold back
  // every completion of a factory whose only mistake was a typo in the stage,
  // and the mistyped block's own default is the one thing an operator never
  // wrote down. An EXPLICIT `completion.by` still wins either way; standing
  // alone is §2.4 E10.
  const rawCompletion = p.completion;
  let completionRaw = {};
  if (rawCompletion !== undefined && rawCompletion !== null) {
    if (!isPlainObject(rawCompletion)) errors.push("completion: must be a JSON object");
    else completionRaw = rawCompletion;
  }
  const defaultBy = declared && !implementationFailed ? "controller" : "agent";
  const by = String(strOr(completionRaw.by, defaultBy)).trim().toLowerCase();
  if (!COMPLETION_BY.includes(by)) {
    errors.push(`completion.by '${completionRaw.by}' must be one of: ${COMPLETION_BY.join(", ")}`);
  }
  // Defaults to the LAST stage the factory actually declares, so the boundary
  // is reachable by construction and a factory with no integration still
  // completes.
  const defaultAfter = hasIntegration ? "integration" : "gates";
  const after = String(strOr(completionRaw.after, defaultAfter)).trim().toLowerCase();
  // Fatal rather than coerced: a boundary that can never be reached leaves
  // every item of this factory unresolved forever, which is indistinguishable
  // from a worker that silently stopped completing anything.
  const afterUnreachable = after === "integration" && !hasIntegration;
  if (!COMPLETION_AFTER.includes(after)) {
    errors.push(`completion.after '${completionRaw.after}' must be one of: ${COMPLETION_AFTER.join(", ")}`);
  } else if (afterUnreachable) {
    errors.push("completion.after 'integration' but no integration stage is declared — the completion boundary would never be reached");
  }
  // An unreadable word is REFUSED above, and never carried: a caller that
  // ignored `errors` must not find `by: "nobody"` here to act on. The same
  // holds for a word that IS in the vocabulary but was just refused for being
  // fatally unreachable — `COMPLETION_AFTER.includes(after)` alone doesn't see
  // that refusal, so it is excluded here too.
  const completion = {
    by: COMPLETION_BY.includes(by) ? by : defaultBy,
    after: COMPLETION_AFTER.includes(after) && !afterUnreachable ? after : defaultAfter,
  };
  // Optional and pinned with the boundary. Never infer a requirement from an
  // implementer's image or from the live factory after the claim.
  if (completionRaw.screenshots !== undefined) {
    if (!["optional", "required"].includes(completionRaw.screenshots)) {
      errors.push("completion.screenshots must be optional or required");
    } else if (by !== "controller") {
      errors.push("completion.screenshots requires completion.by 'controller'");
    } else completion.screenshots = completionRaw.screenshots;
  }

  // The boundary alone (§2.4 E10) takes the stage's DEFAULTS rather than no
  // stage at all (issue-spor-controller-completion-without-implementation-
  // block-never-submits-candidate). Every consumer of the controller contract
  // keys on `factory.implementation` — the candidate pin and its submission to
  // the execution store, the publication check at startup, the attempt ledger
  // — so a boundary with a null stage armed the controller's completion write
  // while never submitting the candidate that write is gated on: the store
  // refused every gate verdict `no_candidate` and every completion
  // `execution_boundary`, and landed work could never complete. Normalized
  // here, ONCE, as exactly what `"implementation": {}` parses to (same shape,
  // same definition digest), so no consumer has a second default table to
  // drift from. Only a READ `controller` arms it: a refused or absent `by`
  // stays on the agent and adopts nothing.
  let stage = implementationFailed ? null : implementation;
  if (!declared && completion.by === "controller") stage = parseImplementation({ implementation: {} }).implementation;

  // `implementationFailed` — not the combined `errors.length` — because a
  // `completion:`-only error must not discard an `implementation:` block that
  // parsed cleanly (issue-spor-parse-implementation-completion-error-nulls-
  // implementation): the two are independent per the module doc comment above,
  // and `implementationFailed` already carries exactly "the declared stage did
  // not parse".
  return { implementation: stage, completion, errors };
}

// Fold the factory's gate list — inline objects and `{ref: gate-<id>}`
// references alike — into one ordered normalized list. `gateNodes` maps a gate
// node id to its already-extracted payload (the shell fetches them); a
// reference whose node is missing is an ERROR, never a silently dropped gate.
//
// Keys written BESIDE a `ref` override the referenced gate's own (a shared
// `gate-security-review` reused with a tighter `cycles` for one factory);
// `kind` is deliberately overridable too, but a referenced gate that declares
// none still has to get one from somewhere, so the merge is a plain overlay.
function resolveGates(payload, { gateNodes = new Map() } = {}) {
  const errors = [];
  const list = Array.isArray(payload && payload.gates) ? payload.gates : null;
  if (!list) return { gates: [], errors: ["factory payload needs a 'gates' array"] };
  if (!list.length) return { gates: [], errors: ["factory payload declares no gates"] };
  const gates = [];
  const seen = new Set();
  for (const [i, entry] of list.entries()) {
    if (!isPlainObject(entry)) {
      errors.push(`gate[${i}]: must be a JSON object`);
      continue;
    }
    let raw = entry;
    let source = "inline";
    if (entry.ref) {
      const ref = String(entry.ref).trim();
      const referenced = gateNodes.get(ref);
      if (!referenced) {
        errors.push(`gate[${i}]: referenced gate '${ref}' could not be read from the graph`);
        continue;
      }
      if (!isPlainObject(referenced)) {
        errors.push(`gate[${i}]: referenced gate '${ref}' has no JSON payload object`);
        continue;
      }
      const { ref: _ref, ...overrides } = entry;
      raw = { ...referenced, ...overrides };
      source = ref;
    }
    const { gate, errors: gateErrors } = normalizeGate(raw, { index: i, source });
    errors.push(...gateErrors);
    if (!gate) continue;
    if (seen.has(gate.id)) {
      errors.push(`gate[${i}]: duplicate gate id '${gate.id}' — every gate outcome is a distinct graph fact, so ids must be unique`);
      continue;
    }
    seen.add(gate.id);
    gates.push(gate);
  }
  return { gates, errors };
}

// --- repo scope --------------------------------------------------------------

// Which repos a factory may judge (issue-spor-work-scope-union-factory-mismatch).
//
// A queue scope token is deliberately UNION-y: a bare repo slug resolves UP to
// its home-project grouping and unions the members (dec-spor-queue-slug-
// resolves-to-grouping), which is right for a human reading `spor next` and
// wrong for a GATED worker. A factory's command gate and its integration
// command were authored against ONE repo's checkout; handed an item from a
// sibling repo in the same grouping they run anyway, and only agree by luck
// (both repos happening to build with `npm test`). So the scope a pipeline
// judges is DECLARED on the factory, never inferred from whatever token the
// worker was started with.
//
// `repos` names the repos explicitly; undeclared, the factory node's own
// `project:` stamp is the scope. A factory with neither is UNSCOPED and
// behaves exactly as it did before this field existed — the same no-cliff
// posture the rest of the gate pipeline keeps.
function factoryRepos(payload, project, errors) {
  if (payload.repos == null) {
    const own = String(project == null ? "" : project).trim().toLowerCase();
    return own ? [own] : [];
  }
  const list = [...new Set(arr(payload.repos).map((r) => r.toLowerCase()))];
  if (!list.length) {
    // Fail closed on a typo rather than silently widening: an empty/garbage
    // `repos` reads exactly like "judge everything", which is the bug.
    errors.push("'repos' is declared but names no repo — omit it to let this factory judge any repo, or name the repos it may gate");
  }
  return list;
}

// The set of project spellings a declared repo scope accepts. `repos` holds
// repo SLUGS; a `repo-<slug>` node id is tolerated and also admits the slug it
// names, because the two are the same repo written two ways (GRAPH.md "Project
// identity nodes") and an item's own stamp is always the slug form.
//
// The expansion is deliberately ONE-WAY — node id DOWN to slug, never slug up
// to node id. The inverse would make `repos: ["tools"]` silently admit items
// stamped `repo-tools`, which is a different repo whenever one is genuinely
// named that: a fail-OPEN in a guard whose whole job is to fail closed. An
// empty scope is "unscoped".
//
// `graph` is optional (task-spor-factory-alias-resolution-local-mode): when a
// caller passes a loaded local-mode graph, every declared repo also admits its
// canonical repo-node id per `graph.projectAliases` (a slug -> repo-node-id
// map built from resident `type: repo` nodes' own id + `slugs:` register, see
// GRAPH.md "Project identity nodes"), so a factory declaring the CURRENT slug
// (`repos: ["spor"]`) still recognizes an item stamped with a HISTORICAL one
// (`substrate`) once both resolve to the same repo node. Omit `graph` (the
// remote-mode case, and every existing caller) and this is a no-op — the
// function stays byte-identical.
function repoScope(repos, graph = null) {
  const set = new Set();
  for (const r of repos || []) {
    const v = String(r == null ? "" : r).trim().toLowerCase();
    if (!v) continue;
    set.add(v);
    if (v.startsWith("repo-") && v.length > "repo-".length) set.add(v.slice("repo-".length));
    if (graph) {
      const canonical = graph.projectAliases?.[v];
      if (canonical) set.add(canonical);
    }
  }
  return set;
}

// Is a queue item's own `project` stamp inside `scope`? An empty scope admits
// everything (an unscoped factory). An item with NO stamp is outside every
// non-empty scope: a gated worker that cannot tell which repo an item belongs
// to must not run a repo-specific suite against it.
//
// Historical stamps that resolve through a repo node's `slugs:` aliases are
// expanded ONLY when `graph` is passed — cheap in local mode (the graph is
// already loaded for other checks), unavailable in remote mode, where the
// stamp is compared raw against `scope` exactly as before: an alias-stamped
// item is skipped (loudly, naming the fix) rather than gated by the wrong
// factory, unless the alias is declared in `repos` directly. With `graph`,
// the item's own stamp is ALSO resolved to its canonical repo-node id and
// checked against `scope` (which `repoScope` above has already expanded with
// the same canonical ids), so a legacy stamp and a current-slug declaration
// meet in the same id and the item is gated instead of silently skipped.
function inRepoScope(project, scope, graph = null) {
  if (!scope || !scope.size) return true;
  const v = String(project == null ? "" : project).trim().toLowerCase();
  if (!v) return false;
  if (scope.has(v)) return true;
  if (!graph) return false;
  const canonical = graph.projectAliases?.[v];
  return !!canonical && scope.has(canonical);
}

// The whole definition: the node's payload plus its resolved gates. `errors`
// non-empty means the worker must REFUSE rather than run ungated. `project` is
// the factory NODE's own project stamp — the default repo scope when the
// payload declares no `repos` (see factoryRepos above).
function parseFactory(body, { gateNodes = new Map(), id = null, project = null } = {}) {
  const parsed = fencedJson(body);
  if (!parsed.ok) return { factory: null, errors: [parsed.error], refs: [] };
  const payload = parsed.payload;
  if (!isPlainObject(payload)) return { factory: null, errors: ["factory payload must be a JSON object"], refs: [] };
  const { gates, errors } = resolveGates(payload, { gateNodes });
  const riskClasses = {};
  if (isPlainObject(payload.risk_classes)) {
    for (const [cls, globs] of Object.entries(payload.risk_classes)) {
      const g = arr(globs);
      if (!g.length) errors.push(`risk_classes['${cls}']: needs at least one path glob`);
      else riskClasses[cls] = g;
    }
  }
  const { integration, errors: integrationErrors } = parseIntegration(payload);
  errors.push(...integrationErrors);
  const { rescue, errors: rescueErrors } = parseRescue(payload);
  errors.push(...rescueErrors);
  // After the gates: `author_checks` names gate ids, so it can only be
  // resolved against the list resolveGates just folded.
  const { implementation, completion, errors: implErrors } = parseImplementation(payload, { gates });
  errors.push(...implErrors);

  const repos = factoryRepos(payload, project, errors);
  const protectedPaths = arr(payload.protected_paths);
  const testLaneProfile = String(payload.test_lane_profile || "").trim();
  if (protectedPaths.length && !testLaneProfile) {
    // Fail-closed routing needs somewhere to route TO. Without a declared lane
    // a protected-path hit could only be dropped on the floor, which is the one
    // outcome "fails closed" must never mean.
    errors.push("protected_paths are declared but 'test_lane_profile' is not — a protected-path hit has no separate lane to route to");
  }
  // Every gate's risk class must be declared, or it can never arm and the gate
  // is decoration. Caught here rather than at runtime, where a silently
  // never-arming approval gate reads exactly like an approved one. This runs
  // over EVERY kind rather than a list of the ones that arm: a kind whose
  // branch does not parse `risk` leaves it undefined, so the inner loop is a
  // no-op there, and a kind that gains arming later is covered by construction.
  for (const g of gates) {
    for (const cls of g.risk || []) {
      if (!riskClasses[cls]) errors.push(`gate '${g.id}': risk class '${cls}' is not declared in 'risk_classes'`);
    }
  }
  const factory = {
    id: id || String(payload.factory || "").trim() || null,
    trustedRef: String(payload.trusted_ref || "").trim() || GATE_DEFAULTS.trustedRef,
    repos,
    protectedPaths,
    testLaneProfile,
    riskClasses,
    gates,
    integration,
    rescue,
    implementation,
    // Always resolved, never null: every factory HAS a completion boundary,
    // and one a consumer had to re-derive from "which blocks were declared?"
    // would be the same default table written twice. `by: "agent"` is today's
    // behavior.
    completion,
  };
  // Definition provenance (task-spor-factory-gate-attestation): the digests a
  // recorded fact carries to say WHICH definition judged it. Computed here, off
  // the normalized shape, so an inline gate and the same gate referenced by id
  // digest identically; the shell adds node revisions (stampDefinitionRevisions).
  factory.definition = describeDefinition(factory);
  return { factory: errors.length ? null : factory, errors, refs: gateRefs(payload) };
}

// --- definition provenance (task-spor-factory-gate-attestation) --------------
// A gate fact that says only "gate 'acceptance' passed" cannot be validated
// later: nothing in it says which command, which protected paths, which
// trusted ref. Stack's pre-PR loop (stack72.dev/ai-broke-the-assumptions-
// behind-ci) checksums the config that produced a verdict so CI can refuse an
// attestation whose config drifted; the factory's analog is a sha256 over the
// NORMALIZED definition — the parsed factory (minus the provenance itself) and
// each normalized gate — so a validator recomputes it from the graph node with
// this same function and compares. Canonical JSON (sorted keys, no whitespace)
// so key order in the authored payload never changes the digest.
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
  }
  return value === undefined ? "null" : JSON.stringify(value);
}

function definitionDigest(value) {
  return `sha256:${crypto.createHash("sha256").update(canonicalJson(value), "utf8").digest("hex")}`;
}

// {factory: {id, revision, digest}, gates: [{id, source, revision, digest}]}.
// `revision` is the graph node's blob sha (null until the shell stamps it —
// a definition parsed from a payload alone has no node behind it).
//
// The digests cover the RUNTIME-EFFECTIVE definition only: a gate's `source`
// (inline, or the shareable gate node it was folded in from) is provenance
// the runner never branches on, so it is stripped before hashing — an inline
// gate and the same gate referenced by id digest identically, at both the
// gate and the factory level, exactly as the runner cannot tell them apart.
// `source` still rides beside the digest as provenance (and `revision` binds
// the referenced node), so WHERE a gate came from stays recorded without
// making equal definitions hash unequally.
function effectiveGate(g) {
  const { source: _source, ...rest } = g || {};
  return rest;
}
function effectiveFactory(factory) {
  const { definition: _omit, ...bare } = factory || {};
  return { ...bare, gates: (bare.gates || []).map(effectiveGate) };
}
function describeDefinition(factory) {
  const bare = effectiveFactory(factory);
  return {
    factory: { id: bare.id || null, revision: null, digest: definitionDigest(bare) },
    gates: ((factory && factory.gates) || []).map((g) => ({ id: g.id, source: g.source || "inline", revision: null, digest: definitionDigest(effectiveGate(g)) })),
  };
}

// The shell's half: the factory node's revision and each referenced gate node's
// (keyed by node id, i.e. `gate.source`). An inline gate lives in the factory
// node, so it inherits the factory's revision. Mutates and returns `factory`.
function stampDefinitionRevisions(factory, { factory: factoryRevision = null, gates: gateRevisions = {} } = {}) {
  if (!factory || !factory.definition) return factory;
  factory.definition.factory.revision = factoryRevision || null;
  for (const g of factory.definition.gates) {
    g.revision = g.source && g.source !== "inline" ? gateRevisions[g.source] || null : factoryRevision || null;
  }
  return factory;
}

// Which shareable gate nodes a payload references — read BEFORE parsing, so
// the shell knows what to fetch. Tolerant by design: it runs against a payload
// that may not validate.
function gateRefs(payload) {
  const list = Array.isArray(payload && payload.gates) ? payload.gates : [];
  const refs = [];
  for (const g of list) {
    if (isPlainObject(g) && g.ref && typeof g.ref === "string") refs.push(g.ref.trim());
  }
  return [...new Set(refs.filter(Boolean))];
}

// The refs of a raw node body, without committing to the rest of it parsing.
function factoryRefs(body) {
  const parsed = fencedJson(body);
  return parsed.ok ? gateRefs(parsed.payload) : [];
}

// --- matching ---------------------------------------------------------------

// Which of `paths` match any of `globs` (the coupling matcher's glob dialect,
// shared rather than re-implemented: `**/`, `*`, `?`, a trailing `/` meaning
// the whole subtree).
function matchPaths(paths, globs) {
  const res = arr(globs).map(globToRegExp);
  if (!res.length) return [];
  return (paths || []).filter((p) => typeof p === "string" && res.some((re) => re.test(p)));
}

// The fail-closed check: which changed paths sit under the factory's declared
// PROTECTED test paths. A non-empty answer means the implementer edited the
// tests that judge it — "tests are more accurate than the code under test" only
// holds while the same entity does not author both, so this can never be a
// warning (dec-spor-software-factory-substrate).
function protectedHits(changedPaths, protectedPaths) {
  return matchPaths(changedPaths, protectedPaths);
}

// Which declared risk classes this change touched — what ARMS a human gate.
// Returns [{class, paths}] in declaration order, so the approval item can name
// exactly why it was raised.
function armedRiskClasses(changedPaths, riskClasses, only = []) {
  const wanted = arr(only);
  const out = [];
  for (const [cls, globs] of Object.entries(riskClasses || {})) {
    if (wanted.length && !wanted.includes(cls)) continue;
    const hits = matchPaths(changedPaths, globs);
    if (hits.length) out.push({ class: cls, paths: hits });
  }
  return out;
}

// Is this human gate armed for this change? A gate declaring NO risk classes is
// unconditional (every change needs the approval); one declaring some arms only
// on a match.
function humanGateArmed(gate, changedPaths, riskClasses) {
  if (!(gate.risk || []).length) return { armed: true, classes: [] };
  const classes = armedRiskClasses(changedPaths, riskClasses, gate.risk);
  return { armed: classes.length > 0, classes };
}

// --- the review verdict -----------------------------------------------------

// The ONE blocking severity (task-spor-review-gate-stateful-bounded). A review
// gate is a second opinion on correctness, and the first live runs showed why
// the floor has to be a single word: with `critical`/`high`/`major` all
// counting, every cycle's "major" note re-opened the gate on taste, and the
// goalposts moved with each reviewer's vocabulary. Now a reviewer that wants
// to block says `blocking` — and demonstrates it (below); everything else is
// advisory and recorded, never enforced. Compared lowercased.
const BLOCKING_SEVERITIES = new Set(["blocking"]);
const PASS_WORDS = new Set(["pass", "passed", "approve", "approved", "clean", "no-findings", "none", "ok", "lgtm"]);
const FAIL_WORDS = new Set(["fail", "failed", "changes_requested", "changes-requested", "request-changes", "block", "blocked", "reject", "rejected"]);
// How a reviewer answers a PRIOR finding: cleared (the fix resolved it) or
// confirmed (it still stands). Anything else is not an answer.
const PRIOR_CLEARED = new Set(["resolved", "fixed", "cleared", "clear", "closed", "addressed", "done", "gone"]);
const PRIOR_OPEN = new Set(["open", "unresolved", "confirmed", "confirm", "still-open", "stands", "remains", "persists", "unfixed", "not-fixed"]);

// Read a review agent's STRUCTURED verdict out of its final report — in code,
// never by asking another agent what it meant. The contract asked of the
// reviewer is one fenced ```json block:
//
//   {"verdict": "pass" | "changes_requested",
//    "prior": [{"id": "F1", "status": "resolved" | "open", "note": "..."}],
//    "findings": [{"id": "F3", "severity", "file", "summary", "evidence", "introduced_by_fix"}]}
//
// Tolerances that do not weaken it: the LAST json fence wins (a reviewer that
// quotes the schema before answering), a bare JSON object is accepted, and a
// report with `findings` but no `verdict` passes iff nothing blocks.
//
// The gate is STATEFUL across fix cycles (task-spor-review-gate-stateful-
// bounded): `prior` is the set of blocking findings still open from earlier
// cycles, each with the id the ledger gave it, and the verdict has to answer
// EVERY one of them — cleared or confirmed — before it may raise anything new.
// Three rules, all decided here so the runner has one predicate to apply:
//
//   1. Only `blocking` blocks. A `major`/`minor`/anything-else finding is
//      advisory: recorded on the fact, handed to the fixer as a note, never a
//      reason to fail the gate.
//   2. A blocking finding must be DEMONSTRATED — carry `evidence` naming the
//      command or test the reviewer ran and what it showed. One without it is
//      downgraded to advisory (the note says why), so a reviewer cannot block
//      on a reading of the code alone. On a fix cycle (cycle > 0) a NEW
//      blocking finding must also be one the fix INTRODUCED
//      (`introduced_by_fix: true`): a defect the reviewer could have raised
//      at cycle 0 and did not is not grounds to move the goalposts now — it
//      is recorded as advisory for a person to weigh.
//   3. A verdict that ignores a prior finding — neither clears nor confirms
//      it — is UNREADABLE (`ok: false`), and counts as changes_requested for
//      the PRIOR SET ONLY: the still-open prior findings are the findings the
//      fix cycle gets, and nothing the memoryless verdict raised is admitted.
//   4. A findings list the parser cannot read is never filtered down to a
//      pass: a malformed entry (not an object, or one with no summary) makes
//      the verdict unreadable, and so does an explicit `changes_requested`
//      that carries no findings list at all, or an empty one with no prior
//      finding confirmed open. "Requested changes, said nothing" fails closed.
//   5. An explicit `changes_requested` whose blocking findings were ALL
//      downgraded (rated blocking, demonstrated nothing) is NOT a pass. The
//      reviewer asked for changes and named what it rated blocking; the
//      protocol cannot ENFORCE an undemonstrated finding, but silently
//      laundering that verdict into an approval is the failure mode the
//      second review of this gate caught. It is unreadable — fail closed for
//      the prior set, the downgraded findings recorded as advisory for the
//      fixer and the ledger — and the reviewer is told, next cycle, that it
//      may demonstrate one of them by id (`raised`, below) and have it count
//      as raised at its original cycle rather than as a goalpost.
//
// `raised` is the set of ledger entries rated blocking but undemonstrated
// on an earlier cycle: a fresh finding that names one of those ids AND now
// carries evidence AND describes the same file is an upgrade of a finding
// the reviewer DID raise before, so rule 2's introduced-by-fix floor does not
// apply to it (the upgrade keeps the LEDGER's file and summary — the id names
// that finding, not whatever a later reviewer puts under it).
//
// FAIL-CLOSED is still the rule: an unparseable, absent or unrecognized
// verdict is NOT a pass. A review whose output we cannot read has reviewed
// nothing, and a gate that waves those through is worse than no gate at all.
function parseReviewVerdict(text, { prior = [], cycle = 0, raised = [] } = {}) {
  const raw = String(text || "");
  const priorList = Array.isArray(prior) ? prior.filter(isPlainObject) : [];
  // The entry's `category` rides this map too (F1 on the fourth cut of this
  // gate): `normalizeFinding` inherits it when the review upgrades the entry
  // by id without restating one, and projecting only file+summary here made
  // that inheritance read `correctness` for EVERY upgrade — which
  // `applyReviewToLedger` then wrote back over the entry's recorded
  // `unmet-condition`. A done-condition dispute demonstrated on a later cycle
  // is exactly the finding the short-circuit exists for; silently
  // re-categorizing it at the moment it becomes blocking defeated it and spent
  // the whole fix-cycle budget.
  const raisedById = new Map(
    (Array.isArray(raised) ? raised : [])
      .filter((e) => isPlainObject(e) && String(e.id || "").trim())
      .map((e) => [String(e.id).trim(), { file: String(e.file || "").trim(), summary: String(e.summary || "").trim(), category: categoryOf(e) }])
  );
  // A verdict we cannot read at all — an unrecognized word, no structured
  // verdict anywhere — has answered nothing, so the prior set stands as it
  // was: every prior finding is carried to the fixer still open (review
  // finding 2 on the third cut: these two returns used to hand back an EMPTY
  // findings list, so an unparseable fix-cycle verdict sent the fixer off with
  // nothing to fix and the blocking set silently dropped out of the cycle).
  const unansweredPrior = (why) =>
    // `blocking` follows the same acceptance floor the answered path applies:
    // an entry recorded as unrequested mechanism does not start blocking again
    // because a verdict was unreadable. (The ledger moves such an entry to
    // advisory when it is reclassified, so it is not normally carried at all.)
    priorList.map((p) => ({ ...p, origin: "prior", blocking: !isReleased(p), status: "open", answered: false, note: `not answered by this review (${why})`, ...carriedRowsOf(p, undefined), category: categoryOf(p) }));
  const unreadableVerdict = (verdict, error) => {
    const carried = unansweredPrior(error);
    return { ok: false, passed: false, findings: carried.map((p) => ({ ...p })), prior: carried, verdict, error: `${error}${carried.length ? " — fails closed for the prior set" : ""}` };
  };
  const candidates = [];
  FENCE_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(raw)) !== null) {
    if ((m[1] || "").toLowerCase() === "json") candidates.push(m[2]);
  }
  if (!candidates.length) {
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  }
  for (const src of candidates.reverse()) {
    let obj = null;
    try {
      obj = JSON.parse(src);
    } catch {
      continue;
    }
    if (!isPlainObject(obj)) continue;
    const word = String(obj.verdict || obj.status || obj.result || "").trim().toLowerCase();
    const findingsRaw = Array.isArray(obj.findings) ? obj.findings : null;
    if (word && !PASS_WORDS.has(word) && !FAIL_WORDS.has(word)) {
      return unreadableVerdict(word, `unrecognized verdict '${word}'`);
    }
    if (!word && !findingsRaw) continue;
    // A findings entry we cannot read is not a finding we may drop: it could
    // be the blocking one. Any non-object entry, or one that says nothing
    // (no summary), makes the whole verdict unreadable — fail closed, never
    // "filter the bad ones out and pass on what is left".
    const malformed = (findingsRaw || []).filter((f) => !isPlainObject(f) || !String(f.summary || f.title || f.description || "").trim()).length;

    // Rule 3 first: the prior set is answered before anything new is read.
    const answers = readPriorAnswers(obj, priorList);
    const unanswered = priorList.filter((p) => !answers.has(p.id));
    const carried = priorList.map((p) => {
      // The ledger entry's category, unless THIS review reclassified it.
      const category = (answers.has(p.id) && answers.get(p.id).category) || categoryOf(p);
      return {
        ...p,
        origin: "prior",
        // A carried finding this review RECLASSIFIED as unrequested mechanism
        // stops blocking here, the same way a fresh one never starts: the
        // reviewer has said deleting the surface closes it, and a loop already
        // spending cycles on surface its own fixes grew needs that door open
        // mid-flight, not only at the first review. `applyReviewToLedger` moves
        // the entry to advisory in the same fold, so it is not carried again.
        blocking: !isReleased({ category }),
        note: answers.has(p.id) ? answers.get(p.id).note : "not answered by this review",
        status: answers.has(p.id) && answers.get(p.id).cleared ? "resolved" : "open",
        // Whether THIS review answered the finding at all. An ignored finding is
        // not a rowless confirmation: its enumeration stays current, the ledger
        // does not record the review as answering it, and it is never tagged
        // row-by-row (F2 on the third cut of this gate).
        answered: answers.has(p.id),
        // The rows THIS review enumerated for a confirmed-open finding — and
        // only those. A confirmation that names none carries no current rows
        // (so the row-by-row check sees what this review said, never an
        // earlier list); the earlier enumeration rides beside it as
        // `earlierRows`, marked with the cycle it came from, so the fixer and
        // the fact still see it, labelled as not re-confirmed — never as the
        // current mechanism enumeration (F1 on the second cut of this gate).
        ...carriedRowsOf(p, answers.get(p.id)),
        category,
      };
    });
    const stillOpen = carried.filter((p) => p.status === "open");
    // Rule 4 (review finding 2 on the first cut of this gate): an explicit
    // request for changes has to SAY what to change. `changes_requested` with
    // no findings list, with a list the parser cannot read, or with an empty
    // list and no prior finding confirmed open, is a verdict we cannot act on
    // — it is unreadable, and unreadable is a failure for the prior set only
    // (nothing new is admitted), never a pass laundered out of a filter.
    const requestsChanges = !!word && FAIL_WORDS.has(word);
    let unreadable = null;
    if (malformed) {
      unreadable = `${malformed} of ${findingsRaw.length} findings ${malformed === 1 ? "is" : "are"} malformed (not an object with a summary)`;
    } else if (requestsChanges && !findingsRaw) {
      unreadable = `the review said '${word}' but carried no findings list`;
    } else if (requestsChanges && !findingsRaw.length && !stillOpen.length) {
      unreadable = `the review said '${word}' with an empty findings list and no prior finding confirmed open`;
    }
    if (unreadable) {
      return {
        ok: false,
        passed: false,
        verdict: requestsChanges ? "changes_requested" : word || null,
        findings: stillOpen.map((p) => ({ ...p })),
        prior: carried,
        error: `${unreadable} — the verdict is unreadable and fails closed${stillOpen.length ? " for the prior set" : ""}`,
      };
    }
    if (unanswered.length) {
      return {
        ok: false,
        passed: false,
        verdict: "changes_requested",
        findings: stillOpen.map((p) => ({ ...p })),
        prior: carried,
        unanswered: unanswered.map((p) => p.id),
        error:
          `the review ignored prior finding${unanswered.length === 1 ? "" : "s"} ${unanswered.map((p) => p.id).join(", ")}` +
          ` (neither cleared nor confirmed) — counted as changes_requested for the prior set only`,
      };
    }

    // Rules 1 and 2: what the review raised, classified.
    const priorIds = new Set(priorList.map((p) => p.id));
    const fresh = (findingsRaw || [])
      .map((f) => normalizeFinding(f, cycle, raisedById))
      // A reviewer that lists a prior finding again under `findings` (by id)
      // is answering it, not raising it: the prior answer already carries it.
      .filter((f) => !(f.id && priorIds.has(f.id)));
    const findings = [...stillOpen.map((p) => ({ ...p })), ...fresh];
    const blocking = findings.filter((f) => f.blocking);
    // Rule 5: "changes requested" backed only by undemonstrated blocking
    // findings does not block. The contract is demonstrated-only (the
    // decision this gate implements: evidence required, everything else
    // advisory), and the second cut's fail-closed reading of this case —
    // which charged a fix cycle, and at the cap a person, to findings nobody
    // demonstrated — was the goalpost-moving the contract exists to stop
    // (review finding 1 on the third cut). The downgraded findings ride along
    // as advisory: the ledger records them, the fact shows them, and a later
    // review may still demonstrate one by id.
    // …minus the ones released on acceptance grounds, which were not
    // downgraded for want of evidence and are not re-raisable by demonstrating
    // them: counting them here would file the release under rule 5's "rated it
    // blocking and demonstrated nothing" note.
    const undemonstrated = fresh.filter((f) => BLOCKING_SEVERITIES.has(f.severity) && !f.blocking && !f.evidence && !isReleased(f));
    // …and the ones released on ACCEPTANCE grounds rather than for want of
    // evidence: rated blocking (or carried as one) and downgraded because they
    // target mechanism the item never asked for. Named in the note below.
    const released = findings.filter((f) => !f.blocking && isReleased(f) && (BLOCKING_SEVERITIES.has(f.severity) || f.origin === "prior"));
    if (requestsChanges && !blocking.length && undemonstrated.length) {
      return {
        ok: true,
        passed: true,
        verdict: "pass",
        findings,
        prior: carried,
        undemonstrated: undemonstrated.length,
        note:
          `the review said '${word}' and rated ${undemonstrated.length} finding${undemonstrated.length === 1 ? "" : "s"} blocking but demonstrated none of them` +
          ` (no evidence: no command or test named) — recorded as advisory; only a demonstrated blocking finding fails the gate`,
      };
    }
    if (word && PASS_WORDS.has(word) && blocking.length) {
      // A "pass" carrying its own blocking findings is the commonest way a
      // reviewer contradicts itself, and taking the word over the evidence is
      // exactly the laundering this parser exists to prevent. The findings win.
      return {
        ok: true,
        passed: false,
        findings,
        prior: carried,
        verdict: "changes_requested",
        error: `the review said '${word}' while ${blocking.length === 1 ? "a blocking finding stands" : `${blocking.length} blocking findings stand`}`,
      };
    }
    // The mirror: a "changes_requested" with nothing that blocks is a pass
    // with notes — blocking is the only blocking class (rule 1), and the
    // reviewer's word does not outrank the floor either way.
    return {
      ok: true,
      passed: blocking.length === 0,
      findings,
      prior: carried,
      verdict: blocking.length ? "changes_requested" : (word && PASS_WORDS.has(word) ? word : "pass"),
      // The note is the durable record of WHY a request for changes passed
      // (gate-runner splices it into the passed gate's fact), so it names the
      // reason that actually applied: a finding released on acceptance grounds
      // WAS rated blocking and WAS demonstrated, and recording it as
      // "demonstrated nothing" would misfile the exact case this release
      // exists for.
      ...(word && FAIL_WORDS.has(word) && !blocking.length
        ? {
            note:
              `the review said '${word}' but nothing it rated blocking is enforceable` +
              (released.length
                ? `: ${releasedText(released)}` + `${findings.length > released.length ? ", the rest are advisory" : ""}`
                : " (it rated nothing blocking, or demonstrated nothing it rated blocking)") +
              " — advisory findings do not fail the gate",
          }
        : {}),
    };
  }
  return unreadableVerdict(null, "no structured verdict found in the review report");
}

// The released findings, named per category for the pass note. A list holding
// only unrequested mechanism reads exactly as it did before `out-of-repo`
// existed.
function releasedText(released) {
  const mech = released.filter(isUnrequestedMechanism).length;
  const away = released.filter(isOutOfRepo).length;
  return [
    mech ? `${mech} finding${mech === 1 ? "" : "s"} target${mech === 1 ? "s" : ""} mechanism the item's acceptance does not require (${UNREQUESTED_MECHANISM} — deleting it closes ${mech === 1 ? "it" : "them"})` : "",
    away ? `${away} finding${away === 1 ? "" : "s"} can only be closed outside this item's repo (${OUT_OF_REPO} — a re-scope signal for a person, not a fix cycle)` : "",
  ]
    .filter(Boolean)
    .join("; ");
}

// The reviewer's answers to the prior set: `prior` as a list of
// {id, status, note}, or as an object keyed by id. Only a recognized status
// is an answer; an unrecognized one leaves the finding unanswered (rule 3).
function readPriorAnswers(obj, priorList) {
  const answers = new Map();
  const known = new Set(priorList.map((p) => p.id));
  // `category` is the reviewer RECLASSIFYING a carried finding (cycle 0 read
  // it as a defect; by cycle 1 it is plainly a done-condition dispute). Left
  // unstated it is null and the ledger entry keeps the category it has —
  // silence is not a reclassification to the default.
  const put = (id, status, note, rows, category) => {
    const key = String(id || "").trim();
    const s = String(status || "").trim().toLowerCase();
    if (!known.has(key)) return;
    const cat = findingCategory(category);
    if (PRIOR_CLEARED.has(s)) answers.set(key, { cleared: true, note: String(note || "").trim() || "cleared by the review", rows: [], category: cat });
    else if (PRIOR_OPEN.has(s)) answers.set(key, { cleared: false, note: String(note || "").trim() || "confirmed still open by the review", rows: mechanismRows(rows), category: cat });
  };
  const raw = obj.prior !== undefined ? obj.prior : obj.prior_findings;
  if (Array.isArray(raw)) {
    for (const p of raw) {
      if (isPlainObject(p)) put(p.id || p.ref, p.status || p.state || p.verdict, p.note || p.reason || p.summary, priorRowsOf(p), p.category);
    }
  } else if (isPlainObject(raw)) {
    for (const [id, v] of Object.entries(raw)) {
      if (isPlainObject(v)) put(id, v.status || v.state || v.verdict, v.note || v.reason, priorRowsOf(v), v.category);
      else put(id, v, "", null, null);
    }
  }
  return answers;
}

// A CARRIED finding names the mechanism, not the next row (task-spor-review-
// gate-carried-finding-names-the-mechanism-not-the-next-row). The durable-flag
// checklist fixed one mechanism's rows in advance; the general case cannot be
// tabled ahead of time — on the first live rescue, F2 ("an early diagnosis
// does not survive truncation") stayed open through three fix cycles because
// each cycle closed the one harness row the reviewer probed and the reviewer
// named the next (the Claude stream, the Codex stream, a declared harness's
// job file, a declared `report: file` harness), and nobody was asked to
// enumerate the rows. So when a reviewer confirms a prior finding open it may
// list the mechanism's remaining rows (`rows`, strings — the cases one fix
// would have to close together), and once a finding has survived
// ROW_BY_ROW_CARRY fix cycles that list is REQUIRED: a confirmation that
// still names fewer than two rows is recorded as row-by-row on the finding,
// the fact and the fixer's prompt, so the fixer is told to enumerate the rows
// itself instead of closing the next one. Rows are prose for the fixer and
// the fact; nothing else parses them, and the pass/fail protocol is unchanged.
const ROW_BY_ROW_CARRY = 2;
const ROW_CAP = 12;
const ROW_LINE_CAP = 240;

// A carried finding's row fields from the reviewer's answer: `rows` is this
// review's own enumeration (empty when it named none, or when it cleared the
// finding), `earlierRows`/`earlierRowsCycle` the last enumeration an earlier
// review made when this one did not replace it. An answer that enumerates
// anew SUPERSEDES the earlier list — the reviewer just restated the design.
// `answer` is undefined when the finding went UNANSWERED (the review ignored
// it, or could not be read at all): that review said nothing about the
// mechanism, so the entry's row fields are carried exactly as they stood —
// the last enumeration stays current, it is not demoted to history. Only a
// confirmation that names no rows demotes (F2 on the third cut of this gate:
// an ignored finding used to fold like a rowless confirmation).
function carriedRowsOf(p, answer) {
  if (!answer) {
    return {
      rows: mechanismRows(p.rows),
      rowsCycle: Number.isInteger(p.rowsCycle) ? p.rowsCycle : null,
      earlierRows: mechanismRows(p.earlierRows),
      earlierRowsCycle: Number.isInteger(p.earlierRowsCycle) ? p.earlierRowsCycle : null,
    };
  }
  const rows = answer.rows;
  if (answer.cleared) return { rows: [], earlierRows: [], earlierRowsCycle: null };
  if (rows.length) return { rows, earlierRows: [], earlierRowsCycle: null };
  const prior = mechanismRows(p.rows);
  if (prior.length) return { rows: [], earlierRows: prior, earlierRowsCycle: Number.isInteger(p.rowsCycle) ? p.rowsCycle : null };
  const earlier = mechanismRows(p.earlierRows);
  return { rows: [], earlierRows: earlier, earlierRowsCycle: earlier.length && Number.isInteger(p.earlierRowsCycle) ? p.earlierRowsCycle : null };
}

function priorRowsOf(p) {
  for (const key of ["rows", "remaining_rows", "mechanism_rows"]) {
    if (p[key] !== undefined) return p[key];
  }
  return null;
}

// The reviewer's row list as clean strings: non-string / blank entries are
// dropped (never a demonstration of anything), the list and each line capped.
function mechanismRows(raw) {
  const list = Array.isArray(raw) ? raw : typeof raw === "string" && raw.trim() ? [raw] : [];
  return list
    .filter((r) => typeof r === "string" && r.trim())
    .map((r) => r.replace(/\s+/g, " ").trim())
    .map((r) => (r.length > ROW_LINE_CAP ? `${r.slice(0, ROW_LINE_CAP - 1)}…` : r))
    .slice(0, ROW_CAP);
}

// How many fix cycles a finding has survived at `cycle` (a review index):
// opened at cycle 0 and still open at the review after fix 2 is 2. Zero for
// anything with no readable `opened` (a fresh finding, the dirty-tree
// round-trip's `"tree"`).
function carriedFixCycles(f, cycle) {
  if (!f || !Number.isInteger(cycle) || !Number.isInteger(f.opened)) return 0;
  return Math.max(0, cycle - f.opened);
}

// The prior findings a verdict confirmed open ROW-BY-ROW: carried at least
// ROW_BY_ROW_CARRY fix cycles and still answered with fewer than two rows of
// the mechanism. Pure — the runner stamps `rowByRow` from it.
// A finding the review did not answer (`answered: false`) was not confirmed
// row-by-row — it was not confirmed at all; rule 3 already fails that review.
function rowByRowFindings(findings, cycle) {
  return (findings || []).filter(
    // `blocking !== false` for the same reason the other two guards exist: the
    // tag means "a BLOCKING finding was carried twice and answered with one
    // row", and the refusal's detail and the maintenance guidance are read
    // that way. A finding this review released — reclassified unrequested
    // mechanism, so it no longer blocks — was not answered row-by-row; it was
    // answered by "delete the mechanism".
    (f) => f && f.origin === "prior" && f.status === "open" && f.answered !== false && f.blocking !== false && carriedFixCycles(f, cycle) >= ROW_BY_ROW_CARRY && mechanismRows(f.rows).length < 2
  );
}

// A finding is one of TWO things, and they are answered differently
// (task-spor-review-gate-item-done-condition-vs-implementer-conclusion):
//
//   - `correctness` — the change is WRONG: a defect, silent data loss, a
//     contract break. A fixer fixes it.
//   - `unmet-condition` — the change is not wrong, it does not do what the
//     WORK ITEM ASKED: its stated done condition is unmet (a measured bar the
//     result misses, a deliverable that was not attempted). A fixer does not
//     "fix" that — it either makes a fresh attempt at the condition, or a
//     person re-scopes the item.
//
// The distinction is not decoration. The first run to hit it burned all three
// fix cycles and a rescue on ONE carried finding: the reviewer correctly held
// the item's literal done condition (a classifier prompt inside a 6% budget)
// while each fix cycle asserted the failure more firmly — a README verdict, a
// test pinning the miss, a second measurement read as "the rate is real" —
// and none re-attempted it. The rescue met the condition in one materially
// different revision. Read as a correctness defect, the ledger showed a bug
// carried four cycles; read as an unmet condition it is a SCOPE DISPUTE, which
// terminates in a fresh attempt or a person's re-scope, never in more
// evidence. So the category is asked for in the verdict, rides the ledger, and
// once such a finding has been carried UNMET_CONDITION_CARRY fix cycles the
// runner stops spending the budget on it and hands the refusal to the rescue
// lane or the person (`unmetConditionFindings`). Categories are prose for the
// prompts and a tag for the record: pass/fail is decided exactly as before —
// an unmet condition blocks on the same demonstrated-only terms as anything.
//
// A THIRD category bounds the mirror failure — a reviewer and a fixer growing
// mechanism the item never asked for
// (task-spor-factory-review-gate-fix-cycles-grow-unrequested-mechanism). The
// run that named it asked for selection guidance plus a mid-task rule in a
// skill, docs only; the initial diff met that. Every one of the three fix
// cycles was then spent on findings against a derived sibling-id scheme the
// FIX CYCLES had introduced — retry durability, the concurrency of the sibling
// write, the injectivity of the derived id, its length limit — each cycle
// adding the surface the next review attacked, and the rescue closed it by
// REMOVING that surface (a hashed fixed-length id) rather than hardening it
// again. Every one of those findings was legitimate about the mechanism and
// each cleared the introduced-by-fix floor, which is exactly why the floor did
// not stop them: they were true of code that should not have existed.
//   - `unrequested-mechanism`: the finding is a defect in mechanism the work
//     item's acceptance does not require, and REMOVING that mechanism would
//     also satisfy the finding. That last clause is the whole test — it is
//     what separates "this surface should not be here" from "this change is
//     wrong", and a reviewer that cannot say it should file `correctness`.
// Such a finding is recorded ADVISORY, never blocking, at both doors: a fresh
// one never blocks (`normalizeFinding`) and never enters a later review's
// prior set, and a carried one RECLASSIFIED to it by a `prior` answer goes
// advisory on the ledger, which is the escape valve for a loop already
// running. The mechanism is not thereby blessed — it rides the fact and the
// fixer's prompt, which asks for it to be DELETED rather than extended — but
// it can no longer spend a fix cycle, and an item whose acceptance is met
// lands instead of escalating on surface its own fixes grew.
//
// A FOURTH category is the re-scope signal
// (task-spor-factory-review-gate-cross-repo-acceptance-is-rescope-not-
// blocking). The run that named it held F1 open through three cycles and a
// rescue because the item's acceptance — the hosted sign-off card shows the
// diff — could only be met in the sibling spor-server repo: the review was
// right that the condition was unmet, and no fix cycle in THIS repo could ever
// meet it, so every cycle restated the same scope dispute.
//   - `out-of-repo`: the condition or defect is real, but its remediation lies
//     WHOLLY outside the repo the item is stamped to — another repo, a deploy,
//     a tenant setting. The test is the mirror of unrequested mechanism's: if
//     ANY change in this repo could close it, it is not this category.
// It is RELEASED exactly as unrequested mechanism is (`isReleased`, both doors
// and the ledger): recorded advisory, carried on the fact as `[…, out-of-repo]`
// with the sibling named, never a fix cycle — a fixer cannot address it by
// construction — and never re-raisable by demonstrating it. The fixer is told
// to leave it alone; the person reading the fact owns the split.
const FINDING_CATEGORIES = Object.freeze(["correctness", "unmet-condition", "unrequested-mechanism", "out-of-repo"]);
const UNMET_CONDITION = "unmet-condition";
const UNREQUESTED_MECHANISM = "unrequested-mechanism";
const OUT_OF_REPO = "out-of-repo";
const CORRECTNESS = "correctness";
// The spellings a reviewer reaches for when it means "the item asked for
// something this does not do".
const UNMET_CONDITION_WORDS = new Set([
  "unmet-condition",
  "unmet",
  "unmet-done-condition",
  "done-condition-unmet",
  "done-condition",
  "condition-unmet",
  "condition",
  "scope",
  "scope-dispute",
  "re-scope",
]);
// …the spellings it reaches for when it means "this defect is in mechanism the
// item never asked for, and deleting that mechanism would close it". Disjoint
// from the set above on purpose: `scope` and `scope-dispute` already mean the
// done-condition dispute, so the creep spelling here is `scope-creep`.
const UNREQUESTED_MECHANISM_WORDS = new Set([
  "unrequested-mechanism",
  "unrequested",
  "unasked-mechanism",
  "unasked",
  "unrequested-surface",
  "out-of-acceptance",
  "beyond-acceptance",
  "scope-creep",
  "gold-plating",
  "gold-plate",
]);
// …the spellings it reaches for when it means "this is real, and no change in
// this repo can close it". `re-scope`/`scope` stay the done-condition dispute's
// (above): a re-scope the reviewer cannot place outside the repo is still a
// dispute a person settles, so only spellings that SAY "another repo" land here.
const OUT_OF_REPO_WORDS = new Set([
  "out-of-repo",
  "outside-repo",
  "other-repo",
  "cross-repo",
  "sibling-repo",
  "another-repo",
  "out-of-repo-scope",
  "rescope-out-of-repo",
  "rescope-cross-repo",
]);
// Deliberately NOT in that set: `self-inflicted`. It is the natural English
// for "my own fix caused this" — which is `introduced_by_fix: true`, the
// qualifier that makes a fix-cycle finding BLOCKING — not for "the item never
// asked for this". A word in no set costs nothing (it reads as no statement at
// all); a word in the wrong one would pass a demonstrated fix-introduced
// regression as advisory.
// …and the ones it reaches for when it means "this is wrong". All three sets are
// matched EXACTLY, and anything in none of them is read as no statement at all
// rather than as `correctness`: the verdict shape shows `category` as
// `"correctness|unmet-condition|unrequested-mechanism"`, and a reviewer that echoes the unfilled
// template — or writes a category nobody taught this function — must not
// thereby RECLASSIFY a carried finding the ledger already records as a
// done-condition dispute (F2's fix on the fourth cut of this gate would
// otherwise have re-opened F1's hole through the prompt). Every caller still
// resolves an unstated category itself, and both resolutions are unchanged: a
// fresh finding takes `correctness` (`normalizeFinding`), a prior answer that
// says nothing leaves the ledger entry's category alone.
const CORRECTNESS_WORDS = new Set([
  "correctness",
  "correct",
  "bug",
  "defect",
  "data-loss",
  "silent-data-loss",
  "contract",
  "contract-break",
  "contract-violation",
  "regression",
]);
// The category a reviewer stated, or null when it stated none (or stated
// something unreadable) — see the two sets above.
function findingCategory(raw) {
  const t = String(raw === undefined || raw === null ? "" : raw).trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (!t) return null;
  if (UNMET_CONDITION_WORDS.has(t)) return UNMET_CONDITION;
  if (UNREQUESTED_MECHANISM_WORDS.has(t)) return UNREQUESTED_MECHANISM;
  if (OUT_OF_REPO_WORDS.has(t)) return OUT_OF_REPO;
  return CORRECTNESS_WORDS.has(t) ? CORRECTNESS : null;
}

// The one predicate the advisory fold is decided on, so the fresh-finding
// door (`normalizeFinding`), the carried-finding door (`parseReviewVerdict`)
// and the ledger (`applyReviewToLedger`) can never disagree about which
// findings stop blocking.
function isUnrequestedMechanism(f) {
  return categoryOf(f) === UNREQUESTED_MECHANISM;
}

function isOutOfRepo(f) {
  return categoryOf(f) === OUT_OF_REPO;
}

// The categories RELEASED on acceptance grounds — recorded advisory however
// well demonstrated, never carried as a prior, never upgradable by id. The
// one predicate every door reads, so a category added here is released at all
// of them at once rather than at the sites that spelled one category out.
function isReleased(f) {
  const c = categoryOf(f);
  return c === UNREQUESTED_MECHANISM || c === OUT_OF_REPO;
}

// Why a released finding rated blocking does not block, as the note and the
// fact carry it — one per released category.
function releaseNote(f) {
  return isOutOfRepo(f)
    ? `rated blocking against a condition whose remediation lies wholly outside this item's repo (${OUT_OF_REPO}) — no fix cycle here can close it, so it is recorded as advisory: a re-scope signal for a person, never a blocking condition`
    : `rated blocking against mechanism the item's acceptance does not require (${UNREQUESTED_MECHANISM}) — removing that mechanism closes it, so it is recorded as advisory rather than fixed by extension`;
}

// A finding's category as the prompts and the fact TAG it: the default reads
// as nothing (every finding would carry it), anything else is named. One
// helper so a category added to the vocabulary shows up everywhere the tag is
// rendered rather than only at the sites that spelled `unmet-condition` out.
function categoryTag(f) {
  const c = categoryOf(f);
  return c === CORRECTNESS ? "" : `, ${c}`;
}

// A finding's category as the ledger and the prompts read it: a legacy entry
// (a ledger folded before categories existed, replayed by a resumed pipeline)
// carries none and reads as `correctness`.
function categoryOf(f) {
  return findingCategory(f && f.category) || CORRECTNESS;
}

// How many fix cycles an UNMET-CONDITION finding may be carried before the
// runner stops dispatching fixes at it. Two: the first confirmation is the
// reviewer holding the bar (the fixer may simply not have attempted it), the
// second says the fixer and the reviewer disagree about what the item asks —
// and a third fix cycle spent restating the same conclusion is the pattern
// this exists to stop. The refusal then goes where a scope dispute belongs:
// the rescue lane if the factory declares one, else the human escalation.
const UNMET_CONDITION_CARRY = 2;

// The prior findings a verdict confirmed open as an UNMET DONE CONDITION for
// the UNMET_CONDITION_CARRY'th time: the scope dispute the runner short-
// circuits on rather than spending its last fix cycle asserting it again.
// Pure — the runner reads `noRetry` off it.
// The same two guards `rowByRowFindings` keeps, for the same reasons: a
// finding the review did not ANSWER (`answered: false` — ignored under rule 3,
// or a verdict that could not be read) was not confirmed at all, so it is
// never the reviewer holding a bar twice; and only a `prior` entry counts,
// since a fresh finding has been carried nothing.
function unmetConditionFindings(findings, cycle) {
  return (findings || []).filter(
    (f) => f && f.origin === "prior" && f.status === "open" && f.answered !== false && categoryOf(f) === UNMET_CONDITION && carriedFixCycles(f, cycle) >= UNMET_CONDITION_CARRY
  );
}

// One raised finding, classified against rules 1 and 2. `blocking` is the
// decided predicate; `note` says why a declared-blocking finding did not
// qualify, so the fact and the fixer both see the downgrade rather than a
// silent disappearance.
// What counts as evidence: a non-empty STRING naming what was run. A boolean
// `true`, a number, an object, or a bare affirmation ("yes", "true", "n/a")
// is not a demonstration — it used to be stringified and pass the `!evidence`
// check (review finding 2 on the third cut), which made `evidence: true` a
// one-token key to the blocking floor.
const EVIDENCE_NOISE = new Set(["true", "yes", "y", "ok", "done", "n/a", "na", "none", "null", "undefined", "-", "tbd", "todo", "see above", "as above"]);
function evidenceText(f) {
  for (const key of ["evidence", "reproduction", "repro", "demonstrated_by"]) {
    const v = f[key];
    if (typeof v !== "string") continue;
    const t = v.trim();
    if (!t || EVIDENCE_NOISE.has(t.toLowerCase())) continue;
    return t;
  }
  return "";
}

function normalizeFinding(f, cycle, raised = new Map()) {
  const severity = String(f.severity || "").trim().toLowerCase() || "unspecified";
  const evidence = evidenceText(f);
  const raisedById = raised instanceof Map ? raised : new Map([...(raised || [])].map((id) => [id, {}]));
  const introducedRaw = f.introduced_by_fix !== undefined ? f.introduced_by_fix : f.caused_by_fix !== undefined ? f.caused_by_fix : f.introduced;
  const introduced = introducedRaw === true || String(introducedRaw || "").trim().toLowerCase() === "true" || String(introducedRaw || "").trim().toLowerCase() === "yes";
  // What KIND of finding this is (`correctness` / `unmet-condition`), as the
  // reviewer stated it. `stated` is kept apart from the resolved value: an
  // upgrade of an earlier entry inherits that entry's category when this
  // review says nothing, rather than resetting it to the default.
  const stated = findingCategory(f.category !== undefined ? f.category : f.finding_category);
  const out = {
    id: String(f.id || f.ref || "").trim() || null,
    severity,
    category: stated || CORRECTNESS,
    file: String(f.file || f.path || "").trim(),
    summary: String(f.summary || f.title || f.description || "").trim(),
    evidence,
    introduced,
    origin: "new",
    status: "open",
    blocking: false,
    note: null,
  };
  // Naming an earlier undemonstrated finding by id is an UPGRADE only if it
  // is the same finding: the ledger entry's file (when it has one) must match.
  // Otherwise the id is a name borrowed for a different defect — a way past
  // the introduced-by-fix floor, and a corruption of the ledger's identity
  // (review finding 3 on the third cut) — so it is stripped and the finding is
  // read as the new one it is. A genuine upgrade takes its identity FROM the
  // ledger (file and summary), keeping the reviewer's wording as a restatement.
  let upgrade = null;
  if (out.id && raisedById.has(out.id)) {
    const entry = raisedById.get(out.id) || {};
    const entryFile = String(entry.file || "").trim();
    if (entryFile && out.file && entryFile !== out.file) {
      out.note = `named ${out.id} but describes ${out.file}, not ${entryFile} — not an upgrade of that finding; read as a new one`;
      out.id = null;
    } else {
      upgrade = entry;
      if (entry.summary && out.summary !== entry.summary) out.restated = out.summary;
      if (entry.summary) out.summary = entry.summary;
      if (entryFile) out.file = entryFile;
      if (!stated) out.category = categoryOf(entry);
    }
  }
  if (!BLOCKING_SEVERITIES.has(severity)) return out;
  // The acceptance floor, checked before evidence because it holds however
  // well the finding is demonstrated: a defect in mechanism the item never
  // asked for, which deleting that mechanism would close, is real and is
  // still not what this gate spends a fix cycle on. It rides the fact and the
  // fixer's prompt as advisory, where the answer asked for is deletion.
  if (isReleased(out)) {
    out.note = [out.note, releaseNote(out)]
      .filter(Boolean)
      .join("; ");
    return out;
  }
  if (!evidence) {
    out.note = [out.note, "rated blocking without evidence (no command or test demonstrated it) — recorded as advisory"].filter(Boolean).join("; ");
    return out;
  }
  if (cycle > 0 && !introduced && !upgrade) {
    out.note = [out.note, "rated blocking on a fix cycle but not introduced by the fix — a finding available at the first review does not move the goalposts; recorded as advisory"].filter(Boolean).join("; ");
    return out;
  }
  if (cycle > 0 && !introduced) out.note = "raised undemonstrated on an earlier cycle, now demonstrated — counts as raised then, not as a goalpost";
  out.blocking = true;
  return out;
}

// --- the rescue report ------------------------------------------------------

// Read a rescue agent's STRUCTURED diagnosis out of its final report — in
// code, like a review verdict. The contract asked of the rescue is one fenced
// ```json block:
//
//   {"diagnosis": "what went wrong, in a sentence or two",
//    "category": "reviewer-drift" | "real-defect" | "stale-premise" | "environment",
//    "fixed": true | false,
//    "filed": ["task-…"]}
//
// Nothing here decides a verdict: whatever the rescue says, the runner re-runs
// the gates on the tree it left and reads the outcome from the run record.
// This read only feeds the escalation body (the diagnosis it opens with) and
// the rescue fact (what the rescue filed). So it is deliberately TOLERANT —
// the LAST json fence carrying a `diagnosis` wins, a bare object is accepted,
// an unknown category reads `unknown` — and an unreadable report is
// `ok: false` with whatever prose could be salvaged, never a failure of the
// pipeline: a rescue that fixed the tree and forgot the block still gets its
// fix judged.
function parseRescueReport(text) {
  const raw = String(text || "");
  const candidates = [];
  FENCE_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(raw)) !== null) {
    if ((m[1] || "").toLowerCase() === "json") candidates.push(m[2]);
  }
  if (!candidates.length) {
    const first = raw.indexOf("{");
    const last = raw.lastIndexOf("}");
    if (first >= 0 && last > first) candidates.push(raw.slice(first, last + 1));
  }
  for (const src of candidates.reverse()) {
    let obj = null;
    try {
      obj = JSON.parse(src);
    } catch {
      continue;
    }
    if (!isPlainObject(obj)) continue;
    const diagnosis = String(obj.diagnosis || obj.summary || "").replace(/\s+/g, " ").trim();
    if (!diagnosis) continue;
    const cat = String(obj.category || obj.cause || "").trim().toLowerCase().replace(/[\s_]+/g, "-");
    const fixedRaw = obj.fixed !== undefined ? obj.fixed : obj.landed;
    const filed = arr(obj.filed !== undefined ? obj.filed : obj.tasks).filter((id) => /^[a-z0-9][a-z0-9-]*$/.test(id));
    return {
      ok: true,
      diagnosis,
      category: RESCUE_CATEGORIES.includes(cat) ? cat : "unknown",
      fixed: fixedRaw === true || String(fixedRaw || "").trim().toLowerCase() === "true" || String(fixedRaw || "").trim().toLowerCase() === "yes",
      filed,
    };
  }
  // No structured block: keep the tail of the prose as the diagnosis so the
  // escalation still says what the rescue thought, marked as unread.
  const tail = raw.replace(/\s+/g, " ").trim();
  return {
    ok: false,
    diagnosis: tail ? (tail.length > 600 ? `…${tail.slice(-599)}` : tail) : "",
    category: "unknown",
    fixed: false,
    filed: [],
    error: tail ? "no structured diagnosis (fenced json with a `diagnosis`) in the rescue report" : "the rescue left no report",
  };
}

// --- no-code outcomes -------------------------------------------------------

// A run that finds its item's PREMISE stale legitimately ends with an empty
// diff (task-spor-factory-no-code-outcome-convention). The first live case
// (2026-09-02, task-spor-queue-api-offset-paging, run 0b1b5dd2) did the work
// the item actually needed — read the server half, found it already shipped,
// recorded that as an artifact, re-stamped the task to the client repo — and
// committed nothing, which is correct. The review gate cannot tell that from a
// run that did nothing, so it fails closed on the empty diff and pages a
// person (§10.4, issue-spor-review-gate-empty-diff-vacuous-pass). That refusal
// is right in the absence of any other signal; what was missing was the
// signal.
//
// So a run may DECLARE a no-code outcome, and the runner CHECKS the claim
// against the graph — never takes it (dec-spor-gates-enforced-in-code-factory-
// is-data). The declaration has two halves and needs both:
//
//   - the fixed line the worker contract prescribes, first in the final report
//     (`SCOPED: <outcome> <resolver-id> — <why>`), which binds the claim to
//     THIS RUN. A node alone could not: a scoping artifact an EARLIER run left
//     on the item would then launder a later run that did nothing into the
//     same route.
//   - the node it names, carrying `outcome: <the same word>`, which is the
//     durable half a person reads later — and, in remote mode, the only way to
//     find it at all (`GET /v1/nodes/{id}` carries `resolution` and
//     `superseded_by`, never a general inbound-edge list, so the runner cannot
//     go looking for a declaring node it was not handed).
//
// Neither half is a bypass: what routes the pipeline is the EVIDENCE below,
// read off the graph.
//
// What this check IS and IS NOT. It is a CONFORMANCE check, not an anti-forgery
// one, and it cannot be otherwise: an agent has write access to the graph, so
// every fact below is ultimately a write it could make. What the checks buy is
// that none of them is free and none is a side effect of being gated — each is
// a deliberate, consequential, auditable write that a run which did nothing has
// no reason to make, and every one of them is named in the `art-gate-scoping-…`
// fact for a person to read later. That is the whole difference from the status
// quo, where an empty diff carried NO signal at all and a correct scoping was
// indistinguishable from a run that did nothing.
//
// So the checks are chosen to exclude the writes that ARE free:
//   - "the item reads resolved" is not evidence: a live resolving edge is the
//     PRECONDITION for being gated at all (`shouldGate`), so every gated run
//     already has one, and accepting it would route the exact "resolved with
//     nothing behind it" run the empty-diff refusal names in its own text.
//   - a supersession asserted by the DECLARING NODE is not evidence either: the
//     resolver is the one node the route already requires, so `art-x supersedes
//     task-a` rides along on a write that had to happen anyway — and locally it
//     is the same fact twice, since a `supersedes` edge is how the graph indexes
//     supersession in the first place.
// What is left — the item re-stamped to another repo, a supersession asserted
// by some OTHER node, and (for the two FINDING outcomes) a node that EXISTS and
// is named as what made the item stale — is a separate deliberate write per
// claim. A determined agent can still author those; the residual is accepted
// and stated in WORKERS.md §10.11 rather than papered over. Anything unproven
// falls through to the empty-diff refusal exactly as before.
const NO_CODE_OUTCOMES = Object.freeze(["rescoped", "premise-stale", "duplicate"]);

// The synthetic gate id the route files its fact under. RESERVED: a factory
// declaring a gate of this id would mint a colliding `art-gate-scoping-…` id
// for the same run, and a remote `if_exists: skip` write would then let one
// verdict silently adopt the other's node — so `normalizeGate` refuses it.
const NO_CODE_GATE_ID = "scoping";

// The synthetic gate id the candidate-submission check (§3.4, §4.2 I3/I3a)
// files its refusal under, for the same collision reason as NO_CODE_GATE_ID.
const CANDIDATE_GATE_ID = "candidate";

// Edges that count as "the resolver is about this item", and the ones that
// count as "and here is what it found". The second set is narrow on purpose:
// a `relates-to` to some node is not a finding, it is a mention.
const NO_CODE_ITEM_EDGES = Object.freeze(["resolves", "answers", "relates-to", "derived-from", "supersedes"]);
const NO_CODE_FOUND_EDGES = Object.freeze(["derived-from", "supersedes"]);
// How many "what it found" targets are offered for a read-back. A resolver
// naming a dozen things is not naming one, and each entry is a graph round
// trip. The cap lives HERE, not in the runner, so the refusal message can
// never name a candidate the check did not actually test.
const NO_CODE_FOUND_READS = 4;

// The same markdown-wrapper tolerance dispatch-terminal.js's DECLINE_RE has:
// a harness may bold the line or make it a heading, and that is still the
// fixed form; a "scoped" appearing later in the prose is not.
const NO_CODE_LINE_RE = /^\s*(?:#{1,6}\s*)?(?:\*\*|__|`)?\s*SCOPED\s*(?:\*\*|__|`)?\s*[:—–-]\s*(.+?)\s*$/;
// The separator must be SPACE-DELIMITED. Without the `\s+` the id group gives
// back characters so a hyphen INSIDE the id reads as the separator, and
// `SCOPED: rescoped art-scoping-foo the premise is stale` parses as resolver
// `art-scoping` — a refusal naming an id the run never wrote, or worse, a
// route taken on the wrong node.
const NO_CODE_BODY_RE = /^([A-Za-z][A-Za-z-]*)\s+([a-z0-9][a-z0-9-]*)(?:\s+[—–-]\s*(.*))?$/;

// Read the fixed form off a run's final report. Returns null when the report
// makes no such claim at all (the overwhelming case — nothing to check), and
// `{ok: false, error}` when the line IS there but unreadable, so the pipeline
// can say "you declared a no-code outcome and it did not parse" rather than
// silently falling back to the bare empty-diff refusal.
function parseNoCodeReport(reportText) {
  const first = String(reportText || "").split(/\r?\n/).find((l) => l.trim());
  if (!first) return null;
  const m = NO_CODE_LINE_RE.exec(first);
  if (!m) return null;
  // Strip a markdown wrapper on EITHER side of the colon: `**SCOPED:** …`
  // puts it after, where DECLINE_RE's shape does not reach, and here the rest
  // of the line has to PARSE rather than being kept as free text.
  const rest = m[1].replace(/^\s*(?:\*\*|__|`)+\s*/, "").replace(/(?:\*\*|__|`)+\s*$/, "").trim();
  const parts = NO_CODE_BODY_RE.exec(rest);
  if (!parts) {
    return { ok: false, error: "the `SCOPED:` line does not read as `SCOPED: <outcome> <resolver-id> — <why>`", outcome: null, resolver: null, reason: "" };
  }
  const outcome = parts[1].toLowerCase();
  if (!NO_CODE_OUTCOMES.includes(outcome)) {
    return { ok: false, error: `'${outcome}' is not a declared no-code outcome (${NO_CODE_OUTCOMES.join(", ")})`, outcome: null, resolver: parts[2], reason: (parts[3] || "").trim() };
  }
  return { ok: true, outcome, resolver: parts[2], reason: (parts[3] || "").trim() };
}

const edgesOf = (node) => (node && Array.isArray(node.edges) ? node.edges : []).filter((e) => e && e.type && e.to);
const hasEdge = (node, types, to) => edgesOf(node).some((e) => types.includes(String(e.type).toLowerCase()) && String(e.to) === to);

// Which ids a `premise-stale`/`duplicate` claim could be naming as what it
// found — every `derived-from`/`supersedes` target that is neither the item
// nor the resolver itself. The runner reads these back (a declared target that
// does not exist on the graph is a dangling edge, which the write door accepts
// and which proves nothing) and hands them to the check below; the two halves
// live apart so the check stays pure. Bounded by the caller.
function noCodeFoundCandidates({ nodeId, resolver }) {
  const self = new Set([String(nodeId || ""), String((resolver && resolver.id) || "")]);
  const out = [];
  for (const e of edgesOf(resolver)) {
    if (!NO_CODE_FOUND_EDGES.includes(String(e.type).toLowerCase())) continue;
    const to = String(e.to);
    if (self.has(to) || out.includes(to)) continue;
    out.push(to);
    if (out.length >= NO_CODE_FOUND_READS) break;
  }
  return out;
}

// A caller-supplied `nodes` map is data, and a node id (`[a-z0-9][a-z0-9-]*`)
// can spell `constructor` — so every lookup is an OWN-key one. Without this a
// `derived-from: constructor` onto a node nobody ever wrote reads as present
// and satisfies the existence check that exists to refuse exactly that.
const readNode = (nodes, id) => (id && Object.prototype.hasOwnProperty.call(nodes || {}, id) ? nodes[id] || null : null);

// Every superseder id a `superseded_by` value names, whatever spelling it
// arrived in: a bare id, a list of ids, or the server's enrichment OBJECT
// (`{by, title, date, note}` — API.md §3; `{id}` read too). Reading only a
// string here is how a real third-party supersession came back as "nothing
// supersedes it" (issue-spor-scoped-duplicate-outcome-check-misses-supersedes-
// then-empty-bundle-escalates): the object collapsed to null on the way in.
function supersederIds(value) {
  const out = [];
  for (const v of Array.isArray(value) ? value : [value]) {
    const id = v && typeof v === "object" ? v.by || v.id || "" : v;
    const s = String(id || "").trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}

// Does a declared no-code outcome CHECK OUT? Pure: every input has already
// been read (the claim off the run's report, the nodes off the graph), and the
// answer is a verdict on them. `ok: false` always names what was missing,
// because that reason is what the fall-through refusal shows a person.
//
// `nodes` is what the caller managed to read, keyed by id — a missing or null
// entry means "not on the graph (or unreadable)", which is always the
// fail-closed reading.
//
// `claimedRepo` is the repo stamp the item carried when this pipeline claimed
// it — the "before" value the re-stamp branch compares against, which is also
// what keeps that branch RUN-RELATIVE: a re-stamp cannot satisfy it twice (the
// next pipeline claims the item under the repo the first moved it to).
function verifyNoCodeOutcome({ nodeId, claim, nodes = {}, claimedRepo = null }) {
  const id = String(nodeId || "");
  if (!claim) return { ok: false, reason: "the run declared no no-code outcome" };
  if (!claim.ok) return { ok: false, reason: claim.error };
  const outcome = claim.outcome;
  const resolver = readNode(nodes, claim.resolver);
  if (!resolver) return { ok: false, reason: `the declared resolver \`${claim.resolver}\` could not be read from the graph` };
  const resolverId = resolver.id || claim.resolver;
  const declared = String(resolver.outcome || "").trim().toLowerCase();
  if (!declared) return { ok: false, reason: `\`${resolverId}\` carries no \`outcome:\` — a no-code outcome is declared on the resolver node, not only in the report` };
  if (declared !== outcome) return { ok: false, reason: `\`${resolverId}\` declares \`outcome: ${declared}\`, but the report claims '${outcome}'` };
  if (!hasEdge(resolver, NO_CODE_ITEM_EDGES, id)) {
    return { ok: false, reason: `\`${resolverId}\` carries no ${NO_CODE_ITEM_EDGES.join("/")} edge to ${id} — it is not a resolver for this item` };
  }

  // The item has to have MOVED, and by a write the run could not have made ON
  // ITS OWN. Two things are deliberately NOT movement:
  //   - "the item reads resolved": a live resolving edge is the PRECONDITION
  //     for being gated (see the header above), so every gated run has one.
  //   - a supersession by the DECLARING NODE itself: the resolver is the one
  //     node the run certainly authored, so `art-x supersedes task-a` is one
  //     self-write, exactly as free as the resolving edge — and locally it is
  //     the same fact, since the graph's `supersededBy` index is fed by any
  //     node's own `supersedes` edge, the resolver's included.
  // What is left is a re-stamp (the item now belongs to another repo, which is
  // what the worker contract asks for) or a supersession asserted by some
  // OTHER node.
  const item = readNode(nodes, id);
  if (!item) return { ok: false, reason: `${id} itself could not be read from the graph, so nothing can be said about where the scoping left it` };
  const repoNow = String(item.repo || "").trim();
  const repoWas = String(claimedRepo || "").trim();
  // Every node the caller found superseding this item, string or list: the
  // question is "is there one OTHER than the node this run declared", which a
  // single winner cannot answer where two nodes supersede one item.
  const supersededBy = supersederIds(item.superseded_by);
  const restamped = repoNow && repoWas && repoNow !== repoWas ? `re-stamped from repo '${repoWas}' to '${repoNow}'` : null;
  const byOther = supersededBy.find((x) => x !== resolverId) || null;
  const superseded = byOther ? `superseded by ${byOther}` : null;
  // `rescoped` is a MOVE and only a move: the item belongs to another repo now.
  // A supersession is a different claim, and the two outcomes that make it
  // (`premise-stale`, `duplicate`) also have to name what they found.
  const moved = outcome === "rescoped" ? restamped : restamped || superseded;
  if (!moved) {
    return {
      ok: false,
      reason:
        `${id} is unchanged: its repo still reads '${repoNow || "(none)"}'${repoWas ? ` (claimed under '${repoWas}')` : ""}` +
        `${outcome === "rescoped" ? "" : `, and ${supersededBy.length ? `the only thing superseding it is \`${supersededBy.join("`, `")}\`, the very node this run declared` : "nothing supersedes it"}`}` +
        ` — a '${outcome}' outcome has to ${outcome === "rescoped" ? "re-stamp the item to the repo that owns it" : "re-stamp the item or have another node supersede it"}` +
        ", and being resolved is what got this run gated in the first place",
    };
  }

  // ...and for the two outcomes that are a FINDING about the item rather than
  // a move, the resolver has to name what it found — a node that EXISTS. An
  // edge onto an id nobody ever wrote is a dangling edge, which the graph
  // accepts by design and which demonstrates nothing.
  let found = null;
  if (outcome === "premise-stale" || outcome === "duplicate") {
    const candidates = noCodeFoundCandidates({ nodeId: id, resolver });
    found = candidates.find((c) => readNode(nodes, c)) || null;
    if (!found) {
      return {
        ok: false,
        reason: candidates.length
          ? `\`${resolverId}\` names ${candidates.map((c) => `\`${c}\``).join(", ")} as what it found, and no such node is on the graph`
          : `\`${resolverId}\` names nothing it found: a '${outcome}' outcome needs a ${NO_CODE_FOUND_EDGES.join("/")} edge to the node that makes the item stale`,
      };
    }
  }

  return {
    ok: true,
    outcome,
    resolver: resolverId,
    found,
    detail:
      `the run declared \`${outcome}\` and it checks out: \`${resolverId}\` declares it, links ${id}` +
      `${found ? `, and names \`${found}\` as what it found` : ""}` +
      `; ${id} was ${moved}; the branch carries no committed change, and none was owed` +
      `${claim.reason ? ` — ${claim.reason}` : ""}`,
  };
}

// --- stale premise (a landed item, dispatched anyway) ----------------------

// A SIBLING of the no-code outcome above, for the case where nobody had to
// declare anything: the item's OWN `commits:` stamps — recorded before this
// pipeline ever ran, typically by a DIFFERENT task's fix that happened to
// touch the same code — are already ancestors of the trusted ref. The first
// live case (2026-09-05, issue-spor-codex-handshake-stub-reads-job-after-
// abandon-unlink, run b000ee69): the issue's `commits:` named spor 0efea66,
// landed on main as part of task-spor-queue-api-offset-paging's own fix, so
// the branch this run cut for the issue carried nothing to add — an empty
// diff with no run-authored claim behind it at all. The review gate failed
// closed on the empty diff (correctly, absent a signal) and the rescue lane
// had to re-derive by hand what the graph already recorded.
//
// This needs no declaration because it isn't the run's claim to make: the
// evidence — the stamps and their ancestry — predates the run entirely, so
// there is nothing for a run to launder by asserting it. It is also why this
// check does not require a `commits:` list to be EMPTY the way the no-code
// route tolerates: an item with no stamps at all has made no claim that
// something already covered it, so the check only ever fires on a non-empty,
// fully-landed list (`commitsLanded.checked` is what was actually verifiable
// — a malformed or cross-repo stamp is silently excluded from it, never
// counted as landed).
function verifyStalePremise({ nodeId, commitsLanded }) {
  if (!commitsLanded || !commitsLanded.known) {
    return { ok: false, reason: `${nodeId}'s recorded commits could not be checked against the trusted ref` };
  }
  if (!commitsLanded.checked || !commitsLanded.checked.length) {
    return { ok: false, reason: `${nodeId} carries no commits: stamps this checkout can verify` };
  }
  if (!commitsLanded.landed) {
    const unlanded = commitsLanded.unlanded || [];
    return {
      ok: false,
      reason: `${nodeId}'s recorded commit${commitsLanded.checked.length === 1 ? "" : "s"} (${commitsLanded.checked.join(", ")}) ` +
        `${unlanded.length ? `not all land on the trusted ref (${unlanded.join(", ")} do not)` : "could not be confirmed as ancestors of the trusted ref"}`,
    };
  }
  const plural = commitsLanded.checked.length === 1 ? "" : "s";
  return {
    ok: true,
    outcome: STALE_PREMISE_OUTCOME,
    detail:
      `${nodeId}'s recorded commit${plural} (${commitsLanded.checked.join(", ")}) ${plural ? "are" : "is"} already an ancestor of the trusted ref, ` +
      `and the branch carries no committed change against it — the premise was stale before this run was dispatched, and nothing was left to do`,
  };
}

// The outcome label a stale-premise verdict carries, alongside the declared
// ones in NO_CODE_OUTCOMES — kept distinct (not appended to that list) since
// nothing ever DECLARES it; parseNoCodeReport never has to recognize it.
const STALE_PREMISE_OUTCOME = "already-landed";

// --- the finding ledger -----------------------------------------------------

// The running record of every finding a gate's cycles raised, in one place:
// what was raised when, what cleared it, what still stands. Pure data, folded
// by `applyReviewToLedger` after every verdict, and:
//   - its OPEN BLOCKING entries are the `prior` set the next review must answer;
//   - it is what the art-gate fact records, so the rescue lane and /spor:factory
//     telemetry can read convergence per gate without re-reading every report.
// Ids are `F<n>`, assigned in the order findings were first raised and never
// reused, so a reviewer's answer names one finding unambiguously.
function openPriorFindings(ledger) {
  return (ledger || [])
    .filter((e) => e.blocking && e.status === "open")
    .map((e) => ({
      id: e.id,
      severity: e.severity,
      file: e.file,
      summary: e.summary,
      evidence: e.evidence || "",
      opened: e.opened,
      category: categoryOf(e),
      rows: mechanismRows(e.rows),
      rowsCycle: Number.isInteger(e.rowsCycle) ? e.rowsCycle : null,
      earlierRows: mechanismRows(e.earlierRows),
      earlierRowsCycle: Number.isInteger(e.earlierRowsCycle) ? e.earlierRowsCycle : null,
    }));
}

// The ledger entries a later reviewer may still DEMONSTRATE: rated blocking
// on an earlier cycle but recorded advisory for want of evidence. Handed to
// parseReviewVerdict as `raised` so an upgrade by id is not a goalpost.
function raisedUndemonstrated(ledger) {
  return (ledger || [])
    // `upgradableEntry` is the shared half: an entry released on acceptance
    // grounds is not awaiting a demonstration, so it is neither offered here
    // nor claimable by id above.
    .filter((e) => upgradableEntry(e) && BLOCKING_SEVERITIES.has(String(e.severity || "").toLowerCase()) && !e.evidence)
    .map((e) => ({ id: e.id, severity: e.severity, file: e.file, summary: e.summary, opened: e.opened, category: categoryOf(e) }));
}

// An existing entry this cycle is about to change keeps what it looked like
// BEFORE the change (one snapshot per cycle, taken on first touch), so
// `rollbackCycle` can restore it exactly — including the evidence an upgrade
// wrote over an advisory entry's empty one (review finding 3 on the third cut:
// the rollback reset status/blocking/demonstrated but left that evidence
// behind, so the rolled-back entry no longer read as undemonstrated and the
// redo's reviewer could not demonstrate it by id).
function snapshotBefore(e, cycle) {
  if (e.prev && e.prev.cycle === cycle) return;
  e.prev = {
    cycle,
    status: e.status,
    blocking: !!e.blocking,
    evidence: e.evidence || "",
    category: e.category === undefined ? null : e.category,
    note: e.note || null,
    rows: mechanismRows(e.rows),
    rowsCycle: Number.isInteger(e.rowsCycle) ? e.rowsCycle : null,
    earlierRows: mechanismRows(e.earlierRows),
    earlierRowsCycle: Number.isInteger(e.earlierRowsCycle) ? e.earlierRowsCycle : null,
    closed: e.closed === undefined ? null : e.closed,
    demonstrated: e.demonstrated === undefined ? null : e.demonstrated,
    answered: e.answered === undefined ? null : e.answered,
    // An earlier cycle's snapshot rides inside this one, so restoring this
    // cycle puts that one back where a further rollback can find it.
    prev: e.prev || null,
  };
}

// The one case a fresh finding may keep the id the reviewer gave it: it names
// an ADVISORY ledger entry (an upgrade of a finding raised earlier). Shared by
// the fold and `withLedgerIds`, which must agree on which findings mint.
function keepsReviewerId(f, advisoryIds) {
  return f.origin === "prior" || !!(f.id && advisoryIds.has(f.id));
}

// An advisory entry means one of two things, and only one of them is
// upgradable: a finding rated blocking that nobody DEMONSTRATED (a later
// review may demonstrate it by id — that is what `raised` is for), or one
// RELEASED on acceptance grounds (unrequested mechanism, which no amount of
// evidence makes blocking). Only the first kind's id may be claimed as an
// upgrade: a fresh finding naming a released entry's id has nothing to
// demonstrate, and taking it as an upgrade re-opened the entry as a blocking
// `correctness` finding — the entry's category is inherited from `raised`,
// which a released entry is (correctly) not in — restarting the fix cycles
// this release exists to end. A reviewer that numbers its own findings into a
// collision therefore falls through to the `reused` branch and mints a new
// entry, exactly as it does against an open or resolved id.
function upgradableEntry(e) {
  return e.status === "advisory" && !isReleased(e);
}

function advisoryIdSet(ledger) {
  return new Set((ledger || []).filter(upgradableEntry).map((e) => e.id));
}

function applyReviewToLedger(ledger, verdict, cycle) {
  const out = (ledger || []).map((e) => ({ ...e }));
  const byId = new Map(out.map((e) => [e.id, e]));
  const advisoryIds = advisoryIdSet(out);
  for (const p of (verdict && verdict.prior) || []) {
    const e = byId.get(p.id);
    if (!e) continue;
    // A prior finding this review did not answer is not folded: the review
    // said nothing about it, so its entry keeps its status, its note, its
    // current rows and its last `answered` cycle (F2 on the third cut — an
    // ignored finding used to be recorded as answered this cycle with its
    // enumeration demoted to history, and then tagged row-by-row).
    if (p.answered === false) continue;
    snapshotBefore(e, cycle);
    if (p.status === "resolved" && e.status === "open") {
      e.status = "resolved";
      e.closed = cycle;
    }
    e.note = p.note || e.note || null;
    e.answered = cycle;
    // The carried finding's category (this review's reclassification, or the
    // one the entry already had — `p.category` resolves both, above).
    if (p.category) e.category = p.category;
    // Reclassified as unrequested mechanism: the reviewer has said deleting
    // the surface closes the finding, so the entry stops blocking and stops
    // being carried as a prior (`openPriorFindings` reads both fields). It is
    // not deleted or resolved — it stands, advisory, on the ledger and the
    // fact, and the fixer is asked to remove the mechanism rather than extend
    // it. A finding already resolved by this same fold keeps that.
    // Reclassified OUT-OF-REPO is the same release for a different reason:
    // the reviewer has placed the remediation outside this repo, so no fix
    // cycle here can close it and the entry is left for a person's re-scope.
    if (e.status === "open" && isReleased(e)) {
      e.status = "advisory";
      e.blocking = false;
      const why = isOutOfRepo(e)
        ? "its remediation lies wholly outside this item's repo, so no fix cycle here can close it — a re-scope signal, it no longer blocks"
        : "it targets mechanism the item's acceptance does not require, so it no longer blocks";
      e.note = [e.note, `reclassified ${categoryOf(e)} at cycle ${cycle} — ${why}`].filter(Boolean).join("; ");
    }
    // A confirmed-open finding's `rows` are what THIS review enumerated (the
    // fixer and the next review read them, and row-by-row is judged on
    // them). A confirmation that names none does not inherit the earlier
    // list as current: that list moves to `earlierRows`, stamped with the
    // cycle it was made at, so it is replayed as history and never stands in
    // for an enumeration the review did not make. A fresh enumeration
    // supersedes the earlier one; a resolved entry has no open rows at all.
    const rows = mechanismRows(p.rows);
    const had = mechanismRows(e.rows);
    if (e.status === "resolved") {
      e.rows = [];
      e.rowsCycle = null;
      e.earlierRows = [];
      e.earlierRowsCycle = null;
    } else if (rows.length) {
      e.rows = rows;
      e.rowsCycle = cycle;
      e.earlierRows = [];
      e.earlierRowsCycle = null;
    } else if (had.length) {
      e.earlierRows = had;
      e.earlierRowsCycle = Number.isInteger(e.rowsCycle) ? e.rowsCycle : null;
      e.rows = [];
      e.rowsCycle = null;
    }
  }
  for (const f of (verdict && verdict.findings) || []) {
    if (f.origin === "prior") continue;
    // A fresh finding naming an existing ADVISORY entry by id is an upgrade
    // of that entry (the reviewer demonstrated, this cycle, what it could
    // only argue before), never a second entry under a second name.
    const existing = keepsReviewerId(f, advisoryIds) ? byId.get(f.id) : null;
    if (existing) {
      snapshotBefore(existing, cycle);
      if (f.evidence) existing.evidence = f.evidence;
      if (f.blocking) {
        existing.blocking = true;
        existing.status = "open";
        existing.demonstrated = cycle;
      }
      // The entry's file and summary are its identity and stay; a reviewer's
      // different wording is kept beside them, never over them.
      if (f.restated) existing.restated = f.restated;
      // An upgrade carries the entry's own category forward unless this
      // review restated it (normalizeFinding resolved that against the ledger).
      if (f.category) existing.category = f.category;
      existing.note = f.note || existing.note || null;
      continue;
    }
    // A fresh finding that REUSES the id of a resolved (or open) entry is not
    // that entry — it is a new finding under a name that is already taken
    // (review finding 4 on the third cut: it used to be dropped on the floor,
    // so a demonstrated blocking finding vanished from the ledger and from
    // the next review's prior set). It mints like any other new finding; the
    // reused name is kept in the note so the fact says what happened.
    const reused = f.id && byId.has(f.id) ? f.id : null;
    const id = `F${out.length + 1}`;
    out.push({
      id,
      severity: f.severity,
      category: categoryOf(f),
      file: f.file,
      summary: f.summary,
      evidence: f.evidence || "",
      introduced: !!f.introduced,
      blocking: !!f.blocking,
      status: f.blocking ? "open" : "advisory",
      note: [f.note, reused ? `raised under the already-used ledger id ${reused}; recorded as ${id}` : null].filter(Boolean).join("; ") || null,
      opened: cycle,
      closed: null,
    });
    byId.set(id, out[out.length - 1]);
  }
  return out;
}

// The verdict's findings with the ids the ledger just minted for them (a new
// finding has no id until it is folded), so the fix cycle and the fact talk
// about a finding by the same name the next review will be asked about.
// `before` is the ledger BEFORE the fold: the minted entries are exactly the
// ones appended past its length. (Review finding 3 on the second cut: keyed
// by `opened === cycle` this handed a re-run review's new finding the id of
// an entry an earlier attempt at the SAME cycle had minted, so the fixer's
// prompt and the durable ledger disagreed about which finding was which.)
// The older `(findings, ledger, cycle)` call shape still works — a number in
// the third position falls back to the opened-at-cycle read.
function withLedgerIds(findings, ledger, before) {
  const list = ledger || [];
  const minted = Array.isArray(before) ? list.slice(before.length) : list.filter((e) => e.opened === before);
  // Only an upgrade of an ADVISORY entry keeps the reviewer's id — the same
  // predicate the fold used, so the minted ids line up finding for finding.
  // A reviewer-invented id, or one that reuses a resolved entry's name, is
  // not a name the fixer or the next review can use: the minted one replaces
  // it. (In the legacy by-cycle shape the pre-fold ledger is unknown, so an
  // entry upgraded AT that cycle counts as advisory-before.)
  const advisoryIds = Array.isArray(before)
    ? advisoryIdSet(before)
    : new Set(list.filter((e) => e.status === "advisory" || e.demonstrated === before).map((e) => e.id));
  let i = 0;
  return (findings || []).map((f) => {
    if (keepsReviewerId(f, advisoryIds)) return f;
    const e = minted[i++];
    return e ? { ...f, id: e.id } : f;
  });
}

// Undo everything one review cycle folded into the ledger — the entries it
// minted are dropped, the prior findings it answered reopen — so a pipeline
// that resumes AT that cycle (the review ran, the worker died before the
// next step was durably decided) re-runs the review against the same ledger
// the first attempt saw, instead of a ledger that already carries the first
// attempt's answers and findings under ids the redo would then re-mint.
function rollbackCycle(ledger, cycle) {
  return (ledger || [])
    .filter((e) => e.opened !== cycle)
    .map((e) => {
      const out = { ...e };
      if (out.prev && out.prev.cycle === cycle) {
        // The fold's own snapshot of the entry before this cycle touched it —
        // exact, evidence and note included.
        const { cycle: _c, prev: older, ...was } = out.prev;
        Object.assign(out, was);
        if (older) out.prev = older;
        else delete out.prev;
        return out;
      }
      // A ledger folded before snapshots existed: undo field by field. An
      // upgrade's evidence goes with it — an entry demonstrated this cycle was
      // undemonstrated before it (that is what made it upgradable by id).
      if (out.closed === cycle) {
        out.status = "open";
        out.closed = null;
      }
      if (out.demonstrated === cycle) {
        out.status = "advisory";
        out.blocking = false;
        out.demonstrated = null;
        out.evidence = "";
      }
      if (out.answered === cycle) out.answered = null;
      return out;
    });
}

// One line per finding, for the fix-cycle prompt and the recorded fact. The
// ledger id leads when there is one so a fixer and a later reviewer talk
// about the same finding by the same name; a downgraded finding says so.
function renderFindings(findings, cap = 20, lineCap = 240) {
  const list = findings || [];
  const lines = list
    .slice(0, cap)
    .map((f, i) => {
      const tag =
        (f.blocking === false && f.note ? `${f.severity || "unspecified"}, advisory` : f.severity || "unspecified") +
        categoryTag(f) +
        (f.rowByRow ? ", row-by-row" : "");
      const line = `${f.id ? `${f.id} ` : `${i + 1}. `}[${tag}] ${f.file ? `${f.file} — ` : ""}${f.summary || "(no summary)"}${f.note ? ` (${f.note})` : ""}`.replace(/\s+/g, " ");
      const head = line.length > lineCap ? `${line.slice(0, lineCap - 1)}…` : line;
      // The mechanism's remaining rows, one indented line each, so a fixer
      // and the fact read the design the reviewer enumerated, not just the
      // next case.
      const rows = mechanismRows(f.rows);
      // An enumeration an EARLIER review made that this one did not
      // re-confirm is shown as history, never as the current row list.
      const earlier = rows.length ? [] : mechanismRows(f.earlierRows);
      const earlierTag = Number.isInteger(f.earlierRowsCycle) ? `enumerated at cycle ${f.earlierRowsCycle}, not re-confirmed by this review` : "enumerated by an earlier review, not re-confirmed by this one";
      const lines = [...rows.map((r) => `    row: ${r}`), ...earlier.map((r) => `    row (${earlierTag}): ${r}`)];
      return lines.length ? [head, ...lines].join("\n") : head;
    });
  if (list.length > cap) lines.push(`…and ${list.length - cap} more`);
  return lines.join("\n");
}

// The ledger, one line per entry: `F2 [blocking] open since cycle 0 — file — summary`.
function renderLedger(ledger, cap = 40, lineCap = 240) {
  const list = ledger || [];
  const lines = list.slice(0, cap).map((e) => {
    const state =
      e.status === "resolved" ? `resolved at cycle ${e.closed}` : e.status === "advisory" ? `advisory (cycle ${e.opened})` : `OPEN since cycle ${e.opened}`;
    const line = `${e.id} [${e.severity}${categoryTag(e)}] ${state} — ${e.file ? `${e.file} — ` : ""}${e.summary || "(no summary)"}${e.note && e.status !== "open" ? ` (${e.note})` : ""}`.replace(/\s+/g, " ");
    return line.length > lineCap ? `${line.slice(0, lineCap - 1)}…` : line;
  });
  if (list.length > cap) lines.push(`…and ${list.length - cap} more`);
  return lines.join("\n");
}

// The durable-debt checklist (task-spor-review-gate-durable-debt-flag-
// checklist). A retry/debt FLAG — a `gate_*_pending` field on a run record, a
// journal line, a cooldown file, an outbox entry: anything one pass writes so
// a later pass owes an action — has a fixed set of failure modes, and the
// first live run that shipped one spent every fix cycle discovering them ONE
// PER CYCLE (F2 the retry, F3 the closed tracker, F4 the check-then-write
// race, F5 the non-atomic pair of writes), exhausting the cap on a single
// design walked a step at a time. So the table is stated once, here, and
// rendered into all three prompts that meet such a flag: the reviewer is
// asked to walk every row and file every open one in ONE verdict, and the
// implementer and the fixer are asked to design against the same rows up
// front and say so in the commit message. Prose only — nothing parses it.
const DURABLE_FLAG_FAILURE_MODES = Object.freeze([
  Object.freeze({ key: "write-fails", label: "the flag write itself fails", detail: "the stamp is best-effort or returns without landing — is the debt still owed, and by what, when the write that records it did not happen?" }),
  Object.freeze({ key: "clear-before-owe", label: "clear-before-owe ordering and the crash window", detail: "clearing one flag and owing the next as two writes — a crash between them, or a failed second write, loses the debt; owe first or write both in one stamp" }),
  Object.freeze({ key: "check-then-write", label: "the check-then-write race", detail: "another actor (a second worker, the heal pass, a resumed pipeline) reads or settles the same state between the check and the write" }),
  Object.freeze({ key: "stale-flag", label: "a stale flag against already-settled state", detail: "a later pass finds the flag but what it guards is already resolved, closed or superseded — the flag must reconcile against the settled state, not act on it blindly" }),
]);

// The table as prompt lines, one row each (`(a)`..`(d)`), so every prompt
// names the rows the same way and a reviewer, a fixer and a commit message
// can refer to "row (c)" and mean the same thing.
function renderDurableFlagChecklist({ indent = "" } = {}) {
  return DURABLE_FLAG_FAILURE_MODES.map((m, i) => `${indent}(${String.fromCharCode(97 + i)}) ${m.label} — ${m.detail}`).join("\n");
}

// The outcome-field-forwarding check
// (task-spor-review-gate-outcome-field-forwarding-instruction), a sibling to
// the durable-debt checklist above and prompted the same way: stated once,
// rendered into the review, fix and worker-contract prompts. It exists
// because of the exact shape gate-runner's own `record()` used to have —
// three write sites (the pass path, the rescue-first write, the escalation
// write) each spelled out by hand which of the outcome's fields to forward —
// and `flake` reached the pass-path fact while both failure paths silently
// dropped it (F7), a defect neither failure path's own test could catch
// because the two paths are never exercised by the same run.
// `record(gate, outcome, extras)` now takes the outcome whole
// (art-spor-gate-record-takes-outcome-whole), which closed this for
// gate-runner's own three sites, but the same shape recurs anywhere else a
// result travels through more than one recording site, so the review is
// asked the general question whenever a change touches one. Prose only —
// nothing parses it.
const OUTCOME_FIELD_FORWARDING_CHECK = [
  "If this change adds a field to an outcome/result object that is recorded at more than one write site — a pass",
  "path and a failure/escalation path, a success fact and a rescue fact, or any other pair of sites that record",
  "the same kind of outcome — check that EVERY site which records that object actually forwards the new field,",
  "not only the one path the change's own tests exercise. A field that reaches one recording site and is",
  "silently dropped by another is exactly the shape of a prior defect here (F7: a `flake` flag reached the",
  "pass-path fact while both failure-path facts dropped it, because the two paths are never exercised by the",
  "same run). Prefer a fix that threads the whole outcome object through one shared assembly point over one that",
  "adds the field at each write site by hand — that removes the failure mode instead of only checking for it.",
].join("\n");

// Indent-aware rendering, same shape as `renderDurableFlagChecklist`, so the
// worker contract can nest it under its own numbered step.
function renderOutcomeFieldForwardingCheck({ indent = "" } = {}) {
  return OUTCOME_FIELD_FORWARDING_CHECK.split("\n")
    .map((l) => `${indent}${l}`)
    .join("\n");
}

// --- the execution outcome classifier (FACTORY-IMPLEMENTATION-STAGE.md §5.3,
// task-spor-factory-execution-outcome-classifier) ---
//
// ONE shared, pure reading of what happened to a factory dispatch, so an
// infrastructure OUTAGE and a code FAILURE stop being the same event. It is
// the same function for every dispatch a pipeline makes — the implementation
// stage, a review, a fix, a rescue — because two copies of this table would
// disagree, and the way they disagree is exactly the defect that motivated it
// (issue-spor-review-gate-reviewer-outage-read-as-rejection: a reviewer whose
// backend answered 404 on every call was read as `changes_requested` and the
// implementer was dispatched to fix a finding nobody made).
//
// Pure over what the run record already carries — `state`, `termination_class`,
// `termination_signal`, `terminal_state`, `terminal_enforced` — plus, when
// there is no record at all, the dispatch REFUSAL's own reason.
//
// Two rules bound it:
//
//   1. AMBIGUITY CLASSIFIES `failed`, NOT `infrastructure`. An infrastructure
//      reading spends a pool that does not consume the item's attempts, so a
//      misclassification there LOOPS; the same misclassification the other way
//      costs one attempt and stops. Fail toward the bounded side. Only the
//      readings §5.3 enumerates are infrastructure; everything unrecognized —
//      including a `termination_signal` a newer client wrote — is `failed`.
//   2. A REFUSAL IS NOT AN ATTEMPT. Anything refused BEFORE a run record exists
//      (an unsatisfiable profile, a launcher that does not resolve, a claim the
//      server refused, an item out of `repos` scope) is `unroutable`: it spends
//      NEITHER pool. The item cools off and waits for a box — or a config —
//      that can run the profile, exactly as a satisfiability refusal does
//      today. Charging a persistent misconfiguration to a bounded pool would
//      only turn a loud refusal into a quiet exhaustion (§4.2 I2, F8).
const EXECUTION_POOLS = Object.freeze(["implementation", "retry"]);

// What a dispatch can be read as. `completed` is the one reading that settles
// NOTHING by itself: the run ended cleanly, so what it produced is the verdict
// — a candidate, no candidate, a dirty tree (§4.2 I3-I5), or, for a review
// gate, the verdict text it wrote. Every other word settles the attempt on its
// own and names the pool it charges.
const EXECUTION_OUTCOMES = Object.freeze(["completed", "failed", "infrastructure", "cancelled", "declined", "unroutable"]);

// Which pool each outcome charges (§5.3). `null` means neither: `unroutable`
// (no attempt existed), `declined` (triage, never a retry — §10.2), and
// `completed` (the caller settles it from what the run produced).
const EXECUTION_OUTCOME_POOLS = Object.freeze({
  completed: null,
  failed: "implementation",
  infrastructure: "retry",
  cancelled: "implementation",
  declined: null,
  unroutable: null,
});

// The candidate PUBLISHER's own classification vocabulary
// (shell/candidate-publish.js `publishCandidate`) answers a different
// question than the table above — not "did the dispatch run", but "did the
// candidate it produced reach a reader" — but it spends the exact SAME
// per-pipeline pool: `implementation.retry.attempts` is one pool across
// implementation, reviews, fixes, rescues AND a candidate's own publish
// attempts (WORKERS.md §8, §10.4). So which publish classifications may
// charge it is answered from here too, rather than a second copy
// candidate-publish.js keeps on its own — the exact disagreement failure mode
// this file's block comment above exists to rule out. `infrastructure` is a
// genuine outage (an unreachable store, a write or fetch that failed); every
// other publish classification is a structural fact about the declared
// store/remote or the object itself, never fixed by trying again from the
// same workspace, so it spends NEITHER pool:
//
//   - `unpublishable` — the reference's SHAPE can never verify, however many
//     times it is tried (e.g. a bundle store resolving under the producing
//     run's own working tree, gone as soon as the run is — referenceRefusal
//     in kernel/candidate.js). Classifying this `infrastructure` burns the
//     whole retry pool on a shape that was never going to succeed
//     (issue-spor-unpublishable-reference-shape-classified-infrastructure-
//     until-pool-drains) — the two shapes knowable without a run's cwd are
//     already refused at worker startup (resolveBundleStore), and this is
//     the one that is not.
//   - `candidate-mismatch` — the store answered with different bytes, or a
//     different commit/tree, than it was given.
//   - `publish-conflict` — the id already holds a DIFFERENT object.
const PUBLISH_OUTCOME_POOLS = Object.freeze({
  infrastructure: "retry",
  unpublishable: null,
  "candidate-mismatch": null,
  "publish-conflict": null,
});

// Which pool (if any) a candidate-publish classification charges. An
// unrecognized classification — a value this client's candidate-publish.js
// does not know, written by a newer one — spends neither pool: the same
// bounded-side reading rule 1 (above) applies to ambiguity, because an
// outcome nothing here recognizes must not be assumed retriable.
function publishOutcomePool(classification) {
  const cls = String(classification || "");
  return Object.prototype.hasOwnProperty.call(PUBLISH_OUTCOME_POOLS, cls) ? PUBLISH_OUTCOME_POOLS[cls] : null;
}

// The terminal readings §5.3 names as the ENVIRONMENT's fault. Kept as data so
// the rows are readable as the table they are, and so a row added here can
// never be added on one side of the client only.
function infrastructureReading(record) {
  const state = String(record.state || "");
  const cls = String(record.termination_class || "");
  const signal = String(record.termination_signal || "");
  // Credit / rate / auth exhaustion, recognized by the harness's own terminal
  // signature table (agent-dispatch-runner.js TERMINAL_SIGNATURES).
  if (cls === "environment") return `the harness ended on an environment failure (${signal || "environment"})`;
  // A record WAS created and the harness process died at boot. The launcher
  // that never resolved at all is the other case, and it is a refusal above —
  // no record, no pool.
  if (state === "failed_launch") return `the harness process died at boot (${signal || "launch-failed"})`;
  // The supervisor vanished under a run that had started.
  if (signal === "supervisor-gone") return "the run's supervisor vanished while it was running";
  // The terminal contract could not REACH the graph to verify the run, so its
  // outcome is unverified for a transport reason rather than an agent one.
  // `terminal_enforced: false` alone is not this reading — the runner's own
  // provisional patch and a never-started run are unenforced too — so the
  // contract stamps `terminal_unreachable` at the one site that means it.
  if (record.terminal_unreachable === true && record.terminal_enforced !== true) {
    return "the terminal contract could not reach the graph to verify the run";
  }
  return null;
}

// Classify one dispatch. `record` is the run record (null when the dispatch
// never produced one); `refusal` is the refusal's own reason, read ONLY when
// there is no record — with a record present the record is the evidence.
//
// Returns `{outcome, pool, reason}`: `pool` is `"implementation"` (the code
// pool, `implementation.budget.attempts`), `"retry"` (the shared per-PIPELINE
// infrastructure pool, `implementation.retry.attempts`), or `null`.
function classifyExecutionOutcome(record, refusal = null) {
  const r = isPlainObject(record) ? record : null;
  if (!r) {
    const why = typeof refusal === "string" ? refusal.trim() : refusal && typeof refusal === "object" ? String(refusal.reason || "").trim() : "";
    if (why) return { outcome: "unroutable", pool: null, reason: why };
    // Neither a record nor a refusal to read. Nothing says this was an outage,
    // and rule 1 says an unsupported infrastructure reading is the one that
    // loops — so the bounded side, which stops.
    return { outcome: "failed", pool: EXECUTION_OUTCOME_POOLS.failed, reason: "the dispatch left no run record and named no refusal" };
  }
  // The agent's own declaration that the ITEM is wrong (a report opening
  // `DECLINED:`, parsed by dispatch-terminal.js). Read FIRST: a decline ends a
  // turn cleanly, so it would otherwise read as `completed`, and its route is
  // triage — never a retry, on either pool.
  if (String(r.terminal_state || "") === "declined") {
    return { outcome: "declined", pool: null, reason: String(r.declined_reason || "the run declined the item").slice(0, 300) };
  }
  const outage = infrastructureReading(r);
  if (outage) {
    // The outage's own stated end, when the harness's terminal signature
    // carried one (agent-dispatch-runner.js resetHintFields). Additive: a
    // record with no hint classifies exactly as before.
    const resetAt = recordResetAt(r);
    return { outcome: "infrastructure", pool: EXECUTION_OUTCOME_POOLS.infrastructure, reason: outage, ...(resetAt ? { reset_at: resetAt } : {}) };
  }
  const cls = String(r.termination_class || "");
  // The idle watchdog stopped it: a cancellation, charged to the code pool —
  // a run that went silent past its ceiling produced nothing, and waiting
  // again buys the same nothing.
  if (cls === "idle") return { outcome: "cancelled", pool: EXECUTION_OUTCOME_POOLS.cancelled, reason: `the run was stopped for silence (${r.termination_signal || "idle-timeout"})` };
  // Ended its turn cleanly. What it PRODUCED is the outcome; this reading
  // settles no attempt and charges no pool.
  if (cls === "completed") return { outcome: "completed", pool: null, reason: "the run ended its turn cleanly — its outcome is what it produced" };
  // Everything else — a nonzero exit for no recognized environment reason, an
  // unreadable transcript, a signal this client does not know — is the code
  // pool. Rule 1.
  return {
    outcome: "failed",
    pool: EXECUTION_OUTCOME_POOLS.failed,
    reason: r.termination_reason ? String(r.termination_reason).slice(0, 300) : `the run ended ${r.state || "failed"}${cls ? ` (${cls}${r.termination_signal ? `/${r.termination_signal}` : ""})` : ""}`,
  };
}

// Does this outcome settle an attempt on its own? Everything but `completed`,
// whose verdict is what the run produced.
function executionOutcomeSettles(outcome) {
  return EXECUTION_OUTCOMES.includes(String(outcome)) && String(outcome) !== "completed";
}

// The declared cap of one pool, read off the factory's parsed `implementation`
// block. A factory that declared NO stage has NEITHER pool — cap 0 — which is
// the no-cliff posture the whole stage keeps: nothing is retried on a budget
// nobody declared, and a pipeline under such a factory behaves exactly as it
// did before the stage existed, except that an outage now stops instead of
// being charged to the code as a rejection.
function executionPoolCap(implementation, pool) {
  if (!isPlainObject(implementation)) return 0;
  if (pool === "retry") return intOr(implementation.retry && implementation.retry.attempts, 0, { max: 3 });
  if (pool === "implementation") return intOr(implementation.budget && implementation.budget.attempts, 0, { max: 3 });
  return 0;
}

// Is there headroom left in `pool` after `spent` charges? The cap is read
// against SETTLED charges — never against the count of launches (§5.3, F15).
function executionPoolHeadroom(implementation, pool, spent) {
  return Math.max(0, executionPoolCap(implementation, pool) - Math.max(0, Number(spent) || 0));
}

// --- reviewer reset hints (task-spor-review-gate-quota-outage-reset-aware-
// pause-and-fallback-reviewer, dec-spor-reviewer-reset-pause-budget-and-
// provenance) ---
//
// A usage-limit outage usually says when it ends: Codex's `turn.failed` reads
// "…purchase more credits or try again at Sep 7th, 2026 6:27 AM", other
// harnesses say "try again in 3 hours 12 minutes", and an HTTP 429 carries
// `Retry-After: <seconds>`. The retry pool's fixed backoff knows none of that,
// so it re-asks a backend whose end is known and a day away, spends its whole
// allowance before the quota returns, and pages a person for something that
// heals itself at a stated instant.
//
// Pure, in two halves: `findResetHint` lifts the phrase out of a terminal text
// and `resetInstant` turns it into an epoch. The absolute form carries NO zone
// — Codex prints the originating host's local wall clock — so it is read only
// against a UTC offset CAPTURED on that host (`utcOffsetMin`, minutes EAST of
// UTC, i.e. `-Date#getTimezoneOffset()`); without one it yields null, the
// "unknown reset" reading, and the caller falls back to its declared backoff.
// A guessed instant is never produced: parking an item for a day on a zone
// guessed wrong by eight hours is worse than the ladder it replaces.
const RESET_MONTHS = Object.freeze({ jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 });
const RESET_ABSOLUTE_RE = /try again (?:at|after|on) ((?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}(?:st|nd|rd|th)?,? (?:\d{4},? )?(?:at )?\d{1,2}:\d{2}(?::\d{2})? ?(?:[ap]\.?m\.?)?)/i;
const RESET_RELATIVE_RE = /try again in ((?:\d+ ?(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b[ ,]*(?:and )?)+)/i;
// A bare number of seconds only: "retry after 30 minutes" or a date is not
// this form (the relative form above reads units; a date is not seconds).
const RESET_SECONDS_RE = /retry[-_ ]after["']?\s*[:=]?\s*["']?(\d{1,7})(?![\d.:-])(?!\s*(?:days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b)/i;
// A reset further out than this is not a reset hint anyone should park on —
// read as unknown, so the declared bound decides.
const RESET_HORIZON_MS = 30 * 86400000;

function findResetHint(text) {
  const t = String(text || "");
  if (!t) return null;
  let m = RESET_ABSOLUTE_RE.exec(t);
  if (m) return { kind: "absolute", text: m[1].trim().replace(/\.$/, "") };
  m = RESET_RELATIVE_RE.exec(t);
  if (m) return { kind: "relative", text: m[1].trim().replace(/[ ,]*(?:and)?$/i, "") };
  m = RESET_SECONDS_RE.exec(t);
  if (m) return { kind: "seconds", text: m[1] };
  return null;
}

// `hint` is findResetHint's result (or its phrase as a string, read as
// absolute); `anchorMs` is when the message was produced (the run's
// finished_at), which a relative hint counts from and an absolute hint
// without a year is placed after. Returns epoch ms, or null when the hint is
// unreadable, zone-less without a captured offset, or outside
// [anchor − 10min, anchor + 30d].
function resetInstant(hint, { anchorMs, utcOffsetMin = null } = {}) {
  const h = typeof hint === "string" ? { kind: "absolute", text: hint } : hint;
  const anchor = Number(anchorMs);
  if (!h || !h.text || !Number.isFinite(anchor)) return null;
  let at = null;
  if (h.kind === "seconds") {
    const sec = Number(h.text);
    if (Number.isFinite(sec)) at = anchor + sec * 1000;
  } else if (h.kind === "relative") {
    const unit = { d: 86400000, h: 3600000, m: 60000, s: 1000 };
    let total = 0;
    let any = false;
    for (const part of String(h.text).matchAll(/(\d+) ?(days?|d|hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)\b/gi)) {
      total += Number(part[1]) * unit[part[2][0].toLowerCase()];
      any = true;
    }
    if (any) at = anchor + total;
  } else {
    const offset = Number(utcOffsetMin);
    if (utcOffsetMin === null || utcOffsetMin === undefined || utcOffsetMin === "" || !Number.isFinite(offset)) return null;
    const m = /^([a-z]{3})[a-z]*\.? (\d{1,2})(?:st|nd|rd|th)?,? (?:(\d{4}),? )?(?:at )?(\d{1,2}):(\d{2})(?::(\d{2}))? ?([ap])?\.?m?\.?$/i.exec(String(h.text).trim());
    if (!m) return null;
    const month = RESET_MONTHS[m[1].toLowerCase()];
    let hour = Number(m[4]);
    const ampm = m[7] ? m[7].toLowerCase() : "";
    if (ampm) {
      if (hour < 1 || hour > 12) return null;
      hour = (hour % 12) + (ampm === "p" ? 12 : 0);
    }
    const day = Number(m[2]);
    const minute = Number(m[5]);
    const second = Number(m[6] || 0);
    if (month === undefined || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
    // The wall clock is the host's; UTC = local − offset.
    const place = (year) => Date.UTC(year, month, day, hour, minute, second) - offset * 60000;
    if (m[3]) at = place(Number(m[3]));
    else {
      const year = new Date(anchor + offset * 60000).getUTCFullYear();
      at = place(year);
      if (at < anchor - 86400000) at = place(year + 1);
    }
    // Date.UTC rolls an impossible day (Feb 31) into the next month; refuse it.
    if (new Date(at + offset * 60000).getUTCDate() !== day) return null;
  }
  if (!Number.isFinite(at)) return null;
  if (at < anchor - 600000 || at > anchor + RESET_HORIZON_MS) return null;
  return at;
}

// A per-profile reviewer COOLDOWN stamp: `{profile, until, at, reason, run_id}`
// — "a review under this profile ended on an outage that named its end". It
// is a durable flag, so it is read against settled state every time rather
// than trusted (the (a)-(d) table beside the retry pool): it blocks nothing
// once `until` has passed, and nothing once a run under the same profile
// SUCCEEDED strictly after the outage that wrote it (`successAt > at` — an
// older success must not clear a newer outage). Returns the stamp while it
// still holds, else null.
function reviewerCooldownActive(stamp, { now, successAt = 0 } = {}) {
  if (!isPlainObject(stamp)) return null;
  const until = Number(stamp.until);
  const at = Number(stamp.at);
  if (!Number.isFinite(until) || !(until > Number(now))) return null;
  if (Number.isFinite(Number(successAt)) && Number(successAt) > (Number.isFinite(at) ? at : Infinity)) return null;
  return stamp;
}

// The reset instant a run RECORD's own terminal stamp states, or null: the
// hint the supervisor lifted from the provider's message, counted from the
// run's `finished_at` and — for the absolute, zone-less form — read in the
// UTC offset the supervisor captured beside it. A record from before the hint
// was stamped, or one with no offset, yields null (the unknown-reset reading).
function recordResetAt(record) {
  if (!isPlainObject(record) || !record.termination_reset_hint) return null;
  const anchorMs = Date.parse(record.finished_at || "");
  if (!Number.isFinite(anchorMs)) return null;
  const offset = record.termination_utc_offset_min;
  return resetInstant(record.termination_reset_hint, { anchorMs, utcOffsetMin: typeof offset === "number" ? offset : null });
}

// A profile's declared `model_family:` in canonical form — lowercased, runs of
// non-alphanumerics collapsed to `-` and trimmed, so `GPT-5`, `gpt_5` and
// ` gpt 5 ` compare equal — or null when nothing usable is declared. The
// fallback reviewer's independence is judged on THIS, never on the provider or
// the harness (dec-spor-reviewer-reset-pause-budget-and-provenance).
function canonicalModelFamily(value) {
  if (typeof value !== "string") return null;
  const v = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return v || null;
}

// Fold a new outage observation into the stamp already held: the NEWER
// observation wins (the backend's latest word on when it returns), and an
// older one arriving late — a slow run's record read after a faster one's —
// changes nothing.
function mergeReviewerCooldown(prev, next) {
  if (!isPlainObject(next)) return isPlainObject(prev) ? prev : null;
  if (!isPlainObject(prev)) return next;
  return Number(next.at) >= Number(prev.at) ? next : prev;
}

// --- the implementation stage's attempt ledger (FACTORY-IMPLEMENTATION-
// STAGE.md §4.1, §5.3, §6.5; task-spor-factory-implementation-stage-runner) ---
//
// `impl_attempts[]` on the pipeline's run record: one entry per implementer
// dispatch, `{index, run_id, outcome, pool, started_at, finished_at, reason}`.
// An entry is RESERVED at launch (`outcome: "pending", pool: null` — charges
// nothing) and SETTLED in one stamp at classification (`outcome` + `pool`
// together), so a pool is charged exactly once per entry and a resume that
// classifies the same record twice charges nothing twice: the second settle
// finds the entry settled and is refused. Pure over the array; the shell owns
// the stamp.

// The attempt outcomes that spend the CODE pool (`budget.attempts`): the
// harness ended for no environment reason, the watchdog cancelled it, or it
// ended cleanly and left no candidate (§4.2 I4, I5, I9, I10). `candidate` uses
// the attempt too (I3 — the attempt was spent, whatever the publish then
// costs), so it is in the same list; the two outcomes NOT here charge neither
// pool (`declined`, `candidate-mismatch`) or the other one (`infrastructure`).
const IMPL_CODE_POOL_OUTCOMES = Object.freeze(new Set(["candidate", "no-candidate", "failed", "cancelled"]));

function implAttemptPool(outcome) {
  const o = String(outcome || "");
  if (IMPL_CODE_POOL_OUTCOMES.has(o)) return "implementation";
  if (o === "infrastructure") return "retry";
  return null;
}

function implAttemptSettled(entry) {
  return !!(entry && isPlainObject(entry) && entry.outcome && entry.outcome !== "pending");
}

// The pipeline ATTEMPT an entry belongs to: 0 for the original pipeline, n
// for a `spor work --regate` (`gate_regate_count + 2`, the same number that
// keys `gateRunKey`/`shortRunAttempt`). A re-gate is a NEW attempt of the
// whole pipeline — fresh gate progress, a fresh infrastructure pool — so it
// starts a fresh segment of the ledger too: the earlier segment stays as
// history, the caps read only the current one. An entry with no `attempt`
// (the claim-time reservation, written before any attempt number exists) is
// attempt 0.
function implAttemptKey(entry) {
  return Math.max(0, Number(entry && entry.attempt) || 0);
}

// The current attempt's own segment of the ledger, in index order.
function implAttemptsFor(attempts, attempt = 0) {
  const key = Math.max(0, Number(attempt) || 0);
  return (Array.isArray(attempts) ? attempts : []).filter((e) => isPlainObject(e) && implAttemptKey(e) === key);
}

// Reserve attempt `index` of pipeline attempt `attempt`. Idempotent: an index
// already on that segment is left exactly as it is (a resume must not plant
// a second reservation beside the one the killed worker made).
function reserveImplAttempt(attempts, { index, attempt = 0, runId = null, startedAt = null } = {}) {
  const list = Array.isArray(attempts) ? attempts.filter(isPlainObject).map((e) => ({ ...e })) : [];
  const i = Math.max(1, Number(index) || 1);
  const key = Math.max(0, Number(attempt) || 0);
  if (list.some((e) => Number(e.index) === i && implAttemptKey(e) === key)) return list;
  list.push({ index: i, ...(key ? { attempt: key } : {}), run_id: runId || null, outcome: "pending", pool: null, started_at: startedAt || null, finished_at: null, reason: null });
  list.sort((a, b) => implAttemptKey(a) - implAttemptKey(b) || Number(a.index) - Number(b.index));
  return list;
}

// Settle attempt `index` of pipeline attempt `attempt` with `outcome` —
// outcome and pool in ONE entry, never two writes. Refused (`settled: false`,
// the array untouched) when the entry is missing or already settled; the
// caller then reads the ledger, never re-charges.
function settleImplAttempt(attempts, { index, attempt = 0, runId = null, outcome, reason = null, finishedAt = null, extra = null } = {}) {
  const list = Array.isArray(attempts) ? attempts.filter(isPlainObject).map((e) => ({ ...e })) : [];
  const i = Number(index);
  const key = Math.max(0, Number(attempt) || 0);
  const at = list.findIndex((e) => Number(e.index) === i && implAttemptKey(e) === key);
  if (at < 0) return { attempts: list, settled: false, reason: `no attempt ${i} is reserved on the ledger` };
  if (implAttemptSettled(list[at])) return { attempts: list, settled: false, reason: `attempt ${i} is already settled (${list[at].outcome})` };
  const o = String(outcome || "");
  list[at] = {
    ...list[at],
    ...(runId ? { run_id: runId } : {}),
    outcome: o,
    pool: implAttemptPool(o),
    finished_at: finishedAt || null,
    reason: reason ? String(reason).slice(0, 300) : null,
    ...(isPlainObject(extra) ? extra : {}),
  };
  return { attempts: list, settled: true, reason: null };
}

// How many SETTLED entries of pipeline attempt `attempt` charged `pool` — the
// cap is read against settled charges, never against the count of launches
// (§5.3, F15), and against the current attempt's segment only.
function implAttemptsSpent(attempts, pool, { attempt = 0 } = {}) {
  return implAttemptsFor(attempts, attempt).filter((e) => implAttemptSettled(e) && e.pool === pool).length;
}

// The stage's next move after attempt `outcome` settled (§4.2 rows I3-I11):
//   candidate        -> `candidate` (the gates judge it)
//   declined         -> `declined` (triage, never a retry — I6)
//   infrastructure   -> `retry` on the shared pool while it has headroom (I7),
//                       else `escalated` (I8)
//   failed / no-candidate / cancelled
//                    -> `retry` on the code pool while attempts are left
//                       (I4, I5, I9, I10), else `exhausted` (I11)
//   candidate-mismatch -> `mismatch` (M1/M2: neither pool)
// `retrySpent` is the SHARED pipeline pool's count (the same number the gate
// runner's spendOutage reads) — one pool for every dispatch the pipeline
// makes, so a retry the implementation took is not available to a review.
function implAttemptDecision(implementation, outcome, { implementationSpent = 0, retrySpent = 0 } = {}) {
  const o = String(outcome || "");
  if (o === "candidate") return { action: "candidate", pool: null };
  if (o === "declined") return { action: "declined", pool: null };
  if (o === "candidate-mismatch") return { action: "mismatch", pool: null };
  if (o === "infrastructure") {
    return executionPoolHeadroom(implementation, "retry", retrySpent) > 0 ? { action: "retry", pool: "retry" } : { action: "escalated", pool: "retry" };
  }
  if (IMPL_CODE_POOL_OUTCOMES.has(o)) {
    return executionPoolHeadroom(implementation, "implementation", implementationSpent) > 0 ? { action: "retry", pool: "implementation" } : { action: "exhausted", pool: "implementation" };
  }
  // A word this client does not know: the bounded side (rule 1) — no retry.
  return { action: "exhausted", pool: "implementation" };
}

// After a failed cycle: is there another fix cycle left, or is this the
// escalation? `cycle` is 0-based and counts REVIEWS: cycle 0 is the initial
// review, cycle N the review after the Nth fix. So `cycles: 3` is exactly
// three fix dispatches — reviews 0..3, fixes after 0, 1 and 2 — and the
// escalation reads "3 fix cycles", never "4 attempts" (the off-by-one the
// first live run's escalation body reported, counting reviews as cycles).
function cycleDecision(gate, cycle) {
  return cycle < cycleCap(gate) ? "retry" : "escalate";
}

// The declared fix-cycle cap, normalized the way the loop reads it.
function cycleCap(gate) {
  return intOr(gate && gate.cycles, 0, { max: 10 });
}

// A person's REQUEST FOR CHANGES on a human gate's approval item
// (task-spor-gate-changes-requested-fix-cycle, WORKERS.md §10.5,
// dec-spor-run-signoff-self-requires-solo-and-request-changes-reworks). The
// wire shape, agreed with the server's sign-off door
// (task-spor-signoff-request-changes-server):
//
//   - the approval item is set to a NON-resolving terminal status (abandoned)
//     exactly as a refusal is — so a client that predates this reads it as a
//     refusal, which is the decided fallback — and carries two frontmatter
//     stamps, landed no later than that status: `signoff_verdict:
//     changes_requested` and `signoff_decision: <decision id>`;
//   - that decision carries `verdict: changes_requested`, a `relates-to` edge
//     to the approval item, no `authored_by_agent` stamp (a person wrote it), and the person's note as the quoted (`> `) block under a
//     line reading `Note:` in its body.
//
// No new approval item is filed by the server: the gate's fix cycle moves the
// head, and the gate files a fresh item under a fresh id for the new
// candidate, which is the next round's sign-off.
const CHANGES_REQUESTED = "changes_requested";
const CHANGES_REQUESTED_NOTE_MAX = 4000;

// The decision id an approval item names as a changes request, or null when
// the item carries no such stamp (a plain refusal).
function changesRequestDecisionId(frontmatter) {
  const fm = isPlainObject(frontmatter) ? frontmatter : {};
  if (String(fm.signoff_verdict || "").trim().toLowerCase() !== CHANGES_REQUESTED) return null;
  const id = String(fm.signoff_decision || "").trim();
  return id || null;
}

// Read the person's note off the decision the stamp names. `{ok: true, note}`
// only for a decision that says `verdict: changes_requested` and links the
// approval item; anything else is `{ok: false, reason}` — a stamp whose
// decision does not back it is read as the refusal the status says.
function readChangesRequest(decision, approvalId) {
  if (!decision || !isPlainObject(decision.frontmatter)) return { ok: false, reason: "the sign-off decision has no frontmatter" };
  const fm = decision.frontmatter;
  if (String(fm.verdict || "").trim().toLowerCase() !== CHANGES_REQUESTED) return { ok: false, reason: `the sign-off decision does not record verdict: ${CHANGES_REQUESTED}` };
  // Written AS THE PERSON (the sign-off door refuses agent credentials): a
  // decision the server stamped as a dispatched agent's write is not a
  // person's answer, so it backs nothing — the refusal the status says.
  const byAgent = decision.authored_by_agent || fm.authored_by_agent;
  if (typeof byAgent === "string" && byAgent.trim()) return { ok: false, reason: `the sign-off decision was written by an agent (${byAgent.trim()}), not a person` };
  const edges = Array.isArray(decision.edges) ? decision.edges : Array.isArray(fm.edges) ? fm.edges : [];
  if (!edges.some((e) => e && String(e.type || "").trim().toLowerCase() === "relates-to" && (e.to || e.target) === approvalId)) return { ok: false, reason: `the sign-off decision has no relates-to edge to ${approvalId}` };
  return { ok: true, note: changesRequestNote(decision.raw || "") };
}

// The quoted block under the body's `Note:` line, unquoted; "" when absent.
function changesRequestNote(raw) {
  const doc = splitDocument(raw);
  const lines = (doc ? doc.body : String(raw || "").replace(/\r\n/g, "\n")).split("\n");
  const at = lines.findIndex((l) => l.trim() === "Note:");
  if (at < 0) return "";
  const out = [];
  let i = at + 1;
  while (i < lines.length && lines[i].trim() === "") i += 1;
  for (; i < lines.length && /^\s*>/.test(lines[i]); i += 1) out.push(lines[i].replace(/^\s*> ?/, ""));
  const note = out.join("\n").trim();
  return note.length > CHANGES_REQUESTED_NOTE_MAX ? `${note.slice(0, CHANGES_REQUESTED_NOTE_MAX)}…` : note;
}

// The declared same-tree rerun budget of a command gate or an integration
// block, normalized the same way — a hand-built definition (a test fixture,
// an older run record) with no `reruns` reads as zero, byte-identical to
// before the knob existed.
function rerunCap(def) {
  return intOr(def && def.reruns, GATE_DEFAULTS.reruns, { max: GATE_DEFAULTS.maxReruns });
}

// After a failed suite attempt: run it again on the same tree, or charge the
// failure? `attempt` is 1-based — attempt 1 is the declared run, attempt N+1
// the Nth rerun — so `reruns: 1` is exactly two runs of the suite.
function rerunDecision(def, attempt) {
  return attempt <= rerunCap(def) ? "rerun" : "charge";
}

// How a rerun-rescued pass reads on the fact and in the log: the outcome
// names the attempt that passed AND the failure before it, so a person
// reading gate telemetry can count the flakes rather than the passes.
function describeRerun(command, attempt, firstFailure) {
  const reruns = attempt - 1;
  return `\`${command}\` passed on rerun ${reruns} of the same tree after failing (${firstFailure || "no reason recorded"}) — a flake by the gate's own rerun rule, not a fix; the first attempt's failure is recorded as evidence`;
}

// How an EXHAUSTED rerun budget reads: the failure is charged once, but its
// outcome says how many runs of the one tree it failed, so a fact — a gate's
// or the integration stage's — never reads like a single unlucky run when
// the suite was in fact given every declared chance. `runs` is the total
// (the declared run plus every rerun); with no rerun the reason stands alone.
function describeRerunsExhausted(reason, runs) {
  const r = reason || "the suite failed";
  if (!(runs > 1)) return r;
  const reruns = runs - 1;
  return `${r} — on every one of ${runs} runs of the same tree (${reruns} rerun${reruns === 1 ? "" : "s"} declared)`;
}

// --- the off-diff flake pass (task-spor-factory-flake-rescue-should-not-burn-
// when-failure-is-off-diff) ---
//
// A command gate's contract is a black-box exit code, and dec-spor-command-
// gate-bounded-same-tree-rerun dismissed "re-run only what failed" precisely
// because reading a harness's RESULT structure (node:test TAP, jest, pytest)
// belongs to the harness, not the gate. What follows deliberately does not do
// that: it reads no verdicts, no counts and no test names — only the FILE
// PATHS a failure mentions, which every harness prints and which mean the same
// thing in all of them. The verdict still comes from an exit code: the named
// files are re-run through a command the FACTORY declared (`isolate`), and the
// gate believes that exit, not this parse.
//
// Why the paths are worth reading at all: the refusal that prompted this
// (art-gate-acceptance-spor-queue-api-offset-paging-487b305d-d641953f) failed
// twice on a load-sensitive race in a file the change never touched, and with
// no fix cycle on the gate it went straight to the rescue lane. "The failure is
// off the change's diff" is the one thing a gate can know that a bare exit code
// cannot, and it is knowable from paths alone.
const GATE_ANSI_RE = /\u001b\[[0-9;]*m/g;
// A path token: any run of path-ish characters containing at least one
// separator. Each segment is a simple character run, so a pathological line
// cannot make this backtrack. A leading Windows drive (`C:\`) is part of the
// token, or `C:\repo\test\x.js` would read as the rootless `\repo\...` and
// never fold onto the tree's `C:/repo` root.
const PATH_TOKEN_RE = /(?:(?<![A-Za-z0-9_.@~+-])[A-Za-z]:(?=[\\/]))?[A-Za-z0-9_.@~+-]*(?:[\\/][A-Za-z0-9_.@~+-]+)+/g;
// ...that names a source file. Extension-gated on purpose: a URL, a package
// name and a test TITLE containing a slash all fail this.
const SOURCE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|rb|go|rs|java|kt|php|swift|scala|exs?|pl|cs)$/i;
// ...and, for the files an isolated re-run is actually allowed to take, one a
// harness would recognize as a TEST. This is the guard that keeps a `lib/` path
// scraped out of a stack frame from being handed to `node --test`, where a file
// containing no tests exits 0 and would read as a flake.
const TEST_PATH_RE = /(?:^|\/)(?:tests?|specs?|__tests__)\/|(?:^|\/)test_[^/]+\.[A-Za-z]+$|[._-](?:test|spec)\.[A-Za-z]+$/i;

// WHERE in the output a path is allowed to count. A whole-suite run prints a
// line per file it RAN — `ok 2 - test/b.test.js`, `▶ test/b.test.js`, `#
// Subtest: test/b.test.js` — so scanning every line and calling every path a
// failing one collects mostly PASSING files, and a set of passing files is
// trivially off-diff and trivially passes in isolation: a whole suite could go
// red on the change itself and be laundered into a flake by five files that
// were never failing. So collection is SCOPED to a failure region: a line
// carrying a failure marker, plus the indented/stack continuation under it.
//
// Both regexes are a small vocabulary shared by every harness (TAP `not ok`,
// node:test's `✖`, jest/pytest `FAIL`/`FAILED`, a go `--- FAIL`, an Error or
// Exception name, a python traceback, a go panic). That is still PATHS ONLY in
// the sense the decision below needs — no verdict is read from it, no counts,
// no test names; it only decides which LINES a path may be read out of, and the
// verdict still comes from the isolated re-run's own exit code.
//
// The PASS vocabulary is checked FIRST and always closes an open region,
// because a passing test's own NAME can carry a failure word ("✔ throws
// TypeError on bad input") and, in TAP, a passing file's `ok` line is followed
// by an indented YAML block naming that file.
const PASS_MARKER_RE = /^\s*(?:#|ok\s+\d|✔|✓|√|PASS\b|--- PASS\b|\[\s*OK\s*\]|▶|◀)/;
const FAILURE_ANCHOR_RE = /(?:^|\s)(?:not ok\b|✖|✗|×|✕|FAIL(?:ED|URE|S)?\b|[A-Za-z][A-Za-z0-9_.]*(?:Error|Exception)\b|panic:|Traceback \(most recent call last\))/;
// How far under an anchor a continuation may run before the region closes on
// its own. A stack trace plus a TAP YAML block is comfortably inside this; a
// whole passing suite is not.
const FAILURE_WINDOW_LINES = 60;

// Every repo-relative source path a suite's output names AS PART OF A FAILURE,
// in first-seen order. `dir` is the judged tree's root, so an absolute path
// printed by a stack frame comes back repo-relative and comparable with the
// change's own paths; a path outside that tree (a dependency, a system file) is
// dropped rather than guessed at, and so is every absolute path when the root
// is unknown — the direction that finds FEWER files, which is the safe one (see
// offDiffFailure).
function failingFiles(output, { dir = "", cap = 20 } = {}) {
  const root = String(dir || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const seen = new Set();
  const files = [];
  let window = 0;
  for (const raw of String(output || "").split("\n")) {
    const line = raw.replace(GATE_ANSI_RE, "");
    // A pass line names a file that PASSED: it never opens a region and it
    // closes the one above it.
    if (PASS_MARKER_RE.test(line)) {
      window = 0;
      continue;
    }
    if (FAILURE_ANCHOR_RE.test(line)) {
      window = FAILURE_WINDOW_LINES;
    } else if (window > 0 && (/^\s+\S/.test(line) || /(?:^|\s)at\s/.test(line) || /^\s*\S*[\\/]\S*\s*$/.test(line) || line.trim() === "")) {
      // Indented detail, a stack frame (`at …`, which some reporters print
      // unindented as `test at test/x.test.js:9:1`), a line that is nothing
      // but a path (the shape a failing-file summary takes), or a blank line
      // inside the block. A line naming a file that PASSED carries a marker,
      // and PASS_MARKER_RE above has already taken it.
      window -= 1;
    } else {
      window = 0;
      continue;
    }
    PATH_TOKEN_RE.lastIndex = 0;
    let m;
    while ((m = PATH_TOKEN_RE.exec(line)) !== null) {
      let p = m[0].replace(/[-.+~]+$/, "").replace(/\\/g, "/");
      if (!SOURCE_EXT_RE.test(p)) continue;
      if (root && (p === root || p.startsWith(`${root}/`))) p = p.slice(root.length + 1);
      // Absolute (or drive-lettered) after the root strip: not in this tree.
      if (/^(?:[A-Za-z]:)?\//.test(p)) continue;
      p = p.replace(/^\.\//, "");
      if (!p || p.startsWith("../") || p.split("/").includes("node_modules")) continue;
      if (seen.has(p)) continue;
      seen.add(p);
      if (files.length >= cap) {
        Object.defineProperty(files, "truncated", { value: true });
        return files;
      }
      files.push(p);
    }
  }
  return files;
}

// How a TIMED-OUT run's partial output reads (issue-spor-gate-runner-timeout-
// pathless-failure-read-as-outage). A suite that did not finish is an outage
// only when what it DID print shows no failure: `failingFiles` answers "which
// files", not "did anything fail", and a real failure whose output names no
// repo-relative path (`Error: boom`, a bare `not ok 3 - …`, an AssertionError
// with no stack into this tree) would otherwise read as clean. So:
//   - "clean"      — empty, or EVERY non-blank line is a recognized pass line;
//   - "unreadable" — the output is not text we can scan, so nothing can be
//                    shown clean about it (the charged direction);
//   - "failure"    — anything else.
// Only "clean" may be read as an outage.
//
// This is an ALLOWLIST, not a failure-marker denylist
// (issue-spor-gate-partial-output-read-allowlist-outage): a denylist misses
// whatever shape it did not think of — first a pathless `Error:`, then a TAP
// `# fail 1` summary hiding behind a skip-every-`#`-line pass rule — and each
// miss reads a real failure as a clean outage. What may be skipped is spelled
// here line shape by line shape: TAP `ok N`, its plan and version lines,
// subtest headers, the YAML diagnostic block under an `ok` line, the
// zero-failure/count summary lines (`# fail 0`, `# cancelled 0`, never a
// nonzero count), node:test's spec `✔`/`▶`/`ℹ` lines, an npm script banner, a
// pytest progress line of only passing marks, and the other runners' PASS
// lines. The accepted cost: a passing-but-chatty suite (one that logs from its
// tests) that times out is CHARGED as a failure rather than retried as an
// outage — the safe direction, since an outage spends no repair budget and a
// charged failure is still judged by a person in the end.
const PASS_LINE_RES = [
  /^\s*ok\s+\d+\b/,                                          // TAP ok line, at any nesting depth
  /^\s*1\.\.\d+\b/,                                            // TAP plan
  /^\s*TAP version \d+\s*$/,                                  // TAP version header
  /^\s*# Subtest:/,                                            // TAP subtest header
  /^\s*(?:#|ℹ)\s+(?:tests|suites|pass|skipped|todo|duration_ms)\s+[\d.]+\s*$/, // count summaries
  /^\s*(?:#|ℹ)\s+(?:fail|cancelled)\s+0\s*$/,                  // zero-failure summaries ONLY
  /^\s*(?:✔|✓|√|▶|﹣)\s/,                                        // node:test / mocha spec pass, skip, suite header
  /^\s*(?:PASS|--- PASS|=== RUN)\b/,                           // jest PASS, go test
  /^\s*\[\s*OK\s*\]/,                                           // gtest
  /^> \S/,                                                    // npm script banner
  /^\S+\.py\s+[.sxX]+(?:\s+\[\s*\d+%\])?\s*$/,                   // pytest progress, passing marks only
];
// The YAML diagnostic block TAP prints under a test line (`  ---` … `  ...`).
// Only one opened directly under an `ok` line, and indented DEEPER than it, may
// be skipped — a test's own `---` divider at the ok line's depth is log output —
// and any line back at or above the ok line's depth ends the block and is
// judged like every other line, so a `not ok` can never hide inside one.
const TAP_YAML_OPEN_RE = /^\s*---\s*$/;
const TAP_YAML_CLOSE_RE = /^\s*\.\.\.\s*$/;
const indentOf = (line) => line.length - line.trimStart().length;
function partialOutputRead(output) {
  if (output == null) return "clean";
  if (typeof output !== "string") return "unreadable";
  let okIndent = -1; // depth of the `ok` line directly above, else -1
  let yamlIndent = -1; // depth of the `ok` line whose YAML block is open, else -1
  for (const raw of output.split("\n")) {
    const line = raw.replace(GATE_ANSI_RE, "").replace(/\r$/, "");
    if (line.trim() === "") continue;
    if (yamlIndent >= 0) {
      if (indentOf(line) > yamlIndent) {
        if (TAP_YAML_CLOSE_RE.test(line)) yamlIndent = -1;
        continue;
      }
      yamlIndent = -1;
    }
    if (okIndent >= 0 && TAP_YAML_OPEN_RE.test(line) && indentOf(line) > okIndent) {
      yamlIndent = okIndent;
      okIndent = -1;
      continue;
    }
    if (!PASS_LINE_RES.some((re) => re.test(line))) return "failure";
    okIndent = PASS_LINE_RES[0].test(line) ? indentOf(line) : -1;
  }
  // A block still open when the output stops is where the timeout landed: it
  // opened under an `ok`, so what it holds is that passing test's diagnostics.
  return "clean";
}

// Is a failure OFF the change's diff? Only when the output named at least one
// file of this tree AND the change touches none of them. Both halves fail in
// the same direction: a failure that named nothing readable, and one that named
// a file the branch edited, are both "not demonstrably off-diff" and are
// charged exactly as they were before this existed.
function offDiffFailure(files, changed) {
  const list = (Array.isArray(files) ? files : []).map((f) => String(f).replace(/\\/g, "/"));
  const touched = new Set((Array.isArray(changed) ? changed : []).map((p) => String(p).replace(/\\/g, "/")));
  const onDiff = list.filter((f) => touched.has(f));
  return { files: list, onDiff, offDiff: list.length > 0 && onDiff.length === 0 };
}

// Every failed run folded into ONE reading. A declared `reruns` budget means a
// charged failure can be several runs of the same tree, and they need not fail
// the same way: judging the LAST one alone would let an on-diff failure on run
// 1 be overwritten by an off-diff flake on run 2 and pass a change that
// demonstrably broke something. So the claim must hold across all of them —
// the union of what they named is what the change is compared against, and a
// run whose output named nothing readable makes the whole set unreadable
// (nothing can be shown off-diff about a run we cannot read, which is the
// charged direction).
function offDiffRuns(outputs, changed, { dir = "" } = {}) {
  const runs = (Array.isArray(outputs) ? outputs : []).map((o) => failingFiles(o, { dir }));
  const seen = new Set();
  const union = [];
  for (const r of runs) {
    for (const f of r) {
      if (seen.has(f)) continue;
      seen.add(f);
      union.push(f);
    }
  }
  const cls = offDiffFailure(union, changed);
  const unreadable = runs.length === 0 || runs.some((r) => r.length === 0);
  const truncated = runs.some((r) => r.truncated === true);
  return { ...cls, runs: runs.length, unreadable, ...(truncated ? { truncated: true } : {}), offDiff: cls.offDiff && !unreadable && !truncated };
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Does this SOURCE reference any of the changed files? "Off the diff" as a set
// difference over paths is far too weak a claim on its own: a test that never
// appears in the diff can still import, spawn or read a file that does, and
// then a whole-suite failure in it IS about the change (the refusal that
// prompted this work is exactly that shape — test/codex-dispatch.test.js
// spawns bin/spor.js, which the change edited). The gate must not call such a
// failure off-diff, so this is the second half of the test, and it fails
// CLOSED: an unreadable file, or a spelling this does not recognize, counts as
// a reference.
//
// Language-agnostic and deliberately over-inclusive — over-detecting a
// reference only charges a failure the way it was charged before this existed,
// while under-detecting one passes a change that broke something:
//   - the changed file's repo-relative path anywhere in the text
//     (`require("../lib/x.js")`, a comment, a spawn target);
//   - its BASENAME as a whole token, which is what a segmented spelling
//     (`path.join(ROOT, "lib", "graph.js")`) and a spawn argv leave behind;
//   - its extensionless STEM inside a quoted specifier (`require("./gates")`).
function mentionsChanged(source, changed) {
  const text = String(source || "");
  const hits = [];
  if (!text) return hits;
  for (const raw of Array.isArray(changed) ? changed : []) {
    const c = String(raw).replace(/\\/g, "/").replace(/^\.\//, "");
    if (!c) continue;
    const base = c.slice(c.lastIndexOf("/") + 1);
    const stem = base.replace(/\.[^.]+$/, "");
    if (
      text.includes(c) ||
      (base && new RegExp(`(?:^|[^A-Za-z0-9_./\\\\-])${escapeRe(base)}(?:[^A-Za-z0-9_-]|$)`).test(text)) ||
      (stem && stem !== base && new RegExp(`['"\`](?:[^'"\`\\n]*/)?${escapeRe(stem)}['"\`]`).test(text))
    ) {
      hits.push(c);
    }
  }
  return hits;
}

// The local files a source itself names — the next hop of the reference walk
// above, so a test whose CLI path or fixture lives in a helper is judged on
// what the helper names too. Same extraction as the failure reader (path
// tokens with a source extension), plus the extensionless relative specifiers
// a JS/TS import leaves, each resolved against the file's own directory and
// returned repo-relative. Candidates only: the caller keeps the ones that
// exist in the judged tree.
function referencedCandidates(source, fromPath) {
  const dir = String(fromPath || "").replace(/\\/g, "/").split("/").slice(0, -1).join("/");
  const resolve = (p) => {
    const parts = (p.startsWith("./") || p.startsWith("../") ? `${dir}/${p}` : p).split("/");
    const out = [];
    for (const seg of parts) {
      if (!seg || seg === ".") continue;
      if (seg === "..") out.pop();
      else out.push(seg);
    }
    return out.join("/");
  };
  const seen = new Set();
  const out = [];
  const add = (p) => {
    const r = resolve(String(p).replace(/\\/g, "/"));
    if (!r || r.split("/").includes("node_modules") || seen.has(r)) return;
    seen.add(r);
    out.push(r);
  };
  const text = String(source || "");
  PATH_TOKEN_RE.lastIndex = 0;
  let m;
  while ((m = PATH_TOKEN_RE.exec(text)) !== null) {
    const p = m[0].replace(/[-.+~]+$/, "").replace(/\\/g, "/");
    if (SOURCE_EXT_RE.test(p) && !/^(?:[A-Za-z]:)?\//.test(p)) add(p);
  }
  const SPEC_RE = /['"`](\.\.?\/[^'"`\n]+)['"`]/g;
  let s;
  while ((s = SPEC_RE.exec(text)) !== null) {
    const spec = s[1];
    if (SOURCE_EXT_RE.test(spec)) add(spec);
    else for (const ext of ["", ".js", ".cjs", ".mjs", ".ts", ".tsx", "/index.js"]) add(`${spec}${ext}`);
  }
  return out;
}

// The subset an isolated re-run may take: test files only, and few enough that
// "one file flaked" is still the likelier reading than "the change broke this".
function isolatableTests(files, { max = GATE_DEFAULTS.isolateMaxFiles } = {}) {
  const tests = (Array.isArray(files) ? files : []).filter((f) => TEST_PATH_RE.test(String(f)));
  return tests.length > 0 && tests.length <= intOr(max, GATE_DEFAULTS.isolateMaxFiles, { min: 1 }) ? tests : [];
}

// The declared `isolate` template with its `{files}` token filled in. The paths
// come from the extractor's own character class, so they cannot carry a quote
// or a shell metacharacter; single-quoting them anyway keeps that a property of
// this function rather than of a regex three hundred lines away.
function isolateCommand(gate, files) {
  const tpl = String((gate && gate.isolate) || "");
  const list = (Array.isArray(files) ? files : []).filter(Boolean);
  if (!tpl || !tpl.includes("{files}") || !list.length) return "";
  const args = list.map((f) => `'${String(f).replace(/'/g, "'\\''")}'`).join(" ");
  return tpl.split("{files}").join(args);
}

// The telemetry clause every charged command-gate failure carries (option (c)
// of the task): WHICH files the failure named and whether the change touches
// them, so flakes can be counted per file across gate facts instead of being
// reduced to "`npm test` exited 1". Empty when the output named nothing
// readable, so a suite whose paths this cannot read reads as it did before.
function describeFailingFiles(cls, isolation = null) {
  const c = cls || {};
  const files = c.files || [];
  if (!files.length) return "";
  const shown = files.slice(0, 5).join(", ") + (files.length > 5 ? ` (+${files.length - 5} more)` : "");
  const where = c.onDiff && c.onDiff.length
    ? `${c.onDiff.length} of which the change touches (${c.onDiff.slice(0, 3).join(", ")})`
    : "none of which the change touches";
  let s = `; the failure names ${files.length} file(s) — ${shown} — ${where}`;
  // Why a path-wise off-diff failure was still charged: one of the runs could
  // not be read (so the claim does not hold across all of them), or the failing
  // tests reference the change, or that could not be determined.
  if (c.truncated) s += ", but the failure path limit was exceeded, so the failure is not demonstrably off-diff";
  if (c.unreadable && !(c.onDiff || []).length) s += ", but at least one of the runs named no readable path, so the failure is not demonstrably off-diff";
  if ((c.reached || []).length) s += `, but the failing test(s) reference ${c.reached.slice(0, 3).join(", ")}, which the change does edit`;
  else if (c.refUnknown) s += `, and whether they reference the change could not be read (${c.refUnknown})`;
  // An isolated re-run that PASSED is a flake, never a charged failure (see
  // describeFlake) — unless the flake could not be FILED, in which case the
  // pass had no durable home and the failure is charged rather than laundered
  // into a record nothing keeps.
  if (isolation && !isolation.ok && (isolation.files || []).length) {
    s += `, and re-running ${isolation.files.join(", ")} on its own${isolation.reason ? ` (${isolation.reason})` : ""} failed too, so the failure is this tree's, not the suite's scheduling`;
  } else if (isolation && isolation.ok && (isolation.files || []).length) {
    // The filings that landed before one failed are named too: they are this
    // run's occurrences and the fact links them, so the outcome must not read
    // as if nothing was filed.
    const landed = (isolation.filed || []).filter(Boolean);
    s += `, and re-running ${isolation.files.join(", ")} on its own PASSED — an off-diff flake${landed.length ? ` filed as ${landed.join(", ")}` : ""}, but ${landed.length ? "the rest of it" : "it"} could not be filed as its own issue${isolation.fileError ? ` (${isolation.fileError})` : ""}, so the failure is charged rather than passed on a record nothing keeps`;
  }
  return s;
}

// The STRUCTURED failing-test list a charged command-gate failure carries
// onto its refusal record and escalation (task-spor-gate-escalation-auto-
// regate-on-flake-fix): the TEST files the failure named — never the lib/
// frames a stack trace dragged in, which no flake issue would ever declare —
// in first-seen order. Null when the reading cannot be trusted as the whole
// set (a run named nothing readable, or the path cap truncated it) or named no
// test file at all: an absent list is what keeps a refusal OUT of the flake
// re-gate sweep, so every doubtful reading fails in that direction.
function failingTests(cls) {
  const c = cls || {};
  if (c.unreadable || c.truncated) return null;
  const tests = (Array.isArray(c.files) ? c.files : []).map((f) => String(f).replace(/\\/g, "/")).filter((f) => TEST_PATH_RE.test(f));
  return tests.length ? tests : null;
}

// Does every failing test of a refusal belong to a FIXED flake? `covering` is
// every graph node declaring `covers_tests:` (a flake issue, or the task that
// fixed one): `{id, covers, fixed}`, where `fixed` means the node was COMPLETED
// (a live resolver, or a done/resolved status — a dismissed, abandoned or
// superseded one fixed nothing). One failing test with no fixed cover — a real
// failure beside the flake, or a flake whose issue is still open — leaves the
// refusal exactly where it is, and so does a test with ANY open cover beside a
// fixed one: an open recurrence (`issue-flake-…-r2`) says the fix did not hold.
// `attempted` is every covering issue an earlier sweep already re-gated this
// record against (the union across attempts): a set wholly inside it has been
// tried, so a flake that came back after its "fix" goes to a person rather
// than round a loop. Pure: the caller reads the graph and the record.
function flakeCoverage(failing, covering, { attempted = [] } = {}) {
  const list = (Array.isArray(failing) ? failing : []).map((f) => String(f).replace(/\\/g, "/")).filter(Boolean);
  if (!list.length) return { covered: false, why: "the refusal records no failing tests" };
  const by = new Set();
  const uncovered = [];
  const unfixed = new Set();
  for (const test of list) {
    const covers = (covering || []).filter((c) => (Array.isArray(c.covers) ? c.covers : []).some((t) => String(t).replace(/\\/g, "/") === test));
    const fixed = covers.filter((c) => c.fixed);
    if (fixed.length && fixed.length === covers.length) for (const c of fixed) by.add(c.id);
    else {
      uncovered.push(test);
      for (const c of covers) unfixed.add(c.id);
    }
  }
  if (uncovered.length) {
    return {
      covered: false,
      uncovered,
      unfixed: [...unfixed].sort(),
      why: unfixed.size
        ? `${uncovered.join(", ")} ${uncovered.length === 1 ? "is" : "are"} covered only by ${[...unfixed].sort().join(", ")}, which ${unfixed.size === 1 ? "is" : "are"} not fixed yet`
        : `${uncovered.join(", ")} ${uncovered.length === 1 ? "belongs" : "belong"} to no known flake`,
    };
  }
  const issues = [...by].sort();
  const tried = new Set((Array.isArray(attempted) ? attempted : []).map(String));
  if (issues.every((id) => tried.has(id))) return { covered: false, issues, why: `already re-gated once against ${issues.join(", ")}` };
  return { covered: true, issues, why: `every failing test is covered by a fixed flake (${issues.join(", ")})` };
}

// How an off-diff flake reads on the fact and in the log. It says all three
// things a person needs to trust a pass over a red suite: what failed, that the
// change does not touch it, and that it passed on its own on the SAME tree —
// plus the issue the flake was filed as, so a flake is never only a pass.
// `issues` is the flake's filings — ONE per failing FILE (the id is keyed on
// the file, not on the set it failed beside), so this takes a list. A bare
// string is still accepted: a caller with one filing reads the same either way.
function describeFlake(command, isolate, files, issues = null) {
  const list = (files || []).join(", ");
  const filed = (Array.isArray(issues) ? issues : issues ? [issues] : []).filter(Boolean);
  return (
    `\`${command}\` failed on ${list}, which the change does not touch, and \`${isolate}\` passed on the same tree — ` +
    "an off-diff flake by the gate's own isolation rule, not a failure of the change; the whole-suite failure is recorded as evidence" +
    (filed.length ? ` and filed as ${filed.join(", ")}` : "")
  );
}

// How a gate's attempt history reads to a person: `attempts` is one entry per
// REVIEW (or suite run), so the fix cycles it consumed are one fewer.
function describeCycles(gate, attempts) {
  const reviews = (attempts || []).length;
  const fixes = Math.max(0, reviews - 1);
  const cap = cycleCap(gate);
  return { reviews, fixes, cap, text: `${reviews} ${reviews === 1 ? "attempt" : "attempts"}: the initial one plus ${fixes} fix ${fixes === 1 ? "cycle" : "cycles"}, cap ${cap}` };
}

module.exports = {
  GATE_KINDS,
  GATE_DEFAULTS,
  SETTLED_GATE_STATES,
  canRegateState,
  owesGateEvidence,
  progressKeyAttempt,
  carriedGateObligations,
  owedGateObligations,
  INTEGRATION_MODES,
  INTEGRATION_STRATEGIES,
  fencedJson,
  normalizeGate,
  resolveGates,
  parseIntegration,
  parseRescue,
  parseImplementation,
  parseFactory,
  COMPLETION_BY,
  COMPLETION_AFTER,
  CANDIDATE_PUBLISH,
  BUNDLE_STORE_SCHEMES,
  repoScope,
  inRepoScope,
  factoryRefs,
  gateRefs,
  BLOCKING_SEVERITIES,
  matchPaths,
  protectedHits,
  armedRiskClasses,
  humanGateArmed,
  // The same predicate, under the name that fits both kinds it now serves.
  gateArmed: humanGateArmed,
  parseReviewVerdict,
  RESCUE_CATEGORIES,
  parseRescueReport,
  NO_CODE_OUTCOMES,
  NO_CODE_GATE_ID,
  CANDIDATE_GATE_ID,
  NO_CODE_ITEM_EDGES,
  NO_CODE_FOUND_EDGES,
  NO_CODE_FOUND_READS,
  parseNoCodeReport,
  noCodeFoundCandidates,
  supersederIds,
  verifyNoCodeOutcome,
  STALE_PREMISE_OUTCOME,
  verifyStalePremise,
  renderFindings,
  renderLedger,
  openPriorFindings,
  raisedUndemonstrated,
  applyReviewToLedger,
  withLedgerIds,
  rollbackCycle,
  EXECUTION_POOLS,
  EXECUTION_OUTCOMES,
  EXECUTION_OUTCOME_POOLS,
  PUBLISH_OUTCOME_POOLS,
  publishOutcomePool,
  classifyExecutionOutcome,
  findResetHint,
  resetInstant,
  recordResetAt,
  reviewerCooldownActive,
  canonicalModelFamily,
  mergeReviewerCooldown,
  executionOutcomeSettles,
  executionPoolCap,
  IMPL_CODE_POOL_OUTCOMES,
  implAttemptPool,
  implAttemptSettled,
  implAttemptKey,
  implAttemptsFor,
  reserveImplAttempt,
  settleImplAttempt,
  implAttemptsSpent,
  implAttemptDecision,
  executionPoolHeadroom,
  cycleDecision,
  cycleCap,
  CHANGES_REQUESTED,
  changesRequestDecisionId,
  readChangesRequest,
  changesRequestNote,
  describeCycles,
  rerunCap,
  rerunDecision,
  describeRerun,
  describeRerunsExhausted,
  failingFiles,
  partialOutputRead,
  offDiffFailure,
  offDiffRuns,
  mentionsChanged,
  referencedCandidates,
  isolatableTests,
  isolateCommand,
  describeFailingFiles,
  failingTests,
  flakeCoverage,
  describeFlake,
  DURABLE_FLAG_FAILURE_MODES,
  renderDurableFlagChecklist,
  OUTCOME_FIELD_FORWARDING_CHECK,
  renderOutcomeFieldForwardingCheck,
  ROW_BY_ROW_CARRY,
  FINDING_CATEGORIES,
  UNMET_CONDITION,
  UNMET_CONDITION_CARRY,
  UNREQUESTED_MECHANISM,
  OUT_OF_REPO,
  findingCategory,
  categoryOf,
  categoryTag,
  isUnrequestedMechanism,
  isOutOfRepo,
  isReleased,
  mechanismRows,
  carriedRowsOf,
  carriedFixCycles,
  rowByRowFindings,
  unmetConditionFindings,
  canonicalJson,
  CI_BRANCH_PREFIX,
  CI_PROTECTED_PATHS,
  ciConclusionVerdict,
  ciCandidateBranch,
  suiteProtectedPaths,
  parseCi,
  effectiveFactory,
  effectiveGate,
  definitionDigest,
  describeDefinition,
  stampDefinitionRevisions,
};
