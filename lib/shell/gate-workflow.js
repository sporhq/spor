// shell/gate-workflow.js — the GATE LIST as ONE deterministic workflow function
// over the replay kernel (lib/kernel/workflow.js;
// task-spor-gate-list-as-workflow-function, the second per-stage slice of
// task-spor-gate-pipeline-as-workflow-kernel, following the integration
// stage's pattern — dec-spor-integration-stage-workflow-function-driver-keeps-
// contract).
//
// gate-runner.js's runGatePipeline used to BE the control flow: the candidate
// read, the preflight over owed evidence, the superseded/scoped/no-code
// routes, the dirty-tree round-trip, the gate list with its fix cycles and
// the stateful review ledger, the shared infrastructure pool with its outage
// backoffs and reviewer pauses, the rescue lane, and the escalation — all in
// local variables a crash threw away, so a resumed pipeline re-ran from
// nothing and leaned on `gate_progress`, the rescue state and each dep's own
// idempotency (adopt-by-name, if_exists: skip) to pick up where it stopped.
// The control flow is the SAME here — every rule the runner enforced is kept
// line for line, and the existing gate-pipeline suite drives it unchanged —
// but it is now a function of (input, journal):
//
//   - every deps call is `ctx.run(key, activity, args)`, journaled under a key
//     built from the ids the pipeline already mints (the run id, the attempt,
//     the pass, the gate id, the cycle) plus a per-key sequence, so a resumed
//     worker replays the recorded RESULT and never re-executes a step that
//     landed;
//   - ONE GATE ATTEMPT is one activity (`judge`, gate-runner.js's runOneGate):
//     the suite run, the review dispatch-and-await, the human approval FILING
//     are the side effect, and its outcome is what the journal holds;
//   - a human gate's WAIT for its answer is a SIGNAL with a deadline
//     (`approval:<id>`, task-spor-gate-human-approval-await-signal): `judge`
//     files the approval item and reads its answer once, an unanswered one is
//     awaited under a deadline computed from the journaled clock, and the
//     driver polls the item and delivers the answer (or the timeout, once a
//     read past the deadline is still unanswered) — so a crash mid-wait
//     resumes the same wait under the same deadline, and the timeout is a
//     journaled signal that settles BLOCKED the same way on every replay;
//   - the fix cycle's and the rescue's run-terminal waits are SIGNALS
//     (`run:<id>`, `rescue-run:<id>`) when the deps wire the dispatch halves
//     (gate-deps.js's `dispatchFix`/`dispatchRescue` + `awaitRun`; the
//     one-shot `fix`/`rescue` are their tagged compositions): the launch is
//     journaled with the run it started, the workflow suspends on the run's
//     terminal state, and a worker that died mid-fix resumes awaiting the
//     SAME run — never dispatching a second (dec-spor-adopt-by-name-returns-
//     existing underneath, as a belt);
//   - the outage backoff and the in-process reviewer wait are DURABLE TIMERS
//     (`sleepUntil`), sliced exactly as the runner sliced them so a stop is
//     still answered inside the wait, and every `interrupted` hand-up — a
//     stop, a reviewer PAUSE (its timer is the pause itself), pending
//     evidence, an unverifiable evidence origin — is a durable YIELD: the
//     result is journaled, the workflow suspends, the driver hands the result
//     up exactly as before (the work loop's re-offer is still the scheduler),
//     and the re-driven workflow continues into a NEW PASS over the same
//     journal instead of replaying the interrupted verdict forever;
//   - the clock is journaled (`ctx.now`): a replayed fact carries the date it
//     was first written under, and a rebuilt result is byte-identical;
//   - a stop request (`deps.stopping`) is a journaled READ: live and replayed
//     runs take the same branch.
//
// What stays bespoke is the ACTIVITIES table at the bottom: each is a side
// effect on git, the graph or a harness, and each must be idempotent under its
// key, because the kernel records a result once but the effect is
// at-least-once (a crash between executing and journaling re-runs it).
//
// Determinism rules this file holds to, so that live and replayed runs take
// the same branch:
//   - every decision reads journaled data only — the activities' results, the
//     journaled clock, and the journaled INPUT (`open`: which deps the caller
//     wired), never `Date.now()`, a live `typeof deps.x` or a live git call;
//   - every activity result is JSON-plain (the binding round-trips it), so a
//     live result and its replay are the same value;
//   - a log line is a NON-journaled side effect held to the live portion of a
//     run (`ctx.isReplaying()`), never re-emitted on resume;
//   - a kernel control throw (a suspend, a replay fault) passes through every
//     try/catch UNTOUCHED (`isControlFlow`): a journaled step taken on the
//     way out of a suspend would land out of order and poison the next resume.
//
// The gate stage is a PURE FUNCTION of its journal
// (task-spor-delete-loop-resume-machinery-after-workflow-stages): `open`
// journals the gate list and the rescue block the attempt opened under, and
// every pass iterates that journaled copy, so a completed journal replays to
// its verdicts under an edited factory and a parked one refuses before its
// next live step (the shared live-step guard, stage-workflow.js). The
// `gate_progress` saves and the rescue-state saves are still activities here —
// they are what `spor runs`, `--regate` and the flake-evidence debt read off
// the run record — but no resume reads them back to rebuild a pipeline: the
// journal is the progress. A journal this worker cannot continue is REFUSED
// through the same tombstone-then-settle door as the other two stages
// (`driveGatePipeline` -> stageWorkflow.settleOrRefuse): the definition it
// opened under changed, or it was recorded by another workflow version, and
// the attempt is escalated to a person — never re-judged over a fresh
// in-memory journal. A REPLAY FAULT (a key sequence the code no longer
// produces) is a determinism bug and a hard failure, never a fallback.
"use strict";

const gates = require("../kernel/gates.js");
const candidate = require("../kernel/candidate.js");
const { Execution, isControlFlow } = require("../kernel/workflow.js");
const gateRunner = require("./gate-runner.js");
const stageWorkflow = require("./stage-workflow.js");
const { plain } = stageWorkflow;

const WORKFLOW_NAME = "gates";
// "2": `open` journals the gate list and rescue block, every run await is
// followed by a journaled `afterAwait` read, and the binding digest covers the
// gate stage's own inputs. "3": the factory's `definition` PROVENANCE joins
// the binding — `open` journals it and every pass reads the journaled copy
// (issue-spor-gate-workflow-unjournaled-regate-and-provenance). A journal of
// an older version is refused through settleOrRefuse (a new attempt is `spor
// work --regate <run>`), never patched.
const WORKFLOW_VERSION = "3";

// A yield's timer when the interrupted result names no wake of its own: the
// yield exists to hand the slot back — the work loop re-offers the pipeline on
// its own retry window — so the timer only has to be past by the time any
// re-drive arrives, never to pace it. A reviewer PAUSE names its wake
// (`paused_until`), and that IS the timer.
// The floor on an approval yield's wake: the in-driver poll honoured
// `poll_ms` down to a second, but a yield is paced by the loop's pass and
// costs a handful of journal lines per round, so a day-long wait is never
// journaled at sub-minute cadence.
const APPROVAL_YIELD_MIN_MS = 60000;
const YIELD_MS = 1000;

const { OUTAGE_BACKOFF_SLICE_MS, REVIEWER_PAUSE_PARK_MS, EMPTY_DIFF_NO_RESCUE_WHY, FLAKE_EDGE } = gateRunner;
// Why an unfollowable fix cycle is never rescued (the `noRescueWhy` the
// escalation line prints): the rescue lane dispatches into the run's own
// checkout, which the unfollowed fixer may still hold.
const UNFOLLOWABLE_FIX_NO_RESCUE_WHY = "after a fix run this worker could not follow to its end — the fixer may still hold the checkout a rescue would be dispatched into";

// The gate stage's BINDING: the runtime-effective inputs its control flow and
// its live activities read — the gate list, the rescue lane, the
// implementation block (pool caps, retry backoff), the completion boundary, the
// trusted ref, the protected paths, the test lane, the risk classes — AND the
// factory's `definition` provenance (`gates.describeDefinition`: the factory
// and gate node revisions and digests). Provenance is bound because the pass
// DOES branch on it: every recorded fact and every evidence-reuse comparison
// (a saved filing intent, retained evidence, a retained pass) compares the
// saved `definition` against the factory's, so a provenance-only edit — a
// re-stamped revision — under a parked journal would change what a replay
// reuses (issue-spor-gate-workflow-unjournaled-regate-and-provenance). The
// gate stage is a pure function of its journal with no exceptions: a changed
// provenance under a parked journal is refused like any other binding change,
// while a COMPLETED journal still replays to its verdicts under it. Never the
// rename chain, the repo scope or the factory id, which no gate branches on.
// `gates.effectiveFactory` strips each gate's `source` provenance from the
// gate list itself (as the attestation digests do); the `definition` block
// rides BESIDE that effective definition in the digest, since effectiveFactory
// omits it — and because `definition.gates[].source` names where each gate
// came from, an inline gate re-referenced by id (or the reverse) under a
// PARKED journal is a provenance change and refuses too.
const BINDING_WHAT = "the gate list, rescue, implementation, completion, trusted ref, protected paths, test lane, risk classes and definition provenance";
// The bound inputs, as one JSON-plain object: what `open` journals (so every
// pass reads the copy the attempt opened under) and what the digest covers.
// GROWING this list is a journal-format change: a journal recorded without the
// new key would replay with the live value in its place and could diverge
// under an edit — bump WORKFLOW_VERSION with it (the driver's replay-fault
// reading against the journaled digest is the backstop, not the contract).
function bindingOf(factory) {
  const f = factory || {};
  return plain({
    gates: f.gates || [],
    rescue: f.rescue == null ? null : f.rescue,
    implementation: f.implementation == null ? null : f.implementation,
    completion: f.completion == null ? null : f.completion,
    trustedRef: f.trustedRef == null ? null : f.trustedRef,
    protectedPaths: f.protectedPaths || [],
    testLaneProfile: f.testLaneProfile == null ? null : f.testLaneProfile,
    riskClasses: f.riskClasses || {},
    definition: f.definition == null ? null : f.definition,
  });
}
function definitionBindingDigest(factory, pinHead) {
  const binding = bindingOf(factory);
  // A child journal pinned to the head it judges (the integration re-gate)
  // binds that head too; unpinned digests stay byte-identical.
  return gates.definitionDigest({ ...gates.effectiveFactory(binding), definition: binding.definition, ...(pinHead ? { pinHead } : {}) });
}

// The fail-closed throw (stage-workflow.js definitionMismatchError).
// `provenance` is {journaled, live}: the `definition` the journal's `open`
// entry bound and the live factory's, so a refusal records both.
function definitionMismatchError({ nodeId, runId, journaled, live, provenance = null }) {
  return stageWorkflow.definitionMismatchError({ stage: "gate", what: BINDING_WHAT, subject: "gate pipeline", nodeId, runId, journaled, live, provenance });
}

// Which of the optional deps the caller wired — journaled as part of the input
// so a replay branches exactly as the live run did, whatever the deps object
// looks like on the resuming worker.
function depsShape(deps) {
  const fn = (k) => typeof deps[k] === "function";
  return {
    checkEvidenceOrigins: fn("checkEvidenceOrigins"),
    pinCandidate: fn("pinCandidate"),
    demote: fn("demote"),
    withdrawHold: fn("withdrawHold"),
    readFact: fn("readFact"),
    linkFact: fn("linkFact"),
    evidenceOrigin: fn("evidenceOrigin"),
    gateEvidenceRecorded: fn("gateEvidenceRecorded"),
    acceptsEvidenceOrigin: fn("acceptsEvidenceOrigin"),
    saveCarriedProgress: fn("saveCarriedProgress"),
    saveGateProgress: fn("saveGateProgress"),
    loadGateProgress: fn("loadGateProgress"),
    loadGatePools: fn("loadGatePools"),
    saveGatePools: fn("saveGatePools"),
    lastKnownRetry: fn("lastKnownRetry"),
    stampReviewerCooldown: fn("stampReviewerCooldown"),
    reviewerIndependence: fn("reviewerIndependence"),
    stopping: fn("stopping"),
    retainedHeadIsAncestor: fn("retainedHeadIsAncestor"),
    loadRescueState: fn("loadRescueState"),
    saveRescueState: fn("saveRescueState"),
    premature: fn("premature"),
    resolved: fn("resolved"),
    landed: fn("landed"),
    commitsLanded: fn("commitsLanded"),
    noCodeClaim: fn("noCodeClaim"),
    node: fn("node"),
    fix: fn("fix"),
    rescue: fn("rescue"),
    // The human gate's wait as a signal needs only the driver-side read: the
    // filing stays inside `judge`. A journal opened without this key (an
    // older one) keeps the in-activity poll it was recorded under.
    approvalSignals: fn("checkApproval"),
    // The approval wait as a YIELD between polls (task-spor-pipeline-graph-
    // writes-owner-guard-and-approval-slot): with it, the workflow journals an
    // awaiting-approval marker and suspends on a timer, so the loop frees the
    // slot and re-offers the pipeline at the next poll. A journal opened
    // without this key (recorded before it existed) keeps the in-driver poll
    // it was recorded under — the key is read from the journaled `open`. It
    // needs a PERSISTED journal (`workflowJournal`): a yield hands the wait to
    // the journal, and a pipeline driven over an in-memory one (a legacy run)
    // would lose the deadline it journaled and start the wait over on every
    // re-drive — so without a journal the in-driver poll stays.
    approvalYield: fn("checkApproval") && fn("workflowJournal"),
    // The fix cycle as dispatch + signal needs both halves: a launcher that
    // returns the run it started (or adopted) and a driver-side wait that
    // delivers the run's terminal state. A one-shot `fix` WINS over them
    // unless it is their own composition (gate-deps tags it
    // `composedOfSignals`): a caller that overrides `fix` on the real deps
    // means that fix, not the halves it did not touch. Same for the rescue.
    fixSignals: fn("dispatchFix") && fn("awaitRun") && (!fn("fix") || deps.fix.composedOfSignals === true),
    rescueSignals: fn("dispatchRescue") && fn("awaitRun") && fn("rescueReport") && (!fn("rescue") || deps.rescue.composedOfSignals === true),
  };
}

// The workflow function. `input` is {item, factory, deps, log, driver}: `log`
// is the caller's logger (held to the live portion of a run), `driver` a side
// channel the driver reads a yielded result from.
async function gateWorkflow(ctx, input) {
  const { item, factory } = input;
  const nodeId = item.node_id;
  const runId = item.run_id;
  const attempt = item.attempt || 0;
  // One PASS over the pipeline per epoch: a yield ends an epoch, and the
  // re-driven workflow runs the next one over fresh keys.
  let epoch = 0;
  const seq = new Map();
  const K = (...parts) => {
    const base = [runId, "gates", `a${attempt}`, `e${epoch}`, ...parts.filter((p) => p != null && p !== "")].join("/");
    const n = (seq.get(base) || 0) + 1;
    seq.set(base, n);
    return `${base}#${n}`;
  };
  const act = (name, args, ...scope) => ctx.run(K(...scope, name), name, args);
  const now = (...scope) => ctx.now(K(...scope, "now"));
  const log = (line) => {
    if (!ctx.isReplaying() && typeof input.log === "function") input.log(line);
  };

  const pinHead = input.pinHead || null;
  const liveDigest = definitionBindingDigest(factory, pinHead);
  // The journaled INPUT: the deps the caller wired, the attempt, the binding
  // digest — and the gate list and rescue block themselves, so every pass
  // iterates the copy the attempt opened under (a pure function of the
  // journal: a completed journal replays to its verdicts whatever the live
  // factory reads, and a parked one refuses at its next live step, below).
  const binding = bindingOf(factory);
  const opened = await ctx.run(K("open"), "open", {
    has: depsShape(input.deps || {}),
    attempt,
    digest: liveDigest,
    factoryId: factory.id || null,
    pinHead,
    ...binding,
  });
  // A journal opened for a different head is never continued: refuse before
  // anything replays, even a completed one (its verdicts judged another commit).
  const provenance = { journaled: opened.definition == null ? null : opened.definition, live: factory.definition == null ? null : factory.definition };
  if ((opened.pinHead || null) !== pinHead) throw definitionMismatchError({ nodeId, runId, journaled: opened.digest, live: liveDigest, provenance });
  // The definition binding, enforced only before a LIVE kernel step — the
  // shared rule of every stage (stage-workflow.js guardedKernel): a journal
  // that already holds the pipeline's whole story replays to its result
  // whatever the live factory reads; one parked mid-pipeline refuses before
  // its next activity, clock read, timer or signal wait is journaled. The
  // driver then settles the attempt as REFUSED (see `driveGatePipeline`).
  // `act`/`now` above close over `ctx`, so rebinding it here guards them too.
  ctx = stageWorkflow.guardedKernel(ctx, { journaled: opened.digest, live: liveDigest, mismatch: () => definitionMismatchError({ nodeId, runId, journaled: opened.digest, live: liveDigest, provenance }) });
  const has = opened.has;
  // The factory as the ATTEMPT reads it: every bound input from the journal
  // (so a replay under an edited factory branches exactly as the recording
  // did, and reaches the live-step guard rather than a key mismatch) — the
  // definition provenance included, since the facts and the evidence-reuse
  // comparisons below read `factory.definition` — the rest (id, repo scope)
  // live, since nothing here branches on them.
  const bound = { ...factory };
  for (const k of Object.keys(binding)) if (opened[k] !== undefined) bound[k] = opened[k];

  for (;; epoch += 1) {
    const result = await gatePass({ ctx, input, factory: bound, has, K, act, now, log });
    if (result.state !== "interrupted") {
      // The journal's CLOSING entry: with it, a full replay stays inside the
      // recorded past to the very end, so the pass's trailing log lines (a
      // gate's verdict after its last journaled step) are never re-emitted.
      await act("settled", { state: result.state }, "settled");
      return result;
    }
    // The durable YIELD: the result is journaled, the driver hands it up, and
    // the re-drive continues into the next pass once the timer is past — a
    // reviewer pause's own wake, else the short yield.
    // The parked result rides the Suspend's own detail (`meta`, the kernel's
    // channel for live driver data) rather than a side slot on the input.
    const parked = await act("yield", result, "yield");
    const at = now("yield");
    const pausedUntil = parked && parked.paused_until ? (typeof parked.paused_until === "number" ? parked.paused_until : Date.parse(parked.paused_until)) : NaN;
    // `yieldUntil`: a yield hands the slot back, so it suspends at least once
    // whatever the clock reads (kernel yieldUntil — the parent's own yield
    // already does). Same journal entry as sleepUntil, so an older journal
    // replays unchanged.
    ctx.yieldUntil(K("yield", "timer"), Number.isFinite(pausedUntil) && pausedUntil > at + YIELD_MS ? pausedUntil : at + YIELD_MS, { parked });
  }
}

// ONE pass over the whole pipeline — runGatePipeline's body, deps calls
// journaled. Returns the pipeline's result (an `interrupted` one is yielded by
// the caller).
async function gatePass({ ctx, input, factory, has, K, act, now, log }) {
  const { item } = input;
  // The code the worker LOADED (deps.code, bin/spor.js workerCodeIdentity),
  // stamped on every fact. Deliberately not journaled: it names the process
  // that wrote the fact, so a resume on newer code stamps the newer code, and
  // the occupant comparison ignores the stamp (gateNodeShape).
  const workerCode = (input.deps && input.deps.code) || null;
  const nodeId = item.node_id;
  const runId = item.run_id;
  const results = [];
  const facts = [];
  // A deps call that may throw: the failure is journaled and rethrown by the
  // kernel, and the pipeline's own try/catch takes it as it always did — but a
  // kernel control throw must pass through untouched — and so must a LIVE
  // loss of the pipeline lease (PipelineOwnerLost, the owner guard on every
  // durable writer — issue-spor-pipeline-completion-writers-unfenced): a
  // displaced driver stops at the first refused write rather than logging it
  // as a best-effort failure and walking on to the next one. A REPLAYED one is
  // only a journal entry, read as the failure it always was.
  const rethrowControl = (e) => {
    if (isControlFlow(e)) throw e;
    if (e && e.code === "PIPELINE_OWNER_LOST" && !e.replayed) throw e;
  };
  // `deps.acceptsEvidenceOrigin(origin)` as a journaled read; `true` when the
  // caller wired none (the original `deps.x && !deps.x(origin)` reading).
  const accepts = async (origin) => !has.acceptsEvidenceOrigin || !!(await act("acceptsEvidenceOrigin", { origin }, "origin"));
  // `deps.stopping()` as a journaled read.
  const stopping = async () => has.stopping && !!(await act("stopping", {}, "stop"));
  // The PASS's own journaled input: whether this drive is a resumed one (the
  // loop marks an adopted orphan and a parked re-offer `resumed`; the
  // supersession check below keys on it). Journaled per pass, so a pass a
  // later worker CONTINUES keeps the reading its first drive made, and a pass
  // that starts fresh after a yield reads the live flag.
  const pass = await act("pass", { resumed: !!item.resumed }, "pass");
  const resumedDrive = !!(pass && pass.resumed);

  // Enumerate debt and refuse an unrelated graph before any ordinary work.
  let evidencePreflight = null;
  if (has.checkEvidenceOrigins) {
    let origin;
    try { origin = await act("checkEvidenceOrigins", {}, "preflight"); } catch (e) { rethrowControl(e); origin = { ok: false, reason: e.message || String(e) }; }
    if (!origin || !origin.ok) return { state: "interrupted", gates: results, facts, reason: origin && origin.reason || "pending flake evidence origin could not be verified" };
    evidencePreflight = origin;
  }
  let changed = null;
  let changedReason = null;
  let changedHead = null;
  let changedCwd = null;
  let changedDirty = false;
  let changedGone = false;
  let noCodeRefusal = null;

  // RE-PIN the candidate (task-spor-factory-candidate-record, §3.3) — see
  // gate-runner.js for the full account; the pin is fail-soft, except that the
  // SUBMISSION pin is checked against `candidateSubmitted` before gate 0.
  let pinnedCandidate = null;
  let pinFailureReason = null;
  let pinIgnorable = false;
  const pin = async (submittedBy, { runId = null } = {}) => {
    if (!factory.implementation || !has.pinCandidate) return;
    try {
      const r = await act("pinCandidate", { submittedBy, runId }, "pin");
      if (r && r.ok) {
        if (r.change === "refused-settled") {
          pinIgnorable = true;
          return;
        }
        pinnedCandidate = r.candidate || pinnedCandidate;
        pinFailureReason = (r.publish_pending && r.publish_pending.reason) || null;
        if (r.change === "created" || r.change === "superseded") {
          log(`work: pinned candidate ${r.candidate.candidate_id} for ${nodeId} (tree ${String(r.candidate.tree).slice(0, 12)}, ${submittedBy.stage})`);
        }
      } else if (r && r.reason) {
        pinFailureReason = r.reason;
        log(`work: no candidate could be pinned for ${nodeId} (${r.reason}) — the tree is judged regardless`);
      }
    } catch (e) {
      rethrowControl(e);
      pinFailureReason = (e && e.message) || String(e);
      log(`work: no candidate could be pinned for ${nodeId} (${(e && e.message) || e}) — the tree is judged regardless`);
    }
  };
  let change = null;
  // The deps' own copy of the change set, set from the JOURNALED read on every
  // read — live or replayed — so a pass resumed past `changedPaths` judges the
  // same change its first drive read (gate-deps.js restoreChange). A pure
  // in-memory hand-back, never a decision: nothing here branches on it.
  const restoreChange = (r) => {
    if (input.deps && typeof input.deps.restoreChange === "function") input.deps.restoreChange(r);
  };

  // The diff under judgement, read once and refreshed after every fix cycle.
  const readChanged = async (submittedBy = { stage: "implementation", cycle: 0, rescue: 0 }, pinOpts = {}) => {
    changedDirty = false;
    changedGone = false;
    try {
      const r = await act("changedPaths", { trustedRef: factory.trustedRef }, "changed");
      restoreChange(r);
      if (r && r.ok) {
        changed = r.paths || [];
        changedHead = r.head || null;
        changedCwd = r.cwd || null;
        change = { head: r.head || null, base: r.base || null, trustedRef: r.trustedRef || factory.trustedRef, trustedSha: r.trustedSha || null, branch: r.branch || null };
        changedReason = null;
        await pin(submittedBy, pinOpts);
        return true;
      }
      changedReason = (r && r.reason) || "the change under judgement could not be read";
      changedDirty = !!(r && r.dirty);
      changedGone = !!(r && r.gone);
    } catch (e) {
      rethrowControl(e);
      restoreChange(null);
      changedReason = `the change under judgement could not be read: ${(e && e.message) || e}`;
    }
    changed = null;
    changedCwd = null;
    change = null;
    return false;
  };
  // The graph-state half of a refusal (§10.7): only ever with a blocker id.
  const demote = async (gate, { state, blockerId }) => {
    if (!has.demote) return { demoted: false, note: null, reason: null };
    let r = null;
    try {
      r = await act("demote", { item, gate, state, blockerId: blockerId || null }, "demote", gate.id);
    } catch (e) {
      rethrowControl(e);
      r = { ok: false, reason: `${(e && e.message) || e}` };
    }
    if (r && r.ok) return { demoted: !!r.demoted, note: r.note || null, reason: null };
    const reason = (r && r.reason) || "no response";
    log(`work: gate ${gate.id} refused ${nodeId}, but the item could not be demoted on the graph (${reason}) — the verdict still stands`);
    return { demoted: false, note: null, reason };
  };

  // An `existing` fact the write door cannot vouch for is reconciled by a READ
  // (F10): is the occupant this record, and which owed occurrence edges are on it.
  const reconcileExisting = async (gate, id, markdown, owed, origin) => {
    let seen = null;
    try {
      seen = has.readFact ? await act("readFact", { id, markdown, nodeId, gate, flakeIssues: owed, origin }, "readFact") : { ok: false, reason: "this worker has no door to read it back through" };
    } catch (e) {
      rethrowControl(e);
      seen = { ok: false, reason: `${(e && e.message) || e}` };
    }
    if (!seen || !seen.ok) {
      log(
        `work: gate ${gate.id}'s fact ${id} was already on the graph and could not be read back (${(seen && seen.reason) || "no response"}) — ` +
          `this verdict is not reported as recorded${owed.length ? `, and the occurrence of ${owed.join(", ")} stays owed rather than assumed recorded` : ""}`
      );
      return { id: null, linked: [] };
    }
    if (!seen.same) {
      log(
        `work: gate ${gate.id}'s fact id ${id} is occupied by a different record — this markdown did not land, so the verdict stands but is not on the graph` +
          (owed.length ? `; the occurrence of ${owed.join(", ")} stays owed` : "")
      );
      return { id: null, linked: [] };
    }
    const edges = Array.isArray(seen.edges) ? seen.edges : [];
    const family = (id) => String(id).replace(/-r[2-4]$/, "");
    const hasEdge = (issue) => edges.some((e) => e && family(e.to) === family(issue) && String((e && e.type) || "") === FLAKE_EDGE);
    const paid = owed.filter(hasEdge);
    if (paid.length < owed.length) {
      log(
        `work: gate ${gate.id}'s fact ${id} was already on the graph without ${owed.filter((i) => !hasEdge(i)).join(", ")} on it — ` +
          "that occurrence is still owed an edge"
      );
    }
    return { id, linked: paid };
  };

  // Pay what the fact could not carry (F13), through the idempotent add_edge door.
  const payFlakeEdges = async (gate, id, unpaid, flake, origin) => {
    if (!has.linkFact) return [];
    const paid = [];
    for (const issue of unpaid) {
      let r = null;
      try {
        r = await act("linkFact", { id, type: FLAKE_EDGE, to: issue, nodeId, gate, file: (flake.files || [])[gateRunner.flakeIssues(flake).indexOf(issue)], files: flake.files || [], origin }, "linkFact");
      } catch (e) {
        rethrowControl(e);
        r = { ok: false, reason: `${(e && e.message) || e}` };
      }
      if (r && r.ok) {
        paid.push(issue);
        log(`work: the occurrence of ${issue} was linked onto ${id} directly — the fact's own write had found the id already taken`);
      } else {
        log(`work: the occurrence of ${issue} could not be linked onto ${id} (${(r && r.reason) || "no response"}) — it stays owed, for the next fact of this refusal to pay`);
      }
    }
    return paid;
  };

  let pipelineEvidenceOrigin = null;
  try { pipelineEvidenceOrigin = has.evidenceOrigin ? await act("evidenceOrigin", {}, "origin") : null; } catch (e) { rethrowControl(e); /* a filing refuses below if its origin cannot be verified */ }
  const reportedEvidence = new Set();
  // `fact` is the verdict's identity for the store's idempotency key — the
  // fact's DETERMINISTIC id, reported even when its graph write failed: the
  // verdict stands without the fact, and an execution store that never hears
  // it refuses the integration start and every completion after it
  // (issue-spor-integration-landed-not-recorded-on-server-execution).
  const reportEvidence = async (gate, outcome, { fact, candidate_id = null, head = null, rescue = 0 } = {}) => {
    if (!fact || !has.gateEvidenceRecorded) return;
    const key = JSON.stringify([gate.id, rescue, fact, candidate_id, head]);
    if (reportedEvidence.has(key)) return;
    try {
      const reported = await act("gateEvidenceRecorded", { gate, verdict: outcome.verdict, fact, candidate_id, head, rescue }, "evidence", gate.id);
      if (reported && (reported.ok || reported.deferred)) reportedEvidence.add(key);
    } catch (e) { rethrowControl(e); log(`work: gate ${gate.id} completed evidence could not be reported (${e.message || e})`); }
  };
  const restoreResult = (result) => {
    const matches = (r) => r.gate === result.gate && (r.rescue || 0) === (result.rescue || 0);
    const index = results.findIndex(matches);
    if (index < 0) { results.push({ ...result }); return; }
    results[index] = { ...result };
    for (let i = results.length - 1; i > index; i--) if (matches(results[i])) results.splice(i, 1);
  };

  // The gate's durable memory across fix cycles AND worker processes
  // (gate_progress) — optional deps, fail-soft.
  const loadProgress = async (gate, rescue = 0) => {
    if (!has.loadGateProgress) return null;
    try {
      const p = await act("loadGateProgress", { gate, item, ...(rescue ? { rescue } : {}) }, "progress", gate.id);
      return p && typeof p === "object" ? p : null;
    } catch (e) {
      rethrowControl(e);
      log(`work: gate ${gate.id} progress could not be read (${(e && e.message) || e}) — starting the gate from cycle 0`);
      return null;
    }
  };
  const passProgress = new Map();
  const preAttempts = new Map();
  const preAttemptsOf = (rescue = 0) => preAttempts.get(Number(rescue) || 0) || [];
  const shownAttempts = (gate, attempts, rescue = 0) => (preAttemptsOf(rescue).length && gate.id === factory.gates[0].id ? [...preAttemptsOf(rescue), ...attempts] : attempts);
  // The first gate's saves carry the dirty-tree round-trip so a later save of
  // the ledger never drops the record that it was spent.
  const withPre = (gate, progress, rescue = 0) => {
    const pre = preAttemptsOf(rescue);
    return pre.length && gate.id === factory.gates[0].id && !progress.preAttempts ? { ...progress, preAttempts: pre } : progress;
  };
  const saveProgress = async (gate, progress, rescue = 0) => {
    passProgress.set(`${rescue}:${gate.id}`, JSON.parse(JSON.stringify(progress)));
    if (!has.saveGateProgress) return;
    try {
      await act("saveGateProgress", { gate, item, progress: withPre(gate, progress, rescue), ...(rescue ? { rescue } : {}) }, "progress", gate.id);
    } catch (e) {
      rethrowControl(e);
      log(`work: gate ${gate.id} progress could not be saved (${(e && e.message) || e}) — a resumed pipeline would restart this gate`);
    }
  };

  // Takes the gate's OUTCOME object whole and the per-site extras — see
  // gate-runner.js `gateFactFields`. `carried` replays an obligation an EARLIER
  // attempt owes (task-spor-gate-regate-obligation-semantics).
  const record = async (gate, outcome, extras = {}, evidenceChange = change, evidenceDefinition = factory.definition || null, origin = pipelineEvidenceOrigin, evidenceCandidateId = pinnedCandidate && pinnedCandidate.candidate_id || null, continuation = null, carried = null) => {
    const fields = gateRunner.gateFactFields(outcome, extras);
    const { verdict, detail, escalatedTo, rescue, flake } = fields;
    let factId = null;
    let mintedId = null;
    let linked = [];
    const owed = gateRunner.flakeEdges(flake);
    if (gateRunner.flakeIssues(flake).length && !(await accepts(origin))) return { id: null, linked: [], pending: true };
    // Write the obligation BEFORE attempting graph publication.
    const persistEvidence = async (paid, receipt = null) => {
      if (!flake && !gateRunner.flakeIssues(flake).length) return true;
      const key = carried ? `carried:${carried.carryKey}` : `${rescue || 0}:${gate.id}`;
      const previous = passProgress.get(key) || (carried ? null : await loadProgress(gate, rescue || 0)) || {};
      const { filingIntent: consumedIntent, ...rest } = previous;
      const progress = { ...rest, evidence: { outcome: fields, payment_receipts: paid, change: evidenceChange, definition: evidenceDefinition, gate, origin, candidate_id: evidenceCandidateId, ...(continuation ? { continuation } : {}), ...(receipt || {}) } };
      try {
        if (carried) {
          if (!has.saveCarriedProgress) throw new Error("this pipeline cannot write a carried obligation's receipt");
          await act("saveCarriedProgress", { carryKey: carried.carryKey, progress }, "carried");
        } else if (has.saveGateProgress) await act("saveGateProgress", { gate, item, progress, ...(rescue ? { rescue } : {}) }, "progress", gate.id);
        passProgress.set(key, JSON.parse(JSON.stringify(progress)));
        return true;
      } catch (e) {
        rethrowControl(e);
        log(`work: gate ${gate.id} occurrence evidence could not be saved (${e.message || e}) — publication waits for a resumable record`);
        return false;
      }
    };
    if (!await persistEvidence(flake)) return { id: null, linked: [], pending: true };
    try {
      const fact = gateRunner.buildGateFact({
        ...fields,
        gate, nodeId, runId, project: item.project || null,
        date: new Date(now("record", gate.id)).toISOString().slice(0, 10),
        factory: factory.id,
        attempt: carried ? carried.attempt : item.attempt || 0,
        change: evidenceChange,
        definition: evidenceDefinition,
        code: workerCode,
      });
      mintedId = fact.id;
      const wrote = await act("recordFact", { id: fact.id, markdown: fact.markdown, nodeId, gate, verdict, flakeIssues: owed, origin, candidate_id: evidenceCandidateId, head: evidenceChange && evidenceChange.head || null, ...(rescue ? { rescue } : {}) }, "fact", gate.id);
      if (wrote && (wrote.ok || wrote.existing)) {
        if (wrote.ok && (!wrote.existing || wrote.identical)) {
          factId = fact.id;
          linked = Array.isArray(wrote.linked) ? wrote.linked.filter((id) => owed.includes(id)) : owed;
        } else {
          const seen = await reconcileExisting(gate, fact.id, fact.markdown, owed, origin);
          factId = seen.id;
          linked = seen.linked;
        }
        const unpaid = owed.filter((i) => !linked.includes(i));
        if (factId && unpaid.length) linked = [...linked, ...(await payFlakeEdges(gate, factId, unpaid, flake, origin))];
      } else log(`work: gate ${gate.id} outcome could not be recorded on the graph (${(wrote && wrote.reason) || "no response"}) — the verdict still stands`);
    } catch (e) {
      rethrowControl(e);
      log(`work: gate ${gate.id} outcome could not be recorded on the graph (${(e && e.message) || e}) — the verdict still stands`);
    }
    if (factId) facts.push(factId);
    const defGate = evidenceDefinition && Array.isArray(evidenceDefinition.gates) ? evidenceDefinition.gates.find((g) => g.id === gate.id) : null;
    const finishedAt = now("record", gate.id);
    results.push({ gate: gate.id, kind: gate.kind, verdict, detail: detail || null, fact: factId, escalated_to: escalatedTo || null, ...(rescue ? { rescue } : {}),
      ...(fields.reviewer && fields.reviewer.profile ? { reviewer: { ...fields.reviewer } } : {}),
      source: gate.source || "inline", digest: defGate && defGate.digest || null, revision: defGate && defGate.revision || null,
      head: evidenceChange && evidenceChange.head || null, base: evidenceChange && evidenceChange.base || null,
      ...(evidenceCandidateId ? { candidate_id: evidenceCandidateId } : {}),
      cycles: fields.attempts ? fields.attempts.length : 1,
      started_at: fields.startedAt == null ? null : new Date(fields.startedAt).toISOString(), finished_at: new Date(finishedAt).toISOString(),
      duration_ms: fields.startedAt == null ? null : Math.max(0, finishedAt - fields.startedAt),
    });
    const paid = gateRunner.flakePaidBy(flake, { id: factId, linked });
    const persisted = await persistEvidence(paid, { complete: gateRunner.flakeEdges(paid).length === 0, fact: factId, result: results[results.length - 1] });
    const pending = !persisted || gateRunner.flakeEdges(paid).length > 0;
    if (!pending && !carried) await reportEvidence(gate, fields, { fact: factId || mintedId, candidate_id: evidenceCandidateId, head: evidenceChange && evidenceChange.head || null, rescue: rescue || 0 });
    return { id: factId, linked, pending };
  };

  // THE HUMAN GATE'S WAIT as a signal with a deadline
  // (task-spor-gate-human-approval-await-signal). `judge` filed the approval
  // item and found it unanswered; the deadline is the gate's
  // `approval_timeout_ms` from the JOURNALED clock read here, so a resumed
  // drive waits out the same deadline the first one set. The driver polls the
  // item (`deps.checkApproval`) and delivers its answer as signal
  // `approval:<id>` — or `{state: "stopped"}` on a stop, which blocks exactly
  // as the in-activity poll's stop did, or `{state: "timeout"}` once a read
  // past the deadline still finds it unanswered: BLOCKED, never decided on
  // the person's behalf. The deadline is the DRIVER's to deliver, not the
  // kernel's `awaitSignal` deadline: the kernel times an await out without
  // suspending when its clock is already past it, so a drive resumed after
  // the deadline would settle blocked without ever reading an approval the
  // person gave while no worker was running. Delivered by the driver, the
  // timeout always follows a read, so an answer wins over the deadline as it
  // did in the in-activity poll — and, journaled as a signal, it replays the
  // same way. What to poll — the item, the judged head, the deadline — rides
  // the await's `meta` onto the Suspend's detail (re-supplied on replay too,
  // so a drive whose replay ends on this await knows them).
  const awaitApproval = async (gate, cycle, pending, head, rescue) => {
    const id = pending && pending.id;
    const classes = (pending && pending.classes) || [];
    const scope = ["approval", `r${rescue}`, gate.id, `c${cycle}`];
    const stoppedAtStart = await stopping();
    if (stoppedAtStart && !has.approvalYield) return gateRunner.approvalBlocked(id, classes);
    const at = now(...scope);
    const deadlineAt = at + (Number(gate.approvalTimeoutMs) || 0);
    // A zero timeout: `judge`'s one read was the whole wait (in yield mode the
    // round below makes one fresh final read first).
    if (at >= deadlineAt && !has.approvalYield) return gateRunner.approvalBlocked(id, classes);
    const name = `approval:${id}`;
    const approval = { name, id, head: head || null, gate, pollMs: gate.pollMs, deadlineAt };
    const blocked = () => gateRunner.approvalBlocked(id, classes);
    // ONE await-and-convert for every wait below (the in-driver poll, each
    // round's await, the final fresh read): `extra` rides the await's meta, and
    // the signal becomes the gate's verdict, BLOCKED when none was received or
    // the payload reads as no verdict. `pendingOk` lets a round's `pending`
    // payload through as null so the caller starts the next round.
    const waitVerdict = (key, extra, pendingOk) => {
      const sig = ctx.awaitSignal(key, name, { meta: { approval: { ...approval, ...extra } } });
      if (!sig || !sig.received) return blocked();
      if (pendingOk && sig.payload && sig.payload.state === "pending") return null;
      return gateRunner.approvalVerdict(sig.payload, { id, head }) || blocked();
    };
    if (!has.approvalYield) {
      // The in-driver poll (a journal opened before the yield existed): the
      // slot is held while the driver sleeps the gate's interval between reads.
      return waitVerdict(K(...scope, "await"));
    }
    // THE SLOT IS FREED BETWEEN POLLS (task-spor-pipeline-graph-writes-owner-
    // guard-and-approval-slot): a person's answer takes hours or days, and a
    // worker slot held polling for it is a slot no other item gets. Each poll
    // round journals an awaiting-approval MARKER — a `yield` activity whose
    // result is the stage's `interrupted` hand-up, carrying the approval it
    // waits on and `paused_until` at the next poll — and suspends on a
    // durable timer at that wake (`yieldUntil`: suspends at least once, so
    // the slot IS handed back). The projection reads the marker + timer as
    // parked-and-due (stage-projection.js projectJournal: a yield with a
    // paused_until it has not reached is a time-boxed wait, never counted
    // toward the re-offer cap), the loop re-offers the pipeline at the wake,
    // and the re-driven workflow replays to the await below, where the
    // driver's ONE immediate poll delivers the answer — or `pending`, which
    // starts the next round. The deadline is still the journaled one, read
    // at every round from the journaled clock, so a resumed wait ends where
    // the first drive said it would; a stop blocks, after a fresh read.
    //
    // A stop or a passed deadline is only ever delivered AFTER A FRESH READ in
    // the same round (issue-spor-approval-yield-loop-blocks-without-fresh-
    // read): the round awaits the signal once more with `final` naming the
    // outcome, and the driver reads the item immediately and delivers its
    // answer if there is one, else that outcome. Returning blocked here
    // instead would trust the PREVIOUS round's read — and a crash between a
    // replayed `pending` and the next marker leaves that read arbitrarily old,
    // so an approval given while no worker ran would be ignored.
    for (let n = 0; ; n += 1) {
      const roundAt = n === 0 ? at : now(...scope, `p${n}`);
      const stopped = n === 0 ? stoppedAtStart : await stopping();
      if (stopped || roundAt >= deadlineAt) {
        const final = stopped ? "stopped" : "timeout";
        return waitVerdict(K(...scope, `p${n}`, "final"), { final });
      }
      const wakeAt = Math.min(deadlineAt, roundAt + Math.max(APPROVAL_YIELD_MIN_MS, Number(gate.pollMs) || 0));
      const parked = await act("yield", {
        state: "interrupted", gates: [], facts: [],
        reason: `awaiting human approval on ${id}${classes.length ? ` (risk: ${classes.join(", ")})` : ""} — the slot is freed until the next poll`,
        awaiting_approval: { id, gate: gate.id, head: head || null, deadline_at: new Date(deadlineAt).toISOString(), poll: n + 1 },
        escalated_to: id,
        paused_until: wakeAt,
      }, ...scope, `p${n}`);
      // The yield's own clock read, journaled BEFORE its timer, exactly as the
      // outer yield does (`now("yield")`): the projection stamps a yield's
      // `at` from the first clock entry after it and reads the yield as
      // time-boxed only while `at < paused_until` — without this read the
      // next entry would be the NEXT round's clock, taken at or after the
      // wake, and every approval round would count as a re-offer strike
      // (stage-projection.js consecutiveYields; the review of this change).
      now(...scope, `p${n}`, "yielded");
      ctx.yieldUntil(K(...scope, `p${n}`, "timer"), wakeAt, { parked });
      const verdict = waitVerdict(K(...scope, `p${n}`, "await"), { yielding: true }, true);
      if (verdict) return verdict;
    }
  };

  // --- the shared INFRASTRUCTURE pool (§5.3) — see gate-runner.js ---
  let pools = { retry: { spent: 0 } };
  let routes = {};
  let noVerdicts = {};
  let ladders = {};
  const loadPools = async () => {
    if (!has.loadGatePools) return;
    try {
      const p = await act("loadGatePools", { item }, "pools");
      const spent = p && p.retry && Number(p.retry.spent);
      if (Number.isFinite(spent) && spent > 0) pools = { retry: { spent: Math.floor(spent) } };
      const dueAt = p && p.retry && Number(p.retry.due_at);
      if (pools.retry.spent > 0 && Number.isFinite(dueAt) && dueAt > 0) pools.retry.due_at = dueAt;
      const pausedUntil = p && p.retry && Number(p.retry.paused_until);
      if (Number.isFinite(pausedUntil) && pausedUntil > 0) pools.retry.paused_until = pausedUntil;
      if (p && p.routes && typeof p.routes === "object") routes = { ...p.routes };
      if (p && p.no_verdicts && typeof p.no_verdicts === "object") noVerdicts = { ...p.no_verdicts };
      if (p && p.ladder && typeof p.ladder === "object") ladders = { ...p.ladder };
    } catch (e) {
      rethrowControl(e);
      log(`work: the infrastructure retry pool could not be read (${(e && e.message) || e}) — no infrastructure retry will be spent on ${nodeId}`);
      pools = { retry: { spent: gates.executionPoolCap(factory.implementation, "retry"), unreadable: true } };
      // A review is NAMED by its retry count, so an unreadable pool must not
      // name it retry 0: the dead worker's reviewer may have launched at t1+,
      // and only that name adopts it (dec-spor-adopt-by-name-returns-existing).
      // No WORKFLOW_VERSION bump: asked only on this failure path and only
      // when the JOURNALED `open` shape says the dep was wired.
      if (has.lastKnownRetry) {
        try {
          const last = Math.floor(Number(await act("lastKnownRetry", { item }, "pools", "last")));
          if (Number.isFinite(last) && last > 0) pools.retry.last_known = last;
        } catch (e2) {
          rethrowControl(e2);
        }
      }
    }
  };
  await loadPools();

  // Wait until `deadline` as DURABLE TIMERS, sliced so a stop is answered
  // inside the wait rather than at the end of it. `true` once it passes,
  // `{interrupted: reason}` on a stop. Each slice is its own journaled timer:
  // the driver sleeps the slice and re-drives, exactly as the runner slept it.
  const waitUntil = async (deadline, stoppedWhy) => {
    for (;;) {
      if (await stopping()) return { interrupted: stoppedWhy };
      const at = now("wait");
      if (at >= deadline) return true;
      ctx.sleepUntil(K("wait", "timer"), Math.min(at + OUTAGE_BACKOFF_SLICE_MS, deadline));
    }
  };

  // Spend one charge of the infrastructure pool on an OUTAGE — see gate-runner.js.
  // `dispatchLane` is a fix or rescue dispatch's outage (§4.2 G6): it spends the
  // same pool and backoff, but none of the review-only machinery — a reviewer
  // cooldown, a stated-reset pause or a fallback route says nothing about a fixer.
  const spendOutage = async (gate, outage, { dispatchLane = false } = {}) => {
    if (!outage || outage.outcome !== "infrastructure") return "waiting cannot help a dispatch this box refused before it started";
    const at = now("outage", gate.id);
    const cap = gates.executionPoolCap(factory.implementation, "retry");
    const review = gate.kind === "agent-review" && !dispatchLane;
    const route = review ? routes[gate.id] || null : null;
    const lane = (route && route.profile) || gate.profile;
    const resetAt = Number(outage.resetAt) > at ? Number(outage.resetAt) : null;
    const pauseMax = Number.isFinite(Number(gate.pauseMaxMs)) ? Number(gate.pauseMaxMs) : gates.GATE_DEFAULTS.reviewerPauseMaxMs;
    const iso = (ms) => new Date(ms).toISOString();
    const dispatched = !outage.cooldown;
    // The gate's OWN reviewer ladder (`reviewer_retries`, dec-spor-review-
    // gate-no-verdict-is-an-outage-not-a-rejection), when it declares one: it
    // takes the place of the factory pool's CAP and BACKOFF for this gate's
    // re-asks — a gate on a factory with no `implementation.retry` (none at
    // all, for a factory declaring no `implementation:` block) still waits out
    // 5m/15m/45m and asks the same reviewer again. Each re-ask is STILL
    // charged to the shared count, because a review is named by that count
    // (the re-ask must not adopt the dead reviewer), so the ladder is a
    // per-gate allowance on the one pool, never a second pool: its own count
    // (`pools.ladder[gate]`) rides the same owe-before-clear write. An
    // unreadable pool reads the ladder as spent, as it reads the pool — a
    // fresh count written over an unread one would hand the gate a new ladder.
    const ladder = review && Number.isInteger(gate.reviewerRetries)
      ? { cap: gate.reviewerRetries, spent: pools.retry.unreadable ? gate.reviewerRetries : Math.max(0, Math.floor(Number(ladders[gate.id]) || 0)) }
      : null;
    // What the POOL has paid: the shared count less every charge a gate's
    // ladder paid for, so one gate's ladder never spends the re-asks the
    // factory budgeted for its other gates. With no ladder anywhere this is
    // the shared count itself.
    const poolSpent = () => Math.max(0, pools.retry.spent - Object.values(ladders).reduce((n, v) => n + (Math.floor(Number(v)) || 0), 0));
    const askCap = ladder ? ladder.cap : cap;
    const askHeadroom = () => (ladder ? ladder.cap - ladder.spent : gates.executionPoolHeadroom(factory.implementation, "retry", poolSpent()));
    const askBackoff = () => (ladder
      ? gates.GATE_DEFAULTS.reviewerBackoffMs[Math.min(ladder.spent, gates.GATE_DEFAULTS.reviewerBackoffMs.length - 1)]
      : Math.max(0, Number(factory.implementation && factory.implementation.retry && factory.implementation.retry.backoffMs) || 0));
    const climb = () => (ladder ? { ladder: { ...ladders, [gate.id]: ladder.spent + 1 } } : {});
    // What `spor work --status` shows while the ladder waits: a DISPLAY, never
    // a debt — nothing reads it back to decide anything, and the status line
    // renders it only while its `due_at` is still ahead.
    const showWaiting = (dueAt) => (ladder
      ? { reviewer_unavailable: { gate: gate.id, profile: lane, node_id: nodeId, reading: ladder.spent + 1, of: ladder.cap + 1, due_at: dueAt, reason: String(outage.reason || "").slice(0, 300) } }
      : {});
    const climbed = () => {
      if (!ladder) return;
      ladders = { ...ladders, [gate.id]: ladder.spent + 1 };
      ladder.spent += 1;
    };
    const chargeText = () => (ladder ? `reviewer re-ask ${ladder.spent}/${ladder.cap} (\`reviewer_retries\`)` : `infrastructure retry ${poolSpent()}/${cap}`);
    const noLadderLeft = () => (ladder.cap <= 0
      ? `gate ${gate.id} declares \`reviewer_retries: 0\`, so a review that produced no verdict is not asked again`
      : `the reviewer under ${lane} produced no verdict ${ladder.spent + 1} times — gate ${gate.id}'s reviewer ladder (\`reviewer_retries: ${ladder.cap}\`) is spent`);
    if (review && dispatched && resetAt && has.stampReviewerCooldown) {
      try {
        await act("stampReviewerCooldown", { profile: lane, until: resetAt, at: Number(outage.observedAt) || at, reason: outage.reason || "", run_id: outage.runId || null }, "cooldown", gate.id);
      } catch (e) {
        rethrowControl(e);
        log(`work: the cooldown for ${lane} could not be recorded (${(e && e.message) || e}) — other items will find the outage for themselves`);
      }
    }
    const savePools = async (next, why) => {
      if (!has.saveGatePools) return why;
      try {
        await act("saveGatePools", { item, pools: next }, "pools");
      } catch (e) {
        rethrowControl(e);
        log(`work: the infrastructure retry could not be charged (${(e && e.message) || e}) — ${gate.id} refuses on ${nodeId} rather than retrying uncharged`);
        return why;
      }
      return true;
    };
    if (review && gate.fallbackProfile && lane === gate.profile) {
      noVerdicts = { ...noVerdicts, [gate.id]: (Number(noVerdicts[gate.id]) || 0) + 1 };
      const after = Number(gate.fallbackAfter) || gates.GATE_DEFAULTS.fallbackAfter;
      if (noVerdicts[gate.id] >= after) {
        let independence = null;
        try {
          independence = has.reviewerIndependence
            ? await act("reviewerIndependence", { gate, item, profile: gate.fallbackProfile }, "independence", gate.id)
            : { ok: false, reason: "this worker has no way to read the fallback's model family" };
        } catch (e) {
          rethrowControl(e);
          independence = { ok: false, reason: `its model family could not be read (${(e && e.message) || e})` };
        }
        const headroom = !dispatched || askHeadroom() > 0;
        if (!independence || !independence.ok) {
          log(`work: gate ${gate.id} will not fall back to ${gate.fallbackProfile} on ${nodeId} — ${(independence && independence.reason) || "its independence could not be established"}`);
        } else if (!headroom || (dispatched && askCap <= 0)) {
          log(`work: gate ${gate.id} will not fall back to ${gate.fallbackProfile} on ${nodeId} — ${ladder ? `its reviewer ladder has no re-ask left (${ladder.spent}/${ladder.cap})` : `the shared infrastructure retry pool has no charge left for another reviewer dispatch (${poolSpent()}/${cap})`}`);
        } else {
          const nextRoute = { profile: gate.fallbackProfile, fallback_for: gate.profile, after: noVerdicts[gate.id], ...(independence.family ? { family: independence.family } : {}) };
          const next = {
            retry: dispatched ? { spent: pools.retry.spent + 1, due_at: at, paused_until: 0 } : { paused_until: 0 },
            routes: { ...routes, [gate.id]: nextRoute },
            no_verdicts: noVerdicts,
            ...(dispatched ? climb() : {}),
          };
          const saved = await savePools(next, "the fallback reviewer could not be charged durably, and an uncounted dispatch is an unbounded one");
          if (saved !== true) return saved;
          pools = { retry: { ...pools.retry, ...next.retry } };
          routes = next.routes;
          if (dispatched) climbed();
          if (await stopping()) {
            return { interrupted: `the worker was asked to stop as gate ${gate.id} routed its review to the fallback ${gate.fallbackProfile}; the route${dispatched ? ` and ${chargeText()}` : ""} are recorded and the resume takes them`, fallbackRoute: true };
          }
          log(`work: gate ${gate.id} on ${nodeId} — no verdict from ${gate.profile} (${outage.reason || "no reason"}); routing the review to its declared fallback ${gate.fallbackProfile}` +
            `${dispatched ? ` — ${chargeText()}` : ""}, no fix cycle charged`);
          return true;
        }
      }
    }
    if (review && resetAt) {
      const backoffMs = dispatched ? askBackoff() : 0;
      const wake = Math.max(at + backoffMs, resetAt);
      if (wake - at > pauseMax) {
        return `the review lane ${lane} says it is out until ${iso(resetAt)}, ${Math.round((wake - at) / 3600000)}h away — past this gate's pause cap of ${Math.round(pauseMax / 3600000)}h, so a person is asked instead of parking the item`;
      }
      if (dispatched) {
        if (ladder && (ladder.cap <= 0 || ladder.spent >= ladder.cap || !has.saveGatePools)) return `the review lane ${lane} says it is out until ${iso(resetAt)}, but ${has.saveGatePools ? noLadderLeft() : "this worker cannot record a re-ask"}, so the pause would buy nothing`;
        if (!ladder && (cap <= 0 || !has.saveGatePools)) return `the review lane ${lane} says it is out until ${iso(resetAt)}, but this factory declares no infrastructure retry pool (\`implementation.retry.attempts\`) to pay for the review after it, so the pause would buy nothing`;
        if (!ladder && gates.executionPoolHeadroom(factory.implementation, "retry", poolSpent()) <= 0) {
          return `the review lane ${lane} says it is out until ${iso(resetAt)}, and the pipeline's shared infrastructure retry pool is spent (${poolSpent()}/${cap}), so no review may follow the pause`;
        }
      }
      const next = dispatched
        ? { retry: { spent: pools.retry.spent + 1, due_at: wake, paused_until: wake }, no_verdicts: noVerdicts, ...climb(), ...showWaiting(wake) }
        : { retry: { paused_until: wake }, no_verdicts: noVerdicts };
      const saved = await savePools(next, "the pause could not be recorded durably, and a pause nobody recorded is one a resume would not honor");
      if (saved !== true) return saved;
      pools = { retry: { ...pools.retry, ...next.retry } };
      if (dispatched) climbed();
      const charged = dispatched ? `; ${chargeText()} is charged for the review after it` : "; nothing is charged — no review was dispatched";
      if (wake - at > REVIEWER_PAUSE_PARK_MS || (await stopping())) {
        log(`work: gate ${gate.id} on ${nodeId} — ${lane} is out until ${iso(wake)} (${outage.reason || "no reason"}); the pipeline is paused and its slot freed${charged}, no fix cycle charged`);
        return { interrupted: `the review lane ${lane} is out until ${iso(wake)} (${outage.reason || "no reason"}) — paused until then${charged}`, pausedUntil: wake, profile: lane };
      }
      log(`work: gate ${gate.id} on ${nodeId} — ${lane} is out until ${iso(wake)}; waiting it out${charged}`);
      return waitUntil(wake, `the worker was asked to stop while gate ${gate.id} waited out ${lane}'s stated reset${charged}`);
    }
    if (ladder) {
      if (!has.saveGatePools) return "this worker cannot record a re-ask, so the outage was not waited out";
      if (ladder.cap <= 0 || ladder.spent >= ladder.cap) return noLadderLeft();
    } else {
      if (cap <= 0 || !has.saveGatePools) return "this factory declares no infrastructure retry pool (`implementation.retry.attempts`), so the outage was not waited out";
      if (gates.executionPoolHeadroom(factory.implementation, "retry", poolSpent()) <= 0) {
        return `the pipeline's shared infrastructure retry pool is spent (${poolSpent()}/${cap})`;
      }
    }
    const backoffMs = askBackoff();
    const deadline = now("outage", gate.id) + backoffMs;
    const next = { retry: { spent: pools.retry.spent + 1, due_at: deadline }, ...(review && gate.fallbackProfile ? { no_verdicts: noVerdicts } : {}), ...climb(), ...showWaiting(deadline) };
    try {
      await act("saveGatePools", { item, pools: next }, "pools");
    } catch (e) {
      rethrowControl(e);
      log(`work: the infrastructure retry could not be charged (${(e && e.message) || e}) — ${gate.id} refuses on ${nodeId} rather than retrying uncharged`);
      return "the retry could not be charged durably, and an uncounted retry is an unbounded one";
    }
    pools = { retry: next.retry };
    climbed();
    if (await stopping()) {
      return { interrupted: `the worker was asked to stop while gate ${gate.id} was waiting out an outage (${outage.reason || "no reason"}); ${chargeText()} is charged and the resume takes it` };
    }
    log(
      `work: gate ${gate.id} hit an outage on ${nodeId} (${outage.reason || "no reason"}) — ${ladder ? `no verdict ${ladder.spent}/${ladder.cap + 1}, ${chargeText()}` : chargeText()}` +
        `${backoffMs ? ` after ${Math.round(backoffMs / 1000)}s` : ""}, no fix cycle charged`
    );
    return waitUntil(deadline, `the worker was asked to stop during gate ${gate.id}'s outage backoff (${outage.reason || "no reason"}); ${chargeText()} is charged and the resume takes it`);
  };

  // The shared retry count a re-dispatched fix or rescue is NAMED by, so a
  // re-ask after an outage never adopts the dead run (gate-deps.js `-t<n>`) and
  // a resume at the same count adopts the live one. Zero names it as before.
  const retryCount = () => (pools.retry.unreadable ? pools.retry.last_known || 0 : pools.retry.spent);

  // The rescue lane's durable state (task-spor-factory-rescue-lane).
  const loadRescues = async () => {
    if (!has.loadRescueState) return [];
    try {
      const s = await act("loadRescueState", { item }, "rescues");
      return Array.isArray(s) ? s.filter((e) => e && typeof e === "object" && Number.isInteger(e.n) && e.gate).map((e) => ({ ...e })) : [];
    } catch (e) {
      rethrowControl(e);
      log(`work: the rescue state of ${item.node_id} could not be read (${(e && e.message) || e}) — judging from the original pass`);
      return [];
    }
  };
  const saveRescues = async (rescues) => {
    if (!has.saveRescueState) return;
    try {
      await act("saveRescueState", { item, rescues: rescues.map((e) => ({ ...e })) }, "rescues");
    } catch (e) {
      rethrowControl(e);
      log(`work: the rescue state of ${item.node_id} could not be saved (${(e && e.message) || e}) — a resumed pipeline would restart from the original pass`);
    }
  };
  // A flake filing resumed from a saved intent (gate-runner.js finishFlakeFiling).
  const finishFiling = (draft, filingOrigin) => act("finishFlakeFiling", { draft, filingOrigin }, "flake");

  // THE FIX CYCLE as dispatch + signal when the deps wire the halves, else
  // the one-shot `fix`. `onLaunch` is the runner's own durable record of the
  // launch (the gate's progress), run as a journaled step between the two
  // halves; under the one-shot form the binding saves it from inside the
  // activity (`onLaunchSave`) and reports the launch back.
  const fixCycle = async (args, { scope, onLaunchSave = null, onLaunched = null }) => {
    if (has.fixSignals) {
      const launched = await act("dispatchFix", args, ...scope);
      if (!launched || !launched.ok) return launched;
      if (onLaunched) await onLaunched({ runId: launched.runId || null });
      const sig = ctx.awaitSignal(K(...scope, "await-fix"), `run:${launched.runId}`);
      const done = (sig && sig.payload) || {};
      // `unfollowable` rides the refusal: a fix this worker stopped following
      // (an idle stop that did not take, the age watchdog) may still hold the
      // checkout, and the caller must not dispatch a rescue into it.
      if (!done.ok) return { ok: false, reason: done.reason || "the fix run did not reach a terminal state", ...(done.unfollowable ? { unfollowable: true } : {}) };
      // The supersession check a drive that ADOPTED this await owes (above).
      const superseded = await afterAwait(scope, done);
      return { ok: true, runId: launched.runId, ...(done.classification ? { classification: done.classification } : {}), ...(superseded ? { superseded } : {}) };
    }
    const r = await act("fix", { ...args, ...(onLaunchSave ? { onLaunchSave } : {}) }, ...scope);
    if (r && r.launched && onLaunched) await onLaunched(r.launched, { saved: true });
    return r ? r.result : r;
  };

  // Every durable obligation is settled before inspecting/pinning a tree or
  // executing any gate.
  const rescues = await loadRescues();
  const evidenceEntries = Array.isArray(evidencePreflight && evidencePreflight.pending) ? evidencePreflight.pending.slice() : [];
  const inspected = new Set();
  if (!Array.isArray(evidencePreflight && evidencePreflight.pending)) {
    const passes = [...new Set([0, ...rescues.map((r) => Number(r.n) || 0)])];
    for (const rescue of passes) for (const gate of factory.gates || []) {
      let progress;
      try { progress = has.loadGateProgress ? await act("loadGateProgress", { gate, item, ...(rescue ? { rescue } : {}) }, "preflight", gate.id) : null; }
      catch (e) { rethrowControl(e); return { state: "interrupted", gates: results, facts, reason: `pending gate evidence could not be inspected: ${e.message || e}` }; }
      if (progress && (progress.filingIntent || progress.evidence && !progress.evidence.complete)) evidenceEntries.push({ gate, rescue, progress });
    }
  }
  for (const entry of evidenceEntries) {
    const saved = entry.progress || {};
    const debt = saved.filingIntent || saved.evidence;
    if (!debt || (!saved.filingIntent && debt.complete)) continue;
    const gate = debt.gate || entry.gate;
    const rescue = Number(entry.rescue) || 0;
    const carried = entry.carryKey ? { carryKey: entry.carryKey, attempt: Number(entry.attempt) || 0 } : null;
    const key = carried ? `carried:${carried.carryKey}` : `${rescue}:${gate && gate.id}`;
    if (inspected.has(key)) continue;
    inspected.add(key);
    if (!gate || !(factory.gates || []).some((g) => g.id === gate.id) || !(await accepts(debt.origin))) {
      return { state: "interrupted", gates: results, facts, reason: "pending gate evidence requires its original gate and graph before new work" };
    }
    passProgress.set(key, JSON.parse(JSON.stringify(saved)));
    let outcome = debt.outcome;
    if (saved.filingIntent && !outcome && debt.draft) outcome = await finishFiling(debt.draft, debt.origin);
    if (!outcome) return { state: "interrupted", gates: results, facts, reason: "pending gate evidence has no recoverable stored outcome" };
    const beforeFacts = facts.length, beforeResults = results.length;
    const replay = await record(gate, outcome, saved.filingIntent ? { rescue, attempts: saved.attempts || [], ledger: saved.ledger || [] } : {}, debt.change, debt.definition || null, debt.origin, debt.candidate_id || null, saved.filingIntent ? { phase: "judge", cycle: debt.cycle } : debt.continuation || null, carried);
    if (replay.pending) return { state: "interrupted", gates: results, facts, reason: "flake occurrence evidence is pending graph publication; resume this attempt to retry it" };
    facts.length = beforeFacts;
    results.length = beforeResults;
  }

  await readChanged();

  // PREMATURE RESOLUTION at submission (§4.5 "When").
  if (has.premature && factory.completion && factory.completion.by === "controller") {
    try {
      const p = await act("premature", { item }, "premature");
      if (p && Array.isArray(p.retyped) && p.retyped.length) log(`work: ${nodeId} — ${p.retyped.length} premature resolving edge(s) retyped before the gates ran (${p.retyped.join(", ")})`);
      else if (p && p.ok === false && p.reason) log(`work: ${nodeId} — premature-resolution check deferred (${p.reason})`);
    } catch (e) {
      rethrowControl(e);
      log(`work: ${nodeId} — premature-resolution check threw (${(e && e.message) || e}); the poll-time pass retries it`);
    }
  }

  // SUPERSEDED (issue-spor-work-adopts-orphaned-pipeline-of-hand-landed-run):
  // a person may have hand-landed the item while no worker watched. Asked at
  // the top of a resumed pass (or one whose checkout is gone), and again after
  // every run await a RESUMED drive continues past (`afterAwait` below) — the
  // one place a journal continued by a later worker would otherwise skip the
  // check the record-based resume used to run. Returns the superseded result,
  // or null.
  const checkSuperseded = async (scope) => {
    if (!has.resolved || !has.landed) return null;
    let resolved = null;
    let landed = null;
    try {
      resolved = await act("resolved", { item }, ...scope);
    } catch (e) {
      rethrowControl(e);
      log(`work: ${nodeId} — could not read its resolution from the graph (${(e && e.message) || e}); judging the run as before`);
    }
    if (resolved && resolved.terminal_state === "resolved") {
      try {
        landed = await act("landed", { item, trustedRef: factory.trustedRef }, ...scope);
      } catch (e) {
        rethrowControl(e);
        log(`work: ${nodeId} — could not read whether its head is on ${factory.trustedRef} (${(e && e.message) || e}); judging the run as before`);
      }
    }
    if (resolved && resolved.terminal_state === "resolved" && landed && landed.known && landed.landed) {
      const head = landed.head ? String(landed.head).slice(0, 8) : "its head";
      const reason = `superseded: ${nodeId} is already resolved on the graph${resolved.resolved_by ? ` (by ${resolved.resolved_by})` : ""} and ${head} is already contained in ${factory.trustedRef}${changedGone ? " — its checkout is gone" : ""}; nothing left to judge`;
      log(`work: ${nodeId} — ${reason}`);
      // What the pass already recorded rides along (a gate passed before the
      // adopted await has its fact on the graph), under the superseded verdict.
      return { state: "superseded", gates: results, facts, reason, ...(resolved.resolved_by ? { resolved_by: resolved.resolved_by } : {}), ...(landed.head ? { head: landed.head } : {}) };
    }
    return null;
  };
  if (changedGone || resumedDrive) {
    const superseded = await checkSuperseded(["superseded"]);
    if (superseded) return superseded;
  }
  // After a run await: the delivered signal's payload says whether the drive
  // that delivered it ADOPTED the await (`adopted`, set by the driver when a
  // resumed drive's pure replay ended on a run another worker dispatched —
  // driveGatePipeline). The payload is journaled on delivery, so the reading is
  // the one that drive made: a later replay never re-asks the check, and a
  // drive that launched the run itself and waited it out owes nothing.
  const afterAwait = async (scope, done) => (done && done.adopted ? checkSuperseded([...scope, "superseded"]) : null);

  // ONE commit-or-discard round-trip for a DIRTY tree (task-spor-worker-
  // declined-outcome), per pass.
  const roundTrip = async (rescue = 0, seed = null) => {
    if (!factory.gates.length) return;
    const gate = factory.gates[0];
    const prior = await loadProgress(gate, rescue);
    const pre = [];
    preAttempts.set(Number(rescue) || 0, pre);
    const pass = rescue ? ` (rescue pass ${rescue})` : "";
    if (Array.isArray(prior && prior.preAttempts) && prior.preAttempts.length) {
      pre.push(...prior.preAttempts.map((a) => ({ ...a })));
      if (changed === null && changedDirty) log(`work: ${nodeId} is still dirty and its commit-or-discard round-trip was already spent before this pipeline was resumed${pass} — gate ${gate.id} judges the tree as it is`);
      return;
    }
    if (!(changed === null && changedDirty && (has.fix || has.fixSignals))) return;
    pre.push({ verdict: "dirty-tree", detail: changedReason });
    const seeded = rescue && !prior && seed && seed[gate.id] ? { base: seed[gate.id].base, ledger: (seed[gate.id].ledger || []).map((e) => ({ ...e })) } : {};
    await saveProgress(gate, { ...seeded, ...(prior || {}), preAttempts: pre }, rescue);
    log(`work: ${nodeId} left uncommitted changes${pass} — one commit-or-discard round-trip before gate ${gate.id} judges it`);
    const base = Math.max(0, Number((prior && prior.base) ?? seeded.base ?? 0) || 0);
    let fixed = null;
    try {
      fixed = await fixCycle({
        gate,
        cycle: "tree",
        item,
        findings: [],
        evidence: "",
        ledger: [],
        kind: "commit-or-discard",
        detail:
          `${changedReason}. Commit what belongs to ${nodeId} (a clear message), discard what does not (\`git restore\`),` +
          ` and leave the working tree CLEAN — this is the one round-trip before the '${gate.id}' gate escalates to a person.`,
        ...(rescue ? { rescue, base } : {}),
      }, { scope: ["roundtrip", `r${rescue}`] });
    } catch (e) {
      rethrowControl(e);
      fixed = { ok: false, reason: `the fix cycle could not be dispatched: ${(e && e.message) || e}` };
    }
    if (fixed && fixed.ok && fixed.superseded) return { superseded: fixed.superseded };
    if (fixed && fixed.ok) await readChanged({ stage: rescue ? "rescue" : "implementation", cycle: 0, rescue: rescue || 0 }, { runId: (fixed && fixed.runId) || null });
    else log(`work: the commit-or-discard round-trip for ${nodeId}${pass} could not run (${(fixed && fixed.reason) || "no response"}) — the gate judges the tree as it is`);
    if (changed !== null) log(`work: ${nodeId} is clean after the round-trip${pass} — judging the committed change`);
    return null;
  };

  // STALE PREMISE (task-spor-factory-skip-resolved-items-with-empty-diff).
  if (changed && changed.length === 0 && has.commitsLanded) {
    let commitsLanded = null;
    try {
      commitsLanded = await act("commitsLanded", { trustedRef: factory.trustedRef }, "stale");
    } catch (e) {
      rethrowControl(e);
      log(`work: ${nodeId} — its recorded commits could not be checked against ${factory.trustedRef} (${(e && e.message) || e}); judging the run as before`);
    }
    const verdict = gates.verifyStalePremise({ nodeId, commitsLanded });
    if (verdict.ok) {
      const scopingGate = { id: gates.NO_CODE_GATE_ID, kind: "scoping" };
      const reason = `scoped: ${verdict.detail}`;
      await record(scopingGate, { verdict: "scoped", detail: verdict.detail, passed: false });
      log(`work: ${nodeId} — ${reason}; no code gate ran and nothing is integrated`);
      return { state: "scoped", gates: results, facts, reason, outcome: verdict.outcome };
    }
  }

  // NO-CODE OUTCOME (task-spor-factory-no-code-outcome-convention).
  if (changed && changed.length === 0 && has.noCodeClaim) {
    let claim = null;
    try {
      claim = await act("noCodeClaim", { item }, "nocode");
    } catch (e) {
      rethrowControl(e);
      log(`work: ${nodeId} — its final report could not be read for a no-code outcome (${(e && e.message) || e}); judging the run as before`);
      claim = null;
    }
    if (claim) {
      const nodes = Object.create(null);
      const read = async (id) => {
        if (!id || !has.node || id in nodes) return;
        nodes[id] = null;
        try {
          const r = await act("node", { id, item }, "nocode");
          if (r && r.ok && r.node) nodes[id] = r.node;
          else if (r && r.reason) log(`work: ${nodeId} — \`${id}\` could not be read from the graph (${r.reason})`);
        } catch (e) {
          rethrowControl(e);
          log(`work: ${nodeId} — \`${id}\` could not be read from the graph (${(e && e.message) || e})`);
        }
      };
      if (claim.ok) {
        await read(claim.resolver);
        await read(nodeId);
      }
      const resolver = claim.ok ? nodes[claim.resolver] : null;
      if (resolver && (claim.outcome === "premise-stale" || claim.outcome === "duplicate")) {
        for (const cand of gates.noCodeFoundCandidates({ nodeId, resolver })) await read(cand);
      }
      const verdict = gates.verifyNoCodeOutcome({ nodeId, claim, nodes, claimedRepo: item.project || null });
      const scopingGate = { id: gates.NO_CODE_GATE_ID, kind: "scoping" };
      if (verdict.ok) {
        const reason = `scoped: ${verdict.detail}`;
        await record(scopingGate, { verdict: "scoped", detail: verdict.detail, passed: false });
        log(`work: ${nodeId} — ${reason}; no code gate ran and nothing is integrated`);
        return { state: "scoped", gates: results, facts, reason, outcome: verdict.outcome, resolver: verdict.resolver, ...(verdict.found ? { found: verdict.found } : {}) };
      }
      noCodeRefusal = verdict.reason;
      log(`work: ${nodeId} declared a no-code outcome, but it does not check out (${verdict.reason}) — judging the run as before`);
    }
  }

  if (!rescues.length) {
    const rt = await roundTrip(0);
    if (rt && rt.superseded) return rt.superseded;
  }

  // CANDIDATE SUBMISSION (§3.4, §4.2 I3/I3a).
  if (!rescues.length && factory.implementation && has.pinCandidate && changed !== null && !pinIgnorable && !candidate.candidateSubmitted(pinnedCandidate)) {
    // An EMPTY diff has no candidate to submit, so its publish failure (git
    // refuses an empty bundle) is not the finding — the empty diff is, and so
    // is a declared no-code outcome that did not check out. Name THAT, once,
    // rather than the misleading "no candidate could be submitted"
    // (issue-spor-scoped-duplicate-outcome-check-misses-supersedes-then-empty-
    // bundle-escalates); every gate would refuse the same empty diff anyway.
    const empty = changed.length === 0;
    const reason = empty
      ? `the branch carries no committed change against ${factory.trustedRef}, so there is no candidate to submit` +
        (noCodeRefusal ? ` — the run declared a no-code outcome, but it does not check out: ${noCodeRefusal}` : " and the run declared no no-code outcome")
      : pinFailureReason || "the candidate's publish has not verified yet — no reader could obtain it";
    const gate = { id: gates.CANDIDATE_GATE_ID, kind: gates.CANDIDATE_GATE_ID };
    const outcome = { passed: false, verdict: "failed", detail: empty ? `${nodeId}: ${reason}` : `no candidate could be submitted for ${nodeId}: ${reason}`, evidence: "", findings: [] };
    const attempts = [{ verdict: outcome.verdict, detail: outcome.detail, passed: false }];
    let escalatedTo = null;
    try {
      const esc = await act("escalate", { gate, item, factory, attempts, detail: outcome.detail, evidence: "", findings: [], ledger: [] }, "escalate", gate.id);
      if (esc && esc.ok) escalatedTo = esc.id;
      else log(`work: gate ${gate.id} escalation could not be filed (${(esc && esc.reason) || "no response"})`);
    } catch (e) {
      rethrowControl(e);
      log(`work: gate ${gate.id} escalation could not be filed (${(e && e.message) || e})`);
    }
    const demoted = escalatedTo ? await demote(gate, { state: "failed", blockerId: escalatedTo }) : { demoted: false, note: null, reason: null };
    await record(gate, outcome, {
      attempts, ledger: [], escalatedTo,
      demotion:
        demoted.note ||
        (demoted.reason
          ? `the item could not be demoted on the graph (${demoted.reason})`
          : escalatedTo
          ? null
          : `not attempted — no escalation could be filed to block ${nodeId}, so its status is left as the run left it`),
    });
    log(
      `work: ${nodeId} — ${empty ? reason : `no candidate could be submitted (${reason})`} — no gate ran${escalatedTo ? ` (escalated to ${escalatedTo})` : ""}${demoted.note ? `; ${demoted.note}` : ""}` +
        (escalatedTo ? "" : `; re-run this judgement with 'spor work --regate ${runId}'`)
    );
    const escalationRetry = !escalatedTo
      ? {
          gateId: gate.id, stage: gates.CANDIDATE_GATE_ID, attempt: item.attempt,
          attempts, detail: outcome.detail, evidence: "", findings: [], ledger: [],
          factId: gateRunner.gateFactId(gate.id, nodeId, runId, item.attempt || 0, 0),
        }
      : null;
    return {
      state: "failed",
      gates: results,
      facts,
      reason: outcome.detail,
      escalated_to: escalatedTo,
      demoted: demoted.demoted,
      demote_reason: demoted.reason,
      ...(escalatedTo ? {} : { escalation_failed: true }),
      ...(escalationRetry ? { escalation_retry: escalationRetry } : {}),
    };
  }

  const chain = () => ({ head: change && change.head || null, base: change && change.base || null,
    trusted_ref: factory.trustedRef, trusted_sha: change && change.trustedSha || null,
    branch: change && change.branch || null, definition: factory.definition || null });
  const stateByGate = new Map();

  const seedFromState = () => {
    const seed = {};
    for (const [id, st] of stateByGate) seed[id] = { ledger: (st.ledger || []).map((e) => ({ ...e })), base: st.base };
    return seed;
  };

  // ONE pass over the declared gates, in order (see gate-runner.js `judge`).
  const judge = async (rescue, seed) => {
    const judged = new Map();
    const declarations = new Map();
    const mayRetain = (gate) => factory.completion && factory.completion.by === "controller" && gate.kind === "command" && gate.rejudgeOnRepin === false;
    const declaration = (gate) => JSON.stringify({ gate, definition: factory.definition || null, completion: factory.completion || null });
    // A git read (or the caller's `retainedHeadIsAncestor`) — journaled.
    const ancestorOfTip = async (head) => {
      const tip = change && change.head;
      if (!head || !tip) return false;
      if (head === tip) return true;
      return (await act("ancestorOfTip", { head, tip, cwd: changedCwd }, "ancestor")) === true;
    };
    const reusable = async (gate, head) => {
      if (declarations.get(gate.id) !== declaration(gate)) return false;
      if ((head || null) === (change && change.head || null)) return true;
      if (!mayRetain(gate)) return false;
      if (!(await ancestorOfTip(head))) return false;
      return results.some((r) => r.gate === gate.id && (r.rescue || 0) === rescue && r.head === head && r.verdict === "passed" && r.candidate_id);
    };
    const remember = (gate, head) => { judged.set(gate.id, head); declarations.set(gate.id, declaration(gate)); };
    const retainResult = (gate) => {
      const result = results.find((r) => r.gate === gate.id && (r.rescue || 0) === rescue);
      if (result && result.head && change && change.head && result.head !== change.head) Object.assign(result, { retained: true, rejudge_on_repin: false, retained_for: change.head, ancestry_verified: true });
    };
    const cacheScope = { run: runId, attempt: item.attempt || 0, rescue };
    for (let gi = 0; gi < factory.gates.length; gi += 1) {
      const gate = factory.gates[gi];
      if (change && change.head && (await reusable(gate, judged.get(gate.id)))) {
        retainResult(gate);
        const retained = results.find((r) => r.gate === gate.id && (r.rescue || 0) === rescue);
        if (retained) await reportEvidence(gate, retained, { fact: retained.fact, candidate_id: retained.candidate_id, head: retained.head, rescue });
        continue;
      }
      const startedAt = now("gate", gate.id);
      let outcome = null;
      const saved = passProgress.get(`${rescue}:${gate.id}`) || await loadProgress(gate, rescue);
      let resumedFilingOutcome = null;
      if (saved && saved.filingIntent) {
        const intent = saved.filingIntent;
        if (!(await accepts(intent.origin))) return { evidencePending: true };
        const recovered = intent.outcome || await finishFiling(intent.draft, intent.origin);
        const replay = await record(intent.gate || gate, recovered, { rescue, attempts: saved.attempts || [], ledger: saved.ledger || [] }, intent.change, intent.definition, intent.origin, intent.candidate_id, { phase: "judge", cycle: intent.cycle });
        if (replay.pending) return { evidencePending: true };
        if ((intent.change && intent.change.head || null) === (change && change.head || null) && JSON.stringify(intent.definition || null) === JSON.stringify(factory.definition || null)) {
          if (recovered.passed) { remember(gate, change && change.head || null); continue; }
          resumedFilingOutcome = { ...recovered, flake: gateRunner.flakePaidBy(recovered.flake, replay) };
        }
      }
      if (saved && saved.evidence && saved.evidence.outcome) {
        const prior = saved.evidence;
        if (!(await accepts(prior.origin))) {
          log(`work: gate ${gate.id} pending flake evidence belongs to a different or unknown graph — resume it against its original graph`);
          return { evidencePending: true };
        }
        let replay;
        if (prior.complete) {
          if (prior.fact && !facts.includes(prior.fact)) facts.push(prior.fact);
          if (prior.result) restoreResult(prior.result);
          await reportEvidence(prior.gate || gate, prior.outcome, { fact: prior.fact, candidate_id: prior.candidate_id || null, head: prior.change && prior.change.head || null, rescue });
          replay = { id: prior.fact, linked: gateRunner.flakeLinked(prior.payment_receipts || prior.outcome.flake), pending: false };
        } else replay = await record(prior.gate || gate, prior.outcome, {}, prior.change, prior.definition || null, prior.origin, prior.candidate_id || null, prior.continuation || null);
        if (replay.pending) return { evidencePending: true };
        if ((prior.change && prior.change.head || null) === (change && change.head || null) && JSON.stringify(prior.definition || null) === JSON.stringify(factory.definition || null)) {
          if (prior.outcome.passed) {
            remember(gate, change && change.head || null);
            continue;
          }
          const recovered = { ...prior.outcome, flake: gateRunner.flakePaidBy(prior.outcome.flake, replay) };
          if (prior.continuation && prior.continuation.phase === "judge") resumedFilingOutcome = recovered;
          else return { gate, outcome: recovered, attempts: prior.outcome.attempts || [], ledger: prior.outcome.ledger || [], recordedEvidence: { ...replay, outcome: prior.outcome } };
        }
      }
      const cached = saved && saved.retainedPass;
      if (mayRetain(gate) && cached && cached.result && cached.result.candidate_id && (await ancestorOfTip(cached.result.head)) && cached.result.verdict === "passed"
        && cached.declaration === declaration(gate) && JSON.stringify(cached.scope) === JSON.stringify(cacheScope)
        && (await accepts(cached.origin))
        && !(saved.filingIntent || (saved.evidence && !saved.evidence.complete))) {
        const result = { ...cached.result };
        restoreResult(result);
        await reportEvidence(gate, result, { fact: result.fact, candidate_id: result.candidate_id, head: result.head, rescue });
        if (result.fact && !facts.includes(result.fact)) facts.push(result.fact);
        remember(gate, result.head);
        retainResult(gate);
        continue;
      }
      const seeded = rescue && !saved && seed && seed[gate.id] ? seed[gate.id] : null;
      const base = rescue ? Math.max(0, Number((saved && saved.base) ?? (seeded && seeded.base) ?? 0) || 0) : 0;
      const attempts = Array.isArray(saved && saved.attempts) ? saved.attempts.map((a) => ({ ...a })) : [];
      let ledger = Array.isArray(saved && saved.ledger) ? saved.ledger.map((e) => ({ ...e })) : seeded ? seeded.ledger.map((e) => ({ ...e })) : [];
      let lastFix = saved && saved.lastFix && typeof saved.lastFix === "object" ? { ...saved.lastFix } : null;
      const startCycle = Math.max(base, Math.min(base + gates.cycleCap(gate), Number.isInteger(saved && saved.fixes) ? saved.fixes : base));
      let pendingFix = null;
      if (saved && saved.lastFix && saved.lastFix.dispatched === false && saved.lastFix.cycle === startCycle && attempts.length === startCycle - base + 1) {
        pendingFix = { ...saved.lastFix };
      } else if (attempts.length > startCycle - base) {
        attempts.length = startCycle - base;
        ledger = gates.rollbackCycle(ledger, startCycle);
      }
      if (saved && (startCycle > base || ledger.length || attempts.length || pendingFix)) {
        if (lastFix && lastFix.dispatched !== false && !lastFix.toHead) lastFix.toHead = changedHead;
        log(`work: gate ${gate.id} resumed on ${nodeId} at fix cycle ${startCycle - base}/${gate.cycles}${rescue ? ` (rescue pass ${rescue})` : ""} — ${ledger.length} ledger finding(s) carried${pendingFix ? `; the fix for cycle ${startCycle - base} never launched, dispatching it first` : ""}`);
      }
      let filingIntent = null;
      const progress = (fixes) => ({ ...(rescue ? { base } : {}), fixes, attempts, ledger, lastFix, ...(filingIntent ? { filingIntent } : {}) });
      const routedGate = () => (gate.kind === "agent-review" && routes[gate.id] ? { ...gate, profile: routes[gate.id].profile } : gate);
      const withReviewer = (o) => (o && gate.kind === "agent-review" && routes[gate.id] && !o.reviewer ? { ...o, reviewer: { ...routes[gate.id] } } : o);
      // ONE gate attempt as ONE activity (gate-runner.js runOneGate). A flake
      // filing INTENT the attempt saves mid-way (`saveFlakeIntent`) is saved
      // from inside the activity under the progress the workflow hands it,
      // and reported back so the workflow's own memory matches.
      const judgeOnce = async (cycle) => {
        const r = await act("judge", {
          gate: routedGate(), cycle, head: change && change.head, changed, changedReason, noCodeRefusal, ledger, lastFix, rescue, base,
          awaitApproval: !!has.approvalSignals,
          retry: pools.retry.unreadable ? pools.retry.last_known || 0 : pools.retry.spent,
          filingOrigin: pipelineEvidenceOrigin,
          intent: { gate, progress: progress(cycle), filingIntent: { gate, cycle, change, definition: factory.definition || null, origin: pipelineEvidenceOrigin, candidate_id: pinnedCandidate && pinnedCandidate.candidate_id || null } },
        }, "judge", `r${rescue}`, gate.id, `c${cycle}`);
        if (r && r.intent) {
          filingIntent = r.intent.filingIntent;
          passProgress.set(`${rescue}:${gate.id}`, JSON.parse(JSON.stringify(r.intent.progress)));
        }
        const out = r ? r.outcome : r;
        if (out && out.verdict === "awaiting-approval") return awaitApproval(gate, cycle, out.awaitingApproval, change && change.head, rescue);
        return withReviewer(out);
      };
      // A HUMAN gate's request for changes, once its rework has moved the head
      // (task-spor-gate-changes-requested-fix-cycle): the new candidate goes
      // back through EVERY gate from gate 0 — tests and review judge it before
      // a person is asked to sign off again — instead of this gate re-asking
      // first. The cycle stays charged to this gate's own progress, so the
      // gate resumes at the next cycle when the list reaches it.
      let restartFromTop = false;
      cycleLoop: for (let cycle = startCycle; ; cycle += 1) {
        if (pendingFix) {
          outcome = withReviewer({ passed: false, verdict: attempts[cycle - base].verdict, detail: attempts[cycle - base].detail, evidence: pendingFix.evidence || "", findings: pendingFix.findings || [], ...(pendingFix.changesRequested ? { changesRequested: { ...pendingFix.changesRequested } } : {}) });
          lastFix = pendingFix;
          pendingFix = null;
        } else {
          if (resumedFilingOutcome) { outcome = resumedFilingOutcome; resumedFilingOutcome = null; }
          else outcome = await judgeOnce(cycle);
          if (outcome.evidencePending) return { evidencePending: true };
          while (outcome.outage) {
            const again = await spendOutage(gate, outcome.outage);
            if (again && again.interrupted) return { outageInterrupted: again.interrupted, ...(again.pausedUntil ? { pausedUntil: again.pausedUntil, pausedProfile: again.profile || null } : {}), ...(again.fallbackRoute ? { fallbackRoute: true } : {}) };
            if (again !== true) {
              outcome = { ...outcome, outage: { ...outcome.outage, notRetried: again } };
              break;
            }
            outcome = await judgeOnce(cycle);
          }
          if (filingIntent) {
            filingIntent.outcome = outcome;
            const p = progress(cycle);
            try {
              if (has.saveGateProgress) await act("saveGateProgress", { gate, item, progress: p, ...(rescue ? { rescue } : {}) }, "progress", gate.id);
              passProgress.set(`${rescue}:${gate.id}`, JSON.parse(JSON.stringify(p)));
            } catch (e) { rethrowControl(e); return { evidencePending: true }; }
          }
          if (outcome.ledger) ledger = outcome.ledger;
          // A REQUEST FOR CHANGES read back after a fix that left the head
          // where it was (task-spor-gate-changes-requested-fix-cycle): the
          // approval id folds the head in, so the gate re-read the SAME item
          // and the person's one answer — nobody was asked again. Charging it
          // to the next cycle would spend the whole cap on one answer, so it
          // settles here as the refusal it now is.
          if (outcome.changesRequested && lastFix && lastFix.dispatched !== false && lastFix.fromHead && lastFix.fromHead === changedHead) {
            outcome = { ...outcome, noRetry: true, detail: `${outcome.detail}; the fix cycle left the head at ${String(changedHead).slice(0, 12)}, so that request still answers this candidate and no new sign-off was asked` };
          }
          attempts.push({ verdict: outcome.verdict, detail: outcome.detail, passed: !!outcome.passed });
          const retry = !outcome.passed && !outcome.noRetry && gates.cycleDecision(gate, cycle - base) === "retry";
          // A request for changes that SETTLES (cycles spent, or the head left
          // unmoved) is the refusal it reads as: escalated to the approval
          // item, which is the person's record. One still retrying is not.
          if (!retry && outcome.changesRequested && !outcome.escalatedTo) outcome = { ...outcome, escalatedTo: outcome.changesRequested.approval };
          if (retry && filingIntent) {
            const rec = await record(gate, outcome, { attempts: shownAttempts(gate, attempts, rescue), ledger, rescue, startedAt }, change, factory.definition || null, pipelineEvidenceOrigin, pinnedCandidate && pinnedCandidate.candidate_id || null, { phase: "judge", cycle });
            if (rec.pending) return { evidencePending: true };
            filingIntent = null;
          }
          if (retry) lastFix = { cycle, runId: null, dispatched: false, fromHead: changedHead, toHead: null, findings: outcome.findings || [], detail: outcome.detail || "", evidence: String(outcome.evidence || "").slice(0, 8000), ...(outcome.changesRequested ? { changesRequested: { ...outcome.changesRequested } } : {}) };
          await saveProgress(gate, progress(cycle), rescue);
          if (!retry) break;
        }
        log(`work: gate ${gate.id} failed on ${nodeId} — fix cycle ${cycle - base + 1}/${gate.cycles}${rescue ? ` (rescue pass ${rescue})` : ""}`);
        // Charged the moment the launch is known — not before and not only
        // after. Under the signal form the save is the workflow's own
        // journaled step between the dispatch and the await; under the
        // one-shot form the binding saves it from inside the activity.
        const launchProgress = () => withPre(gate, progress(cycle + 1), rescue);
        const onLaunched = async (l, { saved = false } = {}) => {
          lastFix = { ...lastFix, dispatched: true, runId: (l && (l.runId || l.run_id)) || lastFix.runId || null };
          if (saved) passProgress.set(`${rescue}:${gate.id}`, JSON.parse(JSON.stringify(progress(cycle + 1))));
          else await saveProgress(gate, progress(cycle + 1), rescue);
        };
        let fixed = null;
        fixAttempt: for (;;) {
          // An OUTAGED fixer (§4.2 G6) is re-dispatched from the shared
          // infrastructure pool, under a name carrying the new count; a spent
          // pool, an unroutable dispatch or an unfollowable run settles as the
          // refusal it always was.
          const t = retryCount();
          try {
            fixed = await fixCycle(
              { gate, cycle, item, findings: outcome.findings || [], evidence: outcome.evidence || "", detail: outcome.detail, ledger, ...(rescue ? { rescue, base } : {}), ...(t > 0 ? { retry: t } : {}) },
              { scope: ["fix", `r${rescue}`, gate.id, `c${cycle}`, ...(t > 0 ? [`t${t}`] : [])], onLaunched, onLaunchSave: { gate, item, rescue, progress: { ...launchProgress(), lastFix: { ...lastFix, dispatched: true } } } }
            );
          } catch (e) {
            rethrowControl(e);
            fixed = { ok: false, reason: `the fix cycle could not be dispatched: ${(e && e.message) || e}` };
          }
          if (!fixed || !fixed.ok) {
            const outage = gateRunner.outageOf(fixed);
            // An UNFOLLOWABLE fix (issue-spor-unfollowable-fix-may-still-
            // dispatch-rescue): the fixer may still be writing in the run's own
            // checkout, so no rescue — which dispatches `--no-worktree --force`
            // into that same checkout — may follow it. The refusal escalates
            // straight to a person instead.
            const unfollowable = !!(fixed && fixed.unfollowable);
            let notRetried = null;
            if (outage && !unfollowable) {
              const again = await spendOutage(gate, outage, { dispatchLane: true });
              if (again && again.interrupted) return { outageInterrupted: again.interrupted };
              if (again === true) continue fixAttempt;
              notRetried = again;
            }
            outcome = {
              ...(outcome.reviewer ? { reviewer: outcome.reviewer } : {}),
              passed: false,
              verdict: "failed",
              detail: unfollowable
                ? `${outcome.detail || "gate failed"}; the fix cycle could not be followed to its end (${(fixed && fixed.reason) || "no response"}) and may still hold the checkout`
                : `${outcome.detail || "gate failed"}; the fix cycle could not run (${(fixed && fixed.reason) || "no response"})`,
              evidence: outcome.evidence,
              findings: outcome.findings,
              noRetry: true,
              ...(unfollowable ? { noRescue: true, unfollowable: true, noRescueWhy: UNFOLLOWABLE_FIX_NO_RESCUE_WHY } : {}),
              ...(outage ? { outage: { ...outage, ...(notRetried ? { notRetried } : {}) } } : {}),
            };
            attempts.push({ verdict: outcome.verdict, detail: outcome.detail, passed: false });
            break cycleLoop;
          }
          if (fixed.superseded) return { superseded: fixed.superseded };
          const fixFromHead = lastFix && lastFix.fromHead;
          await readChanged({ stage: "fix", cycle: cycle + 1, rescue: rescue || 0 }, { runId: (fixed && fixed.runId) || null });
          lastFix = { ...lastFix, dispatched: true, runId: (fixed && fixed.runId) || lastFix.runId || null, toHead: changedHead };
          const fixOutage = gateRunner.outageOf(fixed);
          const unchanged = !!(fixOutage && changedHead && fixFromHead && changedHead === fixFromHead);
          // A fixer that launched and then OUTAGED with the tree untouched did
          // not spend the cycle: the decision still owed is a re-dispatch, so
          // the progress a resume reads says so — the fix at THIS cycle,
          // undispatched — BEFORE the pool is spent and its backoff waited
          // out. Saved as launched, a worker stopped in that backoff resumed
          // past the fix and re-reviewed an unchanged tree
          // (issue-spor-fix-outage-redispatch-resume-skips-pending-redispatch).
          // `outagedRunId` tells loadGateProgress the record's launch stamp
          // names this dead run, not a re-dispatch that launched.
          if (unchanged && fixOutage.outcome === "infrastructure") {
            lastFix = { ...lastFix, dispatched: false, runId: null, toHead: null, outagedRunId: (fixed && fixed.runId) || null };
            await saveProgress(gate, progress(cycle), rescue);
          } else await saveProgress(gate, progress(cycle + 1), rescue);
          if (unchanged) {
            let notRetried = "the fixer's own dispatch hit it, and re-dispatching a fixer is not something this pipeline can charge to the pool";
            const again = await spendOutage(gate, fixOutage, { dispatchLane: true });
            if (again && again.interrupted) return { outageInterrupted: again.interrupted };
            if (again === true) continue fixAttempt;
            if (fixOutage.outcome === "infrastructure") notRetried = again;
            outcome = {
              ...(outcome.reviewer ? { reviewer: outcome.reviewer } : {}),
              passed: false,
              verdict: fixOutage.outcome,
              noRetry: true,
              outage: { ...fixOutage, notRetried },
              detail:
                `${outcome.detail || "gate failed"}; the fix cycle's own dispatch never finished — ${fixOutage.reason || "no reason recorded"}` +
                `, and it left ${factory.trustedRef ? "the branch" : "the tree"} exactly where it was, so there is nothing new to review`,
              evidence: outcome.evidence,
              findings: outcome.findings,
            };
            attempts.push({ verdict: outcome.verdict, detail: outcome.detail, passed: false });
            break cycleLoop;
          }
          if (gate.kind === "human" && lastFix && lastFix.changesRequested && changedHead && fixFromHead && changedHead !== fixFromHead) {
            restartFromTop = true;
            break cycleLoop;
          }
          break;
        }
      }
      stateByGate.set(gate.id, { ledger, base: base + attempts.length });
      if (restartFromTop) {
        log(`work: gate ${gate.id} — the requested changes moved ${nodeId} to ${String(changedHead).slice(0, 12)}; re-judging every gate from the first before asking for sign-off again`);
        gi = -1;
        continue;
      }

      if (outcome.passed) {
        const recorded = await record(gate, outcome, { attempts: shownAttempts(gate, attempts, rescue), ledger, rescue, startedAt });
        if (recorded.pending) return { evidencePending: true };
        const current = results.pop();
        restoreResult(current);
        remember(gate, change && change.head || null);
        if (mayRetain(gate)) {
          const p = passProgress.get(`${rescue}:${gate.id}`) || await loadProgress(gate, rescue) || {};
          await saveProgress(gate, { ...p, retainedPass: { scope: cacheScope, declaration: declaration(gate), origin: pipelineEvidenceOrigin, result: { ...current } } }, rescue);
        }
        for (const g of factory.gates) if (await reusable(g, judged.get(g.id))) retainResult(g);
        let moved = false;
        for (const g of factory.gates) if (judged.has(g.id) && !(await reusable(g, judged.get(g.id)))) { moved = true; break; }
        if (moved) gi = -1;
        log(`work: gate ${gate.id} ${outcome.verdict} on ${nodeId}${rescue ? ` (rescue pass ${rescue})` : ""}`);
        continue;
      }
      return { gate, outcome, attempts: shownAttempts(gate, attempts, rescue), ledger };
    }
    return null;
  };

  // --- the rescue lane (task-spor-factory-rescue-lane, WORKERS.md §10.10) ---
  const rescuable = (refusal) => refusal && !changedGone && !refusal.outcome.noRescue && !refusal.outcome.escalatedTo && refusal.outcome.verdict !== "blocked" && !refusal.outcome.outage;
  const outageInterrupted = (reason, pause = null) => ({
    state: "interrupted", outage_interrupted: true, gates: results, facts, ...chain(), reason,
    ...(pause && pause.pausedUntil ? { paused_until: pause.pausedUntil, paused_profile: pause.pausedProfile || null } : {}),
    ...(pause && pause.fallbackRoute ? { fallback_route: true } : {}),
  });
  // A pipeline resumed inside a reviewer PAUSE honors it.
  {
    const at = now("pause");
    const pausedUntil = Number(pools.retry.paused_until) || 0;
    if (pausedUntil - at > REVIEWER_PAUSE_PARK_MS) {
      log(`work: ${nodeId} resumes inside a reviewer pause — still paused until ${new Date(pausedUntil).toISOString()}, nothing dispatched`);
      return outageInterrupted(`a review lane this pipeline depends on is out until ${new Date(pausedUntil).toISOString()} — still paused, nothing dispatched and nothing charged`, { pausedUntil });
    }
    if (pausedUntil > at && !(pools.retry.due_at > pausedUntil)) pools.retry.due_at = pausedUntil;
  }
  if (pools.retry.due_at && now("due") < pools.retry.due_at) {
    log(`work: ${nodeId} resumes inside an infrastructure backoff — waiting out the retry already charged (${pools.retry.spent}) before any dispatch`);
    const waited = await waitUntil(pools.retry.due_at, "the worker was asked to stop while a resumed pipeline waited out the outage backoff it was charged for; the resume after this takes it");
    if (waited !== true) return outageInterrupted(waited.interrupted);
  }
  let refusal = null;
  let resumed = null;
  if (rescues.length) {
    resumed = rescues[rescues.length - 1];
    refusal = gateRunner.refusalFromEntry(factory, resumed);
    for (const e of rescues) {
      for (const f of [e.fact, e.rescueFact]) if (f && !facts.includes(f)) facts.push(f);
    }
    for (const [id, st] of Object.entries(resumed.seed || {})) stateByGate.set(id, { ledger: (st.ledger || []).map((e) => ({ ...e })), base: Number(st.base) || 0 });
    log(`work: rescue attempt ${resumed.n} on ${nodeId} resumed${resumed.done ? " after its dispatch — re-judging the gates" : resumed.dispatched ? ` — its run ${resumed.runId ? String(resumed.runId).slice(0, 8) : "?"} is adopted` : " — dispatching it"}`);
  } else {
    refusal = await judge(0, null);
  }
  const evidenceWaiting = () => ({ state: "interrupted", gates: results, facts, ...chain(), reason: "flake occurrence evidence is pending graph publication; resume this attempt to retry it" });
  if (refusal && refusal.superseded) return refusal.superseded;
  if (refusal && refusal.evidencePending) return evidenceWaiting();
  if (refusal && refusal.outageInterrupted) return outageInterrupted(refusal.outageInterrupted, refusal);

  // The rescue fact: `wrote.existing` is reconciled by a read like a gate fact's.
  const recordRescue = async (entry) => {
    try {
      const fact = gateRunner.buildRescueFact({ nodeId, runId, project: item.project || null, attempt: item.attempt || 0, entry, factory: factory.id, date: new Date(now("rescue", `n${entry.n}`)).toISOString().slice(0, 10), code: workerCode });
      const gate = { id: `rescue-${entry.n}`, kind: "rescue" };
      const wrote = await act("recordFact", { id: fact.id, markdown: fact.markdown, nodeId, gate, verdict: entry.error ? "unrun" : entry.category || "unknown", rescue: entry.n }, "fact", gate.id);
      if (wrote && wrote.ok) {
        const landed = !wrote.existing || wrote.identical ? fact.id : (await reconcileExisting(gate, fact.id, fact.markdown, [])).id;
        if (landed) {
          if (!facts.includes(landed)) facts.push(landed);
          entry.rescueFact = landed;
          await reportEvidence(gate, { verdict: entry.error ? "unrun" : entry.category || "unknown" }, { fact: landed, rescue: entry.n });
        }
      } else log(`work: rescue attempt ${entry.n} could not be recorded on the graph (${(wrote && wrote.reason) || "no response"})`);
    } catch (e) {
      rethrowControl(e);
      log(`work: rescue attempt ${entry.n} could not be recorded on the graph (${(e && e.message) || e})`);
    }
  };

  // THE RESCUE DISPATCH as dispatch + signal + report when the deps wire the
  // halves, else the one-shot `rescue`. The entry's launch record
  // (`dispatched`, `runId`, saved rescue state) is the workflow's own
  // journaled step under the signal form; the binding saves it from inside
  // the activity under the one-shot form.
  // A rescue LAUNCH refused with an outage classification: `true` to
  // re-dispatch (a charge of the shared pool was spent), else the result the
  // caller returns — the refusal itself, or the interruption.
  const spendLaunchOutage = async (entry, launched) => {
    const outage = gateRunner.outageOf(launched);
    if (!outage) return launched;
    const again = await spendOutage({ id: `rescue-${entry.n}`, kind: "rescue" }, outage, { dispatchLane: true });
    if (again && again.interrupted) return { ok: false, outageInterrupted: again.interrupted };
    if (again === true) return true;
    return launched;
  };
  const rescueCycle = async (entry, args) => {
    const baseScope = ["rescue", `n${entry.n}`];
    const onLaunched = async (l) => {
      entry.dispatched = true;
      entry.runId = (l && (l.runId || l.run_id)) || entry.runId || null;
    };
    if (has.rescueSignals) {
      // An OUTAGED rescue run (§4.2 G6) is re-dispatched from the shared
      // infrastructure pool under a name carrying the new count; a spent pool
      // settles as a rescue that could not run, which escalates the refusal.
      for (;;) {
        const t = retryCount();
        const scope = [...baseScope, ...(t > 0 ? [`t${t}`] : [])];
        const launched = await act("dispatchRescue", { ...args, ...(t > 0 ? { retry: t } : {}) }, ...scope);
        if (!launched || !launched.ok) {
          // A launch refused outage-classified is read exactly as the fix path
          // reads it (an unroutable refusal is spent on nothing and stands).
          const refused = await spendLaunchOutage(entry, launched);
          if (refused === true) continue;
          return refused;
        }
        await onLaunched({ runId: launched.runId || null });
        await saveRescues(rescues);
        const sig = ctx.awaitSignal(K(...scope, "await-rescue"), `rescue-run:${launched.runId}`);
        const done = (sig && sig.payload) || {};
        if (!done.ok) return { ok: false, reason: done.reason || "the rescue run did not reach a terminal state" };
        const superseded = await afterAwait(scope, done);
        if (superseded) return { ok: true, runId: launched.runId, superseded };
        const outage = gateRunner.outageOf(done);
        if (outage && outage.outcome === "infrastructure") {
          const again = await spendOutage({ id: `rescue-${entry.n}`, kind: "rescue" }, outage, { dispatchLane: true });
          if (again && again.interrupted) return { ok: false, outageInterrupted: again.interrupted };
          if (again === true) continue;
          return { ok: false, reason: `the rescue run hit an outage (${outage.reason || "no reason"}) and was not re-dispatched: ${again}` };
        }
        const report = await act("rescueReport", { runId: launched.runId, attempt: entry.n, gate: args.gate, ...(t > 0 ? { retry: t } : {}) }, ...scope);
        return { ok: true, runId: launched.runId, ...(report || {}) };
      }
    }
    for (;;) {
      const t = retryCount();
      const r = await act("rescue", { ...args, ...(t > 0 ? { retry: t } : {}), onLaunchSave: { item, rescues: rescues.map((e) => ({ ...e })), n: entry.n } }, ...baseScope, ...(t > 0 ? [`t${t}`] : []));
      if (r && r.launched) await onLaunched(r.launched);
      const result = r ? r.result : r;
      if (result && !result.ok && !result.runId) {
        const refused = await spendLaunchOutage(entry, result);
        if (refused === true) continue;
        return refused;
      }
      // A run that LAUNCHED and then ended in an infrastructure outage reads
      // exactly as the signal form reads its awaited run: the shared pool is
      // spent and the rescue re-dispatched under the next -t<n> name; a spent
      // pool settles as a rescue that could not run.
      const outage = result && result.ok ? gateRunner.outageOf(result) : null;
      if (outage && outage.outcome === "infrastructure") {
        const again = await spendOutage({ id: `rescue-${entry.n}`, kind: "rescue" }, outage, { dispatchLane: true });
        if (again && again.interrupted) return { ok: false, outageInterrupted: again.interrupted };
        if (again === true) continue;
        return { ok: false, reason: `the rescue run hit an outage (${outage.reason || "no reason"}) and was not re-dispatched: ${again}` };
      }
      return result;
    }
  };

  if (refusal && factory.rescue && (has.rescue || has.rescueSignals)) {
    for (;;) {
      let entry = null;
      if (resumed) {
        entry = resumed;
        resumed = null;
        if (entry.done && entry.error) break;
        if (!entry.done && !entry.dispatched && changedGone) {
          entry.done = true;
          entry.error = `the run's checkout is gone, so no rescue can work in it${changedReason ? ` (${changedReason})` : ""}`;
          await saveRescues(rescues);
          await recordRescue(entry);
          if (entry.rescueFact) await saveRescues(rescues);
          log(`work: rescue attempt ${entry.n} on ${nodeId} was never launched and the run's checkout is gone — no rescue can work in it; escalating the refusal it was handed`);
          break;
        }
      } else {
        if (refusal && changedGone && !refusal.outcome.escalatedTo && refusal.outcome.verdict !== "blocked" && rescues.length < factory.rescue.attempts) {
          log(`work: gate ${refusal.gate.id} refused ${nodeId} and the run's checkout is gone — no rescue can work in it; escalating the refusal it was handed`);
        } else if (refusal && refusal.outcome.noRescue && !refusal.outcome.escalatedTo && rescues.length < factory.rescue.attempts) {
          log(`work: gate ${refusal.gate.id} refused ${nodeId} ${refusal.outcome.noRescueWhy || EMPTY_DIFF_NO_RESCUE_WHY}; escalating straight to a person`);
        }
        if (!rescuable(refusal) || rescues.length >= factory.rescue.attempts) break;
        const n = rescues.length + 1;
        const { gate, outcome, attempts, ledger } = refusal;
        const rec = refusal.recordedEvidence && refusal.recordedEvidence.outcome.rescueNext ? refusal.recordedEvidence : await record(gate, outcome, {
          attempts, ledger,
          rescue: n - 1,
          rescueNext: { n, attempts: factory.rescue.attempts, profile: factory.rescue.profile },
          flake: outcome.flake || null,
        });
        if (rec.pending) return evidenceWaiting();
        if (outcome.flake) outcome.flake = gateRunner.flakePaidBy(outcome.flake, rec);
        entry = {
          n, gate: gate.id, verdict: outcome.verdict, detail: outcome.detail || "",
          evidence: String(outcome.evidence || "").slice(0, 8000),
          ...(outcome.failing_tests ? { failing_tests: [...outcome.failing_tests] } : {}),
          findings: (outcome.findings || []).map((f) => ({ ...f })),
          attempts: attempts.map((a) => ({ ...a })),
          ledger: (ledger || []).map((e) => ({ ...e })),
          flake: outcome.flake || null,
          fact: rec.id, seed: seedFromState(),
          dispatched: false, runId: null, done: false, diagnosis: null, category: null, fixed: null, filed: [], error: null,
        };
        rescues.push(entry);
        await saveRescues(rescues);
        log(`work: gate ${gate.id} refused ${nodeId} — rescue attempt ${n}/${factory.rescue.attempts} under ${factory.rescue.profile} before any escalation`);
      }
      if (!entry.done) {
        const gate = factory.gates.find((g) => g.id === entry.gate) || { id: entry.gate, kind: "gate" };
        let r = null;
        try {
          r = await rescueCycle(entry, {
            item, factory, gate, attempt: entry.n,
            detail: entry.detail, evidence: entry.evidence, findings: entry.findings, attempts: entry.attempts, ledger: entry.ledger,
            fact: entry.fact, facts: [...facts],
            previous: rescues.slice(0, entry.n - 1).map((e) => ({ n: e.n, gate: e.gate, category: e.category, diagnosis: e.diagnosis, filed: e.filed, runId: e.runId, error: e.error })),
          });
        } catch (e) {
          rethrowControl(e);
          r = { ok: false, reason: `the rescue could not be dispatched: ${(e && e.message) || e}` };
        }
        if (r && r.outageInterrupted) return outageInterrupted(r.outageInterrupted);
        if (r && r.ok && r.superseded) {
          // The item was hand-landed while no worker watched the rescue run
          // (afterAwait): the pass ends on the superseded reading, the entry
          // saved dispatched-not-done exactly as a journal that stops here.
          entry.runId = r.runId || entry.runId || null;
          entry.dispatched = true;
          await saveRescues(rescues);
          return r.superseded;
        }
        entry.done = true;
        if (!r || !r.ok) {
          entry.error = (r && r.reason) || "no response";
          await saveRescues(rescues);
          await recordRescue(entry);
          if (entry.rescueFact) await saveRescues(rescues);
          log(`work: rescue attempt ${entry.n} on ${nodeId} could not run (${entry.error}) — escalating the refusal it was handed`);
          break;
        }
        entry.runId = r.runId || entry.runId || null;
        entry.dispatched = true;
        entry.diagnosis = String(r.diagnosis || "");
        entry.category = r.category || "unknown";
        entry.fixed = !!r.fixed;
        entry.filed = Array.isArray(r.filed) ? r.filed.filter((f) => typeof f === "string") : [];
        entry.unread = !!r.unread;
        await saveRescues(rescues);
        await recordRescue(entry);
        if (entry.rescueFact) await saveRescues(rescues);
        log(`work: rescue attempt ${entry.n} on ${nodeId} diagnosed ${entry.category}${entry.fixed ? " and committed a fix" : ""}${entry.filed.length ? `, filed ${entry.filed.join(", ")}` : ""} — re-judging the gates`);
        await readChanged({ stage: "rescue", cycle: 0, rescue: entry.n }, { runId: entry.runId || null });
      }
      const rt = await roundTrip(entry.n, entry.seed);
      if (rt && rt.superseded) return rt.superseded;
      refusal = await judge(entry.n, entry.seed);
      if (refusal && refusal.superseded) return refusal.superseded;
      if (refusal && refusal.evidencePending) return evidenceWaiting();
      if (refusal && refusal.outageInterrupted) return outageInterrupted(refusal.outageInterrupted, refusal);
      if (!refusal) break;
    }
  }

  const rescueSummary = rescues.map((e) => ({ n: e.n, gate: e.gate, run_id: e.runId || null, category: e.category || null, diagnosis: e.diagnosis || null, fixed: !!e.fixed, filed: e.filed || [], error: e.error || null, fact: e.rescueFact || null }));
  if (!refusal) {
    return {
      state: "passed", gates: results, facts, ...chain(),
      reason: `${results.length} gate(s) passed${rescues.length ? ` (after rescue attempt ${rescues.length})` : ""}`,
      ...(rescues.length ? { rescues: rescueSummary } : {}),
    };
  }

  const { gate, outcome, attempts, ledger } = refusal;
  const rescue = rescues.length;
  let escalatedTo = outcome.escalatedTo || null;
  const escalateExtras = {
    attempts,
    detail: outcome.detail,
    evidence: outcome.evidence || "",
    findings: outcome.findings || [],
    ledger,
    ...(rescue ? { rescue, rescues: rescueSummary } : {}),
    ...(outcome.outage ? { outage: outcome.outage } : {}),
    ...(outcome.failing_tests ? { failingTests: outcome.failing_tests } : {}),
  };
  if (!escalatedTo && outcome.verdict !== "blocked") {
    try {
      const esc = await act("escalate", { gate, item, factory, ...escalateExtras }, "escalate", gate.id);
      if (esc && esc.ok) escalatedTo = esc.id;
      else log(`work: gate ${gate.id} escalation could not be filed (${(esc && esc.reason) || "no response"})`);
    } catch (e) {
      rethrowControl(e);
      log(`work: gate ${gate.id} escalation could not be filed (${(e && e.message) || e})`);
    }
  }
  const state = outcome.verdict === "blocked" ? "blocked" : "failed";
  const demoted = escalatedTo ? await demote(gate, { state, blockerId: escalatedTo }) : { demoted: false, note: null, reason: null };
  // §4.2 T1: a dispatch THIS BOX refused before any run record leaves nothing
  // judging the item, so the execution hold is withdrawn (same CAS release the
  // implementation stage's `unroutable` takes). Every other refusal keeps it.
  // No WORKFLOW_VERSION bump: the step is asked only when the JOURNALED `open`
  // shape says the dep was wired, so a journal opened before it replays
  // unchanged.
  if (outcome.outage && outcome.outage.outcome === "unroutable" && has.withdrawHold) {
    try {
      const w = await act("withdrawHold", { reason: outcome.outage.reason || outcome.detail || "the gate dispatch was refused" }, "withdraw", gate.id);
      if (!w || (!w.ok && !w.preserved)) log(`work: gate ${gate.id} on ${nodeId} — the dispatch was refused and the execution hold was not released (${(w && w.reason) || "no response"})`);
    } catch (e) {
      rethrowControl(e);
      log(`work: gate ${gate.id} on ${nodeId} — the execution hold could not be released (${(e && e.message) || e})`);
    }
  }
  if (!escalatedTo) {
    log(
      `work: gate ${gate.id} refused ${nodeId}, but the escalation that would block it could not be filed — ` +
        `the item's status is left as the run left it; re-run this judgement with 'spor work --regate ${runId}'`
    );
  }
  const terminalRecord = refusal.recordedEvidence && !refusal.recordedEvidence.outcome.rescueNext && refusal.recordedEvidence.outcome.escalatedTo === escalatedTo ? refusal.recordedEvidence : await record(gate, outcome, {
    attempts, escalatedTo, ledger,
    demotion:
      demoted.note ||
      (demoted.reason
        ? `the item could not be demoted on the graph (${demoted.reason})`
        : escalatedTo
        ? null
        : `not attempted — no escalation could be filed to block ${nodeId}, so its status is left as the run left it`),
    rescue,
  });
  if (terminalRecord.pending) return evidenceWaiting();
  log(`work: gate ${gate.id} ${state} on ${nodeId}${rescue ? ` (after rescue attempt ${rescue})` : ""} — ${outcome.detail || "no detail"}${escalatedTo ? ` (escalated to ${escalatedTo})` : ""}${demoted.note ? `; ${demoted.note}` : ""}`);
  const escalationRetry = !escalatedTo && outcome.verdict !== "blocked"
    ? {
        gateId: gate.id, attempt: item.attempt, ...escalateExtras, evidence: String(escalateExtras.evidence || "").slice(0, 3000),
        factId: gateRunner.gateFactId(gate.id, nodeId, runId, item.attempt || 0, rescue, change && change.head),
      }
    : null;
  return {
    state, gates: results, facts, ...chain(),
    reason:
      `gate '${gate.id}' ${state}: ${outcome.detail || ""}`.trim() +
      (escalatedTo ? "" : " (the escalation could not be filed, so the item's status was left alone)"),
    escalated_to: escalatedTo,
    ...(outcome.failing_tests ? { failing_tests: outcome.failing_tests } : {}),
    ...(outcome.emptyDiff ? { empty_diff: true } : {}),
    demoted: demoted.demoted,
    demote_reason: demoted.reason,
    ...(escalatedTo ? {} : { escalation_failed: true }),
    ...(escalationRetry ? { escalation_retry: escalationRetry } : {}),
    ...(rescue ? { rescues: rescueSummary } : {}),
  };
}

// Bind the pipeline's deps to the kernel's activities table. `item`, `factory`
// and `log` are the pipeline's own (the activities that compose a gate attempt
// or a flake filing need them); `log` lines from inside an activity happen
// only when it EXECUTES, so they are live by construction.
function bindGateActivities(deps, { item, factory, log = () => {} }) {
  const call = (name) => async (args) => plain(await deps[name](args));
  const read = (name) => async () => plain(await deps[name]());
  const git = gateRunner.judgeGit;
  const activities = {
    // The journaled input and the journaled yield result: identity activities.
    // The journal's creation stamp rides the open RESULT (journaled once,
    // replayed thereafter), so a reader orders two re-gate children of one
    // attempt by when they were opened, never by a file's mtime
    // (stage-projection.js stageJournals).
    open: (args) => ({ ...plain(args), opened_at: new Date().toISOString() }),
    pass: (args) => plain(args),
    settled: (args) => plain(args),
    yield: (args) => plain(args),
    checkEvidenceOrigins: read("checkEvidenceOrigins"),
    evidenceOrigin: read("evidenceOrigin"),
    acceptsEvidenceOrigin: ({ origin }) => !!deps.acceptsEvidenceOrigin(origin),
    stopping: () => !!deps.stopping(),
    pinCandidate: call("pinCandidate"),
    changedPaths: call("changedPaths"),
    premature: call("premature"),
    resolved: call("resolved"),
    landed: call("landed"),
    commitsLanded: call("commitsLanded"),
    noCodeClaim: call("noCodeClaim"),
    node: call("node"),
    loadGatePools: call("loadGatePools"),
    saveGatePools: call("saveGatePools"),
    lastKnownRetry: call("lastKnownRetry"),
    stampReviewerCooldown: call("stampReviewerCooldown"),
    reviewerIndependence: call("reviewerIndependence"),
    loadRescueState: call("loadRescueState"),
    saveRescueState: call("saveRescueState"),
    loadGateProgress: call("loadGateProgress"),
    saveGateProgress: call("saveGateProgress"),
    saveCarriedProgress: call("saveCarriedProgress"),
    recordFact: call("recordFact"),
    readFact: call("readFact"),
    linkFact: call("linkFact"),
    gateEvidenceRecorded: call("gateEvidenceRecorded"),
    demote: call("demote"),
    withdrawHold: call("withdrawHold"),
    escalate: call("escalate"),
    dispatchFix: call("dispatchFix"),
    dispatchRescue: call("dispatchRescue"),
    rescueReport: call("rescueReport"),
    // Is `head` an ancestor of the tip — the caller's reading, else git's.
    ancestorOfTip: ({ head, tip, cwd }) => {
      if (deps.retainedHeadIsAncestor) return deps.retainedHeadIsAncestor({ head, tip }) === true;
      return !!(cwd && git(cwd, ["merge-base", "--is-ancestor", head, tip]).status === 0);
    },
    finishFlakeFiling: async ({ draft, filingOrigin }) => plain(await gateRunner.finishFlakeFiling(draft, { ...deps, filingOrigin }, log)),
    // ONE gate attempt (gate-runner.js runOneGate). A flake filing intent the
    // attempt saves mid-way is saved here, under the progress the workflow
    // handed in, and reported back with the outcome.
    judge: async ({ gate, cycle, head, changed, changedReason, noCodeRefusal, ledger, lastFix, rescue, base, retry, filingOrigin, intent, awaitApproval = false }) => {
      let captured = null;
      const outcome = await gateRunner.runOneGate({
        gate, cycle, factory, item, head, changed, changedReason, noCodeRefusal, log, ledger, lastFix, rescue, base, retry, awaitApproval,
        deps: {
          ...deps,
          filingOrigin,
          saveFlakeIntent: async (draft) => {
            if (deps.acceptsEvidenceOrigin && !deps.acceptsEvidenceOrigin(filingOrigin)) throw new Error("flake filing origin could not be verified");
            const filingIntent = { draft, ...intent.filingIntent };
            const progress = { ...intent.progress, filingIntent };
            captured = { filingIntent, progress };
            if (deps.saveGateProgress) await deps.saveGateProgress({ gate: intent.gate, item, progress, ...(rescue ? { rescue } : {}) });
          },
        },
      });
      return plain({ outcome, intent: captured });
    },
    // The one-shot fix: the launch is recorded on the gate's progress from
    // inside the activity (`onLaunchSave`), and reported back as `launched`.
    fix: async ({ onLaunchSave = null, ...args }) => {
      let launched = null;
      const onLaunch = onLaunchSave
        ? async (l) => {
            launched = { runId: (l && (l.runId || l.run_id)) || null };
            if (!deps.saveGateProgress) return;
            const progress = { ...onLaunchSave.progress, lastFix: { ...onLaunchSave.progress.lastFix, runId: launched.runId || (onLaunchSave.progress.lastFix && onLaunchSave.progress.lastFix.runId) || null } };
            try {
              await deps.saveGateProgress({ gate: onLaunchSave.gate, item, progress, ...(onLaunchSave.rescue ? { rescue: onLaunchSave.rescue } : {}) });
            } catch (e) {
              log(`work: gate ${onLaunchSave.gate.id} progress could not be saved (${(e && e.message) || e}) — a resumed pipeline would restart this gate`);
            }
          }
        : null;
      const r = await deps.fix({ ...args, ...(onLaunch ? { onLaunch } : {}) });
      const { record, ...rest } = r || {};
      return plain({ result: r == null ? r : rest, launched });
    },
    // The one-shot rescue: the launch is recorded on the rescue state from
    // inside the activity, and reported back as `launched`.
    rescue: async ({ onLaunchSave, ...args }) => {
      let launched = null;
      const r = await deps.rescue({
        ...args,
        onLaunch: async (l) => {
          launched = { runId: (l && (l.runId || l.run_id)) || null };
          const rescues = onLaunchSave.rescues.map((e) => ({ ...e }));
          const entry = rescues[onLaunchSave.n - 1];
          if (entry) {
            entry.dispatched = true;
            entry.runId = launched.runId || entry.runId || null;
          }
          if (!deps.saveRescueState) return;
          try {
            await deps.saveRescueState({ item, rescues });
          } catch (e) {
            log(`work: the rescue state of ${item.node_id} could not be saved (${(e && e.message) || e}) — a resumed pipeline would restart from the original pass`);
          }
        },
      });
      const { record, ...rest } = r || {};
      return plain({ result: r == null ? r : rest, launched });
    },
  };
  return { activities };
}

// The ACTIVITIES — what stays bespoke under the kernel. Each is a side effect
// on git, the graph or a harness; the kernel journals its RESULT once, and the
// activity makes the EFFECT idempotent under its key. Documentation and the
// test's checklist, in one table.
const GATE_ACTIVITIES = Object.freeze([
  ["open", "identity: the journaled input (the deps the caller wired, the attempt, the binding digest, and the gate list and rescue block every pass iterates — a resume whose live digest differs is REFUSED by the driver at its next live step)"],
  ["pass", "identity: the journaled per-pass input (whether this drive is a resumed one)"],
  ["settled", "identity: the journaled closing entry (the settled state), so a full replay stays inside the recorded past to its last line"],
  ["yield", "identity: the journaled interrupted result handed up before a durable yield"],
  ["checkEvidenceOrigins", "the run record's owed flake evidence and whether it belongs to this graph; a read"],
  ["evidenceOrigin", "this graph's identity for a filing; a read"],
  ["acceptsEvidenceOrigin", "does a saved origin name this graph; a read"],
  ["stopping", "has the worker been asked to stop; a read"],
  ["pinCandidate", "candidate chain: re-pin the tree under judgement — the fold decides relabel vs supersede, so a repeat is `seen`"],
  ["changedPaths", "git: the implementer's diff/head/base against the trusted ref; a read"],
  ["premature", "retype a premature resolving edge as evidence; idempotent on the graph"],
  ["resolved", "the item's resolution as the graph reads it; a read"],
  ["landed", "git: is the run's head contained in the trusted ref; a read"],
  ["commitsLanded", "git: are the item's claimed commits on the trusted ref; a read"],
  ["noCodeClaim", "the run's declared SCOPED: line; a read"],
  ["node", "one graph node by id; a read"],
  ["loadGatePools", "the shared infrastructure pool as the run record holds it; a read"],
  ["lastKnownRetry", "the last-known retry count from its own sidecar, independent of the pool head; a read"],
  ["saveGatePools", "charge the pool / record a pause or a route; an overwrite of the same stamp"],
  ["stampReviewerCooldown", "the per-lane reviewer cooldown stamp; idempotent for the same until"],
  ["reviewerIndependence", "the fallback reviewer's model family; a read"],
  ["loadRescueState", "the rescue lane's durable entries; a read"],
  ["saveRescueState", "overwrite the rescue entries; idempotent"],
  ["loadGateProgress", "one gate's saved progress; a read"],
  ["saveGateProgress", "overwrite one gate's progress; idempotent"],
  ["saveCarriedProgress", "a carried obligation's receipt onto its own row; idempotent"],
  ["finishFlakeFiling", "file the per-file flake issues a saved intent names (deterministic ids, reconciled against settled state)"],
  ["recordFact", "the art-gate-*/art-rescue-* fact under a deterministic id, if_exists: skip + read-back content comparison"],
  ["readFact", "read an occupied fact id back: is it this record, which occurrence edges are on it"],
  ["linkFact", "an occurrence edge onto an existing fact through the idempotent add_edge door"],
  ["gateEvidenceRecorded", "report a settled gate's evidence to the execution store; the reporter dedups"],
  ["demote", "§10.7: roll the item's completion status back to open while its resolving edge stands"],
  ["withdrawHold", "an `unroutable` gate dispatch (refused before any run record): end the execution and clear the hold (§4.2 T1) — nothing is judging the item"],
  ["escalate", "requires:[human] item under a deterministic id carrying blocks -> the work item; if_exists: skip"],
  ["ancestorOfTip", "git merge-base --is-ancestor (or the caller's reading); a read"],
  ["judge", "ONE gate attempt (runOneGate): the suite on the trusted tree / the review dispatch-and-await / the approval FILING plus one read of its answer (the wait is signal approval:<id>; a journal opened without `approvalSignals` polls in the activity); a review adopts its run by name"],
  ["fix", "spor dispatch --force --no-worktree into the run's checkout, ADOPTED BY NAME, then await the run's terminal state (one-shot form)"],
  ["dispatchFix", "the launch half of `fix`: returns the run it started or adopted; the terminal state arrives as signal run:<id>"],
  ["rescue", "the rescue lane's dispatch into the run's checkout, ADOPTED BY NAME, awaited and its diagnosis read (one-shot form)"],
  ["dispatchRescue", "the launch half of `rescue`; the terminal state arrives as signal rescue-run:<id>"],
  ["rescueReport", "read the finished rescue run's structured diagnosis; a read"],
  // signals and timers, not activities — what the workflow awaits:
  ["signal run:<id>", "a dispatched fix run's terminal state, delivered by the driver (`adopted: true` when a resumed drive's pure replay ended on it — the continuation then owes the supersession check)"],
  ["signal rescue-run:<id>", "a dispatched rescue run's terminal state, delivered by the driver (same `adopted` reading)"],
  ["signal approval:<id>", "a human gate's approval item answered (approved / rejected / mismatch / changes_requested — the last carrying the sign-off decision id and the person's note) or the worker stopping, delivered by the driver's poll; or, on the first read past the gate's journaled approval deadline, still unanswered (`timeout`, BLOCKED); delivered by the driver's poll so an answer always wins over the deadline. Under `approvalYield` (every journal opened since it exists) each poll round first journals an awaiting-approval marker (`…/approval/<r>/<gate>/<c>/p<n>/yield`) and yields on a timer at the next poll, so the slot is freed between polls and an unanswered read is delivered as `pending` to start the next round; a round that finds the worker stopping or the deadline passed awaits once more under `…/p<n>/final`, and the driver's immediate read delivers the answer, else `stopped`/`timeout` — a stop or a timeout always follows a fresh read"],
  ["timer wait", "one slice of an outage backoff or an in-process reviewer wait (the driver sleeps it and re-drives)"],
  ["timer yield", "the durable yield behind an interrupted hand-up (a stop, a reviewer pause — whose wake IS the timer — pending evidence)"],
]);

// --- a refused attempt (stage-workflow.js settleOrRefuse) -------------------
// The gate stage's refusal RECORD: the shared reading (why — a definition
// mismatch or another workflow version — the clock, the attempt) plus the ids
// the settle needs: the factory, its definition provenance, the trusted ref,
// and the GATE the refusal is filed against — the first gate of the list the
// attempt OPENED under when the journal still says (the `open` entry), else
// the live factory's first gate, else a stand-in for a factory with no gates.
// A refusal is of the whole list, so the first gate is where a reader looks.
const STAGE_WHAT = BINDING_WHAT;
function journaledOpen(journal, item) {
  const runId = item && item.run_id;
  for (const j of journal || []) {
    if (!j || j.kind !== "effect" || typeof j.key !== "string") continue;
    if (runId && !j.key.startsWith(`${runId}/gates/`)) continue;
    if (/\/open#1$/.test(j.key) && j.result && typeof j.result === "object") return j.result;
  }
  return null;
}
function refusalGate(factory, journal, item) {
  const opened = journaledOpen(journal, item);
  const journaled = opened && Array.isArray(opened.gates) && opened.gates.length ? opened.gates[0] : null;
  const live = factory && Array.isArray(factory.gates) && factory.gates.length ? factory.gates[0] : null;
  const gate = journaled || live || { id: "gates", kind: "pipeline" };
  return plain({ id: gate.id, kind: gate.kind || "gate", ...(gate.profile ? { profile: gate.profile } : {}), ...(gate.cycles != null ? { cycles: gate.cycles } : {}) });
}
function refusalRecord({ item, factory, error, clock, journal = [] }) {
  const live = factory || {};
  const opened = journaledOpen(journal, item);
  return {
    ...stageWorkflow.refusalRecord({ stage: "gate", what: STAGE_WHAT, verb: "judged", item, error, clock }),
    factoryId: live.id || null,
    // BOTH provenances: the one the live factory reads (what the refusal's
    // fact is stamped with) and the one the journal opened under, so a
    // provenance mismatch is readable from the record alone.
    definition: live.definition || null,
    definition_journaled: opened && opened.definition != null ? opened.definition : null,
    trustedRef: live.trustedRef || null,
    gate: refusalGate(live, journal, item),
  };
}
function recordlessRefusal({ item, factory, entry, clock, journal = [] }) {
  return refusalRecord({ item, factory, error: stageWorkflow.recordlessError({ item, entry }), clock, journal });
}

// The settle of a REFUSED attempt — the same three graph writes a refused gate
// makes (§10.7: the `requires:[human]` escalation that `blocks` the item, the
// demotion back to `open`, the `art-gate-*` fact), under the ids the attempt
// would have minted, from the refusal RECORD alone (so a tombstone re-settles
// byte-for-byte). The result is the pipeline's failed shape plus the shared
// refusal tags, which the run record carries as `gate_refusal`.
async function settleRefusal({ item, deps, log, refusal, replayed = false }) {
  const nodeId = item.node_id;
  const runId = item.run_id;
  const attempt = Math.max(0, Number(item.attempt) || 0);
  const { detail, at, gate } = refusal;
  const attempts = [{ verdict: "failed", detail, passed: false }];
  const facts = [];
  const fn = (k) => typeof deps[k] === "function";
  const escalateArgs = { gate, item, attempts, detail, evidence: "", findings: [], ledger: [] };
  let escalatedTo = null;
  try {
    const esc = fn("escalate") ? await deps.escalate(escalateArgs) : null;
    if (esc && esc.ok) escalatedTo = esc.id;
    else log(`work: gate ${gate.id} escalation could not be filed (${(esc && esc.reason) || "no response"})`);
  } catch (e) {
    log(`work: gate ${gate.id} escalation could not be filed (${(e && e.message) || e})`);
  }
  let demoted = { demoted: false, note: null, reason: null };
  if (escalatedTo && fn("demote")) {
    try {
      const r = await deps.demote({ item, gate, state: "failed", blockerId: escalatedTo });
      if (r && r.ok) demoted = { demoted: !!r.demoted, note: r.note || null, reason: null };
      else demoted = { demoted: false, note: null, reason: (r && r.reason) || "no response" };
    } catch (e) {
      demoted = { demoted: false, note: null, reason: `${(e && e.message) || e}` };
    }
    if (demoted.reason) log(`work: gate ${gate.id} refused ${nodeId}, but the item could not be demoted on the graph (${demoted.reason}) — the verdict still stands`);
  }
  if (!escalatedTo) {
    log(
      `work: gate ${gate.id} refused ${nodeId}, but the escalation that would block it could not be filed — ` +
        `the item's status is left as the run left it; re-run this judgement with 'spor work --regate ${runId}'`
    );
  }
  const factId = gateRunner.gateFactId(gate.id, nodeId, runId, attempt, 0, null);
  if (fn("recordFact")) {
    try {
      const fact = gateRunner.buildGateFact({
        gate, nodeId, runId, project: item.project || null, verdict: "failed", detail, evidence: "", attempts, escalatedTo,
        demotion: demoted.note || (demoted.reason ? `the item could not be demoted on the graph (${demoted.reason})` : escalatedTo ? null : `not attempted — no escalation could be filed to block ${nodeId}, so its status is left as the run left it`),
        date: new Date(at).toISOString().slice(0, 10),
        factory: refusal.factoryId || null,
        attempt,
        definition: refusal.definition || null,
        code: deps.code || null,
      });
      const wrote = await deps.recordFact({ id: fact.id, markdown: fact.markdown });
      if (wrote && wrote.ok) facts.push(fact.id);
      else log(`work: gate ${gate.id} outcome could not be recorded on the graph (${(wrote && wrote.reason) || "no response"}) — the verdict still stands`);
    } catch (e) {
      log(`work: gate ${gate.id} outcome could not be recorded on the graph (${(e && e.message) || e}) — the verdict still stands`);
    }
  }
  log(`work: gate ${gate.id} failed on ${nodeId} — ${detail}${escalatedTo ? ` (escalated to ${escalatedTo})` : ""}${demoted.note ? `; ${demoted.note}` : ""}${replayed ? " (re-settled from the attempt's refusal tombstone)" : ""}`);
  const escalationRetry = escalatedTo ? null : { gateId: gate.id, attempt: item.attempt, attempts, detail, evidence: "", findings: [], ledger: [], factId };
  return {
    state: "failed", gates: [], facts,
    head: null, base: null, trusted_ref: refusal.trustedRef || null, trusted_sha: null, branch: null, definition: refusal.definition || null,
    reason: `gate '${gate.id}' failed: ${detail}` + (escalatedTo ? "" : " (the escalation could not be filed, so the item's status was left alone)"),
    escalated_to: escalatedTo,
    demoted: demoted.demoted,
    demote_reason: demoted.reason,
    ...(escalatedTo ? {} : { escalation_failed: true }),
    ...(escalationRetry ? { escalation_retry: escalationRetry } : {}),
    noRescue: true,
    ...stageWorkflow.refusalTags(refusal, { replayed }),
  };
}

// A REPLAY FAULT: the recorded key sequence no longer matches the code path,
// which — every input the workflow branches on being journaled, the gate list
// included — is a bug in the workflow function, never an operator's situation.
// A HARD FAILURE: the driver throws it (tagged `replayFault`), never logs a
// fallback and never judges afresh over a fresh journal. The thrown error is
// what the work loop settles the pipeline on ("the gate pipeline threw").
function replayFault(error) {
  return stageWorkflow.replayFault(error);
}
function replayFaultError(error, item) {
  const e = new Error(`REPLAY FAULT in the gate workflow for ${item.node_id} (run ${String(item.run_id || "").slice(0, 8)}): the journal's key sequence is not the one this code produces — a determinism bug, please report it (${error.message})`);
  e.replayFault = true;
  e.cause = error;
  return e;
}

// The DRIVER: runGatePipeline's contract over the workflow. Builds the
// Execution over the caller's journal handle (`deps.workflowJournal`, a
// function returning {journal, persist} — lib/shell/execution-store.js's
// openWorkflowJournal / openWorkflowJournalAt — or absent, which runs the
// pipeline over an in-memory journal), drives it to a settled state, and maps
// the kernel's outcomes back to the pipeline's results:
//   completed             -> the workflow's result, as the runner returned it
//   suspended on a yield  -> the journaled `interrupted` result
//   suspended on a wait   -> sleep the slice (deps.sleep) and run again
//   suspended on run:<id> -> deliver the run's terminal state (deps.awaitRun)
//                            and run again — in-process, so the slot is held
//                            exactly as the one-shot fix held it
//   suspended on approval:<id>
//                         -> poll the approval item (deps.checkApproval) on
//                            the gate's interval, deliver an answer (or a
//                            stop, or a timeout once a read past the journaled
//                            deadline is still unanswered) as the signal, and
//                            run again
//   failed, a REFUSAL     -> the attempt is tombstoned FIRST, then settled as
//                            refused outside the journal (settleOrRefuse): an
//                            edited definition, another workflow version, or
//                            a predecessor's tombstone re-settled from its
//                            record — the same door as the other two stages
//   failed, a replay fault-> thrown, tagged (`replayFaultError`)
//   failed, anything else -> rethrown, as a thrown dep threw out of the runner
//                            (a replayed throw is the SAME failure again — the
//                            journal is the attempt; a fresh attempt is
//                            `spor work --regate <run>`)
// A journal whose persist poisoned the Execution is re-opened and re-driven
// (bounded). There is no fallback to a record-based resume: the journal is the
// only resume (task-spor-delete-loop-resume-machinery-after-workflow-stages).
async function driveGatePipeline({ item, factory, deps, log = () => {}, pinHead = null }) {
  const { activities } = bindGateActivities(deps, { item, factory, log });
  const input = { item, factory, deps, log, pinHead };
  const clock = { now: typeof deps.now === "function" ? deps.now : () => Date.now() };
  const sleep = typeof deps.sleep === "function" ? deps.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const openHandle = typeof deps.workflowJournal === "function" ? deps.workflowJournal : null;
  let runs = 0;
  const exec = (handle) =>
    new Execution(gateWorkflow, input, {
      journal: handle && Array.isArray(handle.journal) ? handle.journal : [],
      persist: handle && typeof handle.persist === "function" ? handle.persist : null,
      clock,
      activities,
      workflow: WORKFLOW_NAME,
      version: WORKFLOW_VERSION,
    });
  const build = (error, e) => refusalRecord({ item, factory, error, clock, journal: (e && e.journal) || [] });
  const settle = (refusal, { replayed }) => settleRefusal({ item, deps, log, refusal, replayed });
  // The run awaits this drive ADOPTED (below) — remembered by signal name, so a
  // delivery whose persist poisoned the Execution and was re-opened still
  // carries the reading on its retry (the re-opened run is the second
  // suspension, and the new Execution has executed nothing either way).
  const adoptedAwaits = new Set();
  // The approval awaits this drive has already polled, by signal name: the
  // FIRST suspension of a pure-replay drive polls at once (the wait resumed
  // after a crash or a re-drive), every other poll follows a sleep — `judge`
  // itself read the answer just before a live drive's first suspension.
  const approvalPolled = new Set();
  // One poll of a suspended human-gate wait (see onSuspended): sleep the
  // gate's interval (never past the deadline), read the item once, and
  // deliver an answer — approved, rejected, or bound to another commit — else
  // a stop, else (the read past the deadline) the timeout, as the signal: the
  // in-activity poll's order. Anything else delivers nothing, and the
  // Execution runs again to suspend on the same await.
  const pollApproval = async (r, e) => {
    const name = r.detail.name;
    const want = r.detail.meta && r.detail.meta.approval;
    if (!want || want.name !== name || typeof deps.checkApproval !== "function") throw new Error(`the gate workflow suspended on signal '${name}' with no way to deliver it`);
    // In YIELD mode (the workflow journaled an awaiting-approval marker and
    // suspended on its timer before this await) the await is only ever
    // reached by replay, so the poll is immediate and an unanswered item is
    // delivered as `pending`: the workflow then journals the next marker and
    // yields again, and the slot is freed rather than slept on.
    // A FINAL read (`final`: "stopped" | "timeout") is the round that would
    // otherwise end the wait on an older read: it reads at once and always
    // delivers — the answer if there is one, else the outcome it names.
    const yielding = !!want.yielding;
    const final = want.final === "stopped" || want.final === "timeout" ? want.final : null;
    const immediate = yielding || !!final || (!approvalPolled.has(name) && e.executedEffects === 0);
    approvalPolled.add(name);
    const deadlineAt = Number(want.deadlineAt);
    if (!immediate) {
      const left = Number.isFinite(deadlineAt) ? deadlineAt - clock.now() : Infinity;
      await sleep(Math.min(Number(want.pollMs) || 1000, Math.max(1, left)));
    }
    let state = null;
    try {
      state = await deps.checkApproval({ id: want.id, gate: want.gate, item, head: want.head });
    } catch (err) {
      state = { state: "pending", reason: `${(err && err.message) || err}` };
    }
    const answer = state && ["approved", "rejected", "mismatch", "changes_requested"].includes(state.state) ? state.state : null;
    // A poisoned delivery is re-opened by the drive loop (bounded).
    if (answer) {
      e.signal(name, plain({
        state: answer, by: state.by || null, head: state.head || null,
        ...(answer === "changes_requested" ? { decision: state.decision || null, note: String(state.note || "") } : {}),
      }));
    }
    else if (final) e.signal(name, { state: final });
    else if (typeof deps.stopping === "function" && deps.stopping()) e.signal(name, { state: "stopped" });
    else if (Number.isFinite(deadlineAt) && clock.now() >= deadlineAt) e.signal(name, { state: "timeout" });
    else if (yielding) e.signal(name, { state: "pending" });
    return undefined;
  };
  return stageWorkflow.driveStage({
    label: "gate",
    nodeId: item.node_id,
    log,
    open: () => exec(openHandle ? openHandle() : null),
    reopenable: !!openHandle,
    onFailed: async (error, e) => {
      const refused = await stageWorkflow.settleOrRefuse(error, e, { item, build: (err) => build(err, e), settle });
      if (refused) return refused;
      if (replayFault(error)) {
        // A key sequence that diverged DURING replay under a binding that has
        // moved is the definition changing, not a determinism bug: the `open`
        // entry carries every bound input and the pass reads them from it, so
        // this is only reachable from a journal that predates one of them —
        // read against the journaled digest and refused through the same
        // door, never thrown as a fault.
        const opened = journaledOpen((e && e.journal) || [], item);
        const live = definitionBindingDigest(factory, pinHead);
        if (opened && opened.digest && opened.digest !== live) {
          const mismatch = definitionMismatchError({ nodeId: item.node_id, runId: item.run_id, journaled: opened.digest, live, provenance: { journaled: opened.definition == null ? null : opened.definition, live: factory.definition == null ? null : factory.definition } });
          const settled = await stageWorkflow.settleOrRefuse(mismatch, e, { item, build: (err) => build(err, e), settle });
          if (settled) return settled;
        }
        throw replayFaultError(error, item);
      }
      return undefined;
    },
    onSuspended: async (r, e) => {
      runs += 1;
      if (r.kind === "timer") {
        // A yield's parked result (the timer's `meta`) is handed up; a wait
        // slice is slept and the Execution run again.
        const parked = r.detail.meta && r.detail.meta.parked;
        if (parked) return { result: parked };
        await sleep(Math.max(1, r.detail.fireAt - clock.now()));
        return undefined;
      }
      if (/^approval:/.test(String(r.detail && r.detail.name))) return pollApproval(r, e);
      const m = /^(run|rescue-run):(.+)$/.exec(String(r.detail && r.detail.name));
      if (!m || typeof deps.awaitRun !== "function") throw new Error(`the gate workflow suspended on signal '${r.detail && r.detail.name}' with no way to deliver it`);
      // An orphan adopted MID-AWAIT (the loop marks it `resumed`, and this
      // drive's pure replay ended on a run it never dispatched — nothing
      // executed live before the suspension) is CONTINUED: the dispatch door
      // adopts the same run by name, the run's terminal state is delivered
      // here tagged `adopted`, and the workflow runs the supersession check a
      // resumed drive owes (a person may have hand-landed the item while no
      // worker watched, WORKERS.md §10.8) before it judges on. `runs` counts
      // suspensions, so a poisoned first run that was re-opened does not
      // consume one.
      if (runs === 1 && !!item.resumed && e.executedEffects === 0) adoptedAwaits.add(r.detail.name);
      const adopted = adoptedAwaits.has(r.detail.name);
      let done = null;
      try {
        done = await deps.awaitRun({ runId: m[2], lane: m[1] === "rescue-run" ? "rescue" : "fix" });
      } catch (err) {
        done = { ok: false, reason: `${(err && err.message) || err}` };
      }
      const { record, ...payload } = done || {};
      // A poisoned delivery is re-opened by the drive loop (bounded).
      e.signal(r.detail.name, plain({ ...payload, ok: !!(done && done.ok), reason: (done && done.reason) || null, ...(adopted ? { adopted: true } : {}) }));
      return undefined;
    },
  });
}

module.exports = {
  WORKFLOW_NAME,
  WORKFLOW_VERSION,
  YIELD_MS,
  GATE_ACTIVITIES,
  depsShape,
  definitionBindingDigest,
  gateWorkflow,
  bindGateActivities,
  driveGatePipeline,
  replayFault,
  replayFaultError,
  refusalRecord,
  recordlessRefusal,
  settleRefusal,
  BINDING_WHAT,
  UNFOLLOWABLE_FIX_NO_RESCUE_WHY,
};
