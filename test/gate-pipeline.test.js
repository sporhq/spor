// The GATE PIPELINE (task-spor-work-gate-pipeline) — the enforcement layer
// `spor work` runs between a claim and the item counting as done. Four layers,
// each with its own oracle:
//
//   1. the PIPELINE (lib/shell/gate-runner.js) driven with fakes: all three gate
//      kinds, inline and referenced, the fix-cycle loop, the cycle-cap
//      escalation, the graph fact every outcome leaves behind, and the
//      ESCALATION and DEMOTION a refusal writes (§10.7 — a refused claim must
//      stop reading done everywhere, not just in this box's cooldown map);
//      both have one test apiece that swaps the mock for the real production
//      door against a real local nodes dir, re-reading the file afterward;
//   2. the COMMAND GATE's git plumbing against a REAL throwaway repo — the one
//      test that has to be real, because the claim being made is "the suite that
//      runs is the trusted ref's copy, never the implementer branch's";
//   3. the LOOP's slot accounting around a gate pipeline — including that a
//      gating item is out of candidate selection, and that a pipeline a dead
//      worker abandoned is RESUMED rather than lost (§10.8) — plus the standing
//      guarantee that a worker with no factory behaves exactly as it did before;
//   4. the CLI end to end in a scratch graph home — a declared factory refuses
//      to start a worker if it does not validate, and a real dispatch's gate
//      outcome lands in the graph as a node.
require("./helpers/tmp-cleanup"); // scratch-home leak guard
const test = require("node:test");
const { gitEnv } = require("./helpers/git.js");
const assert = require("node:assert");
const fs = require("node:fs");
const { hermeticEnv } = require("./helpers/env.js");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync, execFileSync } = require("node:child_process");
const http = require("node:http");

const CLI = path.join(__dirname, "..", "bin", "spor.js");
const gates = require("../lib/kernel/gates.js");
const gateRunner = require("../lib/shell/gate-runner.js");
const workLoop = require("../lib/shell/work-loop.js");
const { writeSpawnableNodeStub, pathWithOnlyGitAndNode } = require("./helpers/portable");

// ------------------------------------------------------------ the pipeline --

function factoryOf(payload, gateNodes = new Map()) {
  const body = ["```json", JSON.stringify(payload), "```"].join("\n");
  const { factory, errors } = gates.parseFactory(body, { id: "factory-test", gateNodes });
  assert.deepStrictEqual(errors, [], errors.join("; "));
  return factory;
}

const BASE = {
  factory: "test",
  trusted_ref: "main",
  protected_paths: ["test/**"],
  test_lane_profile: "profile-test-writer",
  risk_classes: { "touches:auth": ["lib/auth.js"] },
};

// A fake world: what the diff says, what the suite does, what a review answers,
// what the graph accepts. Every write is captured so the tests can assert on
// the FACTS, which is the deliverable, not just on the verdict.
function fakes({ changed = ["lib/x.js"], changedSeq = null, suite = () => ({ ok: true }), review = () => ({ ok: true, text: '```json\n{"verdict":"pass"}\n```' }), fix = () => ({ ok: true }), approval = () => ({ state: "approved", by: "person-a" }), demote = () => ({ ok: true, demoted: true, note: "task-demo rolled back done -> open" }), writes = null, pools = null, savePools = null, poolsUnreadable = false, lastRetry = null } = {}) {
  const seen = { facts: [], lane: [], human: [], escalations: [], demotions: [], suites: [], reviews: [], fixes: [], approvals: 0, slept: 0, reads: 0, pools: pools ? { ...pools } : null, flakes: [], poolSaves: 0, reviewRetries: [] };
  let clock = 1_700_000_000_000;
  const deps = {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      seen.slept += 1;
    },
    // `changedSeq`: what each successive read of the tree answers (the last
    // entry repeats), for the tests where the tree MOVES between reads.
    changedPaths: async () => {
      seen.reads += 1;
      if (changedSeq) return changedSeq[Math.min(seen.reads - 1, changedSeq.length - 1)];
      return changed === null ? { ok: false, reason: "unreadable tree" } : { ok: true, paths: changed, head: "headsha0000000000000000000000000000000001", base: "basesha0000000000000000000000000000000002", trustedRef: "main", trustedSha: "trustsha000000000000000000000000000000003", branch: "task-demo" };
    },
    runSuite: async (args) => {
      // `args.command` is the isolation pass's override — absent for the
      // declared suite and its reruns (see the off-diff flake tests).
      seen.suites.push(args.command || args.gate.id);
      return suite(args, seen);
    },
    review: async (args) => {
      seen.reviews.push({ gate: args.gate.id, cycle: args.cycle });
      seen.reviewRetries.push(args.retry); // the launch-identity count the door folds into the run name
      return review(args, seen);
    },
    fix: async (args) => {
      seen.fixes.push({ gate: args.gate.id, cycle: args.cycle, findings: args.findings, retry: args.retry || 0 });
      return fix(args, seen);
    },
    recordFact: async ({ id, markdown }) => {
      seen.facts.push({ id, markdown });
      return writes === "refuse" ? { ok: false, reason: "the graph refused the write" } : { ok: true, id };
    },
    fileTestLaneItem: async (args) => {
      seen.lane.push(args);
      return { ok: true, id: "task-test-lane-x" };
    },
    fileFlakeItem: async (args) => {
      seen.flakes.push(args);
      return { ok: true, id: "issue-flake-x" };
    },
    fileHumanItem: async (args) => {
      seen.human.push(args);
      return { ok: true, id: "task-approve-x" };
    },
    checkApproval: async () => {
      seen.approvals += 1;
      return approval(seen);
    },
    escalate: async (args) => {
      seen.escalations.push(args);
      return { ok: true, id: `task-gate-${args.gate.id}` };
    },
    demote: async (args) => {
      seen.demotions.push(args);
      return demote(args, seen);
    },
    // The shared infrastructure pool (§5.3). Present ONLY when a test asks
    // for it: the runner's fail-closed rule is that a caller with no pool
    // deps gets no infrastructure retries at all, which is what keeps every
    // other test in this file byte-identical.
    ...(pools || poolsUnreadable
      ? {
          loadGatePools: async () => {
            if (poolsUnreadable) throw new Error("EIO reading the record");
            return seen.pools;
          },
          saveGatePools: async ({ pools: next }) => {
            seen.poolSaves += 1;
            if (savePools) savePools(seen);
            seen.pools = next;
          },
          ...(lastRetry != null ? { lastKnownRetry: async () => lastRetry } : {}),
        }
      : {}),
  };
  return { deps, seen };
}

// A review dispatch that never answered, in the shape the shell hands back:
// `classification` is `gates.classifyExecutionOutcome`'s reading of the run
// record (or of the refusal, when no record was ever created).
function outageReview(reason = "the harness ended on an environment failure (credit-exhausted)", outcome = "infrastructure") {
  return { ok: false, reason, classification: { outcome, pool: outcome === "infrastructure" ? "retry" : null, reason } };
}

const ITEM = { node_id: "task-demo", run_id: "run-abcdef12", project: "demo" };

test("a passing pipeline runs its gates IN ORDER and records a graph fact for each", async () => {
  const factory = factoryOf({
    ...BASE,
    gates: [
      { id: "acceptance", kind: "command", command: "npm test" },
      { id: "review", kind: "agent-review", profile: "profile-review" },
      { id: "security", kind: "human", risk: ["touches:auth"] },
    ],
  });
  const { deps, seen } = fakes({ changed: ["lib/x.js"] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict]), [
    ["acceptance", "passed"],
    ["review", "passed"],
    // Not armed: the change touched no declared risk class.
    ["security", "skipped"],
  ]);
  assert.strictEqual(seen.facts.length, 3, "every gate outcome is a graph fact");
  for (const f of seen.facts) {
    assert.match(f.markdown, /type: artifact/);
    assert.match(f.markdown, /- \{type: relates-to, to: task-demo\}/, "the fact is linked to the work item");
    assert.doesNotMatch(f.markdown, /type: resolves/, "a gate outcome never resolves anything");
  }
  // Readable prefix, whole-tuple identity: the gate id is truncated at 24 chars
  // in the prefix, so the hash is what actually keeps two gates' facts apart.
  for (const [i, gate] of ["acceptance", "review", "security"].entries()) {
    assert.match(seen.facts[i].id, new RegExp(`^art-gate-${gate}-demo-runabcde-[0-9a-f]{8}$`));
  }
  assert.strictEqual(new Set(seen.facts.map((f) => f.id)).size, 3, "one distinct fact per gate");
  assert.strictEqual(seen.human.length, 0, "an unarmed human gate files nothing");

  // task-spor-factory-gate-attestation: every fact is commit-bound and
  // definition-bound, and the pipeline hands the chain back for the run record.
  for (const f of seen.facts) {
    assert.match(f.markdown, /^gate_head: headsha0000000000000000000000000000000001$/m, "the fact names the head it judged");
    assert.match(f.markdown, /^gate_base: basesha0000000000000000000000000000000002$/m);
    assert.match(f.markdown, /trusted ref `main` at `trustsha000000000000000000000000000000003`/);
    assert.match(f.markdown, /on branch `task-demo`/);
    assert.match(f.markdown, new RegExp(`Definition: factory \\\`factory-test\\\` digest \\\`${factory.definition.factory.digest}\\\``), "the fact names the definition that judged it");
  }
  assert.match(seen.facts[0].markdown, new RegExp(`gate \\\`acceptance\\\` digest \\\`${factory.definition.gates[0].digest}\\\``));
  assert.strictEqual(res.head, "headsha0000000000000000000000000000000001");
  assert.strictEqual(res.base, "basesha0000000000000000000000000000000002");
  assert.strictEqual(res.trusted_ref, "main");
  assert.strictEqual(res.trusted_sha, "trustsha000000000000000000000000000000003");
  assert.strictEqual(res.branch, "task-demo");
  assert.strictEqual(res.definition.factory.digest, factory.definition.factory.digest);
  for (const g of res.gates) {
    assert.strictEqual(g.head, "headsha0000000000000000000000000000000001", "each step records the head it judged");
    assert.match(g.digest, /^sha256:/);
    assert.match(g.started_at, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(g.duration_ms >= 0);
  }
});

test("a fact for an UNREADABLE change says so rather than inventing a head, and the chain reads null", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps, seen } = fakes({ changed: null });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(res.head, null);
  assert.doesNotMatch(seen.facts[0].markdown, /^gate_head:/m);
  assert.match(seen.facts[0].markdown, /Judged commit: unknown/);
});

test("a REFERENCED shareable gate node runs exactly like the same gate written inline", async () => {
  const shared = { id: "review", kind: "agent-review", profile: "profile-review" };
  const run = async (gatesList, gateNodes) => {
    const factory = factoryOf({ ...BASE, gates: gatesList }, gateNodes);
    const { deps, seen } = fakes();
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
    return { res, seen };
  };
  const inline = await run([{ ...shared }]);
  const referenced = await run([{ ref: "gate-review" }], new Map([["gate-review", shared]]));
  assert.strictEqual(inline.res.state, referenced.res.state);
  assert.deepStrictEqual(inline.seen.reviews, referenced.seen.reviews);
  assert.deepStrictEqual(
    inline.res.gates.map((g) => [g.gate, g.verdict]),
    referenced.res.gates.map((g) => [g.gate, g.verdict])
  );
  // The one visible difference is provenance, recorded on the fact.
  assert.match(referenced.seen.facts[0].markdown, /shared gate node/);
  assert.doesNotMatch(inline.seen.facts[0].markdown, /shared gate node/);
});

test("a command gate whose suite fails escalates to a human item, and the fact carries the evidence", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps, seen } = fakes({ suite: () => ({ ok: false, code: 1, output: "1 failing\n  the sync worker drops records\n" }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(res.escalated_to, "task-gate-acceptance");
  assert.strictEqual(seen.escalations.length, 1);
  assert.strictEqual(seen.fixes.length, 0, "cycles default to 0 — one failure escalates");
  assert.strictEqual(seen.suites.length, 1, "reruns default to 0 — the suite runs exactly once");
  assert.match(seen.facts[0].markdown, /the sync worker drops records/);
  assert.match(seen.facts[0].markdown, /Escalated to task-gate-acceptance/);
});

// task-spor-gate-runner-record-takes-outcome-not-picked-fields: `record` takes
// the gate's OUTCOME object WHOLE. Its three call sites (the pass path, the
// rescue-first write, the escalation write) each used to spell out the fields
// it forwarded by hand, so a field added to the outcome reached one fact and
// was silently dropped by the others — F7 on task-spor-factory-flake-rescue-
// should-not-burn-when-failure-is-off-diff, where a charged off-diff pass
// wrote a fact linking none of the flake issues that same run had just filed.
test("gateFactFields carries EVERY outcome field into the fact, and only the call site's own additions override it", () => {
  const outcome = { passed: false, verdict: "failed", detail: "the suite failed", evidence: "1 failing", ledger: [{ id: "F1" }], flake: ["issue-flake-lib-x"] };
  const fields = gateRunner.gateFactFields(outcome, { attempts: [{ verdict: "failed" }], ledger: [{ id: "F2" }], rescue: 2 });
  assert.deepStrictEqual(fields.flake, ["issue-flake-lib-x"], "a field no call site names by hand still reaches the fact");
  assert.strictEqual(fields.evidence, "1 failing");
  assert.strictEqual(fields.detail, "the suite failed");
  assert.deepStrictEqual(fields.ledger, [{ id: "F2" }], "where they collide the call site's own addition wins — that is what an extra IS");
  assert.strictEqual(fields.rescue, 2);
  // The two defaults `record` used to apply while destructuring, including for
  // a key a site passes as an explicit undefined.
  assert.strictEqual(gateRunner.gateFactFields(outcome, {}).rescue, 0);
  assert.strictEqual(gateRunner.gateFactFields(outcome, {}).rescueNext, null);
  assert.strictEqual(gateRunner.gateFactFields(outcome, { rescue: undefined }).rescue, 0);
  assert.strictEqual(gateRunner.gateFactFields(outcome, { rescueNext: undefined }).rescueNext, null);
});

test("both FAILURE paths record what the outcome carried — the fact handed to the rescue and the escalation's fact say what a passing one would have", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }], rescue: { profile: "profile-claude-fable" } });
  const { deps, seen } = fakes({ suite: () => ({ ok: false, code: 1, output: "1 failing\n  the sync worker drops records\n" }) });
  deps.rescue = async () => ({ ok: true, runId: "run-rescue-1", diagnosis: "the suite is genuinely red", category: "real-defect", fixed: true, filed: [] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  const gateFacts = seen.facts.filter((f) => f.id.startsWith("art-gate-"));
  assert.strictEqual(gateFacts.length, 2, "the refusal handed to the rescue, and the rescue pass's own refusal");
  for (const f of gateFacts) {
    assert.match(f.markdown, /the sync worker drops records/, "the outcome's evidence rides EVERY fact, not just the pass path's");
    assert.match(f.markdown, /Outcome: `npm test` exited 1/, "so does the outcome's detail");
  }
  // The only thing that differs between the two is what each SITE adds.
  assert.match(gateFacts[0].markdown, /Rescue: attempt 1 of 1 under `profile-claude-fable`/);
  assert.doesNotMatch(gateFacts[0].markdown, /Escalated to/, "the refusal the rescue takes next is not yet an escalation");
  assert.match(gateFacts[1].markdown, /Escalated to task-gate-acceptance/);
});

// task-spor-factory-spor-flaky-command-gate-needs-fix-cycle-or-rerun: a
// declared rerun budget re-runs the SAME suite on the SAME tree before a
// failure is charged, so a flake costs a suite run, never a fix cycle, a
// rescue or a person — and never disappears from the record.
test("a command gate with `reruns: 1` re-runs a failed suite once on the same tree, and a pass on the rerun PASSES with the flake recorded", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 1 }] });
  const outcomes = [{ ok: false, code: 1, output: "1 failing\n  waitForFile read '' under load\n" }, { ok: true }];
  const attempts = [];
  const { deps, seen } = fakes({
    suite: (args) => {
      attempts.push(args.attempt);
      return outcomes.shift();
    },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(attempts, [1, 2], "the suite ran twice, and each run was told which attempt it was");
  assert.strictEqual(seen.fixes.length, 0, "a rerun is not a fix cycle");
  assert.strictEqual(seen.escalations.length, 0);
  assert.strictEqual(seen.demotions.length, 0);
  const fact = seen.facts[0].markdown;
  assert.match(fact, /Gate acceptance — passed/);
  assert.match(fact, /passed on rerun 1 of the same tree after failing/);
  assert.match(fact, /waitForFile read '' under load/, "the first attempt's failure rides the passing fact as evidence — the flake stays countable");
});

test("a command gate whose suite fails on the declared run AND every rerun is charged ONE failure that says how many runs it failed", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 2 }] });
  const { deps, seen } = fakes({ suite: () => ({ ok: false, code: 1, output: "1 failing\n  the sync worker drops records\n" }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.suites.length, 3, "the declared run plus two reruns");
  assert.strictEqual(seen.fixes.length, 0);
  assert.strictEqual(seen.escalations.length, 1, "exhausted reruns escalate exactly once, like any other failure");
  assert.match(seen.facts[0].markdown, /on every one of 3 runs of the same tree \(2 reruns declared\)/);
  assert.match(seen.facts[0].markdown, /the sync worker drops records/);
});

// The tree is prepared ONCE for the whole rerun loop: a dep exposing
// `openSuite` (bin/spor.js's door) is opened once, run per attempt on that one
// handle, and closed once after the last run — a rerun executes in the very
// checkout the declared run failed in, never a fresh worktree at the same sha.
test("a command gate with `reruns` opens the judged tree ONCE, runs every attempt on it, and closes it once after the last run", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 2, serialize: "repo" }] });
  const { deps, seen } = fakes({ suite: () => ({ ok: true }) });
  const events = [];
  const outcomes = [{ ok: false, code: 1, output: "1 failing\n" }, { ok: false, code: 1, output: "1 failing\n" }, { ok: true }];
  deps.acquireGateLease = async () => {
    events.push("lease");
    return { token: 1 };
  };
  deps.releaseGateLease = async () => events.push("release");
  deps.openSuite = async (args) => {
    events.push(`open:${args.gate.id}`);
    return {
      ok: true,
      run: async (attempt) => {
        events.push(`run:${attempt}`);
        return outcomes.shift();
      },
      close: () => events.push("close"),
    };
  };
  deps.runSuite = async () => {
    events.push("runSuite");
    return { ok: true };
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(events, ["lease", "open:acceptance", "run:1", "run:2", "run:3", "close", "release"], "one tree for all three runs, torn down before the lease is released; the one-shot runSuite is never consulted when openSuite is present");
  assert.strictEqual(seen.suites.length, 0);
  assert.match(seen.facts[0].markdown, /passed on rerun 2 of the same tree after failing/);
});

test("a judged tree that cannot be prepared fails the command gate once, with the preparation failure as the reason — nothing to rerun on", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 2 }] });
  const { deps, seen } = fakes({ suite: () => ({ ok: true }) });
  let opens = 0;
  deps.openSuite = async () => {
    opens += 1;
    return { ok: false, reason: "the trusted ref could not be checked out" };
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(opens, 1);
  assert.strictEqual(seen.suites.length, 0);
  assert.match(seen.facts[0].markdown, /the trusted ref could not be checked out/);
  assert.doesNotMatch(seen.facts[0].markdown, /on every one of/, "an unprepared tree is not a suite that failed three times");
});

test("reruns come BEFORE fix cycles: a flake never spends a fix cycle, and a real failure spends its reruns before the first fix is dispatched", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 1, cycles: 1 }] });
  // declared run fails, rerun fails -> fix cycle 1 -> declared run fails, rerun passes
  const outcomes = [{ ok: false, code: 1, output: "fail A" }, { ok: false, code: 1, output: "fail A" }, { ok: false, code: 1, output: "fail B" }, { ok: true }];
  const { deps, seen } = fakes({ suite: () => outcomes.shift() });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.strictEqual(seen.suites.length, 4);
  assert.strictEqual(seen.fixes.length, 1, "one fix cycle, dispatched only after the rerun budget was spent");
  assert.strictEqual(seen.escalations.length, 0);
});

test("a serialize lease is held across the reruns — one acquire, one release, however many runs", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 2, serialize: "repo" }] });
  const outcomes = [{ ok: false, code: 1, output: "x" }, { ok: false, code: 1, output: "x" }, { ok: true }];
  const { deps, seen } = fakes({ suite: () => outcomes.shift() });
  let acquired = 0;
  let released = 0;
  deps.acquireGateLease = async () => {
    acquired += 1;
    return { token: "t" };
  };
  deps.releaseGateLease = async () => {
    released += 1;
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.strictEqual(seen.suites.length, 3);
  assert.strictEqual(acquired, 1);
  assert.strictEqual(released, 1);
});

test("an implementer branch that edits a protected test path fails the gate CLOSED — unrun, unretried, routed to the test lane", async () => {
  const factory = factoryOf({
    ...BASE,
    gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 3 }],
  });
  const { deps, seen } = fakes({ changed: ["lib/x.js", "test/x.test.js"] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.suites.length, 0, "the suite is never run from a branch that edits it");
  assert.strictEqual(seen.fixes.length, 0, "a protected-path violation is not something a fix cycle may retry");
  assert.strictEqual(seen.lane.length, 1);
  assert.deepStrictEqual(seen.lane[0].paths, ["test/x.test.js"]);
  assert.strictEqual(seen.lane[0].profile, "profile-test-writer", "the test change routes to a DIFFERENT profile");
  assert.strictEqual(res.gates[0].verdict, "fail-closed");
  assert.strictEqual(res.gates[0].escalated_to, "task-test-lane-x");
});

// A demonstrated blocking finding — the only kind that fails the gate under
// task-spor-review-gate-stateful-bounded's severity floor.
const BLOCKING = (summary, extra = "") => `{"severity":"blocking","file":"lib/x.js","summary":"${summary}","evidence":"node -e 'require(\\"./lib/x.js\\")' throws"${extra}}`;
const changesRequested = `\`\`\`json\n{"verdict":"changes_requested","findings":[${BLOCKING("off by one")}]}\n\`\`\``;

test("an agent-review gate loops fix cycles up to its cap, then escalates by filing a human queue item", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 2 }] });
  // A reviewer that CONFIRMS the prior finding still open every cycle.
  const { deps, seen } = fakes({
    review: ({ prior }) => ({
      ok: true,
      text: prior.length
        ? `\`\`\`json\n{"verdict":"changes_requested","prior":[${prior.map((p) => `{"id":"${p.id}","status":"open"}`).join(",")}],"findings":[]}\n\`\`\``
        : changesRequested,
    }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 3, "the first attempt plus two fix cycles");
  assert.deepStrictEqual(seen.reviews.map((r) => r.cycle), [0, 1, 2]);
  assert.strictEqual(seen.fixes.length, 2, "exactly the declared cap");
  assert.deepStrictEqual(seen.fixes[0].findings.map((f) => f.summary), ["off by one"], "the fix cycle is handed the findings");
  assert.deepStrictEqual(seen.fixes[1].findings.map((f) => f.id), ["F1"], "the second fix cycle is handed the SAME finding by its ledger id");
  assert.strictEqual(seen.escalations.length, 1);
  assert.strictEqual(seen.escalations[0].attempts.length, 3);
  assert.deepStrictEqual(seen.escalations[0].ledger.map((e) => [e.id, e.status]), [["F1", "open"]], "the escalation carries the ledger");
  assert.strictEqual(seen.facts.length, 1, "one fact per gate, carrying the cycle history");
  assert.match(seen.facts[0].markdown, /Cycles \(3 attempts: the initial one plus 2 fix cycles, cap 2\):/);
  assert.match(seen.facts[0].markdown, /2\. after fix cycle 1: failed/);
  assert.match(seen.facts[0].markdown, /Finding ledger:\n\nF1 \[blocking\] OPEN since cycle 0 — lib\/x\.js — off by one/);
});

// The acceptance line of task-spor-review-gate-stateful-bounded: `cycles: 3`
// is exactly three fix dispatches. The reviews number four (the initial one
// plus one after each fix), and the record says so in fix cycles rather than
// reading as "4 attempts, cap 3".
test("`cycles: 3` produces exactly three fix dispatches — four reviews, counted as fix cycles on the record", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 3 }] });
  const { deps, seen } = fakes({
    review: ({ prior }) => ({
      ok: true,
      text: prior.length
        ? `\`\`\`json\n{"verdict":"changes_requested","prior":[${prior.map((p) => `{"id":"${p.id}","status":"open"}`).join(",")}],"findings":[]}\n\`\`\``
        : changesRequested,
    }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.fixes.length, 3, "exactly three fix dispatches");
  assert.strictEqual(seen.reviews.length, 4);
  assert.match(seen.facts[0].markdown, /4 attempts: the initial one plus 3 fix cycles, cap 3/);
});

// task-spor-factory-review-gate-fix-cycles-grow-unrequested-mechanism: a
// review whose only demonstrated blocking findings target mechanism the item
// never asked for PASSES — the item's acceptance is met and the fix cycles
// stop growing the surface the next review would attack. The findings are
// still recorded: the fact carries them advisory.
test("a review that only finds UNREQUESTED MECHANISM passes the gate, records the findings advisory, and dispatches no fix cycle", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 3 }] });
  const { deps, seen } = fakes({
    review: () => ({
      ok: true,
      text:
        '```json\n{"verdict":"changes_requested","findings":[' +
        BLOCKING("the derived sibling id is not injective", ',"category":"unrequested-mechanism"') +
        "]}\n```",
    }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.strictEqual(seen.fixes.length, 0, "no fix cycle is spent on surface the item never asked for");
  assert.strictEqual(seen.reviews.length, 1);
  assert.deepStrictEqual(seen.escalations, []);
  assert.match(seen.facts[0].markdown, /1 advisory note recorded/);
  // …and the durable record says WHY it passed — not that the reviewer
  // demonstrated nothing (it demonstrated this).
  assert.match(seen.facts[0].markdown, /targets mechanism the item's acceptance does not require \(unrequested-mechanism — deleting it closes it\)/);
  assert.doesNotMatch(seen.facts[0].markdown, /demonstrated nothing/);
  assert.match(seen.facts[0].markdown, /Finding ledger:\n\nF1 \[blocking, unrequested-mechanism\] advisory \(cycle 0\)/);
});

// task-spor-review-gate-item-done-condition-vs-implementer-conclusion: the run
// that named this spent all three fix cycles and a rescue on ONE carried
// finding — the reviewer correctly holding the item's literal done condition
// while each fix asserted the failure more firmly. A condition held open for
// the second fix cycle is a scope dispute, and the third fix cycle at it buys
// nothing, so the runner stops dispatching implementers and hands the refusal
// where a re-scope can actually be decided.
test("an UNMET DONE CONDITION carried two fix cycles short-circuits the rest of the budget — the refusal goes to the escalation, or to the rescue lane when one is declared", async () => {
  const unmet = ({ prior }) => ({
    ok: true,
    text: prior.length
      ? `\`\`\`json\n{"verdict":"changes_requested","prior":[${prior.map((p) => `{"id":"${p.id}","status":"open","note":"still 6.78% against a 6% budget"}`).join(",")}],"findings":[]}\n\`\`\``
      : `\`\`\`json\n{"verdict":"changes_requested","findings":[${BLOCKING("the calibration gate the item asks for is not met", ',"category":"unmet-condition"')}]}\n\`\`\``,
  });
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 3 }] });
  const { deps, seen } = fakes({ review: unmet });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.reviews.map((r) => r.cycle), [0, 1, 2]);
  assert.strictEqual(seen.fixes.length, 2, "the third fix cycle the cap allows is never dispatched");
  assert.strictEqual(seen.escalations.length, 1, "the refusal goes to a person, who can re-scope");
  assert.match(
    seen.facts[0].markdown,
    /F1 held open as an unmet done condition through 2\+ fix cycles — a scope dispute, not a defect: no further fix cycle is dispatched at it/
  );
  assert.match(seen.facts[0].markdown, /Finding ledger:\n\nF1 \[blocking, unmet-condition\] OPEN since cycle 0/);
  assert.match(seen.facts[0].markdown, /Cycles \(3 attempts: the initial one plus 2 fix cycles, cap 3\):/, "the record says how much of the budget was actually spent");

  // A CORRECTNESS finding confirmed the same way spends the whole budget —
  // the short-circuit is about the kind of finding, not about carrying one.
  const defect = fakes({
    review: ({ prior }) => ({
      ok: true,
      text: prior.length
        ? `\`\`\`json\n{"verdict":"changes_requested","prior":[${prior.map((p) => `{"id":"${p.id}","status":"open"}`).join(",")}],"findings":[]}\n\`\`\``
        : changesRequested,
    }),
  });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: defect.deps });
  assert.strictEqual(defect.seen.fixes.length, 3, "a defect is fixed, so every declared cycle is spent on it");

  // With a rescue lane declared the short-circuited refusal is rescuable like
  // any other — a fresh attempt at the condition is exactly what it is for.
  const rescueFactory = factoryOf({
    ...BASE,
    gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 3 }],
    rescue: { profile: "profile-claude-fable" },
  });
  const world = fakes({ review: unmet });
  world.seen.rescues = [];
  world.deps.rescue = async (args) => {
    world.seen.rescues.push(args);
    return { ok: true, runId: "run-rescue-1", diagnosis: "two complementary prompts; the conjunction meets the budget", category: "real-defect", fixed: true };
  };
  await gateRunner.runGatePipeline({ item: ITEM, factory: rescueFactory, deps: world.deps });
  assert.strictEqual(world.seen.rescues.length, 1, "the refusal reached the rescue lane");
  assert.strictEqual(world.seen.fixes.length, 2, "…without spending the last fix cycle first");
});

test("a fix cycle that lands makes the gate pass, and nothing is escalated — the reviewer is handed the prior set and the fix", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 2 }] });
  let call = 0;
  const handed = [];
  const { deps, seen } = fakes({
    review: ({ prior, fix, ledger }) => {
      call += 1;
      handed.push({ prior, fix, ledger });
      return { ok: true, text: call === 1 ? changesRequested : '```json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved","note":"the bound is now exclusive"}]}\n```' };
    },
    fix: () => ({ ok: true, runId: "run-fix-1" }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.strictEqual(seen.fixes.length, 1);
  assert.strictEqual(seen.escalations.length, 0);
  assert.deepStrictEqual(handed[0].prior, [], "the initial review has no prior set");
  assert.strictEqual(handed[0].fix, null);
  assert.deepStrictEqual(handed[1].prior.map((p) => [p.id, p.summary]), [["F1", "off by one"]], "review 2 is handed review 1's open finding by id");
  assert.strictEqual(handed[1].fix.runId, "run-fix-1", "…and the fix cycle that was dispatched at it");
  assert.strictEqual(handed[1].fix.cycle, 0);
  assert.match(seen.facts[0].markdown, /F1 \[blocking\] resolved at cycle 1 — lib\/x\.js — off by one \(the bound is now exclusive\)/, "the passing fact records what cleared it");
});

// The bounded half: a memoryless reviewer that ignores the prior set does not
// get to move the goalposts. Its verdict is unreadable and counts as
// changes_requested for the PRIOR set only — the fixer is sent back at F1,
// never at the fresh finding, and the fresh finding never reaches the ledger.
test("a review that ignores a prior finding is unreadable and re-dispatches the fix at the PRIOR set only — a new finding it raised is never admitted", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }] });
  let call = 0;
  const { deps, seen } = fakes({
    review: () => {
      call += 1;
      return {
        ok: true,
        text: call === 1 ? changesRequested : `\`\`\`json\n{"verdict":"changes_requested","findings":[${BLOCKING("a brand new goalpost", ',"introduced_by_fix":true')}]}\n\`\`\``,
      };
    },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /ignored prior finding F1/);
  assert.deepStrictEqual(seen.escalations[0].findings.map((f) => f.id), ["F1"], "the escalation carries the prior set, not the goalpost");
  assert.deepStrictEqual(seen.escalations[0].ledger.map((e) => e.summary), ["off by one"], "the goalpost never reached the ledger");
  assert.match(seen.facts[0].markdown, /ignored prior finding F1 \(neither cleared nor confirmed\)/);
});

// Replay of the four real codex reports from dispatched run a4f90513 (gate
// adversarial-review on issue-spor-connection-deletion-update-toctou): under the
// memoryless prompt each cycle raised NEW blocking findings and the escalation
// carried four, none of them the two the fixer had been sent to fix.
//
// The reports predate the protocol, so they carry no structured `evidence`
// field: the reviewer's demonstration, where it made one, is in its PROSE
// ("I reproduced this: …", "a concurrency probe reproduced …"). The replay
// lifts exactly that — the reviewer's own reproduction sentence, for exactly
// the findings whose prose claims one — into `evidence`, by position, and
// stamps NOTHING on a finding the reviewer only argued from the code. Nothing
// else about any report is touched. So what the protocol sees is what the
// reviewer actually did, and the acceptance line of
// task-spor-review-gate-stateful-bounded is exercised as stated: at most ONE
// escalation-worthy unresolved blocking finding, and exactly three fix
// dispatches for `cycles: 3`.
function liftProseEvidence(report) {
  // The prose findings, in order: "- **Blocking — …**" / "1. **Blocking — …**"
  // paragraphs. A paragraph demonstrates its finding iff it says so.
  const paragraphs = report.split(/\n\s*\n/).filter((para) => /^\s*(?:-|\d+\.)\s+\*\*Blocking\b/i.test(para));
  const demonstrated = paragraphs.map((para) => {
    const m = para.match(/[^.]*\breproduc(?:ed|tion)\b[^.]*\./i);
    return m ? m[0].replace(/\s+/g, " ").trim() : null;
  });
  const fence = report.match(/```json\n([\s\S]*?)\n```/);
  const obj = JSON.parse(fence[1]);
  let i = 0;
  for (const f of obj.findings) {
    if (f.severity !== "blocking") continue;
    const ev = demonstrated[i++];
    if (ev) f.evidence = ev;
  }
  return report.slice(0, fence.index) + "```json\n" + JSON.stringify(obj) + "\n```" + report.slice(fence.index + fence[0].length);
}

test("replaying run a4f90513's four codex reports through the stateful protocol bounds the escalation to ONE demonstrated finding", async () => {
  const dir = path.join(__dirname, "fixtures", "review-replay");
  const reports = [0, 1, 2, 3].map((i) => fs.readFileSync(path.join(dir, `a4f90513-review-${i}.md`), "utf8"));
  const texts = reports.map(liftProseEvidence);
  // What the lift did, made explicit so the test cannot quietly fabricate: the
  // initial review demonstrated ONE of its two blocking findings (the
  // revocation-before-CAS one; the ABA finding is argued from the code alone).
  const initial = JSON.parse(texts[0].match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.deepStrictEqual(initial.findings.map((f) => !!f.evidence), [true, false]);
  assert.match(initial.findings[0].evidence, /^I reproduced this: the replacement survived/);
  assert.strictEqual(reports[0].includes('"evidence"'), false, "the fixture itself carries no evidence field");

  const factory = factoryOf({ ...BASE, gates: [{ id: "adversarial-review", kind: "agent-review", profile: "profile-codex-sol", cycles: 3 }] });
  let call = 0;
  const { deps, seen } = fakes({ review: () => ({ ok: true, text: texts[call++] }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 4);
  assert.strictEqual(seen.fixes.length, 3, "cycles: 3 — exactly three fix dispatches");
  assert.deepStrictEqual(seen.reviews.map((r) => r.cycle), [0, 1, 2, 3]);

  const escalated = seen.escalations[0];
  const unresolved = escalated.findings.filter((f) => f.blocking);
  assert.strictEqual(unresolved.length, 1, "at most one escalation-worthy unresolved blocking finding");
  assert.strictEqual(unresolved[0].id, "F1");
  assert.match(unresolved[0].summary, /revocation cascade runs before compare-and-delete/);
  assert.deepStrictEqual(
    escalated.ledger.map((e) => [e.id, e.status]),
    [["F1", "open"], ["F2", "advisory"]],
    "cycle 0's undemonstrated finding is on the record as advisory; nothing from cycles 1..3 is admitted (none answered the prior set)"
  );
  for (const fix of seen.fixes) {
    assert.deepStrictEqual(fix.findings.filter((f) => f.blocking !== false).map((f) => f.id), ["F1"], "every fix cycle is sent back at the SAME demonstrated finding");
  }
  assert.match(res.reason, /ignored prior finding F1/, "the later reports never answered F1 — that is why they were unreadable");
  assert.match(seen.facts[0].markdown, /4 attempts: the initial one plus 3 fix cycles, cap 3/);
  assert.match(seen.facts[0].markdown, /F1 \[blocking\] OPEN since cycle 0 — server\/rest-fastify\.ts/);
  assert.match(seen.facts[0].markdown, /F2 \[blocking\] advisory \(cycle 0\) — server\/rest-fastify\.ts/);
  assert.doesNotMatch(seen.facts[0].markdown, /authorization or approved device codes/, "cycle 3's new finding is nowhere on the record");
  assert.doesNotMatch(seen.facts[0].markdown, /non-renewable 30-second-stale file lock/, "nor is cycle 1's");
});

// Review finding 1 on the first cut: the ledger and the cycle count lived only
// in the worker process, so a resumed pipeline (§10.8) restarted every review
// gate from cycle 0 with an empty ledger — prior findings forgotten, and the
// declared `cycles` cap granted afresh per interruption. The runner now saves
// its per-gate progress through `saveGateProgress` after every step that
// changes it and seeds from `loadGateProgress`; the bound holds ACROSS the
// interruption: the fix cycles a killed worker dispatched still count.
test("a resumed pipeline carries the finding ledger and the fix-cycle count, so the cap holds across the interruption", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 3 }] });
  const confirming = ({ prior }) => ({
    ok: true,
    text: prior.length
      ? `\`\`\`json\n{"verdict":"changes_requested","prior":[${prior.map((p) => `{"id":"${p.id}","status":"open"}`).join(",")}],"findings":[]}\n\`\`\``
      : changesRequested,
  });

  // Worker A runs the gate and records what it saves, in order.
  const saves = [];
  const a = fakes({ review: confirming, fix: () => ({ ok: true, runId: "run-fix-a" }) });
  a.deps.saveGateProgress = async ({ gate, progress }) => saves.push({ gate: gate.id, progress: JSON.parse(JSON.stringify(progress)) });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps });
  assert.strictEqual(a.seen.fixes.length, 3);
  // The count is charged the moment the fix's LAUNCH is durably known (the
  // fake fix dep reports none, so at its completion) — a worker killed while
  // it waits on the fix must resume AFTER it, not dispatch it twice. The save
  // that precedes the second fix records it PENDING (`dispatched: false`)
  // under the unchanged count of one, so a crash before the launch resumes
  // INTO that fix rather than past it (review finding 2 on the second cut).
  const beforeSecondFix = saves.find((s) => s.progress.fixes === 1 && s.progress.lastFix && s.progress.lastFix.dispatched === false && s.progress.lastFix.cycle === 1);
  assert.ok(beforeSecondFix, "progress is saved with the fix pending before the fix is dispatched");
  assert.deepStrictEqual(beforeSecondFix.progress.ledger.map((e) => [e.id, e.status]), [["F1", "open"]]);
  assert.strictEqual(beforeSecondFix.progress.attempts.length, 2, "two reviews had run");
  const afterSecondFix = saves.find((s) => s.progress.fixes === 2 && s.progress.lastFix && s.progress.lastFix.dispatched === true);
  assert.ok(afterSecondFix, "…and charged once the fix ran");
  assert.strictEqual(afterSecondFix.progress.lastFix.runId, "run-fix-a");

  // Worker B adopts the orphan as if A died waiting on its second fix cycle
  // (the fix launched: the snapshot after it).
  const handed = [];
  const b = fakes({
    review: (args) => {
      handed.push({ cycle: args.cycle, prior: args.prior, fix: args.fix });
      return confirming(args);
    },
    fix: () => ({ ok: true, runId: "run-fix-b" }),
  });
  b.deps.loadGateProgress = async () => afterSecondFix.progress;
  const resumedSaves = [];
  b.deps.saveGateProgress = async ({ progress }) => resumedSaves.push(JSON.parse(JSON.stringify(progress)));
  const logs = [];
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps, log: (l) => logs.push(l) });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(b.seen.reviews.map((r) => r.cycle), [2, 3], "B resumes at the review AFTER A's second fix");
  assert.strictEqual(b.seen.fixes.length, 1, "A dispatched two fixes, B dispatches the third and last — three in total, the cap");
  assert.deepStrictEqual(handed[0].prior.map((p) => p.id), ["F1"], "the prior set survived the interruption");
  assert.strictEqual(handed[0].fix.cycle, 1, "…and so did the record of the fix that was in flight");
  assert.strictEqual(b.seen.escalations.length, 1);
  assert.strictEqual(b.seen.escalations[0].attempts.length, 4, "the attempt history counts A's two reviews plus B's two");
  assert.deepStrictEqual(b.seen.escalations[0].ledger.map((e) => e.id), ["F1"], "the ledger never reset");
  assert.match(b.seen.facts[0].markdown, /4 attempts: the initial one plus 3 fix cycles, cap 3/);
  assert.ok(logs.some((l) => /resumed on task-demo at fix cycle 2\/3 — 1 ledger finding\(s\) carried/.test(l)), logs.join("\n"));
  assert.ok(resumedSaves.every((p) => p.fixes <= 3));

  // Worker B' adopts the PENDING snapshot instead — A died between deciding on
  // its second fix and launching it. The fix is dispatched (not skipped), no
  // review is re-run for cycle 1, and the cap still holds at three fixes.
  const handedP = [];
  const bp = fakes({
    review: (args) => {
      handedP.push(args.cycle);
      return confirming(args);
    },
    fix: () => ({ ok: true, runId: "run-fix-bp" }),
  });
  bp.deps.loadGateProgress = async () => beforeSecondFix.progress;
  const logsP = [];
  const resP = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: bp.deps, log: (l) => logsP.push(l) });
  assert.strictEqual(resP.state, "failed");
  assert.deepStrictEqual(bp.seen.fixes.map((f) => f.cycle), [1, 2], "the never-launched second fix runs first, then the third");
  assert.deepStrictEqual(bp.seen.fixes[0].findings.map((f) => f.id), ["F1"], "…with the findings the review it followed had decided on");
  assert.deepStrictEqual(bp.seen.reviews.map((r) => r.cycle), [2, 3], "cycle 1's review is not re-run: it already ran");
  assert.strictEqual(bp.seen.escalations[0].attempts.length, 4);
  assert.ok(logsP.some((l) => /the fix for cycle 1 never launched, dispatching it first/.test(l)), logsP.join("\n"));

  // A fix dep that reports its launch (`onLaunch`, as the real one does from
  // cmdDispatch) charges the cycle at that moment, before the long wait.
  const launchSaves = [];
  const l = fakes({
    review: confirming,
    fix: async ({ onLaunch }) => {
      await onLaunch({ runId: "run-fix-l" });
      launchSaves.push(JSON.parse(JSON.stringify(saves2[saves2.length - 1].progress)));
      return { ok: true, runId: "run-fix-l" };
    },
  });
  const saves2 = [];
  l.deps.saveGateProgress = async ({ progress }) => saves2.push({ progress: JSON.parse(JSON.stringify(progress)) });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: l.deps });
  assert.deepStrictEqual(launchSaves.map((p) => [p.fixes, p.lastFix.dispatched, p.lastFix.runId]), [[1, true, "run-fix-l"], [2, true, "run-fix-l"], [3, true, "run-fix-l"]]);

  // A snapshot whose review at the resume cycle ran but whose next step was
  // never durably decided (the fold saved, the worker died before the pass or
  // escalation landed) rolls that cycle's fold back and re-runs the review —
  // the redo's findings get fresh ids, never an earlier attempt's (review
  // finding 3 on the second cut).
  const afterReview1 = saves.find((s) => s.progress.fixes === 1 && s.progress.attempts.length === 2);
  const redoSnapshot = JSON.parse(JSON.stringify(afterReview1.progress));
  redoSnapshot.lastFix = { ...redoSnapshot.lastFix, dispatched: true }; // not pending: as if the next step had been a pass/escalation
  const redo = fakes({
    review: ({ prior }) => ({ ok: true, text: `\`\`\`json\n{"verdict":"changes_requested","prior":[${prior.map((p) => `{"id":"${p.id}","status":"open"}`).join(",")}],"findings":[{"severity":"blocking","summary":"the redo's own finding","evidence":"e","introduced_by_fix":true}]}\n\`\`\`` }),
    fix: () => ({ ok: true, runId: "run-fix-redo" }),
  });
  redo.deps.loadGateProgress = async () => redoSnapshot;
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: redo.deps });
  assert.deepStrictEqual(redo.seen.reviews.map((r) => r.cycle), [1, 2, 3], "the review at cycle 1 is re-run");
  assert.deepStrictEqual(redo.seen.fixes[0].findings.map((f) => [f.id, f.summary]), [["F1", "off by one"], ["F2", "the redo's own finding"]]);
  assert.strictEqual(redo.seen.escalations[0].attempts.length, 4, "the rolled-back attempt is not double counted");

  // A snapshot that already used the whole allowance resumes straight into the
  // escalating review: one more review, no fix.
  const exhausted = saves[saves.length - 1].progress;
  assert.strictEqual(exhausted.fixes, 3);
  const c = fakes({ review: confirming });
  c.deps.loadGateProgress = async () => exhausted;
  const resC = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c.deps });
  assert.strictEqual(resC.state, "failed");
  assert.strictEqual(c.seen.fixes.length, 0, "no fourth fix cycle, ever");
  assert.deepStrictEqual(c.seen.reviews.map((r) => r.cycle), [3]);

  // The deps are optional: a runner with neither is the in-process behaviour.
  const bare = fakes({ review: confirming });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: bare.deps });
  assert.strictEqual(bare.seen.fixes.length, 3);
  // …and a save that throws is logged, never fatal.
  const broken = fakes({ review: confirming });
  broken.deps.saveGateProgress = async () => { throw new Error("disk full"); };
  const brokenLogs = [];
  const resBroken = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: broken.deps, log: (l) => brokenLogs.push(l) });
  assert.strictEqual(resBroken.state, "failed");
  assert.ok(brokenLogs.some((l) => /progress could not be saved \(disk full\)/.test(l)));
});

test("a review that cannot be read, dispatched or reported is a FAILURE — never a pass", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review" }] });
  for (const review of [
    () => ({ ok: true, text: "looks great to me" }), // no structured verdict
    () => ({ ok: false, reason: "the profile is unsatisfiable here" }), // never ran
    () => {
      throw new Error("boom");
    },
  ]) {
    const { deps } = fakes({ review });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
    assert.strictEqual(res.state, "failed");
  }
});

test("a human gate files an approval item, blocks on it, and takes the person's answer as the verdict", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "security", kind: "human", risk: ["touches:auth"] }] });

  const approved = fakes({ changed: ["lib/auth.js"], approval: () => ({ state: "approved", by: "person-a" }) });
  let res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: approved.deps });
  assert.strictEqual(res.state, "passed");
  assert.strictEqual(approved.seen.human.length, 1);
  assert.deepStrictEqual(approved.seen.human[0].classes.map((c) => c.class), ["touches:auth"]);

  const refused = fakes({ changed: ["lib/auth.js"], approval: () => ({ state: "rejected", by: "person-a" }) });
  res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: refused.deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(refused.seen.escalations.length, 0, "a refused approval IS the human item — no second one is filed");

  // Unanswered: the runner waits, bounded, and reports BLOCKED rather than
  // deciding on the person's behalf.
  const pending = fakes({ changed: ["lib/auth.js"], approval: () => ({ state: "pending" }) });
  const timed = factoryOf({
    ...BASE,
    gates: [{ id: "security", kind: "human", risk: ["touches:auth"], approval_timeout_ms: 10000, poll_ms: 1000 }],
  });
  res = await gateRunner.runGatePipeline({ item: ITEM, factory: timed, deps: pending.deps });
  assert.strictEqual(res.state, "blocked");
  assert.strictEqual(res.escalated_to, "task-approve-x");
  assert.ok(pending.seen.approvals > 1, "it polls the approval item");
  assert.ok(pending.seen.slept <= 11, "and the wait is bounded");
});

// task-spor-gate-changes-requested-fix-cycle: a person's REQUEST FOR CHANGES
// is the one retryable human answer — charged to the gate's `cycles`, the
// implementer sent back with the note, and the re-judged gate asks for
// sign-off again on the NEW candidate. With no cycles declared it settles as
// the refusal it always read as.
test("a human gate's changes_requested sends the implementer back with the note and returns for sign-off on the new candidate", async () => {
  const head = (n) => ({ ok: true, paths: ["lib/auth.js"], head: `headsha${String(n).repeat(33)}`, base: "basesha0000000000000000000000000000000002", trustedRef: "main", trustedSha: "trustsha000000000000000000000000000000003", branch: "task-demo" });
  const requested = { state: "changes_requested", by: "person-a", decision: "dec-signoff-abc", note: "Rename the flag and add a test for the expiry path." };
  const fixes = [];
  const reworked = fakes({
    approval: (seen) => (seen.human.length < 2 ? requested : { state: "approved", by: "dec-signoff-def" }),
    fix: (args) => {
      fixes.push(args);
      return { ok: true };
    },
  });
  // The fix commits: every read after it sees the new head.
  reworked.deps.changedPaths = async () => head(fixes.length ? 2 : 1);
  const factory = factoryOf({ ...BASE, gates: [{ id: "signoff", kind: "human", risk: ["touches:auth"], cycles: 1 }] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: reworked.deps });
  assert.strictEqual(res.state, "passed", JSON.stringify(res));
  assert.strictEqual(fixes.length, 1, "one fix cycle, charged to the gate's cycles");
  assert.match(fixes[0].evidence, /Rename the flag and add a test for the expiry path\./, "the fixer is handed the person's note");
  assert.match(fixes[0].detail, /person-a requested changes on the approval task-approve-x \(dec-signoff-abc\)/);
  assert.strictEqual(reworked.seen.human.length, 2, "the new candidate is filed for sign-off again");
  assert.deepStrictEqual(reworked.seen.human.map((h) => h.head), [head(1).head, head(2).head], "each round's approval is bound to its own candidate");
  assert.strictEqual(reworked.seen.escalations.length, 0);
  assert.strictEqual(reworked.seen.demotions.length, 0);

  // A fix that commits nothing leaves the head — and so the approval item —
  // where it was: the person's one answer is not charged to every cycle.
  const stuck = fakes({ changed: ["lib/auth.js"], approval: () => requested });
  const twice = factoryOf({ ...BASE, gates: [{ id: "signoff", kind: "human", risk: ["touches:auth"], cycles: 3 }] });
  const unmoved = await gateRunner.runGatePipeline({ item: ITEM, factory: twice, deps: stuck.deps });
  assert.strictEqual(unmoved.state, "failed");
  assert.strictEqual(stuck.seen.fixes.length, 1, "one rework, then the unmoved head settles it");
  assert.match(unmoved.gates[0].detail, /left the head at/);
  assert.strictEqual(unmoved.escalated_to, "task-approve-x");

  // Cycles spent (zero by default): the request settles as a refusal — the
  // approval item IS the person's record, no second escalation, no rescue.
  const spent = fakes({ changed: ["lib/auth.js"], approval: () => requested });
  const once = factoryOf({ ...BASE, gates: [{ id: "signoff", kind: "human", risk: ["touches:auth"] }] });
  const refused = await gateRunner.runGatePipeline({ item: ITEM, factory: once, deps: spent.deps });
  assert.strictEqual(refused.state, "failed");
  assert.strictEqual(refused.escalated_to, "task-approve-x");
  assert.strictEqual(spent.seen.fixes.length, 0, "no cycles declared: no rework");
  assert.strictEqual(spent.seen.escalations.length, 0);
  assert.match(refused.gates[0].detail, /requested changes/);
});

// The rework a person asked for is a NEW candidate: it goes back through the
// tests and the review from gate 0 before anyone is asked to sign off again —
// never the human gate re-asking first and the earlier gates re-judging after
// the person already signed. And while the rework is still retrying, nothing
// has been escalated, so no record says it was.
test("a human gate's changes_requested rework restarts the list from gate 0 — tests and review judge the new candidate before sign-off is asked again", async () => {
  const headOf = (n) => `headsha${String(n).repeat(33)}`;
  const requested = { state: "changes_requested", by: "person-a", decision: "dec-signoff-abc", note: "Rename the flag." };
  const order = [];
  let fixed = 0;
  const w = fakes({
    approval: (seen) => (seen.human.length < 2 ? requested : { state: "approved", by: "dec-signoff-def" }),
    fix: () => {
      fixed += 1;
      order.push("fix");
      return { ok: true };
    },
  });
  w.deps.changedPaths = async () => ({ ok: true, paths: ["lib/auth.js"], head: headOf(fixed ? 2 : 1), base: "basesha0000000000000000000000000000000002", trustedRef: "main", trustedSha: "trustsha000000000000000000000000000000003", branch: "task-demo" });
  const { runSuite, review, fileHumanItem } = w.deps;
  w.deps.runSuite = async (args) => { order.push(`acceptance@${fixed ? 2 : 1}`); return runSuite(args); };
  w.deps.review = async (args) => { order.push(`review@${fixed ? 2 : 1}`); return review(args); };
  w.deps.fileHumanItem = async (args) => { order.push(`signoff@${args.head === headOf(2) ? 2 : 1}`); return fileHumanItem(args); };
  const factory = factoryOf({
    ...BASE,
    gates: [
      { id: "acceptance", kind: "command", command: "npm test" },
      { id: "review", kind: "agent-review", profile: "profile-review" },
      { id: "signoff", kind: "human", risk: ["touches:auth"], cycles: 1 },
    ],
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: w.deps });
  assert.strictEqual(res.state, "passed", JSON.stringify(res));
  assert.deepStrictEqual(order, ["acceptance@1", "review@1", "signoff@1", "fix", "acceptance@2", "review@2", "signoff@2"]);
  assert.strictEqual(w.seen.fixes.length, 1);
  assert.strictEqual(w.seen.escalations.length, 0);
  for (const f of w.seen.facts) assert.doesNotMatch(f.markdown, /Escalated to task-approve-x/, `${f.id} records an escalation while the rework was retrying`);
  const signoff = res.gates.filter((g) => g.gate === "signoff");
  assert.strictEqual(signoff[signoff.length - 1].verdict, "passed");
  assert.ok(res.gates.every((g) => g.escalated_to == null), JSON.stringify(res.gates));
});

test("a gate ordered after a failed one never runs — the pipeline stops at the first refusal", async () => {
  const factory = factoryOf({
    ...BASE,
    gates: [
      { id: "acceptance", kind: "command", command: "npm test" },
      { id: "review", kind: "agent-review", profile: "profile-review" },
    ],
  });
  const { deps, seen } = fakes({ suite: () => ({ ok: false, code: 1, output: "boom" }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 0);
});

test("an unreadable change set fails every path-dependent gate closed", async () => {
  // Both kinds that read the diff, each on its own: the command gate (which
  // would otherwise run a suite over a tree it cannot describe) and the human
  // gate (whose risk classes are path predicates — "assume unarmed" is the
  // fail-OPEN reading on the one kind that exists for risky changes).
  for (const gate of [
    { id: "acceptance", kind: "command", command: "npm test" },
    { id: "security", kind: "human", risk: ["touches:auth"] },
  ]) {
    const factory = factoryOf({ ...BASE, gates: [gate] });
    const { deps, seen } = fakes({ changed: null });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
    assert.strictEqual(res.state, "failed", `${gate.kind} must fail closed on an unreadable diff`);
    assert.strictEqual(seen.suites.length, 0);
    assert.strictEqual(seen.human.length, 0, "and no approval is filed for a change nobody could describe");
    assert.match(res.reason, /unreadable tree/);
  }
});

test("a graph that refuses the fact write does not change the verdict — the enforcement is not the bookkeeping", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps } = fakes({ writes: "refuse" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(res.facts, [], "and it does not claim a fact it could not write");
});

// ------------------------------------------------ a refusal DEMOTES the item --
// The gate necessarily runs AFTER the run wrote its resolver, so a refused
// claim is one the graph is already carrying as finished. A machine-local
// cooldown does not touch that — every other reader would go on calling it done
// — so the refusal has to become graph state.

test("a FAILED gate demotes the work item on the graph, naming the escalation that now blocks it", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }] });
  const { deps, seen } = fakes({ suite: () => ({ ok: false, code: 1, output: "1 failing" }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.demotions.length, 1, "a refusal that lives only in this box's cooldown map is not enforcement");
  assert.strictEqual(seen.demotions[0].item.node_id, "task-demo");
  assert.strictEqual(seen.demotions[0].state, "failed");
  assert.strictEqual(
    seen.demotions[0].blockerId,
    "task-gate-acceptance",
    "the demotion names the escalation, so it is filed BEFORE the item is demoted — never a demoted item with nothing to point at"
  );
  assert.strictEqual(res.demoted, true);
  assert.strictEqual(res.demote_reason, null);
  // And the gate's own fact records the demotion, so the graph carries the
  // whole story rather than half of it.
  assert.match(seen.facts[0].markdown, /Demotion: task-demo rolled back done -> open/);
});

test("a BLOCKED human gate demotes too — an unanswered approval is not an approval", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "security", kind: "human", risk: ["touches:auth"], approval_timeout_ms: 0 }] });
  const { deps, seen } = fakes({ changed: ["lib/auth.js"], approval: () => ({ state: "pending" }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "blocked");
  assert.strictEqual(seen.demotions.length, 1);
  assert.strictEqual(seen.demotions[0].state, "blocked");
  assert.strictEqual(seen.demotions[0].blockerId, "task-approve-x", "the approval item is the blocker");
  assert.strictEqual(res.demoted, true);
});

test("a PASSING pipeline demotes nothing — a gate records what was enforced, it never retires or reopens", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps, seen } = fakes();
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(seen.demotions, []);
  assert.strictEqual(res.demoted, undefined, "and a pass carries no demotion dimension at all");
});

test("a demotion the graph refuses is REPORTED, not swallowed — and never turns a refusal into a pass", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }] });
  const { deps, seen } = fakes({
    suite: () => ({ ok: false, code: 1 }),
    demote: () => ({ ok: false, reason: "offline — could not reach server" }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", "the enforcement is the verdict, not the bookkeeping");
  assert.strictEqual(res.demoted, false);
  assert.match(res.demote_reason, /offline/);
  assert.match(seen.facts[0].markdown, /Demotion: the item could not be demoted on the graph \(offline/);
});

// task-spor-gate-escalation-demote-atomic. The two halves of §10.7 are ONE act:
// rolling the status back without the escalation that blocks the item leaves
// it open, agent-ready and unblocked while its resolving edge still stands —
// fresh-looking agent work carrying a stale resolver, and a refusal held only
// in this box's cooldown map.
test("an escalation that could not be filed STOPS the demotion — no blocker on the graph, no rollback", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }] });
  const { deps, seen } = fakes({
    suite: () => ({ ok: false, code: 1 }),
    demote: ({ blockerId }) => ({ ok: true, demoted: true, note: blockerId ? `blocked by ${blockerId}` : "nothing blocks task-demo" }),
  });
  deps.escalate = async () => ({ ok: false, reason: "the graph refused the write" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", "the enforcement is still the verdict");
  assert.strictEqual(res.escalated_to, null, "nothing was filed");
  assert.strictEqual(seen.demotions.length, 0, "the item's status is left exactly as the run left it");
  assert.strictEqual(res.demoted, false);
  assert.strictEqual(res.demote_reason, null, "nothing was attempted, so there is no failure to report");
  assert.strictEqual(res.escalation_failed, true, "the caller records this as UN-settled and re-attempts it");
  assert.match(res.reason, /the escalation could not be filed/);
  // The fact says what was withheld and why — a refusal that goes quiet is the
  // thing §10.7 exists to prevent.
  assert.match(seen.facts[0].markdown, /Demotion: not attempted — no escalation could be filed to block task-demo/);
  assert.doesNotMatch(seen.facts[0].markdown, /rolled back/);
});

// task-spor-gate-escalation-bounded-auto-retry: a failed escalate call leaves
// behind everything a later retry needs to replay the IDENTICAL call — never
// the full `gate`/`item`/`factory` objects, just the gate's id and the args
// `deps.escalate` was actually handed.
test("a failed escalation leaves a replayable retry payload — gate id, attempt, and the exact escalate args", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }] });
  const { deps } = fakes({ suite: () => ({ ok: false, code: 1 }) });
  deps.escalate = async () => ({ ok: false, reason: "offline" });
  const res = await gateRunner.runGatePipeline({ item: { ...ITEM, attempt: 3 }, factory, deps });
  assert.strictEqual(res.escalation_failed, true);
  assert.ok(res.escalation_retry, "a retry payload is attached");
  assert.strictEqual(res.escalation_retry.gateId, "acceptance");
  assert.strictEqual(res.escalation_retry.attempt, 3, "the exact attempt this call used, not recomputed later");
  assert.ok(Array.isArray(res.escalation_retry.attempts));
  assert.match(res.escalation_retry.detail, /npm test/i, "the outcome detail rides along, whatever it says");
  assert.deepStrictEqual(res.escalation_retry.findings, []);
  assert.deepStrictEqual(res.escalation_retry.ledger, []);
  // No `gate`, `item`, or `factory` object — those are reconstructed by the
  // retry caller from the worker it runs in, never re-serialized here.
  assert.strictEqual(res.escalation_retry.gate, undefined);
  assert.strictEqual(res.escalation_retry.item, undefined);
  assert.strictEqual(res.escalation_retry.factory, undefined);
  // The refusal's own fact rides along by its deterministic id, so a landed
  // retry can write its closing artifact over the node that says "no
  // escalation could be filed" (task-spor-escalation-retry-closing-artifact-
  // and-integration-settle).
  assert.strictEqual(res.escalation_retry.factId, gateRunner.gateFactId("acceptance", ITEM.node_id, ITEM.run_id, 3, 0, "headsha0000000000000000000000000000000001"));
  assert.ok(res.facts.includes(res.escalation_retry.factId), "it names the fact this refusal recorded");
});

test("a human gate genuinely blocked on its own already-filed approval leaves NO retry payload — there is no failed escalate call to replay", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "human", risk: ["touches:auth"], approval_timeout_ms: 1 }] });
  const { deps } = fakes({ changed: ["lib/auth.js"] });
  deps.checkApproval = async () => ({ state: "pending" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "blocked");
  assert.strictEqual(res.escalated_to, "task-approve-x", "the approval item itself is what this waits on");
  assert.strictEqual(res.escalation_failed, undefined, "already escalated — nothing here failed");
  assert.strictEqual(res.escalation_retry, undefined);
});

// A human gate whose approval item itself could not be FILED falls through to
// the ordinary escalation path (verdict "failed", not "blocked" — there is no
// approval item yet to wait on), so a failure there gets the same replayable
// payload any other failed escalate call does.
test("a human gate whose approval item could not be filed at all still gets a retry payload, off the fallback escalation", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "human", risk: ["touches:auth"] }] });
  const { deps } = fakes({ changed: ["lib/auth.js"] });
  deps.fileHumanItem = async () => ({ ok: false, reason: "offline" });
  deps.escalate = async () => ({ ok: false, reason: "offline" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", "not filing an approval item is a failure, not yet a block");
  assert.strictEqual(res.escalation_failed, true);
  assert.ok(res.escalation_retry, "the fallback escalation is retryable the same as any other");
  assert.strictEqual(res.escalation_retry.gateId, "review");
});

test("the same refusal WITH an escalation is unchanged — it escalates, then demotes, naming the blocker", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }] });
  const { deps, seen } = fakes({
    suite: () => ({ ok: false, code: 1 }),
    demote: ({ blockerId }) => ({ ok: true, demoted: true, note: `task-demo rolled back done -> open; ${blockerId} now blocks task-demo` }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(res.escalated_to, "task-gate-acceptance");
  assert.strictEqual(res.escalation_failed, undefined, "a landed escalation settles the verdict as before");
  assert.strictEqual(seen.demotions.length, 1);
  assert.strictEqual(seen.demotions[0].blockerId, "task-gate-acceptance", "the demotion names the blocker it waits on");
  assert.match(seen.facts[0].markdown, /Demotion: task-demo rolled back done -> open/);
});

// A test-lane item that could not be filed falls through to the ordinary
// escalation (the `fail-closed` outcome carries no blocker of its own); if THAT
// write fails too, the same rule applies — nothing blocks the item, so nothing
// is rolled back.
test("a fail-closed gate whose lane AND escalation writes both fail demotes nothing either", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }] });
  const { deps, seen } = fakes({ changed: ["test/acceptance.js"] });
  deps.fileTestLaneItem = async () => ({ ok: false, reason: "the graph refused the write" });
  deps.escalate = async () => ({ ok: false, reason: "the graph refused the write" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(res.escalated_to, null);
  assert.strictEqual(res.escalation_failed, true);
  assert.strictEqual(seen.demotions.length, 0);
  assert.strictEqual(seen.suites.length, 0, "and the suite is still never run from a branch that edits it");
});

test("a human gate whose approval item comes back without an id is a FAILED filing, not a blocker that does not exist", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "security", kind: "human", risk: ["touches:auth"] }] });
  const { deps, seen } = fakes({ changed: ["lib/auth.js"] });
  deps.fileHumanItem = async () => ({ ok: true });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", "never `blocked`: there is no item for a person to answer");
  assert.strictEqual(res.escalated_to, "task-gate-security", "it falls through to the ordinary escalation, which DID land");
  assert.strictEqual(seen.approvals, 0, "and nothing is polled for an approval that was never filed");
  assert.strictEqual(seen.demotions.length, 1, "with a real blocker in hand the rollback runs as usual");
});

test("a pipeline with no demote dep at all still settles — the step is optional, like every other write", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }] });
  const { deps } = fakes({ suite: () => ({ ok: false, code: 1 }) });
  delete deps.demote;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(res.demoted, false);
});

// ------------------------------------------------ the command gate, for real --

function git(dir, ...args) {
  return execFileSync("git", ["-C", dir, ...args], { env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

// A repo whose `test/acceptance.js` is a real (tiny) acceptance suite, and a
// branch that BREAKS the behavior it checks while rewriting the suite to say so
// anyway — the exact shape a command gate exists to catch.
function repoWithBranch({ weakenTest = true, regress = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-repo-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: gitEnv(), stdio: "ignore" });
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "Test");
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.mkdirSync(path.join(dir, "lib"), { recursive: true });
  fs.writeFileSync(path.join(dir, ".spor"), "project: demo\n");
  fs.writeFileSync(path.join(dir, "lib", "add.js"), "module.exports = (a, b) => a + b;\n");
  fs.writeFileSync(
    path.join(dir, "test", "acceptance.js"),
    'const add = require("../lib/add.js");\nif (add(2, 3) !== 5) { console.error("add is broken"); process.exit(1); }\n'
  );
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "trusted");
  git(dir, "checkout", "-q", "-b", "impl");
  if (regress) fs.writeFileSync(path.join(dir, "lib", "add.js"), "module.exports = (a, b) => a * b;\n"); // the regression
  else fs.writeFileSync(path.join(dir, "lib", "sub.js"), "module.exports = (a, b) => a - b;\n"); // benign work
  if (weakenTest) {
    // ...and the implementer "fixes" the suite that would have caught it.
    fs.writeFileSync(path.join(dir, "test", "acceptance.js"), "process.exit(0);\n");
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "implementer work");
  return dir;
}

test("gateChangeSet reads the committed change against the trusted ref, and refuses a dirty tree", () => {
  const dir = repoWithBranch();
  const change = gateRunner.gateChangeSet({ cwd: dir }, "main");
  assert.strictEqual(change.ok, true, change.reason);
  assert.deepStrictEqual(change.paths.sort(), ["lib/add.js", "test/acceptance.js"]);
  assert.strictEqual(change.head, git(dir, "rev-parse", "HEAD").trim());
  // The evidence chain (task-spor-factory-gate-attestation): the trusted ref's
  // own tip and the branch name ride along with the merge-base.
  assert.strictEqual(change.trustedRef, "main");
  assert.strictEqual(change.trustedSha, git(dir, "rev-parse", "main").trim());
  assert.strictEqual(change.branch, git(dir, "rev-parse", "--abbrev-ref", "HEAD").trim());
  assert.notStrictEqual(change.branch, "HEAD");

  fs.writeFileSync(path.join(dir, "lib", "add.js"), "module.exports = () => 0;\n");
  const dirty = gateRunner.gateChangeSet({ cwd: dir }, "main");
  assert.strictEqual(dirty.ok, false);
  assert.match(dirty.reason, /uncommitted/);
  assert.strictEqual(dirty.dirty, true, "a dirty tree is the ONE refusal the commit-or-discard round-trip may repair");
  assert.strictEqual(dirty.cwd, dir);

  assert.strictEqual(gateRunner.gateChangeSet({ cwd: "/nonexistent/xyz" }, "main").ok, false);
  const notARepo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-plain-"));
  assert.strictEqual(gateRunner.gateChangeSet({ cwd: notARepo }, "main").ok, false);
  const missingRef = gateRunner.gateChangeSet({ cwd: repoWithBranch() }, "no-such-ref");
  assert.strictEqual(missingRef.ok, false);
  assert.match(missingRef.reason, /does not resolve/);
});

test("the suite that runs is the TRUSTED ref's copy — an implementer-branch test edit cannot pass its own gate", async () => {
  const dir = repoWithBranch({ weakenTest: true });
  const change = gateRunner.gateChangeSet({ cwd: dir }, "main");
  const gate = { id: "acceptance", command: `"${process.execPath}" test/acceptance.js`, timeoutMs: 60000, dir: "" };

  // 1. The branch's own copy of the suite passes — that is the whole problem.
  const branchRun = await gateRunner.runGateCommand(gate, dir);
  assert.strictEqual(branchRun.ok, true, "the weakened suite passes on the branch, as designed");

  // 2. The gate's tree takes the branch's SOURCE and the trusted ref's TESTS,
  //    and the regression is caught.
  const tree = gateRunner.prepareGateTree(change, { trustedRef: "main", protectedPaths: ["test/**"] });
  assert.strictEqual(tree.ok, true, tree.reason);
  try {
    assert.strictEqual(
      fs.readFileSync(path.join(tree.dir, "lib", "add.js"), "utf8").trim(),
      "module.exports = (a, b) => a * b;",
      "the implementer's source is what is under test"
    );
    assert.match(fs.readFileSync(path.join(tree.dir, "test", "acceptance.js"), "utf8"), /add is broken/, "the suite is main's");
    const gated = await gateRunner.runGateCommand(gate, tree.dir);
    assert.strictEqual(gated.ok, false);
    assert.match(gated.output, /add is broken/);
  } finally {
    tree.cleanup();
  }
  assert.ok(!fs.existsSync(tree.dir), "the gate worktree is cleaned up");
});

test("a protected test file the branch ADDED is removed from the gate tree, not carried into it", () => {
  const dir = repoWithBranch({ weakenTest: false });
  fs.writeFileSync(path.join(dir, "test", "extra.js"), "process.exit(0);\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "added a test");
  const change = gateRunner.gateChangeSet({ cwd: dir }, "main");
  const tree = gateRunner.prepareGateTree(change, { trustedRef: "main", protectedPaths: ["test/**"] });
  try {
    assert.strictEqual(tree.ok, true, tree.reason);
    assert.ok(!fs.existsSync(path.join(tree.dir, "test", "extra.js")));
    assert.ok(fs.existsSync(path.join(tree.dir, "test", "acceptance.js")));
  } finally {
    tree.cleanup();
  }
});

test("runGateCommand reports a non-zero exit and a timeout distinctly, never throws, and never blocks the event loop", async () => {
  const dir = repoWithBranch({ weakenTest: false });
  const ok = await gateRunner.runGateCommand({ id: "g", command: `"${process.execPath}" -e "process.exit(0)"`, timeoutMs: 30000, dir: "" }, dir);
  assert.deepStrictEqual([ok.ok, ok.code], [true, 0]);
  const bad = await gateRunner.runGateCommand({ id: "g", command: `"${process.execPath}" -e "process.exit(3)"`, timeoutMs: 30000, dir: "" }, dir);
  assert.deepStrictEqual([bad.ok, bad.code], [false, 3]);
  // The event loop must keep turning while the suite runs — the worker still
  // has runs to harvest, a status to publish and a SIGTERM handler to serve.
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 50);
  const slow = await gateRunner.runGateCommand(
    { id: "g", command: `"${process.execPath}" -e "setTimeout(()=>{},5000)"`, timeoutMs: 700, dir: "" },
    dir
  );
  clearInterval(ticker);
  assert.strictEqual(slow.ok, false);
  assert.match(slow.reason, /did not finish/);
  assert.ok(ticks > 2, `the loop kept turning during the gate command (ticks: ${ticks})`);
});

// ------------------------------------------------------- the loop's plumbing --

// The same fake-world driver work-loop.test.js uses, plus a gate.
function loopHarness({ queue = [], gate = null, terminalState = "resolved", enforced = true, maxPasses = 12 } = {}) {
  const state = { clock: 1_700_000_000_000, runs: new Map(), log: [], gateCalls: [], published: [] };
  const control = { stopping: false, reason: null, wake: () => {} };
  let seq = 0;
  let resolveGate = null;
  const deps = {
    now: () => state.clock,
    log: (l) => state.log.push(l),
    publish: (s) => state.published.push(JSON.parse(JSON.stringify(s))),
    // Agent-ready by default: the loop's `ready` accept policy would otherwise
    // skip these bare fixtures, and gating — not acceptance — is what these
    // tests are about (the policy has its own tests in work-loop.test.js).
    candidates: async () => queue.map((it) => (it && it.id ? { readiness: "agent", ...it } : it)),
    dispatch: async (item) => {
      const runId = `run-${++seq}`;
      state.runs.set(runId, {
        run_id: runId,
        node_id: item.id,
        state: "done",
        terminal_state: terminalState,
        terminal_enforced: enforced,
      });
      return { ok: true, run: { run_id: runId, harness: "fake", launch_mode: "supervised-jsonl" } };
    },
    pollRuns: async (ids) => ids.map((id) => ({ run_id: id, terminal: true, record: state.runs.get(id) })),
    sleep: async (ms) => {
      state.clock += ms;
      state.published.push({ tick: true });
      if (resolveGate) {
        const r = resolveGate;
        resolveGate = null;
        r();
      }
      if (state.published.filter((p) => p.tick).length >= maxPasses) control.stopping = true;
    },
    ...(gate
      ? {
          gate: (entry, record) => {
            state.gateCalls.push({ entry, record });
            // Settle on the NEXT sleep, so the test sees a pass with the item
            // still gating (the slot held) before the verdict lands.
            return new Promise((resolve, reject) => {
              resolveGate = () => {
                try {
                  resolve(gate(entry, record));
                } catch (e) {
                  reject(e);
                }
              };
            });
          },
        }
      : {}),
  };
  return { deps, control, state };
}

test("with NO factory the loop is unchanged: nothing gates, nothing is held, no gate counters", async () => {
  const { deps, control } = loopHarness({ queue: [{ id: "task-a" }] });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", once: true, intervalMs: 1000 }, deps, control });
  assert.strictEqual(status.dispatched, 1);
  assert.strictEqual(status.outcomes.resolved, 1);
  assert.strictEqual(status.gates, undefined, "a bare worker publishes no gate counters");
  assert.deepStrictEqual(status.gating, []);
  assert.deepStrictEqual(status.skipped, []);
});

test("the LIVE loop enforces the factory's repo scope — an out-of-scope item is never dispatched, let alone gated", async () => {
  // issue-spor-work-scope-union-factory-mismatch. The --print path and
  // selectWorkCandidates are pinned in work-loop.test.js; this pins the path
  // that actually LAUNCHES, which is the one that could silently lose the
  // filter.
  const { deps, control, state } = loopHarness({
    queue: [
      { id: "task-other", project: "spor" },
      { id: "task-mine", project: "spor-server" },
    ],
    gate: () => ({ state: "passed", reason: "1 gate(s) passed" }),
  });
  const status = await workLoop.runWorkLoop({
    opts: { workerId: "w", concurrency: 2, intervalMs: 1000, max: 1, repos: ["spor-server"], factory: "factory-spor-server" },
    deps,
    control,
  });
  assert.strictEqual(status.dispatched, 1);
  assert.deepStrictEqual(state.gateCalls.map((c) => c.entry.node_id), ["task-mine"]);
  assert.deepStrictEqual(status.skipped.map((s) => s.id), ["task-other"]);
  assert.match(status.skipped[0].reason, /outside the factory's repo scope \(repo spor; this factory judges spor-server\)/);
  assert.deepStrictEqual(status.repos, ["spor-server"], "the scope a worker is enforcing is on its status record");
  // The gate fact is filed under the ITEM's own repo, not the worker's scope
  // token — they differ under a multi-repo factory.
  assert.strictEqual(state.gateCalls[0].entry.project, "spor-server");
  // ...and that repo survives the active->gating move ON THE PUBLISHED SLOT,
  // which is the only copy a resuming worker gets after this one is killed.
  const gatingSlot = state.published.flatMap((p) => p.gating || []).find((g) => g.node_id === "task-mine");
  assert.ok(gatingSlot, "the item was published as gating");
  assert.strictEqual(gatingSlot.project, "spor-server");
  // The resume scan reads the item's repo off the RECORD (`item_repo`, stamped
  // at dispatch) — the same repo the slot carried.
  assert.deepStrictEqual(
    workLoop
      .openPipelines([{ record: { ...ORPHAN_RECORD, run_id: gatingSlot.run_id, node_id: "task-mine", item_repo: "spor-server", gate_factory: "factory-spor-server" }, lease: null, projection: { stages: [], current: null, open: null }, factory: "factory-spor-server" }], {
        factory: "factory-spor-server",
        now: () => Date.parse(ORPHAN_RECORD.finished_at) + 1,
      })
      .map((o) => o.project),
    ["spor-server"]
  );
});

test("a scoped worker whose whole page belongs to other repos SAYS so — it does not just idle like an empty queue", async () => {
  const { deps, control, state } = loopHarness({
    queue: [{ id: "task-other", project: "spor" }],
    gate: () => ({ state: "passed" }),
  });
  const status = await workLoop.runWorkLoop({
    opts: { workerId: "w", intervalMs: 1000, once: true, repos: ["spor-server"], factory: "factory-spor-server" },
    deps,
    control,
  });
  assert.strictEqual(status.dispatched, 0);
  const notice = state.log.find((l) => /outside the factory's repo scope \(spor-server\)/.test(l));
  assert.ok(notice, `expected a scope-starvation notice, got:\n${state.log.join("\n")}`);
  assert.match(notice, /Narrow the read with --project, or widen the factory's 'repos'/);
});

test("a resolved run holds its slot through the gate pipeline, and a PASS clears it with no cooldown", async () => {
  const { deps, control, state } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "passed", reason: "2 gate(s) passed", facts: ["art-gate-x"] }),
  });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, max: 1 }, deps, control });
  assert.strictEqual(state.gateCalls.length, 1);
  assert.strictEqual(state.gateCalls[0].entry.node_id, "task-a");
  assert.strictEqual(status.gates.passed, 1);
  assert.deepStrictEqual(status.gating, []);
  assert.deepStrictEqual(status.skipped, [], "a gated-and-passed item is done — no cooldown");
  assert.strictEqual(status.recent[0].gate, "passed");
  // The slot was genuinely held: a pass ran while the item was still gating.
  const held = state.published.some((p) => p.gating && p.gating.length === 1);
  assert.ok(held, "the item occupied a slot while its gates ran");
});

test("a FAILED gate cools the item off — a worker does not re-dispatch what its own gate just refused", async () => {
  const { deps, control } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "failed", reason: "gate 'acceptance' failed: npm test exited 1", escalated_to: "task-gate-acceptance" }),
  });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", intervalMs: 1000, retryAfterMs: 600000, max: 1 }, deps, control });
  assert.strictEqual(status.gates.failed, 1);
  assert.strictEqual(status.skipped.length, 1);
  assert.strictEqual(status.skipped[0].id, "task-a");
  assert.match(status.skipped[0].reason, /gate pipeline failed/);
  // task-spor-work-loop-extend-cooldown-kinds: a gate verdict cools the node
  // off under its own structured kind, not the generic "refusal" default.
  assert.strictEqual(status.skipped[0].kind, "gate");
  assert.strictEqual(status.recent[0].gate, "failed");
  assert.strictEqual(status.recent[0].escalated_to, "task-gate-acceptance");
});

test("a BLOCKED gate (waiting on a person) also cools the item, and a thrown pipeline is a failure, not a crash", async () => {
  let blocked = await workLoop.runWorkLoop({
    opts: { workerId: "w", intervalMs: 1000, max: 1 },
    ...(() => {
      const h = loopHarness({ queue: [{ id: "task-a" }], gate: () => ({ state: "blocked", reason: "waiting on task-approve-x" }) });
      return { deps: h.deps, control: h.control };
    })(),
  });
  assert.strictEqual(blocked.gates.blocked, 1);
  assert.strictEqual(blocked.skipped.length, 1);

  const thrown = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => {
      throw new Error("git exploded");
    },
  });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", intervalMs: 1000, max: 1 }, deps: thrown.deps, control: thrown.control });
  assert.strictEqual(status.gates.failed, 1);
  assert.match(status.recent[0].gate_reason, /git exploded/);
});

test("a PARKED integration (propose mode) frees the slot exactly like any other settled verdict — no special-casing needed (task-spor-integration-propose-mode)", async () => {
  const { deps, control, state } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "parked", reason: "integration proposed: opened PR #42", escalated_to: "task-integration-proposed-x" }),
  });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, max: 1 }, deps, control });
  assert.strictEqual(state.gateCalls.length, 1);
  assert.strictEqual(status.gates.parked, 1);
  assert.deepStrictEqual(status.gating, [], "the slot is freed the moment the pipeline settles, not held for a pending PR review");
  assert.strictEqual(status.recent[0].gate, "parked");
  assert.strictEqual(status.recent[0].escalated_to, "task-integration-proposed-x");
  // The slot really was held WHILE parking — same evidence the PASS test above
  // checks — proving nothing here special-cases "parked" into skipping the hold.
  const held = state.published.some((p) => p.gating && p.gating.length === 1);
  assert.ok(held, "the item occupied a slot while its pipeline settled");
});

test("deps.checkProposals runs once per pass when present (propose mode), and is never called when absent — a bare/local/push factory's loop is unchanged", async () => {
  const { deps, control } = loopHarness({ queue: [{ id: "task-a" }] });
  let calls = 0;
  deps.checkProposals = async () => {
    calls += 1;
  };
  await workLoop.runWorkLoop({ opts: { workerId: "w", once: true, intervalMs: 1000 }, deps, control });
  assert.ok(calls >= 1, "checkProposals runs at least once per pass when the deps hook is present");

  const bare = loopHarness({ queue: [{ id: "task-a" }] });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", once: true, intervalMs: 1000 }, deps: bare.deps, control: bare.control });
  assert.strictEqual(status.dispatched, 1, "no checkProposals dep -> the loop runs exactly as before this hook existed");
});

test("only a claimed completion is gated: an enforced 'reported' run is not, an UNENFORCED one is", async () => {
  const enforcedReported = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "passed" }),
    terminalState: "reported",
    enforced: true,
  });
  await workLoop.runWorkLoop({ opts: { workerId: "w", once: true, intervalMs: 1000 }, deps: enforcedReported.deps, control: enforcedReported.control });
  assert.strictEqual(enforcedReported.state.gateCalls.length, 0, "a run that self-declares not-done has no claim to test");

  const unenforced = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "passed" }),
    terminalState: "reported",
    enforced: false,
  });
  await workLoop.runWorkLoop({ opts: { workerId: "w", intervalMs: 1000, max: 1 }, deps: unenforced.deps, control: unenforced.control });
  assert.strictEqual(unenforced.state.gateCalls.length, 1, "an unverifiable claim is exactly where the gates are the only check");

  assert.strictEqual(workLoop.shouldGate({ terminal_state: "failed", terminal_enforced: true }), false);
  assert.strictEqual(workLoop.shouldGate({}), false);
});

// A gating item is UNFINISHED work: its node is not a candidate. Without this
// the second free slot re-dispatches the very item the first gate is judging —
// and for a `resolved` run there is no cooldown standing in the way, because a
// resolved item is supposed to have left the queue by itself.
test("a GATING item is not a candidate: a free slot never re-dispatches what this worker's own gate is still judging", async () => {
  const state = { clock: 1_700_000_000_000, runs: new Map(), dispatched: [], gateCalls: 0, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  let seq = 0;
  const deps = {
    now: () => state.clock,
    log: () => {},
    publish: () => {},
    candidates: async () => [{ id: "task-a", readiness: "agent" }],
    dispatch: async (item) => {
      const runId = `run-${++seq}`;
      state.dispatched.push(item.id);
      state.runs.set(runId, { run_id: runId, node_id: item.id, state: "done", terminal_state: "resolved", terminal_enforced: true });
      return { ok: true, run: { run_id: runId, harness: "fake" } };
    },
    pollRuns: async (ids) => ids.map((id) => ({ run_id: id, terminal: true, record: state.runs.get(id) })),
    // A pipeline that never settles — a human gate waiting on a person.
    gate: () => {
      state.gateCalls += 1;
      return new Promise(() => {});
    },
    sleep: async (ms) => {
      state.clock += ms;
      if ((state.ticks += 1) >= 4) control.stopping = true;
    },
  };
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 2, intervalMs: 1000 }, deps, control });
  assert.deepStrictEqual(state.dispatched, ["task-a"], "one dispatch, not one per free slot");
  assert.strictEqual(state.gateCalls, 1, "and one gate pipeline, not a second racing the first");
  assert.strictEqual(status.gating.length, 1);
});

// ------------------------------------------- interrupted pipelines, resumed --
// A gate pipeline is the ONE piece of work the worker PROCESS owns, so a worker
// that dies mid-pipeline abandons it — and the run it was judging is already
// terminal and already out of the queue, so no candidate poll would ever come
// back to it. "Re-gates on the next run" has to be something a worker does.

const ORPHAN_RECORD = { run_id: "run-orphan", node_id: "task-orphan", state: "done", terminal_state: "resolved", terminal_enforced: true, finished_at: "2026-08-26T00:00:00.000Z" };
const ORPHAN_AT = Date.parse(ORPHAN_RECORD.finished_at);

// The resume scan's INPUT, as stage-projection.js openPipelineCandidates hands
// it to openPipelines: a record, its lease, its projection, and the factory
// something said started it (task-spor-delete-loop-resume-machinery-after-
// workflow-stages). The projection shapes below are projectRun's.
const FAR = "2099-01-01T00:00:00.000Z";
const leaseOf = ({ worker = "w1", released = false, expires = FAR, factory = null, attempt = 0 } = {}) => ({ token: `tok-${worker}`, worker, factory, attempt, at: ORPHAN_RECORD.finished_at, expires_at: expires, renewed_at: null, released_at: released ? ORPHAN_RECORD.finished_at : null });
const RUNNING = { stages: [{ stage: "gates-a0", status: "running" }], current: { stage: "gates-a0", kind: "gates", attempt: 0, status: "running", state: null, due: null, reoffers: 0, parked: null }, open: "gates-a0" };
const parkedOn = ({ due = 0, reoffers = 1, reason = "flake occurrence evidence is pending graph publication", paused_until = null, paused_profile = null } = {}) => ({
  stages: [{ stage: "gates-a0", status: "parked" }],
  current: { stage: "gates-a0", kind: "gates", attempt: 0, status: "parked", state: "interrupted", due, reoffers, parked: { state: "interrupted", reason, ...(paused_until != null ? { paused_until, paused_profile } : {}) } },
  open: "gates-a0",
});
const NOTHING = { stages: [], current: null, open: null };
const cand = (record = ORPHAN_RECORD, { lease = null, projection = NOTHING, factory = null, leaseError = null } = {}) => ({ record, lease, projection, factory, leaseError });
const ids = (list) => list.map((o) => [o.run_id, o.node_id]);

test("openPipelines adopts an OPEN pipeline — a dead worker's running journal, a released or expired lease, a never-started gate-armed dispatch — and never one a live worker holds or a record that settled", () => {
  const now = () => ORPHAN_AT + 60000;
  // A pipeline a dead worker left running (lease unexpired, worker gone).
  assert.deepStrictEqual(ids(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf(), projection: RUNNING })], { now, ownerLive: () => false })), [["run-orphan", "task-orphan"]]);
  // The same lease under a LIVE worker: that worker's, not an orphan.
  assert.deepStrictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf(), projection: RUNNING })], { now, ownerLive: () => true }), []);
  // An EXPIRED lease is open even under a live worker (a wedged driver).
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ expires: ORPHAN_RECORD.finished_at }), projection: RUNNING })], { now, ownerLive: () => true }).length, 1);
  // A RELEASED lease (the pipeline yielded) is open at once, worker live or not.
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: parkedOn() })], { now, ownerLive: () => true }).length, 1);
  // A gate-armed worker's dispatch that never started its pipeline (no lease,
  // no journal — the worker died with the run in flight): owed, adopted.
  assert.strictEqual(workLoop.openPipelines([cand({ ...ORPHAN_RECORD, gate_factory: "factory-a" }, { factory: "factory-a" })], { now, factory: "factory-a" }).length, 1);
  // A settled verdict is not an orphan; a legacy unsettled stamp is.
  for (const gate_state of gates.SETTLED_GATE_STATES) {
    assert.deepStrictEqual(workLoop.openPipelines([cand({ ...ORPHAN_RECORD, gate_state }, { lease: leaseOf(), projection: RUNNING })], { now }), [], gate_state);
  }
  for (const gate_state of ["interrupted", "running", undefined]) {
    assert.strictEqual(workLoop.openPipelines([cand({ ...ORPHAN_RECORD, gate_state }, { lease: leaseOf(), projection: RUNNING })], { now }).length, 1, String(gate_state));
  }
  // Nothing to gate, nothing to resume: a run with no claim, a run past the
  // worker's own ceiling on how long it follows one, a lease nobody can read.
  assert.deepStrictEqual(workLoop.openPipelines([cand({ ...ORPHAN_RECORD, terminal_state: "reported", terminal_enforced: true }, { lease: leaseOf() })], { now }), [], "an enforced 'reported' run self-declares not-done — there is no claim to gate");
  assert.deepStrictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf() })], { now: () => ORPHAN_AT + 2 * 86400000, maxAgeMs: 86400000 }), []);
  assert.deepStrictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { leaseError: "corrupt" })], { now }), []);
  assert.deepStrictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf(), projection: { ...RUNNING, unreadable: [{ path: "x", stage: "gates-a0", error: "corrupt at line 2" }] } })], { now }), [], "a journal nobody can read is nobody's to drive — reported by `spor runs`, never adopted and failed");
  // What an adopted entry carries: the slot the loop opens, and the attempt
  // the open journal belongs to (a --regate's attempt continues ITS journal).
  // The attempt's identity is the LEASE's (task-spor-fold-gate-and-integration-
  // into-one-workflow): a record's legacy `gate_regate_count` is read only
  // when the run was never claimed.
  const [o] = workLoop.openPipelines([cand({ ...ORPHAN_RECORD, harness: "fake", item_repo: "demo", gate_regate_count: 1 }, { lease: leaseOf({ released: true, attempt: 2 }), projection: parkedOn({ reoffers: 2 }) })], { now });
  assert.deepStrictEqual({ ...o, record: undefined }, { run_id: "run-orphan", node_id: "task-orphan", harness: "fake", project: "demo", attempt: 3, record: undefined, stage: "gates-a0", reoffers: 2, reason: "flake occurrence evidence is pending graph publication", escalate: false });
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf(), projection: RUNNING })], { now })[0].attempt, 0, "a work loop's own pipeline is attempt 0");
});

test("openPipelines re-offers a PARKED journal only when its own timer is due — a reviewer pause at its wake, an ordinary yield after the workflow's timer — and ages it from the wake, not the run's end", () => {
  const now = () => ORPHAN_AT + 60000;
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: parkedOn({ due: ORPHAN_AT + 120000 }) })], { now }).length, 0, "not due yet");
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: parkedOn({ due: ORPHAN_AT + 60000 }) })], { now }).length, 1, "due");
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: parkedOn({ due: 0 }) })], { now }).length, 1, "a yield with no timer behind it is due now");
  // A reviewer PAUSE: the journal's timer is the reset; the scan neither
  // re-offers it early nor ages it out while it waits.
  const reset = ORPHAN_AT + 44 * 3600000;
  const paused = parkedOn({ due: reset, paused_until: reset, paused_profile: "profile-codex-review" });
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: paused })], { now: () => reset - 1, maxAgeMs: 86400000 }).length, 0, "inside the pause");
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: paused })], { now: () => reset + 3600000, maxAgeMs: 86400000 }).length, 1, "past the wake, well past the run's own age ceiling");
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: parkedOn({ due: 0 }) })], { now: () => reset + 3600000, maxAgeMs: 86400000 }).length, 0, "an ordinary yield still ages out as before");
});

// issue-spor-loop-scan-orphans-legacy-gating-slot. The resume scan's legacy
// bridge — owedByDeadWorkers over the worker status files, into
// openPipelineCandidates over a REAL (empty) home, into openPipelines — must
// still adopt every shape the deleted resumableSlots/orphanedGateRuns join
// adopted, for a record carrying no lease, no journal and no gate_factory.
test("the legacy status-file bridge resumes every shape the deleted join did — a dead worker's gating slot even with NO gates tally", (t) => {
  const stageProjection = require("../lib/shell/stage-projection.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-legacy-owed-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const now = () => ORPHAN_AT + 60000;
  const rec = (run_id, extra = {}) => ({ ...ORPHAN_RECORD, run_id, node_id: `task-${run_id}`, ...extra });
  const scan = (statuses, records, opts = {}) => {
    const owedBy = workLoop.owedByDeadWorkers(statuses);
    const candidates = stageProjection.openPipelineCandidates(home, records, { owedBy });
    const ownerLive = (owner) => statuses.some((w) => w.live && w.worker_id === owner);
    return workLoop.openPipelines(candidates, { now, ownerLive, liveSlots: workLoop.liveWorkerSlots(statuses), records, ...opts }).map((o) => o.run_id);
  };
  const dead = (extra) => ({ worker_id: "w-dead", live: false, gating: [], active: [], ...extra });

  // THE BUG: a dead worker's gating slot, its status file carrying no tally.
  assert.deepStrictEqual(scan([dead({ gating: [{ run_id: "r1", node_id: "task-r1" }] })], [rec("r1")]), ["r1"], "a gating slot is self-evidencing — no tally needed");
  // ...under a factory-armed scan too, the dead worker having named none.
  assert.deepStrictEqual(scan([dead({ gating: [{ run_id: "r1", node_id: "task-r1" }] })], [rec("r1")], { factory: "factory-a" }), ["r1"], "a dead worker with no factory id keeps the pre-existing behavior");
  // A gate-armed dead worker (tally present): gating AND active slots.
  const armed = dead({ gates: { passed: 0, failed: 0, blocked: 0 }, factory: "factory-a", gating: [{ run_id: "r2", node_id: "task-r2" }], active: [{ run_id: "r3", node_id: "task-r3" }] });
  assert.deepStrictEqual(scan([armed], [rec("r2"), rec("r3")], { factory: "factory-a" }), ["r2", "r3"]);
  // A factory renamed from the dead worker's: still adopted.
  assert.deepStrictEqual(scan([armed], [rec("r2"), rec("r3")], { factory: "factory-b", factoryAliases: ["factory-a"] }), ["r2", "r3"]);
  // A DIFFERENT factory: reported, never adopted.
  const foreign = [];
  assert.deepStrictEqual(scan([armed], [rec("r2")], { factory: "factory-z", onForeign: (o) => foreign.push(o.run_id) }), []);
  assert.deepStrictEqual(foreign, ["r2"]);
  // A BARE dead worker's active slot was never owed a gate.
  assert.deepStrictEqual(scan([dead({ active: [{ run_id: "r4", node_id: "task-r4" }] })], [rec("r4")]), [], "a bare worker's runs are never adopted");
  assert.deepStrictEqual([...workLoop.owedByDeadWorkers([dead({ active: [{ run_id: "r4", node_id: "task-r4" }] })]).keys()], []);
  // Legacy transitional stamps: `running` under a dead gate_worker and
  // `interrupted` are adopted; a settled verdict is not.
  const g = (run_id) => dead({ gating: [{ run_id, node_id: `task-${run_id}` }] });
  assert.deepStrictEqual(scan([g("r5")], [rec("r5", { gate_state: "running", gate_worker: "w-dead" })]), ["r5"]);
  assert.deepStrictEqual(scan([g("r6")], [rec("r6", { gate_state: "interrupted" })]), ["r6"]);
  assert.deepStrictEqual(scan([g("r7")], [rec("r7", { gate_state: "passed" })]), []);
  // A legacy reviewer pause ages the run from its wake, not its end.
  const wake = ORPHAN_AT + 44 * 3600000;
  assert.deepStrictEqual(scan([g("r8")], [rec("r8", { gate_state: "interrupted", gate_paused_until: new Date(wake).toISOString() })], { now: () => wake + 3600000, maxAgeMs: 86400000 }), ["r8"]);
  assert.deepStrictEqual(scan([g("r8")], [rec("r8", { gate_state: "interrupted" })], { now: () => wake + 3600000, maxAgeMs: 86400000 }), [], "without the pause it ages out as before");
  // A LIVE worker's slot is its own while no lease says otherwise — the
  // record's gate_factory alone makes it a candidate, and the slot defers it.
  const live = { worker_id: "w-live", live: true, gating: [], active: [{ run_id: "r9", node_id: "task-r9" }] };
  assert.deepStrictEqual(scan([live], [rec("r9", { gate_factory: "factory-a" })], { factory: "factory-a" }), []);
  assert.deepStrictEqual(scan([], [rec("r9", { gate_factory: "factory-a" })], { factory: "factory-a" }), ["r9"], "the same record with no live slot naming it is adopted");
  // A live worker naming the run wins over a dead one that also does.
  assert.deepStrictEqual(scan([g("r10"), { ...live, active: [{ run_id: "r10", node_id: "task-r10" }] }], [rec("r10")]), []);
  // A node an agent may still be working defers the orphan.
  assert.deepStrictEqual(scan([g("r11")], [rec("r11"), { run_id: "fix-1", node_id: "task-r11", state: "running" }], { terminalStates: new Set(["done", "failed"]) }), []);
});

test("pendingEscalationRetries: picks out settled-but-unescalated runs due for another attempt, and only those", () => {
  const pending = { gateId: "acceptance", attempt: undefined, attempts: [], detail: "the suite failed", evidence: "", findings: [], ledger: [] };
  const base = { run_id: "run-orphan", node_id: "task-orphan", gate_state: "failed", gate_escalation_failed: true, gate_escalation_pending: pending };

  assert.deepStrictEqual(
    workLoop.pendingEscalationRetries([base]).map((p) => [p.run_id, p.node_id, p.attempts]),
    [["run-orphan", "task-orphan", 0]]
  );

  // Already escalated: nothing left to retry, however the flag reads.
  assert.deepStrictEqual(workLoop.pendingEscalationRetries([{ ...base, gate_escalated_to: "task-gate-acceptance" }]), []);
  // This box already gave up loudly.
  assert.deepStrictEqual(workLoop.pendingEscalationRetries([{ ...base, gate_escalation_retry_exhausted: true }]), []);
  // No payload — a blocked human gate's own already-filed approval, nothing to replay.
  assert.deepStrictEqual(workLoop.pendingEscalationRetries([{ ...base, gate_escalation_pending: null }]), []);
  // A gate that never failed its escalation at all.
  assert.deepStrictEqual(workLoop.pendingEscalationRetries([{ ...base, gate_escalation_failed: false }]), []);
  // A run whose gate never even ran (bare loop, or still in flight) carries no
  // escalation flag either — same as the case above, named separately for clarity.
  assert.deepStrictEqual(workLoop.pendingEscalationRetries([{ run_id: "run-x", node_id: "task-x", gate_state: "running" }]), []);

  // Backoff: not due yet is skipped; due (or no stamp at all, meaning "due now") is picked up.
  const now = () => Date.parse("2026-09-05T12:00:00.000Z");
  assert.deepStrictEqual(workLoop.pendingEscalationRetries([{ ...base, gate_escalation_retry_at: "2026-09-05T12:00:01.000Z" }], { now }), []);
  assert.strictEqual(workLoop.pendingEscalationRetries([{ ...base, gate_escalation_retry_at: "2026-09-05T11:59:59.000Z" }], { now }).length, 1);
  assert.strictEqual(workLoop.pendingEscalationRetries([base], { now }).length, 1, "no due-at stamp at all means due now");

  // The attempt count already made rides along, read off the record.
  assert.strictEqual(workLoop.pendingEscalationRetries([{ ...base, gate_escalation_retry_count: 3 }])[0].attempts, 3);
});

test("nextEscalationRetryDelay: doubles from the base, capped, and never below the base", () => {
  assert.strictEqual(workLoop.nextEscalationRetryDelay(0, 1000, 60000), 1000);
  assert.strictEqual(workLoop.nextEscalationRetryDelay(1, 1000, 60000), 2000);
  assert.strictEqual(workLoop.nextEscalationRetryDelay(2, 1000, 60000), 4000);
  assert.strictEqual(workLoop.nextEscalationRetryDelay(10, 1000, 60000), 60000, "capped, not left to overflow");
  assert.strictEqual(workLoop.nextEscalationRetryDelay(-5, 1000, 60000), 1000, "a nonsense negative attempt count reads as the first attempt");
});

// `active` is populated by EVERY worker, bare ones included — and a bare worker
// (no factory, the shipped default) was never owed a gate at all. Adopting its
// runs would let a gate-armed worker retroactively judge work nobody meant to
// gate, and on a refusal file a `blocks` edge and roll back the status of an
// item a person may have deliberately closed.
test("a pipeline is only ever adopted by the factory that started it — a resume is not a back door into another repo — and a renamed factory still adopts its own", () => {
  // issue-spor-work-scope-union-factory-mismatch: a resumed pipeline never goes
  // through candidate selection, so the repo-scope guard there does not reach
  // it. Without this, a worker armed with factory B finishes a pipeline factory
  // A started — running B's suite and B's integration command against A's repo,
  // and on a refusal filing a `blocks` edge and rolling the item's status back.
  // The factory rides the LEASE (claimed under it), or the record's
  // `gate_factory` stamp for a pipeline that never started.
  const now = () => ORPHAN_AT + 60000;
  const mine = cand(ORPHAN_RECORD, { lease: leaseOf({ factory: "factory-a" }), projection: RUNNING, factory: "factory-a" });
  assert.strictEqual(workLoop.openPipelines([mine], { now, factory: "factory-a" }).length, 1, "the same factory finishes its own work");
  const foreign = [];
  assert.deepStrictEqual(workLoop.openPipelines([mine], { now, factory: "factory-b", onForeign: (o) => foreign.push(o) }), [], "a different factory does not adopt it");
  assert.deepStrictEqual(foreign.map((o) => [o.node_id, o.factory]), [["task-orphan", "factory-a"]], "…and it is reported, not silently stranded");
  // The stamp a gate-armed dispatch leaves is read the same way.
  assert.deepStrictEqual(workLoop.openPipelines([cand({ ...ORPHAN_RECORD, gate_factory: "factory-a" }, { factory: "factory-a" })], { now, factory: "factory-b" }), []);
  // Both of the pre-existing shapes are untouched: a caller that passes no
  // factory, and a pipeline that carries none (a journal from before the lease
  // log), behave exactly as before.
  assert.strictEqual(workLoop.openPipelines([mine], { now }).length, 1);
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf(), projection: RUNNING })], { now, factory: "factory-b" }).length, 1);
  // issue-spor-factory-rename-strands-pipelines: an id this factory was renamed
  // FROM (the caller already walked the `supersedes` chain) is its own.
  const old = cand(ORPHAN_RECORD, { lease: leaseOf({ factory: "factory-old" }), projection: RUNNING, factory: "factory-old" });
  const reported = [];
  assert.strictEqual(workLoop.openPipelines([old], { now, factory: "factory-new", factoryAliases: ["factory-old"], onForeign: (o) => reported.push(o) }).length, 1, "an old, renamed-from id still finishes its own work");
  assert.deepStrictEqual(reported, [], "a genuine alias is never reported as foreign");
  const unrelated = cand(ORPHAN_RECORD, { lease: leaseOf({ factory: "factory-unrelated" }), projection: RUNNING, factory: "factory-unrelated" });
  assert.deepStrictEqual(workLoop.openPipelines([unrelated], { now, factory: "factory-new", factoryAliases: ["factory-old"], onForeign: (o) => reported.push(o) }), []);
  assert.deepStrictEqual(reported.map((o) => o.factory), ["factory-unrelated"]);
  assert.strictEqual(workLoop.openPipelines([old], { now, factory: "factory-new" }).length, 0, "no aliases passed at all is byte-identical to before this existed");
});

// A resumed pipeline continues its journal, and a fix cycle dispatches an
// implementer with --force --no-worktree into the run's own checkout. The
// abandoned pipeline's fix agent is DETACHED and outlived the worker that
// started it, so adopting while it works would put two agents in one checkout
// — the hazard worktree isolation exists to remove.
test("an open pipeline whose node still has a live run is DEFERRED, not adopted — never two agents in one checkout", () => {
  const TERMINAL = new Set(["done", "failed", "failed_launch", "vanished"]);
  const open = cand(ORPHAN_RECORD, { lease: leaseOf(), projection: RUNNING });
  const withFix = (state) => [ORPHAN_RECORD, { run_id: "run-fix", node_id: "task-orphan", state, created_at: new Date().toISOString() }];
  const now = () => ORPHAN_AT + 60000;
  assert.deepStrictEqual(workLoop.openPipelines([open], { now, records: withFix("running"), terminalStates: TERMINAL }), [], "a live agent at that node defers the resume");
  assert.strictEqual(workLoop.openPipelines([open], { now, records: withFix("done"), terminalStates: TERMINAL }).length, 1, "deferred, not dropped: once that agent's run is terminal the pipeline is adopted");
  // A record aged past the worker's own watchdog ceiling is not evidence of a
  // live agent — that is precisely the record runHarvest gives up on — so it
  // must not defer the pipeline forever.
  const stale = [ORPHAN_RECORD, { run_id: "run-fix", node_id: "task-orphan", state: "running", created_at: "2020-01-01T00:00:00.000Z" }];
  assert.strictEqual(workLoop.openPipelines([open], { now: () => ORPHAN_AT, records: stale, terminalStates: TERMINAL, maxAgeMs: 86400000 }).length, 1);
  // A Map of records is read the same as an array.
  assert.deepStrictEqual(workLoop.openPipelines([open], { now, records: new Map(withFix("running").map((r) => [r.run_id, r])), terminalStates: TERMINAL }), []);
});

test("openPipelines marks an entry `escalate` at the re-offer cap — read off the journal's consecutive identical yields — and 0 disables the cap", () => {
  const now = () => ORPHAN_AT + 60000;
  const at = (reoffers, max) => workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf({ released: true }), projection: parkedOn({ reoffers }) })], { now, parkedReofferMax: max })[0];
  assert.strictEqual(at(2, 3).escalate, false);
  assert.strictEqual(at(3, 3).escalate, true);
  assert.strictEqual(at(30, 0).escalate, false, "0 re-offers without bound, as before the cap");
  assert.strictEqual(workLoop.openPipelines([cand(ORPHAN_RECORD, { lease: leaseOf(), projection: RUNNING })], { now, parkedReofferMax: 1 })[0].escalate, false, "a running journal is not a re-offer");
});

test("gatingNodeIds names what LIVE workers are gating — the cross-worker half of the candidate exclusion", () => {
  const ids = workLoop.gatingNodeIds([
    { worker_id: "a", live: true, gating: [{ run_id: "r1", node_id: "task-a" }], active: [{ run_id: "r9", node_id: "task-active" }] },
    { worker_id: "b", live: false, gating: [{ run_id: "r2", node_id: "task-b" }] },
    { worker_id: "c", live: true, gating: [] },
    null,
  ]);
  // A live worker's gating node only. A DEAD worker's is not excluded — that
  // one is an orphan to be resumed, not work in progress — and `active` is
  // already covered by the in-flight agent guard.
  assert.deepStrictEqual([...ids], ["task-a"]);
  assert.deepStrictEqual([...workLoop.gatingNodeIds(null)], []);
});

test("a worker RESUMES an unfinished gate pipeline before taking new work, and stamps the verdict on the run record", async () => {
  const marks = [];
  const h = loopHarness({ queue: [], gate: () => ({ state: "failed", reason: "the acceptance suite still fails" }), maxPasses: 6 });
  h.deps.markGate = (runId, patch) => marks.push({ run_id: runId, ...patch });
  // The real scan stops offering a run once a LIVE worker stamps it `running`.
  h.deps.pendingGates = async () =>
    marks.some((m) => m.gate_state) ? [] : [{ run_id: "run-orphan", node_id: "task-orphan", harness: "fake", record: ORPHAN_RECORD }];

  const status = await workLoop.runWorkLoop({ opts: { workerId: "w2", concurrency: 1, intervalMs: 1000 }, deps: h.deps, control: h.control });
  assert.strictEqual(h.state.gateCalls.length, 1, "the abandoned pipeline is picked up, not left standing forever");
  assert.strictEqual(h.state.gateCalls[0].entry.node_id, "task-orphan");
  assert.strictEqual(status.gates.failed, 1);
  assert.deepStrictEqual(status.gating, []);
  assert.strictEqual(status.recent[0].node_id, "task-orphan");
  assert.strictEqual(status.recent[0].gate, "failed", "and the resumed run gets its verdict on the status surface");
  assert.strictEqual(status.skipped[0].id, "task-orphan", "a refused resume cools the node like any other");
  assert.deepStrictEqual(marks.map((m) => m.gate_state), ["failed"]);
  assert.strictEqual(marks[0].gate_worker, "w2");
  assert.ok(marks.every((m) => m.gate_at), "every stamp is dated");
});

test("a refusal whose escalation never landed is MARKED on the run record, and still settles rather than re-gating in a loop", async () => {
  const marks = [];
  const h = loopHarness({
    queue: [],
    // What runGatePipeline returns when deps.escalate failed: a failed verdict
    // with nothing on the graph behind it (task-spor-gate-escalation-demote-atomic).
    gate: () => ({
      state: "failed",
      reason: "gate 'acceptance' failed: the suite failed (the escalation could not be filed, so the item's status was left alone)",
      escalation_failed: true,
      demoted: false,
    }),
    maxPasses: 6,
  });
  h.deps.markGate = (runId, patch) => marks.push({ run_id: runId, ...patch });
  h.deps.pendingGates = async () =>
    marks.some((m) => m.gate_state) ? [] : [{ run_id: "run-orphan", node_id: "task-orphan", harness: "fake", record: ORPHAN_RECORD }];

  const status = await workLoop.runWorkLoop({ opts: { workerId: "w9", concurrency: 1, intervalMs: 1000 }, deps: h.deps, control: h.control });
  assert.deepStrictEqual(marks.map((m) => m.gate_state), ["failed"]);
  assert.strictEqual(marks[0].gate_escalation_failed, true, "the record says this refusal is readable only on this box");
  assert.strictEqual(marks[0].gate_demoted, false, "and that nothing was rolled back");
  assert.strictEqual(status.recent[0].escalation_failed, true, "--status surfaces it beside the verdict");
  assert.strictEqual(status.gates.failed, 1);
  assert.strictEqual(status.skipped[0].id, "task-orphan", "a refused resume cools the node like any other");
  // SETTLED on purpose. An un-settled stamp would leave this run in the resume
  // scan, which re-runs the WHOLE pipeline (suite, review dispatch, a fix cycle
  // forced into the run's own checkout) with no cooldown behind it — a re-gate
  // loop for as long as the graph stayed unwritable. `spor work --regate` is
  // the door back, and the un-demoted status is what keeps it open.
  assert.ok(gates.SETTLED_GATE_STATES.has("failed"));
  assert.deepStrictEqual(
    workLoop.openPipelines([cand({ ...ORPHAN_RECORD, gate_state: "failed", gate_escalation_failed: true }, { lease: leaseOf(), projection: RUNNING })], {
      terminalStates: new Set(["done", "failed", "failed_launch", "vanished"]),
      now: () => Date.parse(ORPHAN_RECORD.finished_at),
    }),
    [],
    "a settled verdict is never re-adopted, however the escalation went"
  );
});

// task-spor-gate-escalation-bounded-auto-retry: the loop's OWN half of the
// feature — folding `escalation_retry` off the pipeline's result onto the run
// record, so the bounded auto-retry (a separate step; see retryOneEscalation
// in bin/spor.js and its own tests) has something to read.
test("a failed escalation's retry payload is stamped onto the run record beside gate_escalation_failed", async () => {
  const marks = [];
  const h = loopHarness({
    queue: [],
    gate: () => ({
      state: "failed",
      reason: "gate 'acceptance' failed: the suite failed (the escalation could not be filed, so the item's status was left alone)",
      escalation_failed: true,
      escalation_retry: { gateId: "acceptance", attempt: undefined, attempts: [], detail: "the suite failed", evidence: "", findings: [], ledger: [] },
      demoted: false,
    }),
    maxPasses: 6,
  });
  h.deps.markGate = (runId, patch) => marks.push({ run_id: runId, ...patch });
  h.deps.pendingGates = async () =>
    marks.some((m) => m.gate_state) ? [] : [{ run_id: "run-orphan", node_id: "task-orphan", harness: "fake", record: ORPHAN_RECORD }];

  await workLoop.runWorkLoop({ opts: { workerId: "w10", concurrency: 1, intervalMs: 1000 }, deps: h.deps, control: h.control });
  const settled = marks.find((m) => m.gate_state === "failed");
  assert.deepStrictEqual(settled.gate_escalation_pending, { gateId: "acceptance", attempt: undefined, attempts: [], detail: "the suite failed", evidence: "", findings: [], ledger: [] });
  assert.strictEqual(settled.gate_escalation_retry_count, 0, "a fresh count for a fresh payload, never carried from an earlier refusal");
});

// The retry scan itself (deps.retryEscalations) is called once per pass, like
// checkProposals/noticeCode — and its absence changes nothing, like theirs.
test("deps.retryEscalations runs at least once per pass when present, never called when absent, and a throw does not stop the loop", async () => {
  const { deps, control } = loopHarness({ queue: [{ id: "task-a" }] });
  let calls = 0;
  deps.retryEscalations = async () => {
    calls += 1;
  };
  await workLoop.runWorkLoop({ opts: { workerId: "w", once: true, intervalMs: 1000 }, deps, control });
  assert.ok(calls >= 1, "retryEscalations runs at least once per pass when the deps hook is present");

  // Absent: a bare worker (or a factory whose loop never wired it) is
  // byte-identical — no property access, no throw, nothing to await.
  const bare = loopHarness({ queue: [{ id: "task-a" }] });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", once: true, intervalMs: 1000 }, deps: bare.deps, control: bare.control });
  assert.strictEqual(status.dispatched, 1, "no retryEscalations dep -> the loop runs exactly as before this hook existed");

  // A throw is fire-and-forget, like checkProposals/noticeCode: the next pass
  // tries again, and ordinary dispatch on THIS pass is unaffected.
  const throwing = loopHarness({ queue: [{ id: "task-b" }] });
  throwing.deps.retryEscalations = async () => {
    throw new Error("offline");
  };
  const throwStatus = await workLoop.runWorkLoop({ opts: { workerId: "w", once: true, intervalMs: 1000 }, deps: throwing.deps, control: throwing.control });
  assert.strictEqual(throwStatus.dispatched, 1);
});

test("resumption is bounded by the free slots, comes AHEAD of new work, and stops when the worker winds down", async () => {
  const state = { clock: 1_700_000_000_000, ticks: 0, dispatched: 0, gated: [] };
  const control = { stopping: false, reason: null, wake: () => {} };
  const orphan = (n) => ({ run_id: `run-orphan-${n}`, node_id: `task-orphan-${n}`, harness: "fake", record: { ...ORPHAN_RECORD, run_id: `run-orphan-${n}`, node_id: `task-orphan-${n}` } });
  const deps = {
    now: () => state.clock,
    log: () => {},
    publish: () => {},
    candidates: async () => [{ id: "task-a", readiness: "agent" }],
    dispatch: async () => {
      state.dispatched += 1;
      return { ok: true, run: { run_id: "run-new", harness: "fake" } };
    },
    pollRuns: async (ids) => ids.map((id) => ({ run_id: id, terminal: true, record: { run_id: id, node_id: "task-a", state: "done", terminal_state: "resolved", terminal_enforced: true } })),
    // Three orphans on offer, on every pass, forever.
    pendingGates: async () => [orphan(1), orphan(2), orphan(3)],
    gate: (entry) => {
      state.gated.push(entry.node_id);
      return { state: "passed" };
    },
    sleep: async (ms) => {
      state.clock += ms;
      if ((state.ticks += 1) >= 6) control.stopping = true; // a backstop; --once should end this first
    },
  };
  await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 2, intervalMs: 1000, once: true }, deps, control });
  // Pass 1 has two free slots: both go to orphans, ahead of the queue —
  // finishing what this box already promised to judge outranks starting
  // something else. The third waits for a slot; a DRAINING pass (--once, past
  // its first) takes on nothing new, so it waits for the next worker instead.
  assert.deepStrictEqual(state.gated, ["task-orphan-1", "task-orphan-2"]);
  assert.strictEqual(state.dispatched, 0, "the free slots went to the unfinished gates, not to new work");
});

test("a stop folds in the verdicts that DID land before abandoning the rest", async () => {
  // The loop has SEVERAL exits, and the one a signal actually takes is not the
  // stop-condition step: `control.stopping` is set by a handler at any instant,
  // and a stop that lands during slot-filling breaks out at the end of the pass
  // — after that pass's settle has already run. A pipeline that reported in
  // that window has a verdict, and abandoning it so the next worker re-runs the
  // whole thing (a suite, a review dispatch, a fix cycle) is pure waste. So the
  // final fold lives on the way OUT of the loop, where every exit reaches it.
  const marks = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  const settle = new Map(); // run_id -> resolve
  const deps = {
    now: () => state.clock,
    log: () => {},
    publish: () => {},
    candidates: async () => {
      // A pass with a free slot reaches the queue poll — and this is where the
      // SIGTERM lands, mid-pass, with one pipeline's verdict arriving with it.
      if (settle.has("run-task-a") && !control.stopping) {
        settle.get("run-task-a")({ state: "failed", reason: "the suite fails" });
        await new Promise((r) => setImmediate(r)); // let the verdict reach its job handle
        control.stopping = true;
      }
      return [{ id: "task-a", readiness: "agent" }, { id: "task-b", readiness: "agent" }];
    },
    dispatch: async (item) => ({ ok: true, run: { run_id: `run-${item.id}`, harness: "fake" } }),
    pollRuns: async (ids) =>
      ids.map((id) => ({ run_id: id, terminal: true, record: { run_id: id, node_id: id.replace("run-", ""), state: "done", terminal_state: "resolved", terminal_enforced: true } })),
    gate: (entry) => new Promise((resolve) => settle.set(entry.run_id, resolve)),
    markGate: (runId, patch) => marks.push({ run_id: runId, ...patch }),
    sleep: async (ms) => {
      state.clock += ms;
      state.ticks += 1;
      await new Promise((r) => setImmediate(r)); // the pipelines start in a microtask
      if (state.ticks > 5) control.stopping = true; // a backstop, never reached
    },
  };
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 3, intervalMs: 1000 }, deps, control });
  assert.strictEqual(status.gates.failed, 1, "a verdict that exists is recorded, not thrown away for the next worker to re-run");
  assert.deepStrictEqual(status.gating.map((g) => g.node_id), ["task-b"], "and only the pipeline that never reported is abandoned");
  assert.deepStrictEqual(
    marks.filter((m) => m.run_id === "run-task-a").map((m) => m.gate_state),
    ["failed"],
    "the settled run is stamped with its verdict, never 'interrupted'"
  );
  assert.deepStrictEqual(
    marks.filter((m) => m.run_id === "run-task-b").map((m) => m.gate_state),
    [],
    "and the one that never reported is stamped with nothing — its open journal and lapsed lease are what the next worker resumes from"
  );
});

test("a stop leaves its abandoned pipelines UNSTAMPED — the slot stands in the published status; the open journal and the lease that lapses with this process are what the next worker resumes from", async () => {
  const marks = [];
  const logs = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  const deps = {
    now: () => state.clock,
    log: (l) => logs.push(l),
    publish: () => {},
    candidates: async () => [{ id: "task-a", readiness: "agent" }],
    dispatch: async () => ({ ok: true, run: { run_id: "run-1", harness: "fake" } }),
    pollRuns: async (ids) => ids.map((id) => ({ run_id: id, terminal: true, record: { run_id: id, node_id: "task-a", state: "done", terminal_state: "resolved", terminal_enforced: true } })),
    gate: () => new Promise(() => {}),
    markGate: (runId, patch) => marks.push({ run_id: runId, ...patch }),
    runRecord: () => ({ run_id: "run-1", gate_fix_run_id: "fix-run-77" }),
    sleep: async (ms) => {
      state.clock += ms;
      if ((state.ticks += 1) >= 2) control.stopping = true;
    },
  };
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000 }, deps, control });
  assert.strictEqual(status.gating.length, 1, "the slot stays in the published record — what this worker was holding when it left");
  assert.deepStrictEqual(marks, [], "no transitional stamp: the record carries only final outcomes");
  assert.ok(logs.some((l) => /task-a gate pipeline abandoned by the stop — its fix cycle \(run fix-run-/.test(l)), logs.join("\n"));
});

test("a pipeline that REPORTS interrupted frees its slot and stamps nothing — its parked journal is the resume scan's to re-offer, not this loop's", async () => {
  // The outage backoff answers a stop by returning `interrupted` rather than
  // hanging; the gate workflow has already YIELDED (its journal parked on a
  // durable timer, its lease released), so the loop has nothing to keep.
  const marks = [];
  const logs = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  const deps = {
    now: () => state.clock,
    log: (l) => logs.push(l),
    publish: () => {},
    candidates: async () => [{ id: "task-a", readiness: "agent" }],
    dispatch: async () => ({ ok: true, run: { run_id: "run-1", harness: "fake" } }),
    pollRuns: async (ids) => ids.map((id) => ({ run_id: id, terminal: true, record: { run_id: id, node_id: "task-a", state: "done", terminal_state: "resolved", terminal_enforced: true } })),
    gate: async () => {
      control.stopping = true;
      return { state: "interrupted", reason: "the worker was asked to stop while gate review was waiting out an outage" };
    },
    markGate: (runId, patch) => marks.push({ run_id: runId, ...patch }),
    sleep: async (ms) => {
      state.clock += ms;
      await new Promise((r) => setImmediate(r));
      if ((state.ticks += 1) >= 5) control.stopping = true; // a backstop
    },
  };
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000 }, deps, control });
  assert.deepStrictEqual(status.gating, [], "the slot is freed — the journal is parked, not the worker");
  assert.strictEqual(status.gates.failed, 0, "an interruption is not a refusal");
  assert.deepStrictEqual(marks, [], "nothing is stamped");
  assert.ok(!status.skipped.some((s) => s.id === "task-a"), "and nothing cooled the node — nothing refused it");
  assert.ok(logs.some((l) => /task-a gates interrupted — .*outage.* — nothing settled; slot freed, re-offered once its journal is due/.test(l)), logs.join("\n"));
  assert.strictEqual(logs.filter((l) => /abandoned by the stop/.test(l) && /task-a gate pipeline/.test(l)).length, 0, "and it is not re-reported as abandoned");
  assert.strictEqual(status.recent[0].gate, "interrupted", "the status surface shows the yield");
});

// issue-spor-gate-evidence-pending-interrupted-drops-slot-and-attests: the
// OTHER unsettled `interrupted` — flake occurrence evidence the pass could not
// yet publish — reaches the loop while the worker is NOT stopping. The journal
// is parked; the resume scan (deps.pendingGates, openPipelines over the
// journals) re-offers it once its timer is due, to this worker or the next.
const EVIDENCE_PENDING = { state: "interrupted", gates: [], facts: [], reason: "flake occurrence evidence is pending graph publication; resume this attempt to retry it" };
const scanLoopDeps = ({ state, control, gate, marks, logs, pendingGates, escalateParked = null, queue = ["task-a"] }) => {
  const dispatched = [];
  return {
    now: () => state.clock,
    log: (l) => logs.push(l),
    publish: () => {},
    candidates: async () => queue.filter((id) => !dispatched.includes(id)).slice(0, 1).map((id) => ({ id, readiness: "agent" })),
    dispatch: async (item) => {
      dispatched.push(item.id);
      return { ok: true, run: { run_id: `run-${item.id}`, harness: "fake" } };
    },
    pollRuns: async (ids) => ids.map((id) => ({ run_id: id, terminal: true, record: { run_id: id, node_id: id.slice(4), state: "done", terminal_state: "resolved", terminal_enforced: true } })),
    gate,
    pendingGates,
    ...(escalateParked ? { escalateParked } : {}),
    markGate: (runId, patch) => {
      marks.push({ run_id: runId, ...patch });
      return { run_id: runId, node_id: runId.slice(4), state: "done", terminal_state: "resolved", terminal_enforced: true, ...patch };
    },
    sleep: async (ms) => {
      state.clock += ms;
      await new Promise((r) => setImmediate(r));
      if ((state.ticks += 1) >= 60) control.stopping = true; // a backstop
    },
  };
};
const RECORD_A = { run_id: "run-task-a", node_id: "task-a", state: "done", terminal_state: "resolved", terminal_enforced: true };
const offer = (extra = {}) => ({ run_id: "run-task-a", node_id: "task-a", harness: "fake", record: RECORD_A, reoffers: 1, reason: EVIDENCE_PENDING.reason, escalate: false, ...extra });

test("an evidence-pending INTERRUPTED frees its slot, is re-offered by the scan once its journal is due — as a resume — and its real verdict settles normally", async () => {
  const marks = [];
  const logs = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  const calls = [];
  let due = null;
  const deps = scanLoopDeps({
    state, control, marks, logs,
    gate: async (entry, record) => {
      calls.push({ at: state.clock, entry, record });
      if (calls.length === 1) { due = state.clock + 5000; return EVIDENCE_PENDING; }
      control.stopping = true;
      return { state: "passed", gates: [{ id: "review", verdict: "pass" }], facts: [] };
    },
    // What openPipelines reports once the parked journal's timer is due.
    pendingGates: async () => (due != null && state.clock >= due && calls.length === 1 ? [offer()] : []),
  });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000 }, deps, control });
  assert.strictEqual(calls.length, 2, "the pipeline is re-offered by the scan");
  assert.ok(calls[1].at >= due, `re-offered only once the journal was due (after ${calls[1].at - calls[0].at}ms)`);
  assert.strictEqual(calls[1].entry.resumed, true, "as a resume — it continues the journal the interrupted pass parked");
  assert.deepStrictEqual(marks.map((m) => m.gate_state), ["passed"], "nothing transitional; settled once by the real verdict");
  assert.strictEqual(status.gates.passed, 1);
  assert.strictEqual(status.gates.failed, 0, "an interruption is not a refusal");
  assert.deepStrictEqual(status.gating, []);
  assert.ok(!status.skipped.some((s) => s.id === "task-a"), "and nothing ever cooled the node — nothing refused it");
  assert.ok(logs.some((l) => /gates interrupted/.test(l) && /slot freed, re-offered once its journal is due/.test(l)), logs.join("\n"));
  assert.ok(logs.some((l) => /re-offering the gate pipeline its interrupted pass left unsettled/.test(l)), logs.join("\n"));
});

test("a yielded pipeline takes no capacity: a --concurrency 1 worker keeps dispatching while the journal is parked, and the re-offer takes a free slot like any other adoption", async () => {
  const logs = [];
  const marks = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  const calls = [];
  const deps = scanLoopDeps({
    state, control, marks, logs, queue: ["task-a", "task-b"],
    gate: async (entry) => {
      calls.push(entry.run_id);
      if (entry.run_id === "run-task-a" && calls.filter((c) => c === "run-task-a").length === 1) return EVIDENCE_PENDING;
      if (entry.run_id === "run-task-a") control.stopping = true;
      return { state: "passed", gates: [], facts: [] };
    },
    pendingGates: async () => (calls.includes("run-task-b") && calls.filter((c) => c === "run-task-a").length === 1 ? [offer()] : []),
  });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000 }, deps, control });
  assert.deepStrictEqual(calls, ["run-task-a", "run-task-b", "run-task-a"], "task-b was dispatched and gated while task-a's journal was parked, then task-a was re-offered");
  assert.strictEqual(status.gates.passed, 2);
  assert.deepStrictEqual(status.gating, []);
});

test("a WINDING-DOWN worker (--once) adopts nothing from the scan and exits on its own — a parked journal is the next worker's, and never holds this one open", async () => {
  const logs = [];
  const marks = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  let gateCalls = 0;
  const deps = scanLoopDeps({ state, control, marks, logs, gate: async () => ((gateCalls += 1), EVIDENCE_PENDING), pendingGates: async () => (gateCalls ? [offer()] : []) });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, once: true }, deps, control });
  assert.strictEqual(gateCalls, 1, "a draining worker re-offers nothing");
  assert.strictEqual(control.stopping, false, "--once exited on its own — the parked journal did not hold it open until the backstop");
  assert.deepStrictEqual(status.gating, [], "the slot was freed by the yield");
  assert.deepStrictEqual(marks, []);
});

// task-spor-work-loop-parked-reoffer-cap: a parked journal is re-offered
// whenever its timer is due, and one whose interruption cannot clear on its
// own would be re-run for the box's whole lifetime. The journal's CONSECUTIVE
// identical yields are the count (stage-projection.js projectJournal
// `reoffers`, openPipelines `escalate`); at the cap the loop files the
// escalation in place of the re-offer.
const capRun = ({ escalateParked, offers, ticks = 60 }) => {
  const marks = [];
  const logs = [];
  const escalations = [];
  const calls = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  const deps = scanLoopDeps({
    state, control, marks, logs,
    gate: async (entry) => (calls.push(entry), EVIDENCE_PENDING),
    pendingGates: async () => offers({ calls, marks, escalations }),
    escalateParked: async (args) => (escalations.push(args), escalateParked(args, escalations.length)),
  });
  deps.sleep = async (ms) => {
    state.clock += ms;
    await new Promise((r) => setImmediate(r));
    if ((state.ticks += 1) >= ticks) control.stopping = true;
  };
  const run = workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000 }, deps, control });
  return { run, marks, logs, escalations, calls, control };
};

test("re-offer cap: an entry the scan marks `escalate` is not re-offered — the requires:human escalation is filed naming the reason, and the run settles blocked", async () => {
  // The scan's story: yielded once by the harvest's own pipeline, re-offered
  // twice, then the third identical yield reaches the cap.
  const t = capRun({
    escalateParked: () => ({ ok: true, id: "task-gate-parked-a-run1-deadbeef", demoted: true }),
    offers: ({ calls, marks }) => (marks.some((m) => m.gate_state) ? [] : calls.length === 0 ? [] : calls.length < 3 ? [offer({ reoffers: calls.length })] : [offer({ reoffers: 3, escalate: true })]),
  });
  const status = await t.run;
  assert.strictEqual(t.calls.length, 3, "run once, re-offered twice — then the third identical yield escalates instead of re-offering");
  assert.strictEqual(t.escalations.length, 1);
  assert.strictEqual(t.escalations[0].reason, EVIDENCE_PENDING.reason, "the escalation names the reason");
  assert.strictEqual(t.escalations[0].count, 3);
  assert.strictEqual(t.escalations[0].node_id, "task-a");
  const settled = t.marks[t.marks.length - 1];
  assert.strictEqual(settled.gate_state, "blocked", "settled — the scan never re-offers a settled record");
  assert.strictEqual(settled.gate_escalated_to, "task-gate-parked-a-run1-deadbeef");
  assert.strictEqual(settled.gate_demoted, true);
  assert.match(settled.gate_reason, /re-offered 3 time\(s\)/);
  assert.deepStrictEqual(t.marks.map((m) => m.gate_state), ["blocked"], "the only stamp is the settled one");
  assert.strictEqual(status.gates.blocked, 1);
  assert.deepStrictEqual(status.gating, [], "the slot is freed");
  assert.ok(status.skipped.some((s) => s.id === "task-a"), "and the node cools off like any refused pipeline");
  assert.ok(t.logs.some((l) => /interrupted 3 time\(s\) in a row/.test(l) && /escalating to a person/.test(l)), t.logs.join("\n"));
});

test("re-offer cap: an escalation that could not be filed settles nothing (no stamp) — the journal stays parked, and the next scan offer tries it again", async () => {
  const t = capRun({
    escalateParked: (args, n) => (n === 1 ? { ok: false, reason: "offline — graph unreachable" } : { ok: true, id: "task-gate-parked-z" }),
    offers: ({ calls, marks }) => (marks.some((m) => m.gate_state) ? [] : calls.length === 0 ? [] : [offer({ reoffers: 2, escalate: true })]),
  });
  const status = await t.run;
  assert.strictEqual(t.calls.length, 1, "the pipeline itself is not re-run once the cap is reached");
  assert.strictEqual(t.escalations.length, 2, "retried on the next offer");
  assert.deepStrictEqual(t.escalations.map((e) => e.count), [2, 2]);
  assert.ok(t.logs.some((l) => /escalation could not be filed \(offline — graph unreachable\)/.test(l)), t.logs.join("\n"));
  assert.deepStrictEqual(t.marks.map((m) => m.gate_state), ["blocked"], "the failed filing stamps nothing");
  assert.strictEqual(status.gates.blocked, 1);
});

test("re-offer cap: with no escalateParked dep an `escalate` entry is re-offered as a plain resume — unbounded, as before the cap existed", async () => {
  const marks = [];
  const logs = [];
  const state = { clock: 1_700_000_000_000, ticks: 0 };
  const control = { stopping: false, reason: null, wake: () => {} };
  const calls = [];
  const deps = scanLoopDeps({
    state, control, marks, logs,
    gate: async (entry) => (calls.push(entry), calls.length >= 4 ? ((control.stopping = true), { state: "passed", gates: [], facts: [] }) : EVIDENCE_PENDING),
    pendingGates: async () => (calls.length && !marks.length ? [offer({ reoffers: 99, escalate: true })] : []),
  });
  await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000 }, deps, control });
  assert.strictEqual(calls.length, 4);
  assert.ok(calls.slice(1).every((c) => c.resumed === true));
  assert.deepStrictEqual(marks.map((m) => m.gate_state), ["passed"]);
});

test("the resume scan reads back what the run journal, the pipeline lease log and the worker status files actually store", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-resume-"));
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const stageProjection = require("../lib/shell/stage-projection.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "11111111-2222-3333-4444-555555555555";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, {
    run_id: runId, node_id: "task-orphan", state: "done", terminal_state: "resolved", terminal_enforced: true, created_at: new Date().toISOString(), gate_factory: "factory-test",
  });
  const alive = (pid) => pid === process.pid;
  const ownerLive = (owner) => workLoop.readWorkerStatuses(home, { alive }).some((w) => w.live && w.worker_id === owner);
  const scan = () => workLoop.openPipelines(stageProjection.openPipelineCandidates(home, dispatchRuns.readRunRecords(home)), { ownerLive, factory: "factory-test", terminalStates: dispatchRuns.TERMINAL_STATES });
  // Never started (a gate-armed dispatch, no lease, no journal): owed, adopted.
  assert.deepStrictEqual(scan().map((o) => [o.node_id, o.stage]), [["task-orphan", null]]);

  // A worker whose pid is gone claimed it: STALE, never running (the same
  // reading `spor work --status` gives an operator) — adopted.
  workLoop.writeWorkerStatus(home, { worker_id: "dead", pid: 999999, started_at: new Date().toISOString(), updated_at: new Date().toISOString(), active: [], gating: [] });
  const dead = dispatchRuns.claimPipeline(home, runId, { workerId: "dead", factory: "factory-test", ownerLive });
  assert.strictEqual(dead.ok, true, dead.refused);
  assert.deepStrictEqual(scan().map((o) => o.node_id), ["task-orphan"]);
  // …a LIVE worker takes it over (the dead owner's claim is open), and then it
  // is that worker's: the scan skips it.
  workLoop.writeWorkerStatus(home, { worker_id: "live", pid: process.pid, started_ticks: dispatchRuns.processStartTicks(process.pid), started_at: new Date().toISOString(), updated_at: new Date().toISOString(), active: [], gating: [] });
  const live = dispatchRuns.claimPipeline(home, runId, { workerId: "live", factory: "factory-test", ownerLive });
  assert.strictEqual(live.ok, true, live.refused);
  assert.deepStrictEqual(scan(), [], "a pipeline a live worker holds is not an orphan");
  assert.match(dispatchRuns.claimPipeline(home, runId, { workerId: "third", ownerLive }).refused, /being gated right now by worker live/);
  // …released by a yield: open again at once.
  assert.strictEqual(dispatchRuns.releasePipeline(home, runId, live.token).ok, true);
  assert.deepStrictEqual(scan().map((o) => o.node_id), ["task-orphan"]);
  // …and once a pipeline settles, the stamp takes it out of the scan for good.
  assert.ok(dispatchRuns.stampGateState(home, runId, { gate_state: "passed", gate_at: new Date().toISOString() }));
  assert.deepStrictEqual(scan(), []);
  assert.strictEqual(dispatchRuns.stampGateState(home, "no-such-run", { gate_state: "passed" }), null);

  // A SETTLED verdict is final for this run. Two workers can, in a narrow
  // window, both adopt one pipeline; without this the loser's later `passed`
  // would overwrite the winner's refusal — a refusal laundered into an
  // approval, the one direction this feature must never fail in.
  const refused = dispatchRuns.stampGateState(home, runId, { gate_state: "failed", gate_reason: "the suite fails" });
  assert.strictEqual(refused.gate_state, "passed", "the settled verdict stands");
  assert.strictEqual(refused.gate_reason, undefined);
  assert.strictEqual(dispatchRuns.stampGateState(home, runId, { terminal_state: "failed" }), null, "a patch with nothing of its own writes nothing at all");
  // A record the pruner removes takes its journals and its lease log with it.
  assert.ok(fs.existsSync(stageProjection.pipelineLogPath(home, { run_id: runId })));
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-orphan", state: "done", created_at: "2000-01-01T00:00:00Z", finished_at: "2000-01-01T00:00:00Z" });
  dispatchRuns.pruneRuns(home, { maxAgeMs: 1 });
  assert.ok(!fs.existsSync(stageProjection.pipelineLogPath(home, { run_id: runId })));
});

test("a gate stamp only ever writes its own namespace, and survives the writers that own the record", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-stamp-"));
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "22222222-3333-4444-5555-666666666666";
  const paths = dispatchRuns.runPaths(home, runId);
  const base = { run_id: runId, node_id: "task-x", state: "done", terminal_state: "resolved", terminal_enforced: true, contract_pending: true };
  dispatchRuns.atomicJson(paths.record, base);

  // The process and outcome dimensions (§8) are not reachable from a gate
  // stamp, whatever a caller passes.
  const stamped = dispatchRuns.stampGateState(home, runId, { gate_state: "running", gate_worker: "w1", terminal_state: "failed", state: "vanished" });
  assert.deepStrictEqual(
    [stamped.terminal_state, stamped.state, stamped.gate_state, stamped.gate_worker],
    ["resolved", "done", "running", "w1"]
  );

  // …and the reverse: a supervised record goes terminal carrying a PROVISIONAL
  // `contract_pending` outcome, and the loop harvests (and starts gating) it
  // once the contract grace elapses. The supervisor's own later write comes
  // from an IN-MEMORY copy that predates the stamp, so without carrying the
  // namespace across it would silently erase the gate verdict this feature
  // promises is durable.
  const handle = { paths, record: { ...base } };
  dispatchRuns.updateRun(handle, { terminal_note: "verified on the graph", contract_pending: false });
  const after = dispatchRuns.readJson(paths.record);
  assert.strictEqual(after.contract_pending, false, "the supervisor's own patch still lands");
  assert.strictEqual(after.gate_state, "running", "and the out-of-band gate stamp survives it");
  assert.strictEqual(after.gate_worker, "w1");
});

// `carryGateFields` closes the ordinary ordering, but neither writer holds a
// lock: a supervisor that READ before a settle and RENAMED after it reverts the
// verdict to whatever its stale copy held. The consequence is bounded (the gate
// FACTS and the graph demotion have already landed, so a revert costs a re-run,
// not correctness) — and a verify-and-reapply pass closes it in practice.
test("a settle that gets clobbered by a concurrent whole-record write is re-applied, and yields to a real verdict", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-race-"));
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "33333333-4444-5555-6666-777777777777";
  const paths = dispatchRuns.runPaths(home, runId);
  const base = { run_id: runId, node_id: "task-x", state: "done", terminal_state: "resolved", terminal_enforced: true, gate_state: "running" };
  // A supervisor whose rename straddles the settle: it puts its own stale copy
  // back on disk, reverting the verdict to `running`.
  const clobber = (extra = {}) => dispatchRuns.atomicJson(paths.record, { ...base, gate_state: "running", ...extra });

  dispatchRuns.atomicJson(paths.record, base);
  let reads = 0;
  const flaky = (file) => {
    reads += 1;
    if (reads === 1) {
      clobber({ terminal_note: "the supervisor's stale copy" });
      return dispatchRuns.readJson(file);
    }
    return dispatchRuns.readJson(file);
  };
  const settled = dispatchRuns.stampGateState(home, runId, { gate_state: "failed", gate_reason: "the suite fails" }, { readBack: flaky });
  assert.strictEqual(settled.gate_state, "failed");
  assert.strictEqual(reads, 2, "the clobbered write is noticed and re-applied, then verified");
  const onDisk = dispatchRuns.readJson(paths.record);
  assert.strictEqual(onDisk.gate_state, "failed", "the verdict is what is on disk");
  assert.strictEqual(onDisk.terminal_note, "the supervisor's stale copy", "and the supervisor's own write is not undone");

  // Retries are BOUNDED — a permanently contended file must not spin.
  dispatchRuns.atomicJson(paths.record, base);
  let spins = 0;
  const never = (file) => {
    spins += 1;
    clobber();
    return dispatchRuns.readJson(file);
  };
  dispatchRuns.stampGateState(home, runId, { gate_state: "failed" }, { verifyAttempts: 2, readBack: never });
  assert.strictEqual(spins, 2, "it gives up rather than spinning; the resume scan re-offers the run");

  // And if the clobber was ANOTHER worker legitimately settling first, the
  // retry yields to that verdict instead of fighting for the last word.
  dispatchRuns.atomicJson(paths.record, base);
  const raced = (file) => {
    dispatchRuns.atomicJson(paths.record, { ...base, gate_state: "blocked" }); // the other worker lands
    return dispatchRuns.readJson(file);
  };
  const yielded = dispatchRuns.stampGateState(home, runId, { gate_state: "failed" }, { readBack: raced });
  assert.strictEqual(yielded.gate_state, "blocked", "a settled verdict is final, whoever wrote it");
  assert.strictEqual(dispatchRuns.readJson(paths.record).gate_state, "blocked");
});

// ------------------------------------------- the approval oracle + gate ids --

const sporCli = require("../bin/spor.js");
const { loadConfig } = require("../lib/config.js");

// The approval item is read for ONE thing: a live resolving edge. Every other
// terminal status is a refusal — the dispatch guard's "is this resolved?"
// reading counts `closed`/`superseded`/`abandoned` as resolved, which is right
// for "would dispatching this redo finished work" and exactly backwards here.
test("an approval item approves ONLY on a resolving edge — every other terminal status is a refusal", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-approve-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const write = (id, front, body = "Body.") =>
    fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-08-26\n---\n${body}\n`);
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });

  write("task-approve-open", "type: task\ntitle: Approve the auth change\nsummary: A person must approve the security gate for the auth change before it counts as done.\nstatus: open\nrequires: [human]\n");
  assert.deepStrictEqual(await sporCli.gateApprovalState(cfg, "task-approve-open"), { state: "pending" });
  assert.deepStrictEqual(await sporCli.gateApprovalState(cfg, "task-approve-missing"), { state: "pending" });

  // Dismissed, not approved — the status the old hand-written reject set missed.
  for (const status of ["abandoned", "closed", "superseded"]) {
    write("task-approve-x", `type: task\ntitle: Approve the auth change\nsummary: A person must approve the security gate for the auth change before it counts as done.\nstatus: ${status}\n`);
    assert.strictEqual((await sporCli.gateApprovalState(cfg, "task-approve-x")).state, "rejected", `status ${status} is not an approval`);
  }

  // A resolver pointing at it IS the approval.
  write("task-approve-y", "type: task\ntitle: Approve the auth change\nsummary: A person must approve the security gate for the auth change before it counts as done.\nstatus: open\n");
  write(
    "dec-approved-it",
    "type: decision\ntitle: Approved the security gate\nsummary: Approved the security gate on the auth change after reading the diff and the threat model.\nstatus: accepted\nedges:\n  - {type: resolves, to: task-approve-y}\n"
  );
  const approved = await sporCli.gateApprovalState(cfg, "task-approve-y");
  assert.strictEqual(approved.state, "approved");
  assert.strictEqual(approved.by, "dec-approved-it");
});

// task-spor-gate-changes-requested-fix-cycle: the sign-off door's request
// for changes is a refusal status PLUS the `signoff_verdict`/`signoff_decision`
// stamps, backed by a decision carrying the note. A stamp the decision does not
// back reads as the refusal the status says.
test("an abandoned approval stamped changes_requested reads as a request for changes, with the decision's note", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-approve-cr-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const write = (id, front, body = "Body.") =>
    fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-10-12\n---\n${body}\n`);
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  const item = (id, stamps) => write(id, `type: task\ntitle: Approve the auth change\nsummary: A person must approve the security gate for the auth change before it counts as done.\nstatus: abandoned\n${stamps}`);
  const decision = (id, to, verdict = "verdict: changes_requested\n") =>
    write(id, `type: decision\ntitle: Changes requested on the signoff gate\nsummary: A person requested changes on the candidate at the signoff human gate from the workspace sign-off card.\nstatus: settled\n${verdict}edges:\n  - {type: relates-to, to: ${to}}\n`,
      "person-a chose **request changes**.\n\nAttestation (as checked):\n\n> I read the diff.\n\nNote:\n\n> Rename the flag.\n> \n> Add a test for expiry.\n\nThe approval item is set abandoned.");

  item("task-approve-cr", "signoff_verdict: changes_requested\nsignoff_decision: dec-signoff-cr\n");
  decision("dec-signoff-cr", "task-approve-cr");
  const read = await sporCli.gateApprovalState(cfg, "task-approve-cr");
  assert.strictEqual(read.state, "changes_requested");
  assert.strictEqual(read.decision, "dec-signoff-cr");
  assert.strictEqual(read.note, "Rename the flag.\n\nAdd a test for expiry.");
  const verdict = gateRunner.approvalVerdict(read, { id: "task-approve-cr", head: "h" });
  assert.strictEqual(verdict.passed, false);
  assert.ok(!verdict.noRetry, "a request for changes is retryable");
  assert.strictEqual(verdict.escalatedTo, undefined, "nothing is escalated while the request may still be reworked");
  assert.strictEqual(verdict.changesRequested.approval, "task-approve-cr", "the cycle loop escalates to the approval item only when the request settles");

  // The stamp alone is not a request for changes.
  item("task-approve-nodec", "signoff_verdict: changes_requested\nsignoff_decision: dec-signoff-missing\n");
  assert.strictEqual((await sporCli.gateApprovalState(cfg, "task-approve-nodec")).state, "rejected");
  item("task-approve-noverdict", "signoff_verdict: changes_requested\nsignoff_decision: dec-signoff-noverdict\n");
  decision("dec-signoff-noverdict", "task-approve-noverdict", "");
  assert.strictEqual((await sporCli.gateApprovalState(cfg, "task-approve-noverdict")).state, "rejected");
  item("task-approve-elsewhere", "signoff_verdict: changes_requested\nsignoff_decision: dec-signoff-cr\n");
  assert.strictEqual((await sporCli.gateApprovalState(cfg, "task-approve-elsewhere")).state, "rejected", "a decision about another item does not back the stamp");
  // A decision linked by any edge but relates-to does not back the stamp.
  item("task-approve-wrongedge", "signoff_verdict: changes_requested\nsignoff_decision: dec-signoff-wrongedge\n");
  write("dec-signoff-wrongedge", "type: decision\ntitle: Changes requested on the signoff gate\nsummary: A person requested changes on the candidate at the signoff human gate from the workspace sign-off card.\nstatus: settled\nverdict: changes_requested\nedges:\n  - {type: blocks, to: task-approve-wrongedge}\n", "Note:\n\n> Rename the flag.");
  assert.strictEqual((await sporCli.gateApprovalState(cfg, "task-approve-wrongedge")).state, "rejected");
  // A decision a dispatched agent wrote is not a person's answer: the refusal stands.
  item("task-approve-byagent", "signoff_verdict: changes_requested\nsignoff_decision: dec-signoff-byagent\n");
  write("dec-signoff-byagent", "type: decision\ntitle: Changes requested on the signoff gate\nsummary: A person requested changes on the candidate at the signoff human gate from the workspace sign-off card.\nstatus: settled\nverdict: changes_requested\nauthored_by_agent: agent-impl\nedges:\n  - {type: relates-to, to: task-approve-byagent}\n", "Note:\n\n> Rename the flag.");
  assert.strictEqual((await sporCli.gateApprovalState(cfg, "task-approve-byagent")).state, "rejected");
  // An open item with the stamp is still pending (the status is the signal).
  write("task-approve-open-cr", "type: task\ntitle: Approve the auth change\nsummary: A person must approve the security gate for the auth change before it counts as done.\nstatus: open\nsignoff_verdict: changes_requested\nsignoff_decision: dec-signoff-cr\n");
  assert.strictEqual((await sporCli.gateApprovalState(cfg, "task-approve-open-cr")).state, "pending");
});

// issue-spor-factory-rename-strands-pipelines: a factory rename is modeled
// the same way any other node rename is (GRAPH.md's `supersedes` edge) — the
// operator writes a NEW factory node with a `supersedes` edge to the old one
// and retires it. `loadFactoryDefinition` walks that chain from the current
// node so `spor work`'s resume scan can treat pipelines started under an old
// id as this factory's own (see openPipelines' `factoryAliases`).
test("loadFactoryDefinition walks a factory's supersedes chain into factory.renamedFrom", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-factory-rename-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const write = (id, front, body = "Body.") =>
    fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-08-26\n---\n${body}\n`);
  const payload = { gates: [{ id: "acceptance", kind: "command", command: "npm test" }] };
  const factoryBody = ["```json", JSON.stringify(payload, null, 2), "```"].join("\n");

  // A factory with no rename history: byte-identical (no `renamedFrom` key).
  write("factory-plain", "type: factory\ntitle: A plain factory\nsummary: A factory with no rename history.\nstatus: active\n", factoryBody);
  const plain = await sporCli.loadFactoryDefinition(cfg, "factory-plain");
  assert.ok(plain.factory, plain.errors.join("; "));
  assert.strictEqual(plain.factory.renamedFrom, undefined);

  // One rename: factory-new supersedes factory-old.
  write("factory-old", "type: factory\ntitle: The old factory\nsummary: The factory before it was renamed.\nstatus: retired\n", factoryBody);
  write(
    "factory-new",
    "type: factory\ntitle: The renamed factory\nsummary: The factory after it was renamed from factory-old.\nstatus: active\nedges:\n  - {type: supersedes, to: factory-old}\n",
    factoryBody
  );
  const renamed = await sporCli.loadFactoryDefinition(cfg, "factory-new");
  assert.ok(renamed.factory, renamed.errors.join("; "));
  assert.deepStrictEqual(renamed.factory.renamedFrom, ["factory-old"]);

  // A second rename: factory-newest supersedes factory-new, which still
  // supersedes factory-old — both prior ids are in the chain.
  write(
    "factory-newest",
    "type: factory\ntitle: The twice-renamed factory\nsummary: The factory after a second rename, from factory-new.\nstatus: active\nedges:\n  - {type: supersedes, to: factory-new}\n",
    factoryBody
  );
  const twice = await sporCli.loadFactoryDefinition(cfg, "factory-newest");
  assert.ok(twice.factory, twice.errors.join("; "));
  assert.deepStrictEqual(twice.factory.renamedFrom, ["factory-new", "factory-old"]);

  // A `supersedes` edge onto a non-factory node is not a rename hop — it is
  // recorded as a prior id (the node it superseded genuinely existed under
  // that id) but the walk does not chase its own edges as if they were a
  // factory's.
  write("task-unrelated", "type: task\ntitle: An unrelated superseded task\nsummary: Some other node this same id once superseded, unrelated to factories.\nstatus: done\nedges:\n  - {type: supersedes, to: factory-old}\n");
  write(
    "factory-odd",
    "type: factory\ntitle: A factory that supersedes a non-factory node\nsummary: Exercises the type guard on the supersedes walk.\nstatus: active\nedges:\n  - {type: supersedes, to: task-unrelated}\n",
    factoryBody
  );
  const odd = await sporCli.loadFactoryDefinition(cfg, "factory-odd");
  assert.ok(odd.factory, odd.errors.join("; "));
  assert.deepStrictEqual(odd.factory.renamedFrom, ["task-unrelated"], "the non-factory hop itself is recorded, its own edges are not chased");
});

// task-spor-work-reload-factory-definition-per-pass: a per-pass reload names
// which revision of the factory node it just read, so `spor work --status`
// can say which one is judging (and, on a rejected edit, which one it kept
// enforcing instead). The revision is the node's own git blob sha — content-
// addressed, so an unchanged re-read is the SAME revision, a real edit is a
// different one, and — crucially — a REJECTED edit (retired, wrong type,
// malformed payload) still reports the revision it tried and failed to load,
// since the reload dep needs that to log which edit it rejected.
test("loadFactoryDefinition names the node's own revision, stable on a no-op re-read, changed on an edit, and reported even when the edit is rejected", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-factory-revision-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const write = (id, front, body = "Body.") =>
    fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-09-05\n---\n${body}\n`);
  const factoryBody = (payload) => ["```json", JSON.stringify(payload, null, 2), "```"].join("\n");
  const plainBody = factoryBody({ gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });

  write("factory-rev", "type: factory\ntitle: A factory\nsummary: Exercises the revision stamp.\nstatus: active\n", plainBody);
  const first = await sporCli.loadFactoryDefinition(cfg, "factory-rev");
  assert.ok(first.factory, first.errors.join("; "));
  assert.match(first.revision, /^[0-9a-f]{40}$/);
  assert.strictEqual(first.factory.revision, first.revision, "the same stamp is named on the returned factory object");

  // Re-reading unchanged content is the SAME revision — a poll that changed
  // nothing must not read as an edit.
  const reread = await sporCli.loadFactoryDefinition(cfg, "factory-rev");
  assert.strictEqual(reread.revision, first.revision);

  // A gate knob edit (the exact shape this task exists for — reruns, isolate,
  // serialize) changes the revision.
  const editedBody = factoryBody({ gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 1 }] });
  write("factory-rev", "type: factory\ntitle: A factory\nsummary: Exercises the revision stamp.\nstatus: active\n", editedBody);
  const edited = await sporCli.loadFactoryDefinition(cfg, "factory-rev");
  assert.ok(edited.factory, edited.errors.join("; "));
  assert.notStrictEqual(edited.revision, first.revision);
  assert.strictEqual(edited.factory.gates[0].reruns, 1);

  // An edit into an INVALID state (here: retired) still names the revision it
  // tried and failed to load, distinct from every valid one above.
  write("factory-rev", "type: factory\ntitle: A factory\nsummary: Exercises the revision stamp.\nstatus: retired\n", plainBody);
  const retired = await sporCli.loadFactoryDefinition(cfg, "factory-rev");
  assert.strictEqual(retired.factory, null);
  assert.match(retired.revision, /^[0-9a-f]{40}$/);
  assert.notStrictEqual(retired.revision, first.revision);
  assert.notStrictEqual(retired.revision, edited.revision);
});

// The demotion's own write door. Only a claim of COMPLETION is rolled back: a
// gate refuses "this is finished", it never reopens a person's decision to drop
// the work — and it never touches the resolving EDGE, which is the agent's own
// record of what it did and the evidence the escalation asks a person to judge.
test("a refused item's COMPLETION status is rolled back — and nothing else is", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-demote-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const write = (id, status, extra = "") =>
    fs.writeFileSync(
      path.join(nodes, `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: ${status}\n${extra}date: 2026-08-26\n---\n\nBody.\n`
    );
  const statusOf = (id) => /^status: (.+)$/m.exec(fs.readFileSync(path.join(nodes, `${id}.md`), "utf8"))[1];

  // The whole point: the run wrote a resolver, so the graph reads DONE. The
  // gate refused it, and the graph must stop saying so.
  write("task-done", "done");
  fs.writeFileSync(
    path.join(nodes, "dec-resolver.md"),
    "---\nid: dec-resolver\ntype: decision\ntitle: Added bounded retry\nsummary: Added bounded retry with backoff to the sync worker, so a transient failure retries instead of dropping.\ndate: 2026-08-26\nedges:\n  - {type: resolves, to: task-done}\n---\n\nBody.\n"
  );
  const demoted = await sporCli.gateDemoteItem(cfg, "task-done", { blockerId: "task-gate-acceptance" });
  assert.strictEqual(demoted.ok, true);
  assert.strictEqual(demoted.demoted, true);
  assert.match(demoted.note, /task-done rolled back done -> open; task-gate-acceptance now blocks task-done/);
  assert.strictEqual(statusOf("task-done"), "open");
  assert.ok(fs.existsSync(path.join(nodes, "dec-resolver.md")), "the resolver node is left standing — it is the evidence, not the verdict");
  assert.match(fs.readFileSync(path.join(nodes, "dec-resolver.md"), "utf8"), /type: resolves/, "and its edge is never retracted (this client has no edge-removal door)");

  // Nothing to roll back: the ordinary local-mode case, where the run only ever
  // `reported` and the item never left the queue at all.
  write("task-open", "open");
  const open = await sporCli.gateDemoteItem(cfg, "task-open", { blockerId: "task-gate-acceptance" });
  assert.deepStrictEqual([open.ok, open.demoted], [true, false]);
  assert.match(open.note, /not a claim of completion/, "a do-nothing demotion still SAYS so — a silent one reads exactly like a working one");
  assert.strictEqual(statusOf("task-open"), "open");

  // A person's decision to DROP the work is not a claim of completion.
  write("task-abandoned", "abandoned");
  const abandoned = await sporCli.gateDemoteItem(cfg, "task-abandoned", { blockerId: "task-gate-acceptance" });
  assert.deepStrictEqual([abandoned.ok, abandoned.demoted], [true, false], "a gate never reopens what a person deliberately dropped");
  assert.strictEqual(statusOf("task-abandoned"), "abandoned");

  // And a node it cannot read is a reported failure, not a silent no-op.
  const missing = await sporCli.gateDemoteItem(cfg, "task-nope", { blockerId: "task-gate-acceptance" });
  assert.strictEqual(missing.ok, false);
  assert.match(missing.reason, /could not be re-read/);

  // The escalation write can fail (an offline graph, an id collision) — and
  // then there is NO demotion: every caller withholds it until the item that
  // blocks the work exists (task-spor-gate-escalation-demote-atomic,
  // issue-spor-integration-settle-escalate-demote-race), and the door itself
  // refuses a blockerless call rather than rolling an item back into
  // open-agent-ready-unblocked with its resolver standing.
  write("task-done-2", "done");
  fs.writeFileSync(
    path.join(nodes, "dec-resolver-2.md"),
    "---\nid: dec-resolver-2\ntype: decision\ntitle: Added bounded retry again\nsummary: Added bounded retry with backoff to the second sync worker, so a transient failure retries instead of dropping.\ndate: 2026-08-26\nedges:\n  - {type: resolves, to: task-done-2}\n---\n\nBody.\n"
  );
  const unblocked = await sporCli.gateDemoteItem(cfg, "task-done-2");
  assert.strictEqual(unblocked.ok, false, "a demotion with nothing to block the item is refused, not performed");
  assert.match(unblocked.reason, /nothing blocks task-done-2 — a demotion is refused/);
  assert.strictEqual(statusOf("task-done-2"), "done", "the status is left exactly as the run left it");
});

// issue-spor-regate-resume-demote-reflips-resolved-item: a re-judge replays the
// escalate/demote pair; if a person already closed the escalation and marked
// the item done, the demotion must not re-open it.
test("a demotion behind an already-closed escalation leaves the resolved item alone", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-demote-closed-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const doc = (id, type, status, extra = "") =>
    fs.writeFileSync(
      path.join(nodes, `${id}.md`),
      `---\nid: ${id}\ntype: ${type}\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\n${status ? `status: ${status}\n` : ""}${extra}date: 2026-08-26\n---\n\nBody.\n`
    );
  const statusOf = (id) => /^status: (.+)$/m.exec(fs.readFileSync(path.join(nodes, `${id}.md`), "utf8"))[1];
  doc("task-done", "task", "done");
  doc("dec-resolver", "decision", null, "edges:\n  - {type: resolves, to: task-done}\n");

  doc("task-esc-closed", "task", "done", "edges:\n  - {type: blocks, to: task-done}\n");
  const closed = await sporCli.gateDemoteItem(cfg, "task-done", { blockerId: "task-esc-closed" });
  assert.deepStrictEqual([closed.ok, closed.demoted], [true, false]);
  assert.match(closed.note, /already closed/);
  assert.strictEqual(statusOf("task-done"), "done", "a person's resolution is not re-flipped");

  doc("task-esc-live", "task", "open", "edges:\n  - {type: blocks, to: task-done}\n");
  const live = await sporCli.gateDemoteItem(cfg, "task-done", { blockerId: "task-esc-live" });
  assert.strictEqual(live.demoted, true);
  assert.strictEqual(statusOf("task-done"), "open");
});

// issue-spor-gate-escalation-demote-status-rollback-not-applied: every other
// pipeline test above wires `demote` as a mock that records what it was CALLED
// with, never what actually happened to the graph — so a bug where the pipeline
// reports a rollback that never persisted would pass every one of them. This is
// the one test that runs the pipeline's refusal through the REAL production
// door (gateDemoteItem -> gateWriteStatus -> setStatusLocal) against a real
// local nodes dir, and re-reads the file afterward instead of trusting the
// pipeline's own verdict about itself.
test("runGatePipeline's reported rollback actually lands on disk — the real demote door, not a mock", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-demote-real-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const write = (id, status) =>
    fs.writeFileSync(
      path.join(nodes, `${id}.md`),
      `---\nid: ${id}\ntype: task\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: ${status}\ndate: 2026-08-26\n---\n\nBody.\n`
    );
  const statusOf = (id) => /^status: (.+)$/m.exec(fs.readFileSync(path.join(nodes, `${id}.md`), "utf8"))[1];

  // The graph already reads the run as finished, exactly as §10.7 describes:
  // the gate runs after the resolver landed.
  write("task-demo", "done");
  fs.writeFileSync(
    path.join(nodes, "dec-resolver.md"),
    "---\nid: dec-resolver\ntype: decision\ntitle: Added bounded retry\nsummary: Added bounded retry with backoff to the sync worker, so a transient failure retries instead of dropping.\ndate: 2026-08-26\nedges:\n  - {type: resolves, to: task-demo}\n---\n\nBody.\n"
  );

  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps: fakeDeps, seen } = fakes({ suite: () => ({ ok: false, code: 1, output: "1 failing\n  the sync worker drops records\n" }) });
  const deps = {
    ...fakeDeps,
    // Only `demote` is real. `escalate` stays the fakes() default (which
    // already returns `task-gate-acceptance`, a blocker id gateDemoteItem
    // requires) — the escalation write's own reliability is a separate
    // concern from whether a SUCCESSFUL escalation's demotion persists.
    demote: ({ blockerId }) => sporCli.gateDemoteItem(cfg, ITEM.node_id, { blockerId }),
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(res.escalated_to, "task-gate-acceptance");
  assert.strictEqual(res.demoted, true, "the pipeline must claim the demotion only when it actually landed");
  assert.strictEqual(
    statusOf("task-demo"),
    "open",
    "and the on-disk graph must actually say so — a pipeline that CLAIMS a rollback that never persisted is exactly issue-spor-gate-escalation-demote-status-rollback-not-applied"
  );
  assert.ok(fs.existsSync(path.join(nodes, "dec-resolver.md")), "the resolver is evidence, not the verdict — it is left standing, never retracted");
});

// task-spor-gate-pipeline-test-real-escalate-write: ba65bee proved the
// pipeline's DEMOTION lands via the real door; nothing did the same for the
// other half of a refusal — the ESCALATION itself. Every other pipeline test
// (including the demote one above) wires `deps.escalate` as a mock that hands
// back a fixed id, so a bug in the real door — buildGateWorkNode/writeGateNode
// landing the wrong shape, dropping the `blocks` edge, or stamping the wrong
// repo — would pass every one of them. This wires `deps.escalate` (and the
// `recordFact` its own art-gate-* fact rides on) to the REAL makeGateDeps
// closure against a real local nodes dir, and re-reads what actually landed.
test("runGatePipeline's escalation actually lands on disk with the right shape — the real escalate door, not a mock", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-escalate-real-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });

  // The ITEM's own repo — what `runGateAndIntegration` resolves as
  // `entry.project || ctx.slug` before it ever reaches makeGateDeps
  // (bin/spor.js: "the deps inherit it as their `slug`, so the ESCALATION...
  // [is] filed under the item's repo") — deliberately not the same string a
  // worker's own `--project`/scope token would carry, so a regression that fed
  // the worker's scope through instead would show up as a mismatch below.
  const itemRepo = "spor-server";
  const item = { node_id: "task-demo", run_id: "run-abcdef12", project: itemRepo };

  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps: fakeDeps } = fakes({ suite: () => ({ ok: false, code: 1, output: "1 failing\n  the sync worker drops records\n" }) });
  // Only `escalate` and `recordFact` are real — the same scoping the demote
  // test above uses for `demote`: the reliability of the OTHER doors (review,
  // fix, the test-lane/approval filers, demote itself) is a separate concern
  // from whether a filed escalation's own write actually lands.
  const realDeps = sporCli.makeGateDeps(cfg, { entry: item, factory, slug: itemRepo, log: () => {}, warn: () => {} });
  const deps = { ...fakeDeps, escalate: realDeps.escalate, recordFact: realDeps.recordFact };

  const res = await gateRunner.runGatePipeline({ item, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.ok(res.escalated_to, "the pipeline must report the real escalation id it actually filed, not fall through to no escalation");

  const escFile = path.join(nodes, `${res.escalated_to}.md`);
  assert.ok(fs.existsSync(escFile), `the escalation node the pipeline reports (${res.escalated_to}) must actually be on disk`);
  const escMd = fs.readFileSync(escFile, "utf8");
  assert.match(escMd, /^requires: \[human\]$/m, "an escalation is a needs-human item — no worker (this one included) can ever claim it");
  assert.match(escMd, new RegExp(`- \\{type: blocks, to: ${item.node_id}\\}`), "the escalation `blocks` the work item — the fail-closed half of §10.7");
  assert.match(escMd, new RegExp(`^project: ${itemRepo}$`, "m"), "filed under the ITEM's own repo, not the worker's scope token (WORKERS.md §10.7)");

  // The gate's own art-gate-* fact carries a `relates-to` edge onto the
  // escalation it filed (buildGateFact) — the two records are linked, not two
  // islands a person has to cross-reference by hand.
  const factFiles = fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-acceptance-"));
  assert.strictEqual(factFiles.length, 1, "one gate fact for the one gate that ran");
  const factMd = fs.readFileSync(path.join(nodes, factFiles[0]), "utf8");
  assert.match(factMd, new RegExp(`- \\{type: relates-to, to: ${res.escalated_to}\\}`), "the fact records which escalation it filed");

  // Re-running the same refusal must not double-file it: writeGateNode's
  // deterministic id plus its same-content skip makes this idempotent, the
  // same guarantee gateDemoteItem's read-before-write gives the demotion.
  const res2 = await gateRunner.runGatePipeline({ item, factory, deps });
  assert.strictEqual(res2.escalated_to, res.escalated_to, "the same refusal re-escalates to the SAME node, never a second one");
  const escalationFiles = fs.readdirSync(nodes).filter((f) => f.startsWith("task-gate-acceptance-"));
  assert.strictEqual(escalationFiles.length, 1, "idempotent — no second escalation node for the identical refusal");
});

test("escalateParkedPipeline (the re-offer cap's real door): files a requires:human item that blocks the work item and names the reason, demotes the item, and is idempotent per (run, attempt, reason)", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-parked-cap-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  fs.writeFileSync(path.join(nodes, "task-stuck.md"), "---\nid: task-stuck\ntype: task\ntitle: Stuck\nsummary: A work item whose gate pipeline keeps interrupting on the same reason.\nstatus: done\ndate: 2026-09-27\n---\n\nBody.\n");
  const args = { run_id: "run-abcdef123456", node_id: "task-stuck", project: "spor", reason: "flake occurrence evidence is pending graph publication", count: 10, record: { run_id: "run-abcdef123456", node_id: "task-stuck" } };
  const res = await sporCli.escalateParkedPipeline(cfg, args);
  assert.strictEqual(res.ok, true, JSON.stringify(res));
  assert.match(res.id, /^task-gate-parked-stuck-/);
  assert.strictEqual(res.demoted, true);
  const md = fs.readFileSync(path.join(nodes, `${res.id}.md`), "utf8");
  assert.match(md, /requires: \[human\]/);
  assert.match(md, /\{type: blocks, to: task-stuck\}/);
  assert.match(md, /flake occurrence evidence is pending graph publication/);
  assert.match(md, /spor work --regate run-abcdef123456/);
  assert.match(fs.readFileSync(path.join(nodes, "task-stuck.md"), "utf8"), /^status: open$/m, "the completion was rolled back");
  const again = await sporCli.escalateParkedPipeline(cfg, args);
  assert.deepStrictEqual([again.ok, again.id], [true, res.id], "the same stuck reason re-files the same node");
  const retried = await sporCli.escalateParkedPipeline(cfg, { ...args, count: 11 });
  assert.deepStrictEqual([retried.ok, retried.id], [true, res.id], "a retry at a higher count is the SAME node, not a refused collision (the count is not in the content)");
  const other = await sporCli.escalateParkedPipeline(cfg, { ...args, reason: "a different stuck reason" });
  assert.notStrictEqual(other.id, res.id, "a different reason is a different escalation");

  // The escalation OWNS the pipeline before it writes for it (review F3): with
  // a run record on this box, it claims the lease like a pipeline run does —
  // refused (nothing filed, `superseded`) while another live worker holds it,
  // taken once that worker released it, and handed back when the filing fails.
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const stageProjection = require("../lib/shell/stage-projection.js");
  const runId = "run-parked-cap-leased";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-stuck", state: "done", terminal_state: "resolved", terminal_enforced: true });
  workLoop.writeWorkerStatus(home, { worker_id: "driver", pid: process.pid, started_ticks: dispatchRuns.processStartTicks(process.pid), started_at: new Date().toISOString(), updated_at: new Date().toISOString(), active: [], gating: [] });
  const driver = dispatchRuns.claimPipeline(home, runId, { workerId: "driver" });
  const leased = { ...args, run_id: runId, worker: "escalator", record: { run_id: runId, node_id: "task-stuck" } };
  const refused = await sporCli.escalateParkedPipeline(cfg, leased, { home });
  assert.deepStrictEqual([refused.ok, refused.superseded], [false, true]);
  assert.match(refused.reason, /being gated right now by worker driver/);
  assert.strictEqual(stageProjection.pipelineLease(home, { run_id: runId }).token, driver.token, "a refused escalation takes nothing");
  dispatchRuns.releasePipeline(home, runId, driver.token);
  const taken = await sporCli.escalateParkedPipeline(cfg, leased, { home, factory: "factory-test" });
  assert.strictEqual(taken.ok, true, JSON.stringify(taken));
  const lease = stageProjection.pipelineLease(home, { run_id: runId });
  assert.deepStrictEqual([lease.worker, lease.factory, lease.released_at], ["escalator", "factory-test", null], "filed: the lease is the escalator's, for the loop's settled stamp");
});

// gatePromoteItem is gateDemoteItem's mirror (task-spor-integration-propose-
// mode): once a PR lands, the completion a park() rolled back is restored.
test("gatePromoteItem restores a demoted item's completion status — the type's own declared value, not a hardcoded 'done'", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-promote-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const write = (id, type, status) =>
    fs.writeFileSync(
      path.join(nodes, `${id}.md`),
      `---\nid: ${id}\ntype: ${type}\ntitle: Something\nsummary: A one-sentence summary that stands on its own for ${id}.\nstatus: ${status}\ndate: 2026-08-26\n---\n\nBody.\n`
    );
  const statusOf = (id) => /^status: (.+)$/m.exec(fs.readFileSync(path.join(nodes, `${id}.md`), "utf8"))[1];

  // The ordinary case: a task park() demoted to 'open' restores to 'done'.
  write("task-parked", "task", "open");
  const promoted = await sporCli.gatePromoteItem(cfg, "task-parked");
  assert.deepStrictEqual([promoted.ok, promoted.restored], [true, true]);
  assert.strictEqual(statusOf("task-parked"), "done");

  // An issue restores to 'resolved', not 'done' — the type's own vocabulary,
  // read through the LOCAL registry.
  write("issue-parked", "issue", "open");
  const issuePromoted = await sporCli.gatePromoteItem(cfg, "issue-parked");
  assert.deepStrictEqual([issuePromoted.ok, issuePromoted.restored], [true, true]);
  assert.strictEqual(statusOf("issue-parked"), "resolved");

  // A node NOT sitting at the demoted status is left alone — a person may
  // have moved on from it since, and there is no way to tell that apart from
  // a bare status field.
  write("task-abandoned", "task", "abandoned");
  const untouched = await sporCli.gatePromoteItem(cfg, "task-abandoned");
  assert.deepStrictEqual([untouched.ok, untouched.restored], [true, false]);
  assert.strictEqual(statusOf("task-abandoned"), "abandoned");

  const missing = await sporCli.gatePromoteItem(cfg, "task-nope");
  assert.strictEqual(missing.ok, false);
});

// The retry-convergence bug an adversarial review caught: checkProposal
// (integration-runner.js) writes the LANDED fact — which carries a `resolves`
// edge onto the tracking item — BEFORE calling `restore`, because
// task-cc-terminal-status-requires-resolver means the resolver has to exist
// before the tracking item's own status can validly flip terminal. That
// means a live resolving edge can exist for a beat (or, if `restore` then
// fails, indefinitely) before the tracking item is genuinely closed. Reading
// that edge as "already settled" (the ordinary gateApprovalState polarity)
// would let a failed restore attempt never retry — checkProposals must key
// its skip decision on the tracking item's own STATUS, and `restoreProposal`
// must close the tracking item even on a retry where gatePromoteItem finds
// the work item ALREADY promoted (restored: false is not nothing-to-do).
test("a proposal whose restore failed once is retried, not permanently stuck — blockerAlreadyClosed reads STATUS, not the resolving edge", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-proposal-retry-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const write = (id, front, body = "Body.") => fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-08-26\n---\n${body}\n`);
  const statusOf = (id) => /^status: (.+)$/m.exec(fs.readFileSync(path.join(nodes, `${id}.md`), "utf8"))[1];

  write("task-proposed", "type: task\ntitle: Add bounded retry\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: open\n");
  write("task-integration-proposed-x", "type: task\ntitle: PR pending review\nsummary: The integration stage opened a PR for task-proposed; it lands automatically once the PR merges.\nstatus: open\nrequires: [human]\n");

  // Simulate exactly what checkProposal does the FIRST time: the landed fact
  // (carrying the resolving edge) lands, but restore fails right after —
  // e.g. a transient write error — so the tracking item's own status never
  // flips. gateWriteStatus/setStatusLocal is the low-level door; write the
  // fact by hand the same way checkProposal's real recordFact dep would.
  write(
    "art-merge-proposed-run1-landed-deadbeef",
    "type: artifact\ntitle: Integration landed\nsummary: The integration stage landed task-proposed via a merged PR.\nedges:\n  - {type: relates-to, to: task-proposed}\n  - {type: resolves, to: task-integration-proposed-x}\n"
  );

  // The resolving edge already exists, but the tracking item's STATUS is
  // still 'open' — blockerAlreadyClosed must say so is NOT closed (unlike the
  // resolving-edge-based gateApprovalState, which would already read
  // "approved" here).
  assert.strictEqual(await sporCli.blockerAlreadyClosed(cfg, "task-integration-proposed-x"), false);
  const approvalState = await sporCli.gateApprovalState(cfg, "task-integration-proposed-x");
  assert.strictEqual(approvalState.state, "approved", "the edge alone WOULD read approved — exactly the false signal blockerAlreadyClosed must not use");

  // A retry pass: restoreProposal must still close the tracking item even
  // though the work item is (in this run) not yet promoted either.
  const first = await sporCli.restoreProposal(cfg, { blockerId: "task-integration-proposed-x", nodeId: "task-proposed" });
  assert.strictEqual(first.ok, true);
  assert.strictEqual(statusOf("task-proposed"), "done");
  assert.strictEqual(statusOf("task-integration-proposed-x"), "done");
  assert.strictEqual(await sporCli.blockerAlreadyClosed(cfg, "task-integration-proposed-x"), true);

  // And the SAME retry-convergence claim for the harder case: the work item
  // was ALREADY promoted by a prior attempt, but that attempt's own close
  // write failed, leaving the tracking item stranded open. gatePromoteItem
  // alone would report `restored: false` here (nothing to promote) — the fix
  // is that restoreProposal closes the tracking item anyway.
  write("task-proposed-2", "type: task\ntitle: Add bounded retry\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: done\n");
  write("task-integration-proposed-y", "type: task\ntitle: PR pending review\nsummary: The integration stage opened a PR for task-proposed-2; it lands automatically once the PR merges.\nstatus: open\nrequires: [human]\n");
  const alreadyPromoted = await sporCli.gatePromoteItem(cfg, "task-proposed-2");
  assert.deepStrictEqual([alreadyPromoted.ok, alreadyPromoted.restored], [true, false], "already at the completion value — nothing for THIS call to promote");
  const second = await sporCli.restoreProposal(cfg, { blockerId: "task-integration-proposed-y", nodeId: "task-proposed-2" });
  assert.strictEqual(second.ok, true);
  assert.strictEqual(statusOf("task-integration-proposed-y"), "done", "closed even though restored:false — this is what makes the retry converge");
});

// The gate's demotion writes through the SAME local door `spor set-status`
// uses. That door reads a type's status enum from two different declaration
// sites — the declarative `status.vocabulary` (task/issue/question) and the
// older `fields.status.enum` (workflow/workflow-run, which declare only that) —
// and reading either one alone silently disarms the check for every type using
// the other.
test("the shared local status door reads BOTH status-enum declaration sites, so neither type family goes unchecked", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-setstatus-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });

  // `task` declares status.vocabulary.
  fs.writeFileSync(
    path.join(nodes, "task-vocab.md"),
    "---\nid: task-vocab\ntype: task\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: open\ndate: 2026-08-26\n---\n\nBody.\n"
  );
  // `workflow-run` declares fields.status.enum and NO status.vocabulary.
  fs.writeFileSync(
    path.join(nodes, "run-enum.md"),
    "---\nid: run-enum\ntype: workflow-run\ntitle: A workflow run\nsummary: One run of the demo workflow, recorded so the status door has a fields.status.enum type to gate.\nstatus: running\ndate: 2026-08-26\n---\n\nBody.\n"
  );

  for (const [id, bogus, good] of [["task-vocab", "totally-bogus", "done"], ["run-enum", "totally-bogus", "succeeded"]]) {
    const refused = sporCli.setStatusLocal(cfg, id, bogus);
    assert.strictEqual(refused.ok, false, `${id}: an off-vocabulary status must be refused, not written`);
    assert.match(refused.reason, /not allowed for type/);
    assert.strictEqual(sporCli.setStatusLocal(cfg, id, good).ok, true, `${id}: and a declared one still lands`);
    assert.match(fs.readFileSync(path.join(nodes, `${id}.md`), "utf8"), new RegExp(`^status: ${good}$`, "m"));
  }

  // Membership is a VERBATIM compare: every declared value is lowercase, so a
  // shouted one is refused rather than passing the check and being written
  // through unchanged.
  assert.strictEqual(sporCli.setStatusLocal(cfg, "task-vocab", "DONE").ok, false);

  // A type that declares neither is unconstrained, exactly as before.
  fs.writeFileSync(
    path.join(nodes, "norm-free.md"),
    "---\nid: norm-free\ntype: norm\ntitle: A norm with no status enum\nsummary: A norm node, whose type declares no status vocabulary at all, so any status value is accepted.\nstatus: active\ndate: 2026-08-26\n---\n\nBody.\n"
  );
  assert.strictEqual(sporCli.setStatusLocal(cfg, "norm-free", "whatever").ok, true);
});

test("a gate-filed WORK NODE is fence-safe and fits the server's body cap", () => {
  const body = [
    "Findings:",
    "",
    "```",
    // A suite tail or a review report can contain its own fence; ours must not
    // close early and spill the rest into the body as prose.
    "```json\n{\"verdict\":\"changes_requested\"}\n```",
    "```",
    "",
    "x".repeat(40000), // unbounded by construction: 20 findings + evidence + cycles
  ].join("\n");
  const md = sporCli.buildGateWorkNode({
    id: "task-gate-demo",
    title: "Gate escalation — demo",
    summary: "A gate refused the demo item and it needs a person.",
    body,
    project: "demo",
    date: "2026-08-26",
    requiresHuman: true,
    edges: [{ type: "relates-to", to: "task-demo" }],
  });
  assert.ok(Buffer.byteLength(md, "utf8") <= 8192, `a node the server would reject wholesale is an escalation nobody is told about (${Buffer.byteLength(md, "utf8")} bytes)`);
  assert.match(md, /^id: task-gate-demo$/m, "the frontmatter survives the trim");
  assert.match(md, /^requires: \[human\]$/m);
  // A newline in a title or summary would truncate the node at the parser.
  const flattened = sporCli.buildGateWorkNode({
    id: "task-gate-demo",
    title: "Gate\nescalation",
    summary: "line one\nline two",
    body: "Body.",
    date: "2026-08-26",
  });
  assert.match(flattened, /^title: Gate escalation$/m);
  assert.match(flattened, /^summary: line one line two$/m);
});

test("a gate-filed id is keyed on the WHOLE triple, so two gates sharing a 24-char prefix cannot collide", () => {
  const a = sporCli.gateIdSuffix("approve", "security-approval-database-migration", "task-x", "run-1");
  const b = sporCli.gateIdSuffix("approve", "security-approval-database-schema", "task-x", "run-1");
  assert.notStrictEqual(a, b, "the readable prefix truncates at 24 chars; the identity must not");
  assert.strictEqual(a, sporCli.gateIdSuffix("approve", "security-approval-database-migration", "task-x", "run-1"), "and it is deterministic");
  assert.notStrictEqual(a, sporCli.gateIdSuffix("escalate", "security-approval-database-migration", "task-x", "run-1"));
  assert.notStrictEqual(a, sporCli.gateIdSuffix("approve", "security-approval-database-migration", "task-y", "run-1"));
  assert.notStrictEqual(a, sporCli.gateIdSuffix("approve", "security-approval-database-migration", "task-x", "run-2"));
  // The FACT id — written on every gate outcome, not just the filed items —
  // carries the same identity: two gates sharing a prefix must not record over
  // each other, which for a pass/fail pair would file the wrong verdict.
  assert.notStrictEqual(
    gateRunner.gateFactId("security-review-database-migration", "task-x", "run-1"),
    gateRunner.gateFactId("security-review-database-schema", "task-x", "run-1")
  );
});

test("writing a gate node twice is one node — but the same id with DIFFERENT content is refused, never adopted", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gatewrite-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const node = (summary) =>
    `---\nid: art-gate-demo-x-abcdef12\ntype: artifact\ntitle: Gate demo\nsummary: ${summary}\ndate: 2026-08-26\n---\n\nBody.\n`;
  const first = await sporCli.writeGateNode(cfg, "art-gate-demo-x-abcdef12", node("The demo gate passed on the change under judgement, and this records it."));
  assert.strictEqual(first.ok, true);
  const again = await sporCli.writeGateNode(cfg, "art-gate-demo-x-abcdef12", node("The demo gate passed on the change under judgement, and this records it."));
  assert.deepStrictEqual([again.ok, again.existing], [true, true]);
  const collision = await sporCli.writeGateNode(cfg, "art-gate-demo-x-abcdef12", node("Something else entirely happened here, and it is not the same fact at all."));
  assert.strictEqual(collision.ok, false, "adopting another gate's node silently is how an approved item passes a gate nobody read");
  assert.match(collision.reason, /already exists with different content/);

  // And a malformed node never reaches the local graph unvalidated.
  const bad = await sporCli.writeGateNode(cfg, "art-gate-bad", "not a node at all");
  assert.strictEqual(bad.ok, false);
});

test("issue-spor-gate-node-refile-date-collision: re-filing the same gate fact across a date boundary no-ops, it does not collide", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gatewrite-date-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const node = (date) =>
    `---\nid: art-gate-demo-y-abcdef12\ntype: artifact\ntitle: Gate demo\nsummary: The demo gate passed on the change under judgement, and this records it.\ndate: ${date}\n---\n\nBody.\n`;
  const first = await sporCli.writeGateNode(cfg, "art-gate-demo-y-abcdef12", node("2026-08-26"));
  assert.strictEqual(first.ok, true);
  // Same fact, minted the next day (a resumed pipeline or a re-gated run
  // picking the same deterministic id back up past midnight) — this must
  // read as the SAME fact, not a collision with different content.
  const nextDay = await sporCli.writeGateNode(cfg, "art-gate-demo-y-abcdef12", node("2026-08-27"));
  assert.deepStrictEqual([nextDay.ok, nextDay.existing], [true, true]);
  // The on-disk node still carries the date it was FIRST written with — a
  // later date-only re-file is a no-op, not an update.
  assert.match(fs.readFileSync(path.join(home, "nodes", "art-gate-demo-y-abcdef12.md"), "utf8"), /date: 2026-08-26/);

  // A genuinely different outcome on a different date is still a real
  // collision — the date normalization must not swallow real drift.
  const realCollision = await sporCli.writeGateNode(
    cfg,
    "art-gate-demo-y-abcdef12",
    `---\nid: art-gate-demo-y-abcdef12\ntype: artifact\ntitle: Gate demo\nsummary: Something else entirely happened here, and it is not the same fact at all.\ndate: 2026-08-27\n---\n\nBody.\n`
  );
  assert.strictEqual(realCollision.ok, false);
  assert.match(realCollision.reason, /already exists with different content/);
});

// The durable half of the resumption above: makeGateDeps keeps the per-gate
// progress in the run's GATE-PROGRESS LOG beside its stage journals
// (lib/shell/stage-projection.js; keyed by the attempt's run key), which is
// what a later worker's makeGateDeps reads back — never on the run record
// (task-spor-run-surfaces-read-stage-journal).
test("makeGateDeps saves gate progress in the run's gate-progress log and reads it back — keyed to the attempt, so a re-gate starts clean; the record carries no ledger", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-progress-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "11111111-2222-3333-4444-555555555555";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, {
    run_id: runId, node_id: "task-p", state: "done", terminal_state: "resolved", terminal_enforced: true,
    created_at: new Date().toISOString(), gate_state: "running", gate_worker: "w1", gate_at: new Date().toISOString(),
  });
  const mk = (attempt) =>
    sporCli.makeGateDeps(cfg, {
      record: { node_id: "task-p", cwd: home },
      entry: { run_id: runId, node_id: "task-p", project: null, ...(attempt > 1 ? { attempt } : {}) },
      factory: { id: "factory-test" }, slug: null, passthrough: {}, warn: () => {}, log: () => {}, stopping: () => false, home,
      dispatch: async () => ({ ok: false, reason: "never" }),
    });
  const gate = { id: "review" };
  const first = mk(1);
  assert.strictEqual(await first.loadGateProgress({ gate }), null, "nothing saved yet");
  const progress = { fixes: 2, attempts: [{ verdict: "failed", detail: "a" }, { verdict: "failed", detail: "b" }], ledger: [{ id: "F1", severity: "blocking", status: "open", blocking: true, summary: "x", opened: 0 }], lastFix: { cycle: 1, runId: null, fromHead: "abc", toHead: null } };
  await first.saveGateProgress({ gate, progress });
  await first.saveGateProgress({ gate: { id: "acceptance" }, progress: { fixes: 0, attempts: [], ledger: [], lastFix: null } });
  const stageProjection = require("../lib/shell/stage-projection.js");
  const onDisk = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(onDisk.gate_progress, undefined, "the record carries no ledger");
  const ledger = stageProjection.latestProgress(home, onDisk);
  assert.strictEqual(ledger.source, "log");
  assert.deepStrictEqual(Object.keys(ledger.stamp.gates).sort(), ["acceptance", "review"], "one entry per gate, both kept");
  assert.strictEqual(ledger.stamp.seq, 2, "one log line per save");
  assert.strictEqual(stageProjection.readProgressLog(home, runId).length, 2);
  assert.strictEqual(onDisk.gate_state, "running", "the verdict fields are untouched");

  // A later worker's deps (same run, same attempt) read it back — and recover
  // the in-flight fix's run id from the stamp the fix closure wrote.
  dispatchRuns.stampGateState(home, runId, { gate_fix_run_id: "fix-run-77" });
  const later = mk(1);
  const back = await later.loadGateProgress({ gate });
  assert.strictEqual(back.fixes, 2);
  assert.deepStrictEqual(back.ledger.map((e) => e.id), ["F1"]);
  assert.strictEqual(back.attempts.length, 2);
  assert.strictEqual(back.lastFix.runId, "fix-run-77", "the fix run id lands on the resumed lastFix");

  // A re-gate is a NEW attempt: it must not inherit the first attempt's cycles.
  assert.strictEqual(await mk(2).loadGateProgress({ gate }), null);
  // A settled record refuses the write (stampGateState's guard) and the dep
  // says so, which the runner logs and survives.
  dispatchRuns.stampGateState(home, runId, { gate_state: "failed" });
  await assert.rejects(() => first.saveGateProgress({ gate, progress }), /could not be updated/);
  fs.rmSync(home, { recursive: true, force: true });
});

// --------------------------------------------------- stop-during-fix-cycle --
// issue-spor-work-stop-abandons-inflight-gates: a fix cycle's own run is
// DETACHED and can be dispatched for up to a day (runMaxMs) before its
// makeGateDeps `fix` closure's awaitGateRun ever gives up on it — so a worker
// stopped while that await is in flight abandons the whole pipeline with no
// record of which child run it left running. The fix stamps `gate_fix_run_id`
// onto the PIPELINE's own run record the moment the fix cycle is dispatched —
// before the long wait, not after — so an interrupted record already names
// the orphan by the time any stop could land.
test("a fix cycle's run id is stamped onto the pipeline's own run BEFORE the long await, not after", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-fix-orphan-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });

  const runId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, {
    run_id: runId, node_id: "task-fix-me", state: "done", terminal_state: "resolved", terminal_enforced: true,
    created_at: new Date().toISOString(), gate_state: "running", gate_worker: "w1", gate_at: new Date().toISOString(),
  });

  const dispatchCalls = [];
  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: home },
    entry: { run_id: runId, node_id: "task-fix-me", project: null },
    factory: { id: "factory-test" },
    slug: null,
    passthrough: {},
    warn: () => {},
    log: () => {},
    runMaxMs: 200, // the fix's own awaitGateRun gives up quickly — nothing here waits on the run terminating
    stopping: () => false,
    home,
    dispatch: async (_cfg, values, positionals) => {
      dispatchCalls.push({ ...values, prompt: positionals[0] });
      // A run record that reads NON-terminal, exactly like a real fix-cycle
      // dispatch's supervised run while its harness is still working — this is
      // what keeps awaitGateRun actually polling (not resolving on its very
      // first check) so there is a real mid-flight window to observe.
      dispatchRuns.atomicJson(dispatchRuns.runPaths(home, "fix-run-orphan").record, {
        run_id: "fix-run-orphan", node_id: "task-fix-me", state: "running", created_at: new Date().toISOString(),
      });
      return { ok: true, run: { run_id: "fix-run-orphan", harness: "fake" } };
    },
    // A plain timer so awaitGateRun's own poll loop can actually reach its
    // (short) deadline instead of hanging the test.
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  });

  const fixOutcome = deps.fix({ gate: { id: "acceptance" }, cycle: 0, findings: [], detail: "the suite fails", evidence: "" });
  // Give the dispatch + stamp their microtasks — this is the moment a stop
  // would land in real life, well before the fix cycle's own run ever
  // terminates: fixOutcome is still pending, its awaitGateRun still polling a
  // run record that reads "running" until the short runMaxMs gives up on it.
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(dispatchCalls.length, "the fix cycle was actually dispatched by this point");

  const midFlight = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(midFlight.gate_fix_run_id, "fix-run-orphan", "the fix cycle's run id lands on the PIPELINE's own run before its await settles");
  assert.ok(midFlight.gate_fix_at, "and it is dated");
  assert.strictEqual(dispatchCalls[0].node, "task-fix-me");
  assert.strictEqual(dispatchCalls[0].force, true);
  // issue-spor-rescue-and-fix-sessions-end-turn-waiting-on-background-job: the
  // fix cycle carries the shared one-turn notice — a fix that backgrounds the
  // suite and ends its turn waiting on it leaves the gate a dirty tree.
  assert.ok(dispatchCalls[0].prompt.endsWith(require("../lib/shell/worker-contract.js").ONE_TURN_NOTICE), "the fix-cycle prompt ends with the one-turn notice");
  assert.match(dispatchCalls[0].prompt, /^The 'acceptance' gate refused your resolution of task-fix-me\.\nthe suite fails\n/);

  // Simulate the stop: work-loop.js's runWorkLoop marks the pipeline's own run
  // interrupted on the way out (lib/shell/work-loop.js, the final `if
  // (status.gating.length)` block) — via the exact same stampGateState door.
  const interrupted = dispatchRuns.stampGateState(home, runId, { gate_state: "interrupted" });
  assert.strictEqual(interrupted.gate_state, "interrupted");
  assert.strictEqual(
    interrupted.gate_fix_run_id,
    "fix-run-orphan",
    "the interrupted record still names the orphaned fix-cycle run — what a restarted 'spor work' or a human ('spor runs') finds it by"
  );

  // Let the fix's own promise settle (a missing run record reads as terminal
  // with no verdict — awaitGateRun does not hang on it) so the test leaves no
  // dangling handle. Its outcome is irrelevant to what this test checks: the
  // stamp above already landed before this point, which is the whole claim.
  await fixOutcome;
});

// issue-spor-auto-route-reaches-fix-cycle-and-rescue-dispatches: a standing
// dispatch.autoRoute reaches EVERY dispatch that passes `node:`, and the gate's
// own fix cycle and rescue lane both do — so a mid-pipeline unsatisfiable
// profile (a lane profile this box lacks) would have handed entry.node_id to a
// fleet host while THIS worker still holds its lease and its gate. Both
// dispatches now carry an explicit "no-auto-route" marker that forces
// cmdDispatch's `autoRoute` to false regardless of the standing config
// (cmdDispatch: `values["no-auto-route"] ? false : ...`, already exercised by
// "dispatch --auto-route: dispatch.autoRoute config arms it, --no-auto-route
// opts one run back out" in dispatch.test.js) — so an unsatisfiable profile
// here stays a refusal the runner escalates, never a hand-off.
test("the gate's fix-cycle and rescue dispatches carry no-auto-route — a standing dispatch.autoRoute never re-routes work this pipeline still holds the lease and gate on", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-no-auto-route-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "nodes", "profile-claude-fable.md"),
    "---\nid: profile-claude-fable\ntype: profile\ntitle: The strong-model rescue profile\nharness: claude-code\nsummary: The strong-model rescue profile.\ndate: 2026-09-05\n---\n\nThe rescue lane's profile.\n"
  );
  // dispatch.autoRoute standing ON, as if the box (or a committed repo
  // .spor.json, dec-spor-auto-route-not-in-repo-forbidden-paths) armed it for
  // ordinary dispatches — the pipeline-internal ones below must not inherit it.
  fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ dispatch: { autoRoute: true } }));
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  assert.strictEqual(cfg.getBool("dispatch.autoRoute", false), true, "the standing config is actually armed for this test");
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-demo", state: "running", created_at: new Date().toISOString() });

  const dispatchCalls = [];
  const factory = { id: "factory-test", rescue: { profile: "profile-claude-fable", attempts: 1, awaitMs: 5000 } };
  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-demo", cwd: home },
    entry: { run_id: runId, node_id: "task-demo", project: null },
    factory,
    slug: null,
    passthrough: {},
    warn: () => {},
    log: () => {},
    stopping: () => false,
    home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async (_cfg, values, positionals) => {
      dispatchCalls.push({ ...values, prompt: positionals[0] });
      // No run record written: `pollWorkRuns` reads a run id it never heard of
      // as immediately terminal ("missing"), so `awaitGateRun` resolves on its
      // first check — nothing here is exercising the run's own outcome.
      return { ok: true, run: { run_id: `run-${dispatchCalls.length}`, harness: "fake" } };
    },
  });

  await deps.fix({ gate: { id: "acceptance" }, cycle: 0, findings: [], detail: "the suite fails", evidence: "" });
  await deps.rescue({
    gate: { id: "acceptance", kind: "command" },
    attempt: 1,
    detail: "the fix cycles are spent",
    evidence: "",
    findings: [],
    attempts: [],
    ledger: [],
    fact: "art-gate-x",
    facts: ["art-gate-x"],
    previous: [],
  });

  assert.strictEqual(dispatchCalls.length, 2, "one fix-cycle dispatch, one rescue dispatch");
  assert.strictEqual(dispatchCalls[0].node, "task-demo", "the fix cycle is a NODE dispatch — exactly the shape the auto tier acts on");
  assert.strictEqual(dispatchCalls[0]["no-auto-route"], true, "the fix cycle must force auto-route off despite the standing config");
  assert.strictEqual(dispatchCalls[1].node, "task-demo", "the rescue is a NODE dispatch too");
  assert.strictEqual(dispatchCalls[1]["no-auto-route"], true, "the rescue must force auto-route off despite the standing config");
});

// Review finding 4 on the third cut: a worker killed after the fix cycle's
// dispatch returned but before its launch was durably recorded — between the
// launch and the `gate_fix_run_id` stamp, or between that stamp and the
// runner's launched-progress save — resumed with `lastFix.dispatched: false`
// and dispatched the SAME fix again: two implementers in one checkout. Two
// doors close it: the stamp now says which gate and cycle it was, so
// loadGateProgress reads the launch back from it; and the fix closure adopts a
// run already launched under the fix's own (unique) name instead of dispatching.
test("an already-launched fix cycle is adopted on resume, never dispatched a second time", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-fix-adopt-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "bbbbbbbb-cccc-dddd-eeee-ffffffffffff";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, {
    run_id: runId, node_id: "task-adopt", state: "done", terminal_state: "resolved", terminal_enforced: true,
    created_at: new Date().toISOString(), gate_state: "running", gate_worker: "w1", gate_at: new Date().toISOString(),
  });
  const dispatchCalls = [];
  let n = 0;
  const mk = () =>
    sporCli.makeGateDeps(cfg, {
      record: { node_id: "task-adopt", cwd: home },
      entry: { run_id: runId, node_id: "task-adopt", project: null },
      factory: { id: "factory-test" }, slug: null, passthrough: {}, warn: () => {}, log: () => {}, stopping: () => false, home,
      runMaxMs: 500,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      dispatch: async (_cfg, values) => {
        n += 1;
        dispatchCalls.push(values);
        const id = `fix-run-${n}`;
        // What a real dispatch does before returning: the child's own run record.
        dispatchRuns.atomicJson(dispatchRuns.runPaths(home, id).record, { run_id: id, node_id: "task-adopt", name: values.name, state: "done", created_at: new Date().toISOString() });
        return { ok: true, run: { run_id: id, harness: "fake" } };
      },
    });
  const gate = { id: "review", cycles: 2 };
  const launches = [];
  const onLaunch = async (l) => launches.push(l.runId);

  // First launch: dispatched once, stamped with its gate and cycle.
  const first = await mk().fix({ gate, cycle: 1, findings: [], detail: "d", evidence: "", onLaunch });
  assert.strictEqual(first.ok, true, first.reason);
  assert.deepStrictEqual([dispatchCalls.length, first.runId, launches], [1, "fix-run-1", ["fix-run-1"]]);
  const stamped = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.deepStrictEqual([stamped.gate_fix_run_id, stamped.gate_fix_gate, stamped.gate_fix_cycle], ["fix-run-1", "review", 1]);

  // Door 1: the resume path re-enters deps.fix for the same gate and cycle
  // (the runner's pendingFix) — the launched run is adopted by name; no
  // second dispatch, and onLaunch still charges it.
  const again = await mk().fix({ gate, cycle: 1, findings: [], detail: "d", evidence: "", onLaunch });
  assert.strictEqual(again.ok, true, again.reason);
  assert.deepStrictEqual([dispatchCalls.length, again.runId, launches], [1, "fix-run-1", ["fix-run-1", "fix-run-1"]], "adopted, not re-dispatched");
  // A different cycle (or gate) is a different fix and does dispatch.
  const next = await mk().fix({ gate, cycle: 2, findings: [], detail: "d", evidence: "", onLaunch });
  assert.deepStrictEqual([dispatchCalls.length, next.runId], [2, "fix-run-2"]);
  assert.strictEqual(dispatchCalls[1].name, "fix-review-bbbbbbbb-2");

  // Door 2: a progress entry saved BEFORE the launch (dispatched: false) whose
  // launch the stamp records for this gate and cycle reads back as launched
  // and charged — the runner then resumes past it, not into it.
  const deps = mk();
  await deps.saveGateProgress({ gate, progress: { fixes: 2, attempts: [{}, {}, {}], ledger: [], lastFix: { cycle: 2, runId: null, dispatched: false, fromHead: "abc", toHead: null } } });
  const back = await deps.loadGateProgress({ gate });
  assert.deepStrictEqual([back.fixes, back.lastFix.dispatched, back.lastFix.runId], [3, true, "fix-run-2"]);
  // …but a stamp from ANOTHER gate or cycle does not launder a pending fix.
  await deps.saveGateProgress({ gate, progress: { fixes: 1, attempts: [{}, {}], ledger: [], lastFix: { cycle: 1, runId: null, dispatched: false, fromHead: "abc", toHead: null } } });
  const other = await deps.loadGateProgress({ gate });
  assert.deepStrictEqual([other.fixes, other.lastFix.dispatched, other.lastFix.runId], [1, false, "fix-run-2"], "the stamp names cycle 2; cycle 1's pending fix stays pending (the run id still rides for the record)");
  // …nor does the stamp of a fixer the progress already recorded as OUTAGED
  // (issue-spor-fix-outage-redispatch-resume-skips-pending-redispatch): that
  // launch is the dead run's, and the re-dispatch is still owed.
  await deps.saveGateProgress({ gate, progress: { fixes: 2, attempts: [{}, {}, {}], ledger: [], lastFix: { cycle: 2, runId: null, dispatched: false, fromHead: "abc", toHead: null, outagedRunId: "fix-run-2" } } });
  const outaged = await deps.loadGateProgress({ gate });
  assert.deepStrictEqual([outaged.fixes, outaged.lastFix.dispatched, outaged.lastFix.runId], [2, false, null], "the dead run's stamp does not launder the owed re-dispatch");
  const foreign = await deps.loadGateProgress({ gate: { id: "acceptance" } });
  assert.strictEqual(foreign, null);
  fs.rmSync(home, { recursive: true, force: true });
});

// ------------------------------------------------------------------- the CLI --

const HARNESS = "gatefake";

function cleanEnv(extra = {}) {
  const env = hermeticEnv(extra);
  return { ...env, ...extra };
}

function cli(args, env, cwd) {
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env: cleanEnv(env), encoding: "utf8", timeout: 120000 });
}

// A scratch graph home holding one ready task, a fake harness profile, and a
// factory definition (plus one shareable gate node it references).
function cliFixture({ factoryPayload, gatePayload = null, factoryStatus = "active", gateStatus = "active" } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-home-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  const write = (id, front, body) => fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-08-26\n---\n${body}\n`);
  write(
    "task-ready",
    "type: task\nrepo: demo\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: open\nedges:\n  - {type: assigned, to: agent-gatebox, profile: profile-gate}\n",
    "Add bounded retry to the sync worker."
  );
  write("agent-gatebox", "type: agent\ntitle: The gate test box\nsummary: An agent identity for the gate-pipeline test fixture.\n", "Test agent.");
  write("profile-gate", `type: profile\ntitle: Gate test profile\nsummary: A profile selecting the fake harness the gate-pipeline test declares locally.\nharness: ${HARNESS}\n`, "Test profile.");
  if (factoryPayload) {
    write(
      "factory-demo",
      `type: factory\ntitle: The demo factory\nsummary: The gate pipeline the demo project enforces between claim and resolve.\nstatus: ${factoryStatus}\n`,
      ["```json", JSON.stringify(factoryPayload, null, 2), "```"].join("\n")
    );
  }
  if (gatePayload) {
    write(
      "gate-shared",
      `type: gate\ntitle: A shared gate\nsummary: A shareable gate node the demo factory references by id.\nstatus: ${gateStatus}\n`,
      ["```json", JSON.stringify(gatePayload, null, 2), "```"].join("\n")
    );
  }
  const stub = writeSpawnableNodeStub(home, "gate-stub", `
const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { prompt += c; });
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.GATE_OUTFILE, JSON.stringify({ cwd: process.cwd(), prompt }) + "\\n");
  process.stdout.write(JSON.stringify({ kind: "message", message: { text: "fake worker report" } }) + "\\n");
  process.exit(0);
});
`);
  fs.writeFileSync(
    path.join(home, "config.json"),
    `${JSON.stringify(
      {
        dispatch: {
          repos: { demo: repo },
          harness: { [HARNESS]: { command: stub, args: ["--dir={cwd}"], label: "Gate Fake", report: { from: "lastText", text: "message.text" } } },
        },
      },
      null,
      2
    )}\n`
  );
  return { home, repo, nodes, outfile: path.join(home, "invocations.jsonl") };
}

const OK_FACTORY = {
  factory: "demo",
  trusted_ref: "main",
  protected_paths: ["test/**"],
  test_lane_profile: "profile-test-writer",
  gates: [{ id: "acceptance", kind: "command", command: `"${process.execPath}" test/acceptance.js` }],
};

test("spor work --print names the factory and its gates, inline and referenced alike", () => {
  const { home, outfile } = cliFixture({
    factoryPayload: { ...OK_FACTORY, gates: [...OK_FACTORY.gates, { ref: "gate-shared" }] },
    gatePayload: { id: "adversarial", kind: "agent-review", profile: "profile-review", cycles: 2 },
  });
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() };
  const r = cli(["work", "--print", "--factory", "factory-demo"], env);
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /factory: factory-demo @ [0-9a-f]{12} — trusted ref main, protected test\/\*\* -> profile-test-writer/);
  assert.match(r.stdout, /gate acceptance {2}command/);
  assert.match(r.stdout, /gate adversarial {2}agent-review {2}review under profile-review {2}\(up to 2 fix cycles\) {2}\[gate-shared\]/);

  // And with no factory the preview says so rather than implying gates.
  const bare = cli(["work", "--print"], env);
  assert.match(bare.stdout, /factory: none — the loop runs bare/);
});

test("a factory that does not validate REFUSES to start the worker — it never runs ungated", () => {
  for (const [payload, re] of [
    [{ ...OK_FACTORY, gates: [{ id: "x", kind: "command" }] }, /needs a 'command'/],
    [{ ...OK_FACTORY, gates: [{ ref: "gate-missing" }] }, /gate-missing/],
    [{ ...OK_FACTORY, test_lane_profile: "" }, /no separate lane to route to/],
  ]) {
    const { home, outfile } = cliFixture({ factoryPayload: payload });
    const r = cli(["work", "--once", "--factory", "factory-demo"], {
      SPOR_HOME: home,
      XDG_CONFIG_HOME: home,
      GATE_OUTFILE: outfile,
      PATH: pathWithOnlyGitAndNode(),
    });
    assert.strictEqual(r.status, 1, r.stdout);
    assert.match(r.stderr, re);
    assert.match(r.stderr, /does not run ungated/);
    assert.ok(!fs.existsSync(outfile), "and nothing was dispatched");
  }
});

test("a retired factory refuses to start the worker instead of silently continuing to enforce", () => {
  const { home } = cliFixture({ factoryPayload: OK_FACTORY, factoryStatus: "retired" });
  const r = cli(["work", "--once", "--factory", "factory-demo"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode() });
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /'factory-demo' is 'retired', not 'status: active'/);
});

test("a retired gate referenced by an active factory is a load-time validation failure", () => {
  const { home } = cliFixture({
    factoryPayload: { ...OK_FACTORY, gates: [...OK_FACTORY.gates, { ref: "gate-shared" }] },
    gatePayload: { id: "adversarial", kind: "agent-review", profile: "profile-review", cycles: 2 },
    gateStatus: "retired",
  });
  const r = cli(["work", "--once", "--factory", "factory-demo"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode() });
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /referenced gate 'gate-shared' is 'retired', not 'status: active'/);
  // The status error is the whole story — no misleading "could not be read"
  // duplicate from the gate resolver, which would send an operator debugging
  // the wrong thing (issue-spor-factory-definition-status-ignored review).
  assert.doesNotMatch(r.stderr, /could not be read from the graph/);
});

test("a factory id that is not a factory node says so, and points at the candidate schema", () => {
  const { home } = cliFixture({ factoryPayload: OK_FACTORY });
  const r = cli(["work", "--once", "--factory", "task-ready"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode() });
  assert.strictEqual(r.status, 1);
  assert.match(r.stderr, /is a 'task' node, not a 'type: factory' definition/);
  assert.match(r.stderr, /spor schema adopt schema-factory/);

  const missing = cli(["work", "--once", "--factory", "factory-nope"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode() });
  assert.strictEqual(missing.status, 1);
  assert.match(missing.stderr, /could not be read from the graph/);
});

// issue-spor-resolvenode-guard-at-source: --factory and work.factory (the
// latter settable by a repo-committed .spor.json — not in REPO_FORBIDDEN_PATHS,
// since a repo naming its own factory is legitimate) both feed
// loadFactoryDefinition, which resolves the id through resolveNode like every
// other door. The guard now lives INSIDE resolveNode itself, so a traversal id
// is refused before either caller's local nodes/<id>.md read ever happens —
// proven here by planting a real file at the resolved traversal target and
// checking it is never read.
test("spor work --factory ../x: refuses the traversal id before any file outside nodes/ is read", () => {
  const { home } = cliFixture();
  const outside = path.join(home, "x.md");
  const outsideMd = "---\nid: ../x\ntype: factory\ntitle: Outside factory\nsummary: A markdown file outside the nodes dir.\ndate: 2026-08-26\n---\n```json\n{}\n```\n";
  fs.writeFileSync(outside, outsideMd);
  const r = cli(["work", "--once", "--factory", "../x"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode() });
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /the factory definition '\.\.\/x' cannot be used/);
  assert.match(r.stderr, /could not be read from the graph/);
  assert.doesNotMatch(r.stdout, /Outside factory/);
  assert.strictEqual(fs.readFileSync(outside, "utf8"), outsideMd, "the traversal target itself is untouched");
});

test("a repo .spor.json's work.factory pointing outside nodes/ is refused the same way, not exempted via REPO_FORBIDDEN_PATHS", () => {
  const { home } = cliFixture();
  const outside = path.join(home, "x.md");
  const outsideMd = "---\nid: ../x\ntype: factory\ntitle: Outside factory\nsummary: A markdown file outside the nodes dir.\ndate: 2026-08-26\n---\n```json\n{}\n```\n";
  fs.writeFileSync(outside, outsideMd);
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-work-factory-repo-"));
  fs.writeFileSync(path.join(repoDir, ".spor.json"), `${JSON.stringify({ enabled: true, work: { factory: "../x" } }, null, 2)}\n`);
  const r = cli(["work", "--once"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode() }, repoDir);
  assert.strictEqual(r.status, 1, r.stdout);
  assert.match(r.stderr, /the factory definition '\.\.\/x' cannot be used/);
  assert.match(r.stderr, /could not be read from the graph/);
  assert.doesNotMatch(r.stdout, /Outside factory/);
  assert.strictEqual(fs.readFileSync(outside, "utf8"), outsideMd, "the traversal target itself is untouched");
});

// task-spor-agent-review-gate-satisfiability-precheck, then task-spor-work-
// honor-claude-launch-mode-and-retire-native-precheck: an agent-review gate's
// verdict is read off the dispatched run's own final report, which only a
// SUPERVISED harness writes. Until task-spor-claude-adapter-headless-supervised
// the claude-code default (a profile naming no harness at all) launched
// native-background (`claude --bg`) and had no report channel, so a load-time
// precheck refused the worker for every such profile. Claude Code now launches
// supervised (`claude -p --output-format stream-json` under the shared
// supervisor) like every other built-in, a declared harness is supervised by
// v1 scope, and a worker's dispatches ignore `--bg`/dispatch.claudeLaunchMode —
// so the precheck could never trip and has been RETIRED. The same three profile
// shapes LOAD CLEANLY, even under a standing native-background launch mode
// (which the worker announces once and ignores); a report-less review is still
// a run-time gate FAILURE, never a pass.
test("an agent-review gate routed to a claude-code profile (the supervised default) loads cleanly", () => {
  for (const [front, label] of [
    ["type: profile\ntitle: Default-harness profile\nsummary: A profile that names no harness at all.\n", "unset harness (defaults to claude-code)"],
    ["type: profile\ntitle: Explicit claude-code profile\nsummary: A profile that explicitly names the claude-code built-in.\nharness: claude-code\n", "explicit claude-code"],
    ["type: task\ntitle: Not actually a profile node\nsummary: A node with the right id but the wrong type, and no harness field.\n", "wrong node type, no type:profile gate"],
  ]) {
    const { home, nodes } = cliFixture({
      factoryPayload: { ...OK_FACTORY, gates: [...OK_FACTORY.gates, { id: "review", kind: "agent-review", profile: "profile-native" }] },
    });
    fs.writeFileSync(path.join(nodes, "profile-native.md"), `---\nid: profile-native\n${front}date: 2026-08-26\n---\nTest profile.\n`);
    const r = cli(["work", "--print", "--factory", "factory-demo"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode(), SPOR_DISPATCH_CLAUDE_LAUNCH_MODE: "native-background" });
    assert.strictEqual(r.status, 0, `${label}: ${r.stderr}`);
    assert.doesNotMatch(r.stderr, /launches native-background and has no report channel/, label);
    assert.match(r.stderr, /spor work: dispatch\.claudeLaunchMode 'native-background' is retired/, label);
    assert.match(r.stdout, /gate review {2}agent-review {2}review under profile-native/, label);
  }
});

test("an agent-review gate routed to a supervised (declared) harness loads cleanly", () => {
  // profile-gate (written by cliFixture) declares the fake harness the fixture
  // registers in dispatch.harness — always launchMode supervised-jsonl by v1
  // scope (lib/shell/dispatch-harnesses.js declaredAdapter) — so it must NOT
  // trip the native-background precheck.
  const { home } = cliFixture({
    factoryPayload: { ...OK_FACTORY, gates: [...OK_FACTORY.gates, { id: "review", kind: "agent-review", profile: "profile-gate" }] },
  });
  const r = cli(["work", "--print", "--factory", "factory-demo"], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode() });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.match(r.stdout, /gate review {2}agent-review {2}review under profile-gate/);
});

test("end to end: a dispatched run is gated, and the gate outcome lands in the graph as a fact on the item", () => {
  const { home, repo, nodes, outfile } = cliFixture({ factoryPayload: OK_FACTORY });
  const r = cli(
    ["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"],
    { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() }
  );
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /work: dispatched task-ready/);
  assert.match(r.stdout, /task-ready — running the gate pipeline/);
  assert.match(r.stdout, /gate acceptance passed on task-ready/);
  assert.match(r.stdout, /work: gates — passed 1/);
  // The deliverable: a graph fact, linked to the work item, in the scratch home.
  const facts = fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-acceptance-ready-"));
  assert.strictEqual(facts.length, 1, `expected one gate fact, saw ${fs.readdirSync(nodes)}`);
  const body = fs.readFileSync(path.join(nodes, facts[0]), "utf8");
  assert.match(body, /- \{type: relates-to, to: task-ready\}/);
  assert.match(body, /passed/);
  assert.ok(fs.existsSync(path.join(repo, "test", "acceptance.js")), "the gate left the repo alone");
  assert.strictEqual(
    execFileSync("git", ["-C", repo, "worktree", "list"], { env: gitEnv(), encoding: "utf8" }).trim().split("\n").length,
    1,
    "and cleaned up its gate worktree"
  );
});

// issue-spor-candidate-provenance-profile-blind-to-self-routed-items: an item
// that routes ITSELF (here, `task-ready`'s own `assigned -> agent-gatebox
// {profile: profile-gate}` edge — cliFixture's fixed self-routing, no worker
// `--profile` flag anywhere on the command line, and the factory's own
// `implementation:` block names no profile either) must still record which
// profile actually produced the candidate — not null, which used to read as
// "unrouted" when this only ever reflected the worker's own `--profile`
// passthrough.
test("end to end: a self-routed item's candidate pin records the profile it actually ran under, not null", () => {
  const { home, outfile } = cliFixture({ factoryPayload: { ...OK_FACTORY, implementation: {} } });
  const r = cli(
    ["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"],
    { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() }
  );
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /gate acceptance passed on task-ready/);
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const record = dispatchRuns.readRunRecords(home).find((rec) => rec.node_id === "task-ready" && rec.impl_candidate);
  assert.ok(record, "expected the implementation-stage run to carry a pinned candidate");
  assert.strictEqual(
    record.impl_candidate.provenance.profile,
    "profile-gate",
    "the item routed itself via its own assigned -> agent {profile:} edge — no --profile flag was ever passed — so provenance.profile must name that profile instead of reading null"
  );
});

test("end to end: an armed human gate files a requires:[human] approval item and BLOCKS the resolve", () => {
  const { home, nodes, outfile } = cliFixture({
    factoryPayload: {
      ...OK_FACTORY,
      risk_classes: { "touches:lib": ["lib/**"] },
      // approval_timeout_ms 0: the runner files the item, finds it unanswered,
      // and reports BLOCKED rather than deciding on the person's behalf.
      gates: [{ id: "security", kind: "human", risk: ["touches:lib"], approval_timeout_ms: 0 }],
    },
  });
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() };
  const r = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"], env);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /work: gates — passed 0, failed 0, blocked 1/);
  const approval = fs.readdirSync(nodes).find((f) => f.startsWith("task-approve-security-ready-"));
  assert.ok(approval, `expected an approval item, saw ${fs.readdirSync(nodes)}`);
  const body = fs.readFileSync(path.join(nodes, approval), "utf8");
  assert.match(body, /requires: \[human\]/);
  assert.match(body, /- \{type: blocks, to: task-ready\}/, "an unanswered approval BLOCKS the gated item on the graph, not just in this box's cooldown map");
  assert.match(body, /touches:lib/, "the item names the risk class that armed the gate");
  assert.match(body, /spor set-status .* abandoned/, "and how to refuse it");
  // Blocked is not approved: the item is cooled, not treated as done.
  assert.match(cli(["work", "--status"], env).stdout, /skipped:\s+task-ready — gate pipeline blocked/);
});

test("end to end: a failing gate cools the item, files an escalation, and says so in --status", () => {
  const { home, nodes, outfile } = cliFixture({
    factoryPayload: { ...OK_FACTORY, gates: [{ id: "acceptance", kind: "command", command: `"${process.execPath}" -e "process.exit(1)"` }] },
  });
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() };
  const r = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"], env);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /work: gates — passed 0, failed 1/);
  // The demotion is really wired through the CLI, not just through the fakes:
  // the escalation the gate filed now blocks the gated item on the graph. (The
  // fixture's item never went to a completion status, so there is no status to
  // roll back — the `blocks` half is the whole demotion here.)
  assert.match(r.stdout, /gate acceptance failed on task-ready.*now blocks task-ready/);
  const filed = fs.readdirSync(nodes);
  const escalation = filed.find((f) => f.startsWith("task-gate-acceptance-ready-"));
  assert.ok(escalation, `expected a human escalation item, saw ${filed}`);
  const body = fs.readFileSync(path.join(nodes, escalation), "utf8");
  assert.match(body, /requires: \[human\]/, "the escalation is a person's item — no worker can claim it");
  assert.match(body, /- \{type: blocks, to: task-ready\}/, "the refusal is durable graph state: the escalation blocks the gated item");

  const status = cli(["work", "--status"], env);
  assert.match(status.stdout, /gates:\s+factory-demo @ [0-9a-f]{12} — passed 0, failed 1/);
  assert.match(status.stdout, /skipped:\s+task-ready — gate pipeline failed/);
});

// A test that deliberately abandons a dispatch owns what it abandoned. `spor
// work` walking away from an in-flight fix cycle leaves a DETACHED supervisor
// leading its own process group (the harness child and anything it spawned);
// killing the worker does not touch it, so it outlives the test PROCESS and
// writes its run record into the scratch home `tmp-cleanup` removed at exit —
// re-creating the directory as a `journal/`-only husk nothing ever collects
// (issue-spor-gate-stop-tests-leak-scratch-homes). So the test ends it, on the
// same terms `spor work` ends an idle run.
//
// It sweeps this home's RUN RECORDS rather than a run id the test hands it,
// because the window it must cover is exactly the one where the test HAS no id
// to hand: `spor dispatch` opens the record, detaches the supervisor and stamps
// its pid well before `gate_fix_run_id` is stamped on the pipeline's own record
// (bin/spor.js), so a timeout or a failed assertion in between reached a
// cleanup keyed on that id with nothing to stop — leaking the straggler on the
// very path most likely to produce one. The record is the durable name: the
// launcher writes it at `launching` before the supervisor exists and stamps
// `runner_pid` on it itself, so every launch this home made is named here
// whether or not the test ever learned its id.
//
// The wait is not optional: before that stamp there is no pid to signal, and a
// stop that found no pid would leave exactly the straggler it exists to
// prevent. It never waits on a launch that already FAILED (the launcher closes
// that record itself), it is bounded, and it returns its reading rather than
// throwing, so a cleanup that cannot run never masks the assertion failure that
// sent us here. Two passes, because a record stamped while the first pass was
// signalling its siblings is a check-then-signal race the second pass closes;
// re-stopping an already-dead run costs nothing (`stopRun` finds no one to
// signal and returns without sleeping).
async function stopOrphanedRuns(home, { deadlineMs = 10000, passes = 2 } = {}) {
  const reading = { ok: false, records: 0, signalled: [], alive: [], midLaunch: [], error: null };
  try {
    const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
    const deadline = Date.now() + deadlineMs;
    const unstamped = (r) => !r.runner_pid && !dispatchRuns.TERMINAL_STATES.has(r.state);
    for (let pass = 0; pass < passes; pass++) {
      let records = [];
      for (;;) {
        records = dispatchRuns.readRunRecords(home);
        if (!records.some(unstamped) || Date.now() > deadline) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      reading.records = records.length;
      reading.alive = [];
      reading.midLaunch = records.filter(unstamped).map((r) => r.run_id);
      for (const record of records) {
        if (!record.runner_pid) continue;
        // graceMs low on purpose: this stub traps nothing, so the SIGTERM is
        // the whole stop and the grace is only the window before the SIGKILL
        // that makes it certain.
        const stopped = await dispatchRuns.stopRun(record, { graceMs: 500 });
        if (stopped.supervisor || stopped.child || stopped.group) reading.signalled.push(record.run_id);
        if (stopped.alive) reading.alive.push(record.run_id);
      }
      // `records` in the verdict, not just the survivors: a sweep that found
      // NOTHING to sweep is a sweep pointed at the wrong place (a renamed
      // journal dir, a moved home), and reading that as a clean home is how a
      // cleanup nobody checks comes back.
      reading.ok = !!reading.records && !reading.alive.length && !reading.midLaunch.length;
    }
  } catch (error) {
    reading.error = String((error && error.stack) || error);
  }
  return reading;
}

// end to end: SIGTERM mid fix-cycle (issue-spor-work-stop-abandons-inflight-
// gates). A real `spor work` process, no --once — it must keep running until
// stopped. The declared harness answers a plain dispatch immediately but HANGS
// on a fix-cycle dispatch (recognized by its prompt), so the worker gets stuck
// mid-`awaitGateRun` exactly like an implementer that is still working when a
// service manager sends SIGTERM. Two things this must be true of: the worker
// actually EXITS on the first signal instead of sitting on the abandoned
// pipeline's own live timer, and the run record it leaves behind names the
// fix-cycle run it walked away from.
test("a single SIGTERM mid fix-cycle stops the worker promptly and leaves a durable record naming the orphaned run", {
  // Windows has no SIGTERM to deliver: child.kill() is TerminateProcess, which
  // ends the worker without ever running its signal handler, so the graceful
  // exit-0-with-a-record contract this test pins does not exist there.
  skip: process.platform === "win32" && "SIGTERM is not deliverable on Windows (kill() is TerminateProcess)",
}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-stop-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const repo = repoWithBranch({ weakenTest: false, regress: false }); // benign diff — the command below fails regardless of it
  const write = (id, front, body) => fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-08-26\n---\n${body}\n`);
  write(
    "task-ready",
    "type: task\nrepo: demo\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: open\nedges:\n  - {type: assigned, to: agent-gatebox, profile: profile-gate}\n",
    "Add bounded retry to the sync worker."
  );
  write("agent-gatebox", "type: agent\ntitle: The gate test box\nsummary: An agent identity for the gate-pipeline test fixture.\n", "Test agent.");
  write("profile-gate", `type: profile\ntitle: Gate test profile\nsummary: A profile selecting the fake harness the gate-pipeline test declares locally.\nharness: ${HARNESS}\n`, "Test profile.");
  write(
    "factory-demo",
    "type: factory\ntitle: The demo factory\nsummary: The gate pipeline the demo project enforces between claim and resolve.\nstatus: active\n",
    [
      "```json",
      JSON.stringify({
        factory: "demo", trusted_ref: "main", protected_paths: ["test/**"], test_lane_profile: "profile-test-writer",
        // Always fails, regardless of the diff — this only exists to force
        // exactly one fix-cycle dispatch, never to be satisfied.
        gates: [{ id: "acceptance", kind: "command", command: `"${process.execPath}" -e "process.exit(1)"`, cycles: 1 }],
      }),
      "```",
    ].join("\n")
  );

  const outfile = path.join(home, "invocations.jsonl");
  // A plain dispatch (the initial claim) answers immediately, as every other
  // fixture's stub does. A FIX-CYCLE dispatch — its prompt names the gate that
  // refused the resolution (makeGateDeps' `fix`, bin/spor.js) — never answers,
  // which is what leaves the worker stuck mid-`awaitGateRun`. Its 5s self-exit
  // is only a backstop for a stop that could not run: the test's own cleanup
  // ends this process (and its supervisor) well before the timer fires.
  const stub = writeSpawnableNodeStub(
    home,
    "gate-stub",
    `
const fs = require("node:fs");
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => { prompt += c; });
process.stdin.on("end", () => {
  fs.appendFileSync(process.env.GATE_OUTFILE, JSON.stringify({ cwd: process.cwd(), prompt }) + "\\n");
  if (prompt.includes("gate refused your resolution")) { setTimeout(() => process.exit(0), 5000); return; }
  process.stdout.write(JSON.stringify({ kind: "message", message: { text: "fake worker report" } }) + "\\n");
  process.exit(0);
});
`
  );
  fs.writeFileSync(
    path.join(home, "config.json"),
    `${JSON.stringify(
      {
        dispatch: {
          repos: { demo: repo },
          harness: { [HARNESS]: { command: stub, args: ["--dir={cwd}"], label: "Gate Fake", report: { from: "lastText", text: "message.text" } } },
        },
      },
      null,
      2
    )}\n`
  );

  const env = cleanEnv({ SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() });
  const child = spawn(process.execPath, [CLI, "work", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.on("data", (c) => (stdout += c));
  let stderr = "";
  child.stderr.on("data", (c) => (stderr += c));

  // Hoisted so the cleanup's reading survives the try/finally; the cleanup
  // itself needs NOTHING this block computes — see stopOrphanedRuns above.
  let orphanStop = null;
  try {
    // Wait for the fix cycle to actually be dispatched (two harness
    // invocations recorded: the initial claim, then the fix).
    const deadline = Date.now() + 20000;
    for (;;) {
      const n = fs.existsSync(outfile) ? fs.readFileSync(outfile, "utf8").split("\n").filter(Boolean).length : 0;
      if (n >= 2) break;
      if (Date.now() > deadline) throw new Error(`timed out waiting for the fix cycle to dispatch.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    // ...and that the pipeline's own run record already names it — the stamp
    // this feature adds, landing well before this worker is ever asked to stop.
    const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
    let named = null;
    for (;;) {
      const records = dispatchRuns.readRunRecords(home).filter((r) => r.node_id === "task-ready");
      named = records.find((r) => r.gate_fix_run_id);
      if (named) break;
      if (Date.now() > deadline) throw new Error(`timed out waiting for gate_fix_run_id to be stamped.\nrecords: ${JSON.stringify(records)}\nstdout:\n${stdout}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    const fixRunId = named.gate_fix_run_id;

    child.kill("SIGTERM");
    // "close", not "exit" — "exit" can fire before the child's stdio pipes have
    // finished delivering their buffered data to this process (Node's own
    // docs), and the assertion right below reads the accumulated `stdout`.
    const exitCode = await new Promise((resolve) => {
      const t = setTimeout(() => resolve(null), 15000);
      child.on("close", (code) => {
        clearTimeout(t);
        resolve(code);
      });
    });
    assert.strictEqual(exitCode, 0, `a single SIGTERM must actually end the worker, even mid fix-cycle, not leave it running on the abandoned pipeline's own timer.\nstdout:\n${stdout}\nstderr:\n${stderr}`);
    assert.match(stdout, new RegExp(`gate pipeline abandoned by the stop.*fix cycle \\(run ${fixRunId.slice(0, 8)}\\)`), "the abandon log names the orphaned fix-cycle run");

    // The durable record: UNSETTLED (no transitional stamp — the open journal
    // and the lease are what the next worker reads), and still naming the run
    // it left going.
    const finalRecord = dispatchRuns.readRunRecords(home).find((r) => r.run_id === named.run_id);
    assert.ok(!gates.SETTLED_GATE_STATES.has(finalRecord.gate_state), `nothing settled (${finalRecord.gate_state})`);
    assert.strictEqual(finalRecord.gate_fix_run_id, fixRunId, "the abandoned record still names the orphaned fix-cycle run");
    const stageProjection = require("../lib/shell/stage-projection.js");
    const projected = stageProjection.projectRun(home, finalRecord);
    assert.ok(projected.open, `the gate stage's journal is still open: ${JSON.stringify(projected.stages.map((s) => [s.stage, s.status]))}`);
    assert.ok(projected.lease, "the pipeline was leased");

    // A restarted `spor runs` surfaces both — the pipeline's open journal and
    // the fix cycle it named — without needing --json.
    const runs = cli(["runs"], env);
    assert.match(runs.stdout, /journal:\s+gates a0 — (running|parked)/);
    assert.match(runs.stdout, new RegExp(`fix cycle:\\s+run ${fixRunId.slice(0, 8)}`));
  } finally {
    // The worker first — it is already gone by every path above, but a SIGTERM
    // it somehow ignored must not outlive this test.
    try {
      child.kill("SIGKILL");
    } catch {
      /* already gone */
    }
    // ...then every dispatch this home launched — including the pipeline the
    // worker was told to walk away FROM, which nothing else in this process
    // owns and which the paths that reach here early never got to name. See
    // stopOrphanedRuns above.
    orphanStop = await stopOrphanedRuns(home);
  }
  // Pinned, not merely attempted: the leak this closes is precisely "the test
  // returned while something of its own was still running", and a best-effort
  // cleanup nobody checks is how it came back.
  assert.ok(
    orphanStop.ok,
    `every run this test launched must be gone before it returns, or one writes its record back into ${home} after the suite has deleted it: ${JSON.stringify(orphanStop)}`
  );
});

// ------------------------------------------------------ empty diff, fail closed --
// issue-spor-review-gate-empty-diff-vacuous-pass: the first live factory run's
// implementer landed its commit on main itself, so the review gate diffed a
// commit against itself, dispatched a reviewer at nothing, and read back a
// pass. A review with nothing to judge must fail closed, unretried.

test("an agent-review gate with an EMPTY diff fails closed — no reviewer dispatched, no fix cycle, straight to a person", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-reviewer", cycles: 3 }] });
  const { deps, seen } = fakes({ changed: [] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /no committed change against main/);
  assert.match(res.reason, /fails closed/);
  assert.strictEqual(seen.reviews.length, 0, "a reviewer is never dispatched at an empty diff");
  assert.strictEqual(seen.fixes.length, 0, "no fix cycle can produce a diff where the branch carries none");
  assert.strictEqual(seen.escalations.length, 1, "a person is asked why the branch is empty");
  assert.strictEqual(seen.demotions.length, 1);
});

// task-spor-command-gate-empty-diff-short-circuit: the command gate used to be
// exempt ("the review gate is where a vacuous pass would launder") and ran its
// suite on an unchanged tree. Run d6a89bfe gated a data-only item whose diff
// was 3b5b854..3b5b854, ran `npm test` on what was literally the trusted ref,
// timed out under load, and spent the one rescue on a stale premise. With no
// change under it a suite result is a statement about the trusted ref, not
// about the item — so the command gate now fails closed BEFORE the suite,
// exactly as the review gate does, and neither refusal reaches the rescue lane.

test("a command gate with an EMPTY diff fails closed BEFORE the suite — no suite run, no lease, no fix cycle, straight to a person, saying the deliverable was not code", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", serialize: "repo" }] });
  const { deps, seen } = fakes({ changed: [] });
  const leases = [];
  deps.acquireGateLease = async ({ gate }) => { leases.push(gate.id); return { kind: "fake" }; };
  deps.releaseGateLease = async () => {};
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /no committed change against main/, "the same refusal the review gate gives");
  assert.match(res.reason, /`npm test` would judge main itself, not the change/, "…and says what a suite run would have measured");
  assert.match(res.reason, /fails closed without running it/);
  assert.match(res.reason, /the deliverable was not code: a graph write to verify by hand/, "the escalation tells the person what to verify");
  assert.deepStrictEqual(seen.suites, [], "the suite is never run on the trusted ref itself");
  assert.deepStrictEqual(leases, [], "no serialize lease is taken for a suite that will not run");
  assert.strictEqual(seen.fixes.length, 0, "unretried — no fix cycle can produce a diff where the branch carries none");
  assert.strictEqual(seen.escalations.length, 1, "a person is asked why the branch is empty");
  assert.match(seen.escalations[0].detail, /the deliverable was not code/);
  assert.strictEqual(seen.demotions.length, 1);
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict]), [["acceptance", "failed"]]);
  assert.strictEqual(seen.facts.length, 1);
  assert.match(seen.facts[0].id, /^art-gate-acceptance-/);
  assert.match(seen.facts[0].markdown, /the deliverable was not code/);

  // A NON-empty diff is judged exactly as before: the suite runs.
  const changed = fakes({ changed: ["lib/x.js"] });
  const r2 = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: changed.deps });
  assert.strictEqual(r2.state, "passed");
  assert.deepStrictEqual(changed.seen.suites, ["acceptance"]);
});

test("the command gate's empty-diff refusal runs BEFORE arming — a risk-declaring gate refuses rather than reading `skipped`", async () => {
  // An empty diff arms nothing, so evaluating arming first would convert the
  // fail-closed refusal into a silent pass — the boundary §10.4 already keeps
  // for the review gate.
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", risk: ["touches:auth"] }] });
  const { deps, seen } = fakes({ changed: [] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict]), [["acceptance", "failed"]]);
  assert.deepStrictEqual(seen.suites, []);
  assert.strictEqual(seen.escalations.length, 1);

  // ...while an unarmed gate on a REAL change still skips, as before.
  const unarmed = fakes({ changed: ["lib/x.js"] });
  const r2 = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: unarmed.deps });
  assert.strictEqual(r2.state, "passed");
  assert.deepStrictEqual(r2.gates.map((g) => [g.gate, g.verdict]), [["acceptance", "skipped"]]);
});

test("an empty-diff refusal never reaches the rescue lane — whichever gate kind reads it first — and the refusal is the first gate's, in declared order", async () => {
  // A rescue works in the run's own tree on a CHANGE a gate refused; an empty
  // diff gives it nothing to work on, and a person verifying the graph write
  // is the route, not a strong model re-deriving a stale premise.
  const rescue = { profile: "profile-claude-fable", attempts: 2 };
  const orders = [
    [[{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 3 }], "acceptance"],
    [[{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 3 }, { id: "acceptance", kind: "command", command: "npm test" }], "review"],
  ];
  for (const [gateList, first] of orders) {
    const factory = factoryOf({ ...BASE, gates: gateList, rescue });
    const log = [];
    const { deps, seen } = withRescue(fakes({ changed: [] }));
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps, log: (l) => log.push(l) });
    assert.strictEqual(res.state, "failed", first);
    assert.strictEqual(res.escalated_to, `task-gate-${first}`, "the FIRST gate in declared order refuses; the second never runs");
    assert.deepStrictEqual(seen.rescues, [], `${first}: no rescue is dispatched at an empty diff`);
    assert.deepStrictEqual(seen.suites, [], first);
    assert.deepStrictEqual(seen.reviews, [], first);
    assert.strictEqual(seen.escalations.length, 1, first);
    assert.strictEqual(seen.facts.length, 1, `${first}: the refused gate's fact, and no rescue fact`);
    assert.match(seen.facts[0].id, new RegExp(`^art-gate-${first}-`));
    assert.doesNotMatch(seen.facts[0].markdown, /Rescue: attempt/, "the fact never announces a rescue that will not follow");
    assert.strictEqual(seen.demotions.length, 1, first);
    assert.ok(log.some((l) => /refused task-demo on an empty diff — a rescue has no change to work on/.test(l)), log.join("\n"));
  }

  // The rescue lane itself is untouched for a refusal that HAS a change: a
  // failing suite on a real diff is still rescued.
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }], rescue });
  const real = withRescue(fakes({ changed: ["lib/x.js"], suite: () => ({ ok: false, code: 1, output: "1 failing" }) }));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: real.deps });
  assert.strictEqual(real.seen.rescues.length, rescue.attempts, "a refusal with a change under it is rescued as before, up to the declared attempts");
});

// ------------------------------------------------- the gate tree's setup hook --
// A bare `git worktree add` lacks whatever the repo's suite needs that is not in
// git (spor-server's node_modules symlink, a pinned sibling checkout). The gate
// tree is staged by the caller's `setup` hook — the repo's own
// dispatch.worktreeSetup on the CLI path — or the suite would fail on a missing
// dependency on a tree the implementer never touched.

test("prepareGateTree runs the caller's setup hook AFTER forcing the protected paths, and a failing hook refuses the tree", () => {
  const repo = repoWithBranch({ weakenTest: true, regress: false });
  const change = gateRunner.gateChangeSet({ cwd: repo }, "main");
  assert.strictEqual(change.ok, true, change.reason);
  const seen = [];
  const tree = gateRunner.prepareGateTree(change, {
    trustedRef: "main",
    protectedPaths: ["test/**"],
    setup: (dir) => {
      // By the time the hook runs, the protected path is already the trusted copy.
      seen.push(fs.readFileSync(path.join(dir, "test", "acceptance.js"), "utf8"));
      fs.writeFileSync(path.join(dir, "staged.txt"), "hook ran\n");
      return { ok: true };
    },
  });
  assert.strictEqual(tree.ok, true, tree.reason);
  assert.match(seen[0], /add is broken/, "the hook saw the TRUSTED suite, not the branch's weakened one");
  assert.strictEqual(fs.readFileSync(path.join(tree.dir, "staged.txt"), "utf8"), "hook ran\n");
  tree.cleanup();

  const refused = gateRunner.prepareGateTree(change, { trustedRef: "main", protectedPaths: [], setup: () => ({ ok: false, reason: "no node_modules upstream" }) });
  assert.strictEqual(refused.ok, false);
  assert.match(refused.reason, /no node_modules upstream/);
  const thrown = gateRunner.prepareGateTree(change, { trustedRef: "main", protectedPaths: [], setup: () => { throw new Error("boom"); } });
  assert.strictEqual(thrown.ok, false);
  assert.match(thrown.reason, /threw: boom/);
  assert.strictEqual(git(repo, "worktree", "list").trim().split("\n").length, 1, "a refused tree leaves no worktree behind");
});

test("runGateCommand layers the caller's env UNDER the gate's own CI/SPOR_GATE", async () => {
  const gate = { id: "envgate", command: `"${process.execPath}" -e "process.exit(process.env.EXTRA === '1' && process.env.SPOR_GATE === 'envgate' && process.env.CI === '1' ? 0 : 3)"`, timeoutMs: 20000 };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-env-"));
  const r = await gateRunner.runGateCommand(gate, dir, { env: { EXTRA: "1", SPOR_GATE: "overridden" } });
  assert.strictEqual(r.ok, true, r.reason);
});

test("end to end: the gate tree is staged with the repo's own dispatch.worktreeSetup hook, and the dispatched prompt carries the worker contract", () => {
  const { home, repo, outfile } = cliFixture({ factoryPayload: OK_FACTORY });
  // The repo declares a setup hook (committed, relative path — the shape
  // spor-server ships) that stages a file the acceptance suite requires.
  const hookLog = path.join(home, "hook.log");
  // Node-scripted hooks (a .cmd wrapper on Windows, where the hook runner's
  // shell is cmd.exe and a #!/bin/sh script cannot run), declared by the
  // relative path the stub actually landed at.
  fs.mkdirSync(path.join(repo, "scripts"), { recursive: true });
  const stage = writeSpawnableNodeStub(path.join(repo, "scripts"), "stage", [
    'const fs = require("node:fs");',
    'fs.appendFileSync(process.env.HOOK_LOG, process.env.SPOR_MAIN_CHECKOUT + " " + process.env.SPOR_TREE_ROLE + "\\n");',
    'fs.writeFileSync(require("node:path").join(process.env.SPOR_WORKTREE, "staged.txt"), "");',
  ].join("\n"));
  const unstage = writeSpawnableNodeStub(path.join(repo, "scripts"), "unstage",
    'require("node:fs").appendFileSync(process.env.HOOK_LOG, "teardown " + process.env.SPOR_TREE_ROLE + " " + process.env.SPOR_DISPATCH_NODE + "\\n");');
  fs.writeFileSync(path.join(repo, ".spor.json"), JSON.stringify({ enabled: true, dispatch: { worktreeSetup: path.relative(repo, stage), worktreeTeardown: path.relative(repo, unstage) } }));
  // The suite needs the hook's staging AND reads what it is judging from the
  // env (task-spor-gate-command-change-env): base and head must be real shas
  // it can diff inside the tree, the trusted ref its name, the stage "gate".
  fs.writeFileSync(
    path.join(repo, "test", "acceptance.js"),
    [
      'const fs = require("fs");',
      'const cp = require("child_process");',
      'if (!fs.existsSync("staged.txt")) { console.error("not staged: the suite needs the hook"); process.exit(1); }',
      'const { SPOR_GATE_BASE: base, SPOR_GATE_HEAD: head, SPOR_TRUSTED_REF: ref, SPOR_GATE_STAGE: stage, SPOR_GATE_NODE: node } = process.env;',
      'if (!/^[0-9a-f]{40}$/.test(base || "") || !/^[0-9a-f]{40}$/.test(head || "")) { console.error("no base/head sha in env"); process.exit(2); }',
      'if (ref !== "main" || stage !== "gate" || node !== "task-ready") { console.error("bad ref/stage/node: " + [ref, stage, node]); process.exit(3); }',
      'const changed = cp.execSync(`git diff --name-only ${base}..${head}`).toString().trim();',
      'if (!changed.includes("lib/sub.js")) { console.error("the diff in env does not name the change: " + changed); process.exit(4); }',
      "",
    ].join("\n")
  );
  // Committed on MAIN (the trusted ref — the suite is a protected path, so it
  // must come from there), then merged into the implementer's branch so the
  // branch carries the hook and the marker but no protected-path edit of its own.
  git(repo, "stash", "-q", "--include-untracked");
  git(repo, "checkout", "-q", "main");
  git(repo, "stash", "pop", "-q");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "declare the setup hook and a suite that needs it");
  git(repo, "checkout", "-q", "impl");
  git(repo, "merge", "-q", "--no-edit", "main");
  const r = cli(
    ["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"],
    { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, HOOK_LOG: hookLog, PATH: pathWithOnlyGitAndNode() }
  );
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /gate acceptance passed on task-ready/, "the suite passed only because the hook staged the tree");
  const ran = fs.readFileSync(hookLog, "utf8").trim().split("\n");
  assert.strictEqual(ran.length, 2, `setup then teardown (saw ${ran})`);
  assert.match(ran[0], / gate$/, `the setup hook was told the role (saw ${ran[0]})`);
  assert.strictEqual(ran[1], "teardown gate task-ready", "the teardown hook ran once, told the role and the node");
  assert.strictEqual(fs.realpathSync.native(ran[0].split(" ")[0]), fs.realpathSync.native(repo), "SPOR_MAIN_CHECKOUT is the durable main checkout");
  assert.ok(!fs.existsSync(path.join(repo, "staged.txt")), "the hook staged the throwaway tree, never the repo itself");
  // The implementer got the contract as its task text.
  const invocation = JSON.parse(fs.readFileSync(outfile, "utf8").trim().split("\n")[0]);
  assert.match(invocation.prompt, /Work on task-ready/);
  assert.match(invocation.prompt, /## Worker contract/);
  assert.match(invocation.prompt, /Do NOT edit the protected test paths \(`test\/\*\*`\)/);
  assert.match(invocation.prompt, /`profile-test-writer` lane/);
  assert.match(invocation.prompt, /Resolve the item on the graph LAST/);
});

// issue-spor-rescue-and-fix-sessions-end-turn-waiting-on-background-job (F1):
// `--template` rides the loop's passthrough (and a personal dispatch.template
// applies to every dispatch on the box), and the worker contract — with its
// one-turn notice — is the dispatch's TASK text. A template naming neither
// {{task}} nor {{default}} would launch an unattended implementer with no
// contract at all, the exact bypass the notice exists to close; a worker's
// launch therefore appends the task after the rendered template, and says so.
// A person's own `spor dispatch --template` keeps the template's full
// authority (dispatch.test.js: "the built-in wrapper is gone").
test("spor work --template that omits {{task}}/{{default}} still hands the implementer the worker contract and its one-turn notice", () => {
  const { home, outfile } = cliFixture({});
  const tpl = path.join(home, "prompt.tpl");
  fs.writeFileSync(tpl, "Just do {{title}} in {{slug}}.\n");
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() };
  const r = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--template", tpl], env);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stderr, /warning: the prompt template omits \{\{task\}\} and \{\{default\}\}, so the worker's instructions/);
  const invocation = JSON.parse(fs.readFileSync(outfile, "utf8").trim().split("\n")[0]);
  assert.ok(invocation.prompt.startsWith("Just do Add bounded retry to the sync worker in demo."), `the template still leads (saw ${invocation.prompt.slice(0, 120)})`);
  assert.match(invocation.prompt, /\n\n---\n\n# Task\n\nWork on task-ready/);
  assert.match(invocation.prompt, /## Worker contract/);
  assert.ok(invocation.prompt.includes(require("../lib/shell/worker-contract.js").ONE_TURN_NOTICE), "the one-turn notice reaches the agent");

  // A template that DOES place the task is left alone: rendered once, nothing appended, no warning.
  const { home: home2, outfile: outfile2 } = cliFixture({});
  const tpl2 = path.join(home2, "prompt.tpl");
  fs.writeFileSync(tpl2, "Preamble.\n\n{{task}}\n");
  const r2 = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--template", tpl2], { ...env, SPOR_HOME: home2, XDG_CONFIG_HOME: home2, GATE_OUTFILE: outfile2 });
  assert.strictEqual(r2.status, 0, `${r2.stderr}\n${r2.stdout}`);
  assert.doesNotMatch(r2.stderr, /the prompt template omits/);
  const inv2 = JSON.parse(fs.readFileSync(outfile2, "utf8").trim().split("\n")[0]);
  assert.ok(inv2.prompt.startsWith("Preamble.\n\nWork on task-ready"), inv2.prompt.slice(0, 120));
  assert.strictEqual((inv2.prompt.match(/## Worker contract/g) || []).length, 1, "placed once by the template, never appended again");
});

// ---------------------------------------------- evidence that names the failure --
// The first spor-server factory escalation carried 2.5KB of green checks and an
// nx footer ("server:test failed") — the failing test itself had scrolled out of
// the tail. Evidence for a failed suite leads with the failure lines.

test("failureEvidence pulls the failure lines out of a long, mostly-green suite output, then the tail", () => {
  const E = String.fromCharCode(27);
  const out = [
    "✔ a (1ms)",
    `${E}[31m✖ the one that broke (3ms)${E}[39m`,
    "  AssertionError [ERR_ASSERTION]: expected 1 got 2",
    ...Array(400).fill("✔ passing (1ms)"),
    `${E}[31m NX ${E}[39m  Running target test for 6 projects failed`,
    "Failed tasks:",
    "- server:test",
  ].join("\n");
  const e = gateRunner.failureEvidence(out);
  const lines = e.split("\n");
  assert.strictEqual(lines[0], "✖ the one that broke (3ms)", "ANSI stripped, failure first");
  assert.strictEqual(lines[1], "AssertionError [ERR_ASSERTION]: expected 1 got 2");
  assert.match(lines[2], /Running target test for 6 projects failed/);
  assert.match(e, /\n---\n/, "then the tail, separated");
  assert.ok(Buffer.byteLength(e, "utf8") <= 2600, `bounded, saw ${Buffer.byteLength(e, "utf8")}`);
  assert.ok(!e.split("\n---\n")[0].includes("✔"), "no passing line is picked up as a failure line, not even one whose title says failed");
  // Nothing matched: the plain tail, unchanged.
  assert.strictEqual(gateRunner.failureEvidence("all good\nfine"), "all good\nfine");
  assert.strictEqual(gateRunner.failureEvidence("✔ edge running -> failed (1ms)\nℹ pass 1"), "✔ edge running -> failed (1ms)\nℹ pass 1", "a passing title containing 'failed' is not a failure line");
});

test("a failed command gate's fact carries the failure lines, not just the tail", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const output = ["✖ the broken one", ...Array(300).fill("✔ fine"), "Failed tasks:", "- server:test"].join("\n");
  const { deps, seen } = fakes({ suite: () => ({ ok: false, code: 1, output }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(seen.facts[0].markdown, /✖ the broken one/);
  assert.match(seen.escalations[0].evidence, /✖ the broken one/);
});

// -------------------------------------------------- spor work --regate <run> --
// A gate can refuse for a reason that is not the item's (a red trusted ref, a
// flaky suite). The fail-closed shape leaves the item demoted and blocked by
// an escalation, its work committed in a worktree, and — before this — no way
// back but redoing it. `--regate` re-judges the same run after the cause is
// fixed, under attempt-scoped ids, and undoes the refusal's graph state on a
// pass.

test("end to end: a run refused for an external cause is re-judged with --regate — new attempt-scoped facts, the escalation closed, nothing redone", () => {
  const { home, repo, nodes, outfile } = cliFixture({ factoryPayload: OK_FACTORY });
  // The trusted ref's suite is red for a reason outside the item (an env the
  // box lacks); the fix arrives later, outside the branch.
  fs.writeFileSync(path.join(repo, "test", "acceptance.js"), 'const fs = require("fs");\nif (!fs.existsSync("lib/fixed.js")) { console.error("✖ the trusted ref is red"); process.exit(1); }\n');
  git(repo, "checkout", "-q", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "a red trusted suite");
  git(repo, "checkout", "-q", "impl");
  git(repo, "merge", "-q", "--no-edit", "main");
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() };
  const first = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"], env);
  assert.strictEqual(first.status, 0, `${first.stderr}\n${first.stdout}`);
  assert.match(first.stdout, /gate acceptance failed on task-ready/);
  const runId = fs.readdirSync(path.join(home, "journal", "dispatch")).find((f) => f.endsWith(".run.json")).replace(".run.json", "");
  const recordPath = path.join(home, "journal", "dispatch", `${runId}.run.json`);
  const refused = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.strictEqual(refused.gate_state, "failed");
  assert.match(refused.gate_escalated_to, /^task-gate-acceptance-ready-/, "the loop stamps the escalation it filed onto the run record");
  const escalation = refused.gate_escalated_to;
  assert.ok(fs.existsSync(path.join(nodes, `${escalation}.md`)));
  const firstFacts = fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-acceptance-ready-"));
  assert.strictEqual(firstFacts.length, 1);

  // Refusals first: no such run; a run that is not a claim; no factory.
  const nope = cli(["work", "--regate", "deadbeef", "--factory", "factory-demo"], env);
  assert.strictEqual(nope.status, 1);
  assert.match(nope.stderr, /no run record matches 'deadbeef'/);
  const bare = cli(["work", "--regate", runId.slice(0, 8)], env);
  assert.strictEqual(bare.status, 1);
  assert.match(bare.stderr, /needs a factory/);

  // The cause is fixed on the TRUSTED REF, after the branch was cut — the
  // branch's own base is still red (issue-spor-command-gate-judges-stale-
  // branch-base), so the re-gate must merge main in before judging.
  git(repo, "checkout", "-q", "main");
  fs.writeFileSync(path.join(repo, "lib", "fixed.js"), "module.exports = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fix the trusted ref");
  git(repo, "checkout", "-q", "impl");
  const second = cli(["work", "--regate", runId.slice(0, 8), "--factory", "factory-demo"], env);
  assert.strictEqual(second.status, 0, `${second.stderr}\n${second.stdout}`);
  assert.match(second.stdout, /merged main \([0-9a-f]{8}\) into .* before re-gating/);
  assert.ok(execFileSync("git", ["-C", repo, "merge-base", "--is-ancestor", "main", "impl"], { env: gitEnv(), encoding: "utf8" }) === "", "the branch now contains the trusted ref");
  assert.match(second.stdout, /re-gating task-ready — run [0-9a-f]{8}, attempt 2, under factory-demo \(previously failed/);
  assert.match(second.stdout, /gate acceptance passed on task-ready/);
  assert.match(second.stdout, new RegExp(`re-gate of task-ready passed — .*closed ${escalation} with art-regate-ready-[0-9a-f]{8}-r2-`));
  const facts = fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-acceptance-ready-"));
  assert.strictEqual(facts.length, 2, `the first verdict's fact stands beside the second's, saw ${facts}`);
  assert.ok(facts.some((f) => /-r2-/.test(f)), `the re-gate's fact is attempt-scoped: ${facts}`);
  const regate = fs.readdirSync(nodes).find((f) => f.startsWith("art-regate-ready-"));
  assert.ok(regate, "a resolving artifact was written for the escalation");
  assert.match(fs.readFileSync(path.join(nodes, regate), "utf8"), new RegExp(`- \\{type: resolves, to: ${escalation}\\}`));
  const after = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.strictEqual(after.gate_state, "passed", "the settled verdict on the record is the re-gate's");
  // The attempt's identity is the LEASE's (task-spor-fold-gate-and-integration-into-one-workflow).
  assert.strictEqual(require("../lib/shell/stage-projection.js").pipelineAttempt(after, require("../lib/shell/stage-projection.js").pipelineLease(home, after)), 1);
  assert.match(after.gate_reason, /gate\(s\) passed/);
  assert.strictEqual(fs.readFileSync(path.join(nodes, "task-ready.md"), "utf8").includes("status: open"), true, "the stub never claimed completion, so nothing is promoted");
  assert.strictEqual(execFileSync("git", ["-C", repo, "worktree", "list"], { env: gitEnv(), encoding: "utf8" }).trim().split("\n").length, 1, "the re-gate's tree is cleaned up");

  // A passed run is not re-judged again.
  const again = cli(["work", "--regate", runId.slice(0, 8), "--factory", "factory-demo"], env);
  assert.strictEqual(again.status, 1);
  assert.match(again.stderr, /already read 'passed'/);
});

// issue-spor-regate-omits-worker-id: --regate is a single-shot invocation with
// no work-loop worker to inherit an identity from, unlike the loop's own call
// site (which threads `workerId` through for exactly this reason). The bug:
// cmdWorkRegate's ctx omitted it, so a re-pin triggered on the --regate path
// (here, the trusted-ref merge moving the tree) permanently stamped the fresh
// candidate's `provenance.worker` null — permanent because a candidate's
// identity is content-addressed and a later re-pin cannot backfill an earlier
// one's provenance.
test("--regate re-pins the factory candidate with THIS invocation's own worker identity, not null", () => {
  const { home, repo, nodes, outfile } = cliFixture({ factoryPayload: { ...OK_FACTORY, implementation: { profile: "profile-impl" } } });
  fs.writeFileSync(path.join(repo, "test", "acceptance.js"), 'const fs = require("fs");\nif (!fs.existsSync("lib/fixed.js")) { console.error("✖ the trusted ref is red"); process.exit(1); }\n');
  git(repo, "checkout", "-q", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "a red trusted suite");
  git(repo, "checkout", "-q", "impl");
  git(repo, "merge", "-q", "--no-edit", "main");
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: outfile, PATH: pathWithOnlyGitAndNode() };
  const first = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"], env);
  assert.strictEqual(first.status, 0, `${first.stderr}\n${first.stdout}`);
  const runId = fs.readdirSync(path.join(home, "journal", "dispatch")).find((f) => f.endsWith(".run.json")).replace(".run.json", "");
  const recordPath = path.join(home, "journal", "dispatch", `${runId}.run.json`);
  const refused = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.ok(refused.impl_candidate, "the work loop's own run pinned a candidate even though the gate later refused");
  assert.ok(refused.impl_candidate.provenance.worker, "the loop's own workerId is recorded — this half was never broken");
  const loopWorker = refused.impl_candidate.provenance.worker;

  // Fix the trusted ref and re-gate; the merge below moves the tree, so the
  // re-gate's own readChanged() re-pins a NEW ("superseded") candidate — from
  // THIS single-shot --regate invocation, never the work loop.
  git(repo, "checkout", "-q", "main");
  fs.writeFileSync(path.join(repo, "lib", "fixed.js"), "module.exports = true;\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "fix the trusted ref");
  git(repo, "checkout", "-q", "impl");
  const second = cli(["work", "--regate", runId.slice(0, 8), "--factory", "factory-demo"], env);
  assert.strictEqual(second.status, 0, `${second.stderr}\n${second.stdout}`);
  const after = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.notStrictEqual(after.impl_candidate.candidate_id, refused.impl_candidate.candidate_id, "the merge moved the tree, so the regate really did re-pin");
  assert.ok(after.impl_candidate.provenance.worker, "the regate's own worker identity is recorded on the re-pin, never null");
  assert.notStrictEqual(after.impl_candidate.provenance.worker, loopWorker, "a single-shot regate mints its own identity rather than borrowing the loop's");
});

// ------------------------------------ spor work --regate-flakes (flake sweep) --
// task-spor-gate-escalation-auto-regate-on-flake-fix: a refusal whose only
// failing tests belong to a since-FIXED flake is re-gated without a person, and
// only a passing re-gate retires its escalation. The refusal record and the
// escalation carry the failing tests as structured data; a flake issue declares
// the tests it covers in `covers_tests:`.

test("failingTests keeps only the test files of a readable, untruncated reading", () => {
  assert.deepStrictEqual(gates.failingTests({ files: ["test/a.test.js", "lib/x.js", "test/b.js"] }), ["test/a.test.js", "test/b.js"]);
  assert.strictEqual(gates.failingTests({ files: ["lib/x.js"] }), null, "no test file named: nothing to cover");
  assert.strictEqual(gates.failingTests({ files: ["test/a.test.js"], unreadable: true }), null, "an unreadable run makes the list untrustworthy");
  assert.strictEqual(gates.failingTests({ files: ["test/a.test.js"], truncated: true }), null);
  assert.strictEqual(gates.failingTests(null), null);
});

test("flakeCoverage: ALL failing tests covered by a FIXED flake, never twice for the same set", () => {
  const covering = [
    { id: "issue-flake-a", covers: ["test/a.test.js"], fixed: true },
    { id: "issue-flake-b", covers: ["test/b.test.js"], fixed: false },
  ];
  const all = gates.flakeCoverage(["test/a.test.js"], covering);
  assert.strictEqual(all.covered, true);
  assert.deepStrictEqual(all.issues, ["issue-flake-a"]);
  const mixed = gates.flakeCoverage(["test/a.test.js", "test/real.test.js"], covering);
  assert.strictEqual(mixed.covered, false);
  assert.deepStrictEqual(mixed.uncovered, ["test/real.test.js"]);
  assert.match(mixed.why, /no known flake/);
  const open = gates.flakeCoverage(["test/b.test.js"], covering);
  assert.strictEqual(open.covered, false);
  assert.match(open.why, /issue-flake-b.*not fixed yet/);
  assert.strictEqual(gates.flakeCoverage([], covering).covered, false, "no recorded failing tests never triggers");
  const recurred = gates.flakeCoverage(["test/a.test.js"], [...covering, { id: "issue-flake-a-r2", covers: ["test/a.test.js"], fixed: false }]);
  assert.strictEqual(recurred.covered, false, "an open recurrence beside the fixed original says the fix did not hold");
  const both = [{ id: "issue-flake-a", covers: ["test/a.test.js"], fixed: true }, { id: "issue-flake-c", covers: ["test/c.test.js"], fixed: true }];
  assert.strictEqual(gates.flakeCoverage(["test/c.test.js"], both, { attempted: ["issue-flake-a", "issue-flake-c"] }).covered, false, "a union of earlier attempts bounds tests that fail by turns");
  const again = gates.flakeCoverage(["test/a.test.js"], covering, { attempted: ["issue-flake-a"] });
  assert.strictEqual(again.covered, false);
  assert.match(again.why, /already re-gated once/);
});

// task-spor-regate-flakes-read-graph-failing-tests: flakeSweepPlan must not
// depend solely on a LOCAL run record for the refusal's failing-test list —
// the escalation node itself carries `failing_tests:` (buildGateWorkNode), and
// that survives both a run record that never had the field and one that has
// since been pruned from this box's journal entirely.
function flakeGraphFixture({ escalationFailingTests = ["test/flaky.test.js"], flakeStatus = "resolved", covers = ["test/flaky.test.js"], escalationProject = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-graph-"));
  fs.writeFileSync(
    path.join(dir, "issue-flake-known.md"),
    `---\nid: issue-flake-known\ntype: issue\ntitle: A known flake\nsummary: test/flaky.test.js flakes under load.\nstatus: ${flakeStatus}\ncovers_tests: [${covers.join(", ")}]\ndate: 2026-08-26\n---\nFlaky.\n`
  );
  fs.writeFileSync(path.join(dir, "task-ready.md"), "---\nid: task-ready\ntype: task\ntitle: Ready\nsummary: The gated work item.\nstatus: open\ndate: 2026-08-26\n---\nWork.\n");
  fs.writeFileSync(
    path.join(dir, "task-gate-acceptance-ready-x.md"),
    [
      "---",
      "id: task-gate-acceptance-ready-x",
      "type: task",
      ...(escalationProject ? [`project: ${escalationProject}`] : []),
      "title: Gate escalation — gate-acceptance refused task-ready",
      "summary: The gate-acceptance gate refused task-ready.",
      "status: open",
      "requires: [human]",
      `failing_tests: [${escalationFailingTests.join(", ")}]`,
      "date: 2026-08-26",
      "edges:",
      "  - {type: blocks, to: task-ready}",
      "---",
      "",
      "Refused.",
      "",
    ].join("\n")
  );
  const graphLib = require("../lib/graph.js");
  return { dir, graph: graphLib.loadGraph(dir) };
}

test("flakeSweepPlan: a graph-only escalation (no local run record at all) covered by a fixed flake plans a REPORT, never a regate", () => {
  const { graph } = flakeGraphFixture({ escalationFailingTests: ["test/flaky.test.js"] });
  const sporCli = require("../bin/spor.js");
  const plan = sporCli.flakeSweepPlan([], graph, { trustedRef: "main" });
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].action, "report");
  assert.strictEqual(plan[0].escalation, "task-gate-acceptance-ready-x");
  assert.strictEqual(plan[0].itemId, "task-ready");
  assert.deepStrictEqual(plan[0].issues, ["issue-flake-known"]);
  assert.strictEqual(plan[0].record, undefined, "there is no runnable candidate to re-gate from");
});

test("flakeSweepPlan: a local run record with no gate_failing_tests falls back to the escalation node's and still regates", () => {
  const { graph } = flakeGraphFixture({ escalationFailingTests: ["test/flaky.test.js"] });
  const sporCli = require("../bin/spor.js");
  const record = { run_id: "11111111-2222-3333-4444-555555555555", node_id: "task-ready", gate_state: "failed", gate_escalated_to: "task-gate-acceptance-ready-x" };
  const plan = sporCli.flakeSweepPlan([record], graph, { trustedRef: "main" });
  assert.strictEqual(plan.length, 1, "the escalation is handled once via the record, never duplicated by the graph-only pass");
  assert.strictEqual(plan[0].action, "regate");
  assert.strictEqual(plan[0].record, record);
  assert.deepStrictEqual(plan[0].issues, ["issue-flake-known"]);
});

test("flakeSweepPlan: an uncovered failing test takes no action, whether read from the record or the graph fallback", () => {
  const { graph } = flakeGraphFixture({ escalationFailingTests: ["test/real.test.js"], covers: ["test/flaky.test.js"] });
  const sporCli = require("../bin/spor.js");
  const graphOnlyPlan = sporCli.flakeSweepPlan([], graph, { trustedRef: "main" });
  assert.strictEqual(graphOnlyPlan.length, 1);
  assert.strictEqual(graphOnlyPlan[0].action, "skip");
  assert.match(graphOnlyPlan[0].why, /no known flake/);

  const record = { run_id: "11111111-2222-3333-4444-555555555556", node_id: "task-ready", gate_state: "failed", gate_escalated_to: "task-gate-acceptance-ready-x" };
  const recordPlan = sporCli.flakeSweepPlan([record], graph, { trustedRef: "main" });
  assert.strictEqual(recordPlan.length, 1);
  assert.strictEqual(recordPlan[0].action, "skip");
  assert.match(recordPlan[0].why, /no known flake/);
});

// A demo repo whose trusted suite fails naming `failing` test files until
// lib/fixed.js exists on main — the shape of a flake that a later fix clears.
function flakeSweepFixture({ failing, flakeStatus = "resolved", covers = ["test/flaky.test.js"] }) {
  const fx = cliFixture({ factoryPayload: OK_FACTORY });
  const { repo, nodes } = fx;
  const lines = failing.map((f) => `console.error("✖ a flaky case\\n    at ${f}:3:1");`).join("\n");
  fs.writeFileSync(path.join(repo, "test", "acceptance.js"), `const fs = require("fs");\nif (!fs.existsSync("lib/fixed.js")) { ${lines} process.exit(1); }\n`);
  git(repo, "checkout", "-q", "main");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "a suite that flakes");
  git(repo, "checkout", "-q", "impl");
  git(repo, "merge", "-q", "--no-edit", "main");
  fs.writeFileSync(
    path.join(nodes, "issue-flake-known.md"),
    `---\nid: issue-flake-known\ntype: issue\ntitle: A known flake\nsummary: test/flaky.test.js flakes under load.\nstatus: ${flakeStatus}\ncovers_tests: [${covers.join(", ")}]\ndate: 2026-08-26\n---\nFlaky.\n`
  );
  const env = { SPOR_HOME: fx.home, XDG_CONFIG_HOME: fx.home, GATE_OUTFILE: fx.outfile, PATH: pathWithOnlyGitAndNode() };
  const first = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"], env);
  assert.strictEqual(first.status, 0, `${first.stderr}\n${first.stdout}`);
  const runId = fs.readdirSync(path.join(fx.home, "journal", "dispatch")).find((f) => f.endsWith(".run.json")).replace(".run.json", "");
  const recordPath = path.join(fx.home, "journal", "dispatch", `${runId}.run.json`);
  const fixMain = () => {
    git(repo, "checkout", "-q", "main");
    fs.writeFileSync(path.join(repo, "lib", "fixed.js"), "module.exports = true;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fix the flake");
    git(repo, "checkout", "-q", "impl");
  };
  return { ...fx, env, runId, recordPath, fixMain, record: () => JSON.parse(fs.readFileSync(recordPath, "utf8")) };
}

test("the refusal record and the escalation carry the structured failing-test list", () => {
  const f = flakeSweepFixture({ failing: ["test/flaky.test.js", "test/other.test.js"] });
  const rec = f.record();
  assert.strictEqual(rec.gate_state, "failed");
  assert.deepStrictEqual(rec.gate_failing_tests, ["test/flaky.test.js", "test/other.test.js"]);
  const esc = fs.readFileSync(path.join(f.nodes, `${rec.gate_escalated_to}.md`), "utf8");
  assert.match(esc, /^failing_tests: \[test\/flaky\.test\.js, test\/other\.test\.js\]$/m);
  const graphLib = require("../lib/graph.js");
  assert.deepStrictEqual(graphLib.loadGraph(f.nodes).nodes[rec.gate_escalated_to].failing_tests, ["test/flaky.test.js", "test/other.test.js"], "it parses back as a list");
});

test("an ALL-flake refusal re-gates unattended and retires its escalation on a pass — the item's status is left alone", () => {
  const f = flakeSweepFixture({ failing: ["test/flaky.test.js"] });
  const escalation = f.record().gate_escalated_to;
  // A refusal that rolled the item's completion back: the sweep must not
  // restore it (no terminal status on the target from this path).
  runnerStamp(f.home, f.runId, { gate_demoted: true });
  f.fixMain();
  const r = cli(["work", "--regate-flakes", "--factory", "factory-demo"], f.env);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /re-gating task-ready \(run [0-9a-f]{8}\) unattended — every failing test is covered by a fixed flake \(issue-flake-known\)/);
  assert.match(r.stdout, new RegExp(`closed ${escalation} with art-regate-ready-`));
  assert.match(r.stdout, /left task-ready's status for a person/);
  const art = fs.readdirSync(f.nodes).find((n) => n.startsWith("art-regate-ready-"));
  const body = fs.readFileSync(path.join(f.nodes, art), "utf8");
  assert.match(body, new RegExp(`- \\{type: resolves, to: ${escalation}\\}`));
  assert.match(body, /- \{type: relates-to, to: issue-flake-known\}/);
  assert.match(body, /UNATTENDED/);
  assert.match(fs.readFileSync(path.join(f.nodes, "task-ready.md"), "utf8"), /status: open/, "the target's status is untouched");
  const after = f.record();
  assert.strictEqual(after.gate_state, "passed");
  assert.deepStrictEqual(after.gate_flake_regate.issues, ["issue-flake-known"]);
  assert.strictEqual(after.gate_failing_tests, null, "a passing attempt leaves no failing tests standing");
  // Nothing left to do on a second sweep.
  const again = cli(["work", "--regate-flakes", "--factory", "factory-demo"], f.env);
  assert.strictEqual(again.status, 0, again.stderr);
  assert.match(again.stdout, /flake sweep — 0 escalation\(s\) retired, 0 attempt\(s\) did not clear, 0 left/);
});

test("a MIXED refusal (a flake beside a real failure) is left for a person", () => {
  const f = flakeSweepFixture({ failing: ["test/flaky.test.js", "test/real.test.js"] });
  f.fixMain();
  const r = cli(["work", "--regate-flakes", "--factory", "factory-demo"], f.env);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /left task-gate-acceptance-ready-.* — test\/real\.test\.js belongs to no known flake/);
  const after = f.record();
  assert.strictEqual(after.gate_state, "failed");
  assert.strictEqual(after.gate_regate_count || 0, 0, "nothing was re-gated");
  assert.ok(!fs.readdirSync(f.nodes).some((n) => n.startsWith("art-regate-")));
});

test("a flake issue that is not FIXED yet does not trigger a re-gate", () => {
  const f = flakeSweepFixture({ failing: ["test/flaky.test.js"], flakeStatus: "open" });
  f.fixMain();
  const r = cli(["work", "--regate-flakes", "--factory", "factory-demo"], f.env);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /covered only by issue-flake-known, which is not fixed yet/);
  assert.strictEqual(f.record().gate_regate_count || 0, 0);
});

test("a re-gate that still FAILS keeps the escalation, annotates it, and is never retried against the same flake", () => {
  const f = flakeSweepFixture({ failing: ["test/flaky.test.js"] });
  const escalation = f.record().gate_escalated_to;
  // The flake issue reads fixed, but main was never actually fixed.
  const r = cli(["work", "--regate-flakes", "--factory", "factory-demo"], f.env);
  assert.strictEqual(r.status, 1, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, /re-gate of task-ready failed/);
  assert.ok(!fs.readdirSync(f.nodes).some((n) => n.startsWith("art-regate-")), "no resolving artifact: the escalation stays");
  const graphLib = require("../lib/graph.js");
  const resolution = require("../lib/kernel/resolution.js");
  const g = graphLib.loadGraph(f.nodes);
  assert.strictEqual(resolution.resolutionOf(g, escalation), null, "the original escalation is still open");
  const note = fs.readdirSync(f.nodes).find((n) => n.startsWith("art-flake-regate-"));
  assert.ok(note, "the escalation is annotated");
  const body = fs.readFileSync(path.join(f.nodes, note), "utf8");
  assert.match(body, new RegExp(`- \\{type: relates-to, to: ${escalation}\\}`));
  assert.doesNotMatch(body, /type: resolves/);
  const after = f.record();
  assert.strictEqual(after.gate_state, "failed");
  assert.strictEqual(after.gate_flake_regate.state, "failed");
  const again = cli(["work", "--regate-flakes", "--factory", "factory-demo"], f.env);
  assert.match(again.stdout, /already re-gated once against issue-flake-known/);
  assert.strictEqual(require("../lib/shell/stage-projection.js").pipelineAttempt(f.record(), require("../lib/shell/stage-projection.js").pipelineLease(f.home, f.record())), 1, "the same fix is never tried twice");
});

test("an EMPTY-diff refusal whose item's resolver cites commits already on the trusted ref is retired without a re-gate", () => {
  const fx = cliFixture({ factoryPayload: OK_FACTORY });
  const { repo, nodes, home } = fx;
  git(repo, "reset", "-q", "--hard", "main"); // the branch carries nothing: the work already landed on main
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: fx.outfile, PATH: pathWithOnlyGitAndNode() };
  const first = cli(["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"], env);
  assert.strictEqual(first.status, 0, `${first.stderr}\n${first.stdout}`);
  const runId = fs.readdirSync(path.join(home, "journal", "dispatch")).find((f) => f.endsWith(".run.json")).replace(".run.json", "");
  const recordPath = path.join(home, "journal", "dispatch", `${runId}.run.json`);
  const rec = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.strictEqual(rec.gate_empty_diff, true, "the empty-diff refusal says so structurally");
  const escalation = rec.gate_escalated_to;
  // No resolver yet: left for a person.
  const early = cli(["work", "--regate-flakes", "--factory", "factory-demo"], env);
  assert.match(early.stdout, /empty diff, but task-ready has no live resolver/);
  const sha = git(repo, "rev-parse", "main").trim();
  fs.writeFileSync(path.join(nodes, "art-ready-done.md"), `---\nid: art-ready-done\ntype: artifact\ntitle: Ready is done\nsummary: Landed on main.\ncommits: [demo@${sha.slice(0, 12)}]\ndate: 2026-08-26\nedges:\n  - {type: resolves, to: task-ready}\n---\nDone.\n`);
  const r = cli(["work", "--regate-flakes", "--factory", "factory-demo"], env);
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  assert.match(r.stdout, new RegExp(`retired ${escalation} .* with art-gate-retire-ready-`));
  const art = fs.readdirSync(nodes).find((n) => n.startsWith("art-gate-retire-ready-"));
  assert.match(fs.readFileSync(path.join(nodes, art), "utf8"), new RegExp(`- \\{type: resolves, to: ${escalation}\\}`));
  const after = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.strictEqual(after.gate_state, "failed", "no verdict is laundered — only the escalation is retired");
  assert.ok(after.gate_retired);
});

// issue-spor-regate-flakes-review-defects, defect 1: the empty-diff retire
// path must honor the SAME controller-completion/integration-stage skips the
// "regate" action already applies — retiring the escalation directly (with no
// re-run of gates/integration/completion) is exactly the shortcut those skips
// exist to prevent for a controller-completion run or an integration-stage
// factory.
function emptyDiffOnMainFixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-emptydiff-"));
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: gitEnv(), stdio: "ignore" });
  git(dir, "config", "user.email", "t@t");
  git(dir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "f.txt"), "x\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "the work, already landed");
  const sha = git(dir, "rev-parse", "main").trim();

  const nodesDir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-emptydiff-nodes-"));
  const write = (id, front, body) => fs.writeFileSync(path.join(nodesDir, `${id}.md`), `---\nid: ${id}\n${front}date: 2026-08-26\n---\n${body}\n`);
  write("task-ready", "type: task\ntitle: Ready\nsummary: The gated work item.\nstatus: open\n", "Work.");
  write(
    "art-ready-done",
    `type: artifact\ntitle: Ready is done\nsummary: Landed on main.\ncommits: [demo@${sha.slice(0, 12)}]\nedges:\n  - {type: resolves, to: task-ready}\n`,
    "Done."
  );
  write(
    "task-gate-acceptance-ready-x",
    "type: task\ntitle: Gate escalation\nsummary: The gate refused task-ready.\nstatus: open\nrequires: [human]\nedges:\n  - {type: blocks, to: task-ready}\n",
    "Refused."
  );
  const graphLib = require("../lib/graph.js");
  return { dir, graph: graphLib.loadGraph(nodesDir) };
}

test("flakeSweepPlan does not plan a direct empty-diff retire for a controller-completion record", () => {
  const { dir, graph } = emptyDiffOnMainFixture();
  const completionKernel = require("../lib/kernel/completion.js");
  const record = {
    run_id: "22222222-3333-4444-5555-666666666601",
    node_id: "task-ready",
    gate_state: "failed",
    gate_empty_diff: true,
    gate_escalated_to: "task-gate-acceptance-ready-x",
    cwd: dir,
    impl_claim: { completion: { by: "controller" } },
  };
  const sporCli = require("../bin/spor.js");
  const plan = sporCli.flakeSweepPlan([record], graph, { trustedRef: "main", isController: completionKernel.isControllerRecord });
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].action, "skip", "a controller-completion run must not be retired unattended, even on an empty diff");
  assert.match(plan[0].why, /re-gate it by hand/);
});

test("flakeSweepPlan does not plan a direct empty-diff retire for a factory with an integration stage", () => {
  const { dir, graph } = emptyDiffOnMainFixture();
  const record = {
    run_id: "22222222-3333-4444-5555-666666666602",
    node_id: "task-ready",
    gate_state: "failed",
    gate_empty_diff: true,
    gate_escalated_to: "task-gate-acceptance-ready-x",
    cwd: dir,
  };
  const sporCli = require("../bin/spor.js");
  const plan = sporCli.flakeSweepPlan([record], graph, { trustedRef: "main", hasIntegration: true });
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].action, "skip", "a factory with an integration stage must not be retired unattended, even on an empty diff");
  assert.match(plan[0].why, /integration stage would land the branch/);
});

test("flakeSweepPlan still retires an empty-diff refusal directly for an ordinary agent-completion, non-integration factory", () => {
  const { dir, graph } = emptyDiffOnMainFixture();
  const record = {
    run_id: "22222222-3333-4444-5555-666666666603",
    node_id: "task-ready",
    gate_state: "failed",
    gate_empty_diff: true,
    gate_escalated_to: "task-gate-acceptance-ready-x",
    cwd: dir,
  };
  const sporCli = require("../bin/spor.js");
  const plan = sporCli.flakeSweepPlan([record], graph, { trustedRef: "main" });
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].action, "retire", "the ordinary case (no controller-completion, no integration stage) is unchanged");
});

// issue-spor-regate-flakes-review-defects / issue-spor-flake-sweep-
// unconditional-reservation-overwrite, defect 2: the reservation write must
// be a CAS on gate_flake_regate, not an unconditional stamp — two concurrent
// sweeps reading the same stale prior must not both land a reservation (which
// would let the same run be re-gated twice).
test("the flake-sweep reservation CAS refuses a write when gate_flake_regate has moved since the caller's read", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-cas-"));
  const dir = path.join(home, "journal", "dispatch");
  fs.mkdirSync(dir, { recursive: true });
  const runId = "33333333-4444-5555-6666-777777777777";
  const recordPath = path.join(dir, `${runId}.run.json`);
  fs.writeFileSync(recordPath, JSON.stringify({ run_id: runId, node_id: "task-ready", gate_state: "failed" }));

  const sporCli = require("../bin/spor.js");
  const firstReservation = { issues: ["issue-flake-a"], tests: ["test/a.test.js"], at: "2026-09-27T00:00:00.000Z", state: "running" };
  // Sweep #1 reads gate_flake_regate as absent (prior: null) and reserves.
  const r1 = sporCli.casFlakeRegateReservation(home, runId, null, firstReservation);
  assert.ok(r1 && r1.gate_flake_regate && r1.gate_flake_regate.at === firstReservation.at, "the first sweep's reservation lands");

  // Sweep #2 read the SAME stale snapshot (prior: null, taken before sweep #1
  // wrote) and tries to reserve the same run against the same issue.
  const secondReservation = { issues: ["issue-flake-a"], tests: ["test/a.test.js"], at: "2026-09-27T00:00:01.000Z", state: "running" };
  const r2 = sporCli.casFlakeRegateReservation(home, runId, null, secondReservation);
  assert.strictEqual(r2, null, "a stale-prior reservation must be refused, never overwrite a live one");

  const onDisk = JSON.parse(fs.readFileSync(recordPath, "utf8"));
  assert.strictEqual(onDisk.gate_flake_regate.at, firstReservation.at, "the first sweep's reservation still stands on disk");

  // A THIRD sweep that reads the CURRENT (post-r1) state as its prior may
  // still legitimately update it (e.g. handing the reservation back).
  const r3 = sporCli.casFlakeRegateReservation(home, runId, r1.gate_flake_regate, null);
  assert.notStrictEqual(r3, null, "a correctly-CAS'd write against the current value is accepted");
  assert.strictEqual(r3.gate_flake_regate, null);
});

function runnerStamp(home, runId, patch) {
  const runs = require("../lib/shell/agent-dispatch-runner.js");
  runs.stampGateState(home, runId, patch, { allowSettledPatch: true });
}

test("stampGateState refuses to overwrite a settled verdict unless the caller is an explicit re-gate", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-stamp-"));
  const dir = path.join(home, "journal", "dispatch");
  fs.mkdirSync(dir, { recursive: true });
  const id = "11111111-2222-3333-4444-555555555555";
  fs.writeFileSync(path.join(dir, `${id}.run.json`), JSON.stringify({ run_id: id, state: "done", gate_state: "failed", gate_reason: "red" }));
  const runs = require("../lib/shell/agent-dispatch-runner.js");
  runs.stampGateState(home, id, { gate_state: "running" });
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, `${id}.run.json`), "utf8")).gate_state, "failed", "an ordinary stamp cannot launder a settled verdict");
  runs.stampGateState(home, id, { gate_state: "running", gate_regate_count: 1 }, { force: true });
  const after = JSON.parse(fs.readFileSync(path.join(dir, `${id}.run.json`), "utf8"));
  assert.strictEqual(after.gate_state, "running");
  assert.strictEqual(after.gate_regate_count, 1);
  assert.strictEqual(after.gate_reason, "red", "force only writes what it was given");
});

// task-spor-gate-escalation-bounded-auto-retry: a narrower second door than
// `force` — it lets a patch through on a settled record only when the patch
// never touches `gate_state` itself, which is exactly what the bounded
// escalation-retry writer needs (updating gate_escalated_to/gate_demoted/
// gate_escalation_failed/the retry bookkeeping on a run that settled long
// ago) without being able to reopen the verdict beside those fields.
test("stampGateState's allowSettledPatch lets non-gate_state fields through on a settled record, but never gate_state itself", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-stamp-settled-"));
  const dir = path.join(home, "journal", "dispatch");
  fs.mkdirSync(dir, { recursive: true });
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const file = path.join(dir, `${id}.run.json`);
  fs.writeFileSync(file, JSON.stringify({ run_id: id, state: "done", gate_state: "failed", gate_escalation_failed: true }));
  const runs = require("../lib/shell/agent-dispatch-runner.js");

  // Without the flag: the ordinary refusal, exactly as above.
  runs.stampGateState(home, id, { gate_escalated_to: "task-gate-x" });
  assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).gate_escalated_to, undefined, "no door, no write");

  // With the flag, a patch that never names gate_state lands.
  runs.stampGateState(home, id, { gate_escalated_to: "task-gate-x", gate_escalation_failed: false, gate_escalation_pending: null }, { allowSettledPatch: true });
  const landed = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(landed.gate_state, "failed", "the verdict itself never moved");
  assert.strictEqual(landed.gate_escalated_to, "task-gate-x");
  assert.strictEqual(landed.gate_escalation_failed, false);
  assert.strictEqual(landed.gate_escalation_pending, null);

  // With the flag, a patch that DOES name gate_state is still refused — the
  // flag only ever widens what moves BESIDE the verdict, never the verdict.
  runs.stampGateState(home, id, { gate_state: "passed" }, { allowSettledPatch: true });
  assert.strictEqual(JSON.parse(fs.readFileSync(file, "utf8")).gate_state, "failed", "allowSettledPatch is not force");
});

// ----------------------------------------- retryOneEscalation, end to end --
// task-spor-gate-escalation-bounded-auto-retry: the writer that reconstructs
// `deps.escalate`+`deps.demote` from a run record's `gate_escalation_pending`
// and replays them, without re-running anything the original pipeline did.

function scratchGraphForRetry() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-escalation-retry-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  fs.writeFileSync(path.join(home, "nodes", "task-demo.md"), "---\nid: task-demo\ntype: task\ntitle: Demo\nsummary: A demo task.\nstatus: done\n---\nBody.\n");
  return { home, cfg, dispatchRuns };
}

function pendingRecord(dispatchRuns, home, runId, patch = {}) {
  const pending = {
    gateId: "acceptance", attempt: undefined, attempts: [{ verdict: "failed", detail: "the suite failed" }], detail: "the suite failed", evidence: "", findings: [], ledger: [],
    factId: gateRunner.gateFactId("acceptance", "task-demo", runId, 0, 0),
    ...(patch.pending || {}),
  };
  delete patch.pending;
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, {
    run_id: runId, node_id: "task-demo", state: "done", terminal_state: "resolved", terminal_enforced: true, item_repo: null,
    gate_state: "failed", gate_escalation_failed: true, gate_escalation_pending: pending, gate_escalation_retry_count: 0,
    ...patch,
  });
  return dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
}

const RETRY_FACTORY = { id: "factory-test", gates: [{ id: "acceptance", kind: "command", command: "npm test" }] };

test("retryOneEscalation lands the write on retry, demotes the item, and clears the failed marker", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const record = pendingRecord(dispatchRuns, home, runId);

  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: RETRY_FACTORY, log: () => {}, home });

  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_state, "failed", "the verdict itself never moves");
  assert.strictEqual(after.gate_escalation_failed, false);
  assert.strictEqual(after.gate_escalation_pending, null);
  assert.strictEqual(after.gate_escalation_retry_count, 1);
  assert.ok(after.gate_escalated_to, "an escalation now exists");
  assert.deepStrictEqual(after.gate_escalation_ids, [after.gate_escalated_to]);

  assert.match(fs.readFileSync(path.join(home, "nodes", `${after.gate_escalated_to}.md`), "utf8"), /blocks/);
  assert.match(fs.readFileSync(path.join(home, "nodes", "task-demo.md"), "utf8"), /status: open/);

  // task-spor-escalation-retry-closing-artifact-and-integration-settle: the
  // refusal's art-gate fact still says no escalation could be filed, so the
  // landed retry writes a closing artifact beside it — relating to the fact,
  // the escalation and the item, resolving nothing (the escalation is still
  // a person's open item).
  const closing = fs.readdirSync(path.join(home, "nodes")).filter((f) => f.startsWith("art-gate-retry-acceptance-demo-"));
  assert.strictEqual(closing.length, 1, "one closing artifact");
  const closingMd = fs.readFileSync(path.join(home, "nodes", closing[0]), "utf8");
  assert.match(closingMd, new RegExp(`relates-to, to: ${record.gate_escalation_pending.factId}`), "relates to the refusal's own fact");
  assert.match(closingMd, new RegExp(`relates-to, to: ${after.gate_escalated_to}`), "relates to the escalation that landed");
  assert.match(closingMd, /relates-to, to: task-demo/);
  assert.doesNotMatch(closingMd, /type: resolves/, "closes the fact's stale claim; retires nothing");
  assert.match(closingMd, /rolled back done -> open/, "says what the demotion did");
  assert.match(closingMd, /task-demo/);

  // A replay of an already-landed retry (the clearing stamp did not land, or
  // a stale record was handed in) finds every write idempotent: the same
  // escalation, no second demotion, the same single closing artifact — and
  // the record still reads landed.
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: RETRY_FACTORY, log: () => {}, home });
  const again = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(again.gate_escalated_to, after.gate_escalated_to);
  assert.strictEqual(again.gate_escalation_failed, false);
  assert.deepStrictEqual(fs.readdirSync(path.join(home, "nodes")).filter((f) => f.startsWith("art-gate-retry-")), closing);
  assert.strictEqual(fs.readFileSync(path.join(home, "nodes", closing[0]), "utf8"), closingMd, "byte-identical on replay");
  assert.match(fs.readFileSync(path.join(home, "nodes", "task-demo.md"), "utf8"), /status: open/);
  fs.rmSync(home, { recursive: true, force: true });
});

// task-spor-escalation-retry-closing-artifact-and-integration-settle: an
// INTEGRATION-stage refusal leaves the same payload (integration-runner.js
// settle()), keyed `stage: "integration"`, and the SAME retry machine replays
// it — through the integration deps' own `escalate`, so the id and body a
// person reads are the ones the stage would have filed itself.
const RETRY_INTEGRATION_FACTORY = {
  id: "factory-test",
  gates: [{ id: "acceptance", kind: "command", command: "npm test" }],
  integration: { targetRef: "main", mode: "local", command: "npm test", strategy: "merge", serialize: "repo", cycles: 0, timeoutMs: 900000 },
};

test("retryOneEscalation replays an INTEGRATION-stage refusal through the integration deps, demotes, and closes the art-merge fact", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const integrationRunner = require("../lib/shell/integration-runner.js");
  const runId = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
  const factId = integrationRunner.integrationFactId("task-demo", runId, null, 0);
  const record = pendingRecord(dispatchRuns, home, runId, {
    pending: { stage: "integration", gateId: "integration", attempts: [{ verdict: "failed", detail: "npm test exited 1" }], detail: "npm test exited 1", evidence: "1 failing", factId, findings: undefined, ledger: undefined },
  });
  assert.strictEqual(record.gate_escalation_pending.stage, "integration");

  const logs = [];
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: RETRY_INTEGRATION_FACTORY, log: (l) => logs.push(l), warn: (l) => logs.push(l), home });

  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_escalation_failed, false);
  assert.strictEqual(after.gate_escalation_pending, null);
  assert.strictEqual(after.gate_escalation_retry_count, 1);
  assert.ok(after.gate_escalated_to, "an escalation now exists");
  assert.match(after.gate_escalated_to, /^task-integration-demo-/, "the integration stage's own escalation id, not a gate's");
  const escMd = fs.readFileSync(path.join(home, "nodes", `${after.gate_escalated_to}.md`), "utf8");
  assert.match(escMd, /Integration escalation — could not land task-demo/);
  assert.match(escMd, /blocks, to: task-demo/);
  assert.match(escMd, /1 failing/, "the captured evidence rides the replayed body");
  assert.match(fs.readFileSync(path.join(home, "nodes", "task-demo.md"), "utf8"), /status: open/, "demoted once the escalation landed");

  const closing = fs.readdirSync(path.join(home, "nodes")).filter((f) => f.startsWith("art-gate-retry-integration-demo-"));
  assert.strictEqual(closing.length, 1, "one closing artifact, keyed on the integration stage");
  const closingMd = fs.readFileSync(path.join(home, "nodes", closing[0]), "utf8");
  assert.match(closingMd, new RegExp(`relates-to, to: ${factId}`), "relates to the refusal's art-merge fact");
  assert.match(closingMd, new RegExp(`relates-to, to: ${after.gate_escalated_to}`));
  assert.match(closingMd, /integration stage's refusal/);
  assert.ok(logs.some((l) => /integration escalation for task-demo landed on retry 1/.test(l) && new RegExp(`closed ${factId}`).test(l)), logs.join("\n"));
  fs.rmSync(home, { recursive: true, force: true });
});

test("retryOneEscalation: an integration refusal whose factory no longer declares the stage gives up, never replays it through a gate named 'integration'", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "abababab-bbbb-cccc-dddd-eeeeeeeeeeee";
  const record = pendingRecord(dispatchRuns, home, runId, {
    pending: { stage: "integration", gateId: "integration", attempts: [], detail: "npm test exited 1", evidence: "", factId: "art-merge-demo-x", findings: undefined, ledger: undefined },
  });
  const logs = [];
  // A factory that DOES declare a gate named `integration` but no integration
  // stage: the payload's `stage` is the route, so this must not be mistaken
  // for that gate's refusal.
  const factory = { id: "factory-test", gates: [{ id: "integration", kind: "command", command: "npm test" }] };
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory, log: (l) => logs.push(l), warn: (l) => logs.push(l), home });
  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_escalation_retry_exhausted, true);
  assert.strictEqual(after.gate_escalation_failed, true, "still unescalated");
  assert.ok(logs.some((l) => /no longer declares an integration stage/.test(l)), logs.join("\n"));
  assert.deepStrictEqual(fs.readdirSync(path.join(home, "nodes")).filter((f) => f.startsWith("task-")), ["task-demo.md"], "nothing was filed");
  fs.rmSync(home, { recursive: true, force: true });
});

// issue-spor-gate-start-not-conditional-on-candidate-submitted: the CANDIDATE
// SUBMISSION check's own escalation_retry payload (gate-runner.js) is keyed
// `stage: "candidate"`, the same discriminator shape as an integration
// refusal — but its `gate` is never declared (the id is reserved, §2.2), so
// the retry replays through the ORDINARY gate deps/escalate call with a
// reconstructed gate object instead of a factory lookup.
test("retryOneEscalation replays a CANDIDATE-submission refusal through the gate deps — no declared gate to find, since the id is reserved — demotes, and closes the fact", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee";
  const factId = gateRunner.gateFactId("candidate", "task-demo", runId, 0, 0);
  const record = pendingRecord(dispatchRuns, home, runId, {
    pending: {
      stage: "candidate", gateId: "candidate",
      attempts: [{ verdict: "failed", detail: "no candidate could be submitted" }],
      detail: "no candidate could be submitted for task-demo: the tree has no identity",
      evidence: "", factId, findings: [], ledger: [],
    },
  });
  assert.strictEqual(record.gate_escalation_pending.stage, "candidate");

  const factory = { id: "factory-test", implementation: { profile: "" }, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] };
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory, log: () => {}, warn: () => {}, home });

  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_escalation_failed, false);
  assert.strictEqual(after.gate_escalation_pending, null);
  assert.ok(after.gate_escalated_to, "an escalation now exists");
  assert.match(after.gate_escalated_to, /^task-gate-candidate-/, "the ordinary gate-escalation shape, filed under the reserved 'candidate' id");
  const escMd = fs.readFileSync(path.join(home, "nodes", `${after.gate_escalated_to}.md`), "utf8");
  assert.match(escMd, /blocks, to: task-demo/);
  assert.match(escMd, /no candidate could be submitted for task-demo/);
  assert.match(fs.readFileSync(path.join(home, "nodes", "task-demo.md"), "utf8"), /status: open/, "demoted once the escalation landed");

  const closing = fs.readdirSync(path.join(home, "nodes")).filter((f) => f.startsWith("art-gate-retry-candidate-demo-"));
  assert.strictEqual(closing.length, 1, "one closing artifact, keyed on the reserved candidate id");
  const closingMd = fs.readFileSync(path.join(home, "nodes", closing[0]), "utf8");
  assert.match(closingMd, new RegExp(`relates-to, to: ${factId}`));
  assert.match(closingMd, new RegExp(`relates-to, to: ${after.gate_escalated_to}`));
  fs.rmSync(home, { recursive: true, force: true });
});

test("retryOneEscalation: a candidate-submission refusal whose factory no longer declares an implementation stage gives up", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee";
  const record = pendingRecord(dispatchRuns, home, runId, {
    pending: { stage: "candidate", gateId: "candidate", attempts: [], detail: "no candidate could be submitted", evidence: "", factId: "art-gate-candidate-demo-x", findings: [], ledger: [] },
  });
  const logs = [];
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: RETRY_FACTORY, log: (l) => logs.push(l), warn: (l) => logs.push(l), home });
  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_escalation_retry_exhausted, true);
  assert.strictEqual(after.gate_escalation_failed, true, "still unescalated");
  assert.ok(logs.some((l) => /no longer declares an implementation stage/.test(l)), logs.join("\n"));
  assert.deepStrictEqual(fs.readdirSync(path.join(home, "nodes")).filter((f) => f.startsWith("task-")), ["task-demo.md"], "nothing was filed");
  fs.rmSync(home, { recursive: true, force: true });
});

// Review finding: a record predating item_repo (or one that never carried it)
// must not file the escalation under NO project at all — that hides it from
// exactly the project-scoped queue a person would look in. Mirrors --regate's
// own fallback chain (item_repo -> the worker's scope token -> the node's own
// current stamp).
test("retryOneEscalation falls back to the worker's project scope when the run record carries no item_repo", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeeee";
  const record = pendingRecord(dispatchRuns, home, runId, { item_repo: undefined });
  assert.strictEqual(record.item_repo, undefined, "the fixture really carries none");

  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: RETRY_FACTORY, slug: "demo-project", log: () => {}, home });
  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.ok(after.gate_escalated_to);
  assert.match(
    fs.readFileSync(path.join(home, "nodes", `${after.gate_escalated_to}.md`), "utf8"),
    /project: demo-project/,
    "the worker's own scope token stands in, never null"
  );
  fs.rmSync(home, { recursive: true, force: true });
});

test("retryOneEscalation: a still-failing write backs off, counts the attempt, and never demotes", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
  const record = pendingRecord(dispatchRuns, home, runId);

  // Force the SAME write to fail every time: pre-create the deterministic
  // escalation id with different content, so writeGateNode's collision guard
  // refuses it — the realistic shape of "the write still does not land."
  const deps = sporCli.makeGateDeps(cfg, { entry: { node_id: "task-demo", run_id: runId, attempt: undefined }, factory: RETRY_FACTORY, slug: null, log: () => {} });
  const first = await deps.escalate({ gate: RETRY_FACTORY.gates[0], attempts: [], detail: "d1", evidence: "", findings: [], ledger: [] });
  assert.ok(first.ok);
  fs.writeFileSync(path.join(home, "nodes", `${first.id}.md`), "---\nid: " + first.id + "\ntype: artifact\ntitle: Different\nsummary: A totally different fact landed under this id somehow.\ndate: 2026-09-05\n---\nBody.\n");

  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: RETRY_FACTORY, log: () => {}, home, maxAttempts: 5, backoffMs: 1000, maxBackoffMs: 60000 });

  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_escalation_failed, true, "still unescalated");
  assert.strictEqual(after.gate_escalated_to, undefined);
  assert.strictEqual(after.gate_escalation_retry_count, 1);
  assert.ok(after.gate_escalation_retry_at, "a backoff is scheduled");
  assert.ok(Date.parse(after.gate_escalation_retry_at) > Date.now(), "due in the future, not now");
  assert.strictEqual(after.gate_escalation_retry_exhausted, undefined, "budget not spent yet");
  assert.match(fs.readFileSync(path.join(home, "nodes", "task-demo.md"), "utf8"), /status: done/, "no demotion without a landed escalation");
  fs.rmSync(home, { recursive: true, force: true });
});

test("retryOneEscalation gives up loudly after maxAttempts, and stops trying", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee";
  const record = pendingRecord(dispatchRuns, home, runId, { gate_escalation_retry_count: 4 }); // this is attempt 5 of 5

  const deps = sporCli.makeGateDeps(cfg, { entry: { node_id: "task-demo", run_id: runId, attempt: undefined }, factory: RETRY_FACTORY, slug: null, log: () => {} });
  const first = await deps.escalate({ gate: RETRY_FACTORY.gates[0], attempts: [], detail: "d1", evidence: "", findings: [], ledger: [] });
  fs.writeFileSync(path.join(home, "nodes", `${first.id}.md`), "---\nid: " + first.id + "\ntype: artifact\ntitle: Different\nsummary: A totally different fact landed under this id somehow.\ndate: 2026-09-05\n---\nBody.\n");

  const logs = [];
  await sporCli.retryOneEscalation(cfg, { record, attempts: 4 }, { factory: RETRY_FACTORY, log: (l) => logs.push(l), warn: (l) => logs.push(l), home, maxAttempts: 5 });

  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_escalation_retry_count, 5);
  assert.strictEqual(after.gate_escalation_retry_exhausted, true);
  assert.ok(logs.some((l) => /gave up after 5 attempt/.test(l) && /spor work --regate/.test(l)));

  // pendingEscalationRetries now excludes it — no further passes retry a
  // budget that is already spent.
  assert.deepStrictEqual(workLoop.pendingEscalationRetries([after]), []);
  fs.rmSync(home, { recursive: true, force: true });
});

test("retryOneEscalation gives up immediately when the factory no longer declares the gate — nothing to replay", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee";
  const record = pendingRecord(dispatchRuns, home, runId);
  const logs = [];
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: { id: "factory-test", gates: [] }, log: (l) => logs.push(l), warn: (l) => logs.push(l), home });
  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.strictEqual(after.gate_escalation_retry_exhausted, true);
  assert.strictEqual(after.gate_escalation_retry_count, 1);
  assert.ok(logs.some((l) => /is no longer declared/.test(l)));
  fs.rmSync(home, { recursive: true, force: true });
});

// --------------------------------- DB-backed gates: arming + serialize lease --
// A repo whose acceptance suite owns a singleton per box (a local database
// stack on a fixed port) needs two things a plain command gate lacks: a way
// to run only when the change warrants it, and a way to never run twice at
// once (task-spor-command-gate-risk-arming, task-spor-gate-serialize-lease).

test("a command gate parses `risk` and `serialize: repo`; an undeclared risk class or another scope refuses the factory", () => {
  const ok = gates.parseFactory(
    ["```json", JSON.stringify({ ...BASE, risk_classes: { "touches:db": ["db/**"] }, gates: [{ id: "rls", kind: "command", command: "make rls", risk: ["touches:db"], serialize: "repo" }] }), "```"].join("\n"),
    { id: "factory-test" }
  );
  assert.deepStrictEqual(ok.errors, []);
  assert.deepStrictEqual(ok.factory.gates[0].risk, ["touches:db"]);
  assert.strictEqual(ok.factory.gates[0].serialize, "repo");
  const plain = gates.parseFactory(["```json", JSON.stringify({ ...BASE, gates: [{ id: "a", kind: "command", command: "npm test" }] }), "```"].join("\n"), { id: "f" });
  assert.deepStrictEqual(plain.factory.gates[0].risk, []);
  assert.strictEqual(plain.factory.gates[0].serialize, null);
  const badRisk = gates.parseFactory(["```json", JSON.stringify({ ...BASE, gates: [{ id: "a", kind: "command", command: "x", risk: ["touches:nope"] }] }), "```"].join("\n"), { id: "f" });
  assert.ok(badRisk.errors.some((e) => /gate 'a': risk class 'touches:nope' is not declared/.test(e)), badRisk.errors.join("; "));
  assert.strictEqual(badRisk.factory, null);
  const badScope = gates.parseFactory(["```json", JSON.stringify({ ...BASE, gates: [{ id: "a", kind: "command", command: "x", serialize: "box" }] }), "```"].join("\n"), { id: "f" });
  assert.ok(badScope.errors.some((e) => /serialize 'box' must be 'repo'/.test(e)), badScope.errors.join("; "));
  assert.strictEqual(badScope.factory, null);
});

test("an UNARMED command gate is skipped — no suite runs, the fact says so, the pipeline continues", async () => {
  const factory = factoryOf({
    ...BASE,
    risk_classes: { "touches:db": ["db/**"] },
    gates: [
      { id: "rls", kind: "command", command: "make rls", risk: ["touches:db"] },
      { id: "unit", kind: "command", command: "npm test" },
    ],
  });
  const { deps, seen } = fakes({ changed: ["lib/x.js"] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict]), [["rls", "skipped"], ["unit", "passed"]]);
  assert.deepStrictEqual(seen.suites, ["unit"], "the DB suite never ran");
  assert.match(res.gates[0].detail, /no declared risk class \(touches:db\) was touched/);
  assert.strictEqual(seen.facts.length, 2, "the skip is still a recorded fact");
});

test("an ARMED command gate runs, names its class, and an unreadable change set still fails closed", async () => {
  const factory = factoryOf({ ...BASE, risk_classes: { "touches:db": ["db/**"] }, gates: [{ id: "rls", kind: "command", command: "make rls", risk: ["touches:db"] }] });
  const armed = fakes({ changed: ["db/migrations/1.sql"] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: armed.deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(armed.seen.suites, ["rls"]);
  assert.match(res.gates[0].detail, /armed by touches:db/);
  const unreadable = fakes({ changed: null });
  const res2 = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: unreadable.deps });
  assert.strictEqual(res2.state, "failed", "no diff means no arming decision — fail closed, never skip");
});

// ------------------------- agent-review gates: the same arming predicate -----
// The third gate kind gains the predicate the other two already shared
// (task-spor-review-gate-risk-arming). The saving is the largest of the three:
// an unarmed review skips a whole agent dispatch — a model call, a lease and an
// `await_ms` window — not just a suite run on the worker's own box.

test("an agent-review gate parses `risk`, and an undeclared risk class refuses the factory", () => {
  const mk = (gate, extra = {}) =>
    gates.parseFactory(
      ["```json", JSON.stringify({ ...BASE, risk_classes: { "touches:ui": ["src/routes/**"] }, ...extra, gates: [gate] }), "```"].join("\n"),
      { id: "factory-test" }
    );
  const ok = mk({ id: "explore", kind: "agent-review", profile: "profile-explorer", risk: ["touches:ui"] });
  assert.deepStrictEqual(ok.errors, []);
  assert.deepStrictEqual(ok.factory.gates[0].risk, ["touches:ui"]);
  // The `risk_classes` spelling parses to the same thing, as on the other kinds.
  assert.deepStrictEqual(mk({ id: "explore", kind: "agent-review", profile: "p", risk_classes: ["touches:ui"] }).factory.gates[0].risk, ["touches:ui"]);
  // Declaring none stays unconditional — the shape every factory already in
  // service has.
  assert.deepStrictEqual(mk({ id: "explore", kind: "agent-review", profile: "p" }).factory.gates[0].risk, []);
  // A typo is a LOAD error, not a gate that can never arm and reads as passing.
  const bad = mk({ id: "explore", kind: "agent-review", profile: "p", risk: ["touches:nope"] });
  assert.ok(bad.errors.some((e) => /gate 'explore': risk class 'touches:nope' is not declared/.test(e)), bad.errors.join("; "));
  assert.strictEqual(bad.factory, null);
});

test("an UNARMED agent-review gate is skipped — no reviewer is dispatched, the fact says so, the pipeline continues", async () => {
  const factory = factoryOf({
    ...BASE,
    risk_classes: { "touches:ui": ["src/routes/**"] },
    gates: [
      { id: "explore", kind: "agent-review", profile: "profile-explorer", risk: ["touches:ui"] },
      { id: "unit", kind: "command", command: "npm test" },
    ],
  });
  const { deps, seen } = fakes({ changed: ["docs/x.md"] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict]), [["explore", "skipped"], ["unit", "passed"]]);
  assert.deepStrictEqual(seen.reviews, [], "no agent dispatch was paid for");
  assert.match(res.gates[0].detail, /no declared risk class \(touches:ui\) was touched/);
  assert.strictEqual(seen.facts.length, 2, "the skip is still a recorded fact");
});

test("an ARMED agent-review gate runs and names its class; an unreadable diff fails closed only where risk is declared", async () => {
  const factory = factoryOf({ ...BASE, risk_classes: { "touches:ui": ["src/routes/**"] }, gates: [{ id: "explore", kind: "agent-review", profile: "profile-explorer", risk: ["touches:ui"] }] });
  const armed = fakes({ changed: ["src/routes/+page.svelte"] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: armed.deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(armed.seen.reviews.map((r) => r.gate), ["explore"]);
  assert.match(res.gates[0].detail, /armed by touches:ui/);

  const unreadable = fakes({ changed: null });
  const res2 = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: unreadable.deps });
  assert.strictEqual(res2.state, "failed", "no diff means no arming decision — fail closed, never skip");
  assert.deepStrictEqual(unreadable.seen.reviews, [], "and nothing was dispatched at an unjudgeable change");

  // ...but a gate declaring NO risk consults no paths at all, and its reviewer
  // reads the implementer's live checkout for itself. Arming must not hand it
  // a refusal it never had (dec-spor-review-gate-unreadable-diff-fails-closed-
  // only-when-armed).
  const plain = factoryOf({ ...BASE, gates: [{ id: "explore", kind: "agent-review", profile: "profile-explorer" }] });
  const un2 = fakes({ changed: null });
  const res3 = await gateRunner.runGatePipeline({ item: ITEM, factory: plain, deps: un2.deps });
  assert.strictEqual(res3.state, "passed", "an unconditional review gate is untouched by arming");
  assert.deepStrictEqual(un2.seen.reviews.map((r) => r.gate), ["explore"]);
});

test("an agent-review gate whose ledger holds an open blocking finding runs even once the change stops arming it", async () => {
  // Arming is read from a diff that MOVES across fix cycles, so a fix that
  // reverts the arming paths would otherwise disarm the gate mid-pipeline —
  // and `skipped` passes, retiring a demonstrated finding nobody cleared
  // (dec-spor-review-gate-arming-never-buries-open-findings).
  const factory = factoryOf({
    ...BASE,
    risk_classes: { "touches:ui": ["src/routes/**"] },
    gates: [{ id: "explore", kind: "agent-review", profile: "profile-explorer", risk: ["touches:ui"], cycles: 1 }],
  });
  const { deps, seen } = fakes({
    // Read 1 arms the gate; every read after the fix does not.
    changedSeq: [{ ok: true, paths: ["src/routes/+page.svelte"] }, { ok: true, paths: ["docs/x.md"] }],
    review: ({ prior }) => ({
      ok: true,
      text: prior.length
        ? `\`\`\`json\n{"verdict":"pass","prior":[${prior.map((p) => `{"id":"${p.id}","status":"resolved"}`).join(",")}]}\n\`\`\``
        : changesRequested,
    }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(seen.reviews.length, 2, "the disarmed cycle still reviewed — the open finding was answered, not buried");
  assert.deepStrictEqual(seen.reviews.map((r) => r.cycle), [0, 1]);
  assert.strictEqual(res.state, "passed");
  assert.strictEqual(res.gates[0].verdict, "passed");
});

test("a `serialize: repo` command gate takes the lease before its suite and releases it after — even when the suite throws", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "rls", kind: "command", command: "make rls", serialize: "repo" }, { id: "unit", kind: "command", command: "npm test" }] });
  const events = [];
  const mk = (suite) => {
    const { deps, seen } = fakes({ suite: (args) => { events.push(`suite:${args.gate.id}`); return suite(args); } });
    deps.acquireGateLease = async ({ gate }) => { events.push(`acquire:${gate.id}`); return { kind: "fake", gate: gate.id }; };
    deps.releaseGateLease = async (t) => { events.push(`release:${t.gate}`); };
    return { deps, seen };
  };
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: mk(() => ({ ok: true })).deps });
  assert.deepStrictEqual(events, ["acquire:rls", "suite:rls", "release:rls", "suite:unit"], "only the serialized gate touches the lease");
  events.length = 0;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: mk(() => { throw new Error("db exploded"); }).deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(events, ["acquire:rls", "suite:rls", "release:rls"], "released on a throw too");
  // No lease dep at all (a bare caller): the gate simply runs.
  events.length = 0;
  const bare = fakes({ suite: (args) => { events.push(`suite:${args.gate.id}`); return { ok: true }; } });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: bare.deps });
  assert.deepStrictEqual(events, ["suite:rls", "suite:unit"]);
});

test("prepareGateTree runs the caller's teardown first thing in cleanup, and a throwing teardown never blocks the removal", () => {
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  const change = gateRunner.gateChangeSet({ cwd: repo }, "main");
  const order = [];
  const tree = gateRunner.prepareGateTree(change, { trustedRef: "main", protectedPaths: [], setup: (d) => { order.push(`setup ${fs.existsSync(d)}`); return { ok: true }; }, teardown: (d) => { order.push(`teardown ${fs.existsSync(d)}`); throw new Error("boom"); } });
  assert.strictEqual(tree.ok, true, tree.reason);
  tree.cleanup();
  assert.deepStrictEqual(order, ["setup true", "teardown true"], "teardown sees the tree still there");
  assert.ok(!fs.existsSync(tree.dir), "the tree is gone despite the throwing teardown");
  assert.strictEqual(git(repo, "worktree", "list").trim().split("\n").length, 1);
});

// ------------------------------------------------ the stateful review prompt --
// task-spor-review-gate-stateful-bounded: what makeGateDeps' `review` actually
// hands the reviewer, against a real git checkout — the work item's text, the
// diff itself, and on a fix cycle the prior findings by ledger id and the fix
// cycle's commits — launched read-only. The verdict protocol is tested on the
// kernel; this pins the prompt that asks for it.
test("the review dispatch is read-only and carries the work item, the diff, the prior findings and the last fix's commits", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-prompt-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "nodes", "task-fix-me.md"),
    "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-03\n---\n\nAcceptance: reading N items yields N.\n"
  );
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-repo-"));
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "task-fix-me");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 1;\n");
  g("commit", "-q", "-am", "implement");
  const head0 = g("rev-parse", "HEAD");

  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const launches = [];
  let n = 0;
  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo },
    entry: { run_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", node_id: "task-fix-me", project: null },
    factory: { id: "factory-test" },
    slug: null,
    passthrough: { sandbox: "danger-full-access", "permission-mode": "bypassPermissions", model: "worker-model", as: "agent-worker" },
    warn: () => {}, log: () => {}, stopping: () => false, home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async (_cfg, values, positionals) => {
      n += 1;
      const runId = `review-run-${n}`;
      const p = dispatchRuns.runPaths(home, runId);
      fs.writeFileSync(p.record.replace(/\.run\.json$/, ".report.md"), '```json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved"}]}\n```');
      dispatchRuns.atomicJson(p.record, { run_id: runId, node_id: "task-fix-me", state: "done", created_at: new Date().toISOString(), report_path: p.record.replace(/\.run\.json$/, ".report.md") });
      launches.push({ values, prompt: positionals[0] });
      return { ok: true, run: { run_id: runId, harness: "fake" } };
    },
  });
  const gate = { id: "adversarial-review", kind: "agent-review", profile: "profile-review", cycles: 2, awaitMs: 5000, instructions: "Hunt for off-by-ones." };

  assert.ok((await deps.changedPaths({ trustedRef: "main" })).ok);
  const first = await deps.review({ gate, cycle: 0, prior: [], fix: null });
  assert.strictEqual(first.ok, true, first.reason);
  assert.strictEqual(launches[0].values["read-only"], true, "the reviewer is launched read-only");
  assert.strictEqual(launches[0].values["no-worktree"], true);
  // Review finding 5 on the third cut: the worker's harness-specific flags
  // (Claude Code's --permission-mode, Codex's --sandbox, the worker's --model)
  // describe the IMPLEMENTER's harness; a review under a different harness's
  // profile was refused outright by that adapter's foreign-flag check.
  for (const k of ["sandbox", "permission-mode", "model", "agent", "approval-policy"]) {
    assert.strictEqual(launches[0].values[k], undefined, `the worker's --${k} does not ride to the reviewer`);
  }
  assert.strictEqual(launches[0].values.as, "agent-worker", "harness-neutral keys still ride");
  assert.strictEqual(launches[0].values.profile, "profile-review");
  const p0 = launches[0].prompt;
  assert.match(p0, /\(the initial review\)/);
  assert.match(p0, /## The work item\n\ntask-fix-me: Make the bound exclusive\n\nThe loop over-reads by one element\.\n\nAcceptance: reading N items yields N\./, "the work item's title, summary and body are in the prompt");
  assert.match(p0, /```diff\n[\s\S]*-module\.exports = \(n\) => n;\n\+module\.exports = \(n\) => n \+ 1;/, "the diff itself is embedded");
  assert.match(p0, /Hunt for off-by-ones\./);
  assert.match(p0, /only `blocking` blocks/i);
  assert.match(p0, /"evidence": "the command\/test you ran and what it showed"/);
  assert.doesNotMatch(p0, /## Prior findings/, "no prior set on the initial review");
  assert.doesNotMatch(p0, /introduced_by_fix/, "attribution is only asked for on a fix cycle");
  // issue-spor-review-prompt-induces-finding-id-collisions: with no prior and
  // no raised findings, no id is shown anywhere yet, so the section is skipped.
  assert.doesNotMatch(p0, /## Finding ids —/, "no ids are in play on the initial review");
  // task-spor-review-gate-durable-debt-flag-checklist: the four failure modes
  // of a retry/debt flag are asked for in ONE verdict, and the block sits
  // after the gate's own instructions.
  assert.match(p0, /## Durable retry\/debt flags — review the mechanism WHOLE, in this one verdict/);
  assert.match(p0, /## Scope — say what a blocking finding fails/);
  assert.doesNotMatch(p0, /would deleting the mechanism this finding attacks/, "the removal question is a fix-cycle question");
  assert.match(p0, /file every row that is open in THIS verdict, each as its own finding naming the row/);
  assert.match(p0, /\(a\) the flag write itself fails[\s\S]*\(b\) clear-before-owe ordering[\s\S]*\(c\) the check-then-write race[\s\S]*\(d\) a stale flag against already-settled state/);
  assert.ok(p0.indexOf("Hunt for off-by-ones.") < p0.indexOf("## Durable retry/debt flags"), "the checklist follows the gate's instructions");
  assert.doesNotMatch(p0, /walk the table again against the writes the fix added/, "the fix-cycle reading of the table is only on a fix cycle");
  // task-spor-review-gate-outcome-field-forwarding-instruction: a sibling
  // check, rendered right after the durable-debt block.
  assert.match(p0, /## Outcome-field forwarding\n\nIf this change adds a field to an outcome\/result object[\s\S]*F7: a `flake` flag reached the/);
  assert.ok(p0.indexOf("## Durable retry/debt flags") < p0.indexOf("## Outcome-field forwarding"), "the outcome-field check follows the durable-debt block");

  // A fix cycle lands a commit; review 2 is handed the prior finding and that commit.
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("commit", "-q", "-am", "fix F1: the bound is exclusive again");
  await deps.changedPaths({ trustedRef: "main" });
  const head1 = g("rev-parse", "HEAD");
  const prior = [{ id: "F1", severity: "blocking", file: "x.js", summary: "off by one", evidence: "node -e 'f(1)' prints 2" }];
  const second = await deps.review({ gate, cycle: 1, prior, fix: { cycle: 0, runId: "fix-run-1", fromHead: head0, toHead: head1, findings: [{ id: "F1", blocking: true }] } });
  assert.strictEqual(second.ok, true, second.reason);
  const p1 = launches[1].prompt;
  assert.match(p1, /\(the review after fix cycle 1 of 2\)/);
  assert.match(p1, /## Prior findings — answer these FIRST[\s\S]*F1 \[blocking\] x\.js — off by one\n    evidence: node -e 'f\(1\)' prints 2/);
  assert.match(p1, /## What the last fix cycle changed\n\nFix cycle 1 was dispatched as run fix-run-1 to address F1\./);
  assert.match(p1, /fix F1: the bound is exclusive again[\s\S]*x\.js \|/, "the fix's commit message and stat are in the prompt");
  assert.match(p1, /"prior": \[\{"id": "F1", "status": "resolved" \| "open"/);
  assert.match(p1, /"introduced_by_fix": true \| false/);
  assert.match(p1, /omits any prior finding \(neither cleared nor confirmed\) is UNREADABLE/);
  assert.match(p1, /## Durable retry\/debt flags — review the mechanism WHOLE/);
  assert.match(p1, /walk the table again against the writes the fix added or reordered: a row the fix\nINTRODUCED is blocking \(`introduced_by_fix: true`\)/);
  // task-spor-review-gate-carried-finding-names-the-mechanism-not-the-next-
  // row: every prior finding is asked for the mechanism's rows; the REQUIRED
  // form only arms once a finding has been carried two fix cycles.
  assert.match(p1, /### A carried finding names the MECHANISM, not the next row/);
  assert.match(p1, /"rows": \["each remaining row of the mechanism, when open"\]/);
  assert.doesNotMatch(p1, /already been carried through/, "a finding without an opened cycle is not a second carry");
  // task-spor-review-gate-item-done-condition-vs-implementer-conclusion: every
  // review is asked which KIND of finding it is raising, and the shape carries
  // the field the parser reads.
  assert.match(p1, /## Finding category — a defect, an unmet done condition and unrequested mechanism are different findings/);
  // task-spor-factory-review-gate-fix-cycles-grow-unrequested-mechanism: a
  // blocking finding says WHAT it fails, and on a fix cycle the reviewer is
  // asked the removal question of mechanism a previous fix added.
  assert.match(p1, /## Scope — say what a blocking finding fails/);
  assert.match(p1, /the line of the WORK ITEM's\nacceptance the change does not meet, or the defect this DIFF introduces/);
  assert.match(p1, /would deleting the mechanism this finding attacks also\nsatisfy the finding/);
  assert.match(p1, /Unrequested mechanism is answered by DELETION, so it is recorded advisory and never fails this gate/);
  assert.match(p1, /- `unrequested-mechanism`: the defect is real but it is in mechanism the item's acceptance does not require,/);
  assert.match(p1, /"category": "correctness\|unmet-condition\|unrequested-mechanism\|out-of-repo"/);
  // task-spor-factory-review-gate-cross-repo-acceptance-is-rescope-not-
  // blocking: a condition only another repo can meet is a re-scope signal,
  // released advisory, never held open as an unmet condition.
  assert.match(p1, /- `out-of-repo`: the condition or defect is real, but its remediation lies WHOLLY outside the item's repo —/);
  assert.match(p1, /if ANY\n  change in this repo could close it, it is `unmet-condition` or `correctness`, not this\./);
  assert.match(p1, /Out-of-repo is a RE-SCOPE signal, not a fix-cycle target/);
  assert.match(p1, /Do not hold an acceptance line open as `unmet-condition` when its only\nremediation is in another repo/);
  assert.match(p1, /once one has been carried 2 fix cycles the runner stops dispatching fixes at it/);
  assert.match(p1, /accepting a re-scope is not a reviewer's call/);
  assert.doesNotMatch(p1, /recorded as an UNMET DONE CONDITION/, "nothing on this ledger is one yet");
  // F2 on the fourth cut of this gate: the prose tells the reviewer to
  // reclassify with `category` on a `prior` entry, so the REQUIRED shape shows
  // the field — labelled optional, since omitting it keeps the recorded one.
  assert.match(p1, /"prior": \[\{"id": "F1"[^\n]*"category": "correctness\|unmet-condition\|unrequested-mechanism\|out-of-repo — OPTIONAL, only to RECLASSIFY it; omit to keep the one it has"\}\]/);
  assert.match(p1, /omit it and the finding keeps the category it has/);
  // issue-spor-review-prompt-induces-finding-id-collisions: a prior finding's
  // id is on the prompt, so the section renders — but with no raised findings
  // this cycle, it says nothing about upgrading one.
  assert.match(p1, /## Finding ids — you name one only to answer `prior` or upgrade a raised finding\n\nA finding you raise FRESH under `findings` carries NO `id`/);
  assert.match(p1, /its id goes under `prior`, never under `findings`\)\./, "no raised findings this cycle, so no upgrade clause");
  assert.doesNotMatch(p1, /re-raising one of the undemonstrated findings/, "nothing was raised this cycle");

  // Review 3: F1 has survived two fixes — the prompt says so, replays the
  // rows the last review enumerated, and makes `rows` required for it.
  const third = await deps.review({
    gate, cycle: 2,
    prior: [
      { id: "F1", severity: "blocking", file: "x.js", summary: "off by one", evidence: "node -e 'f(1)' prints 2", opened: 0, rows: ["the empty list"], rowsCycle: 1 },
      { id: "F4", severity: "blocking", file: "y.js", summary: "new", opened: 1 },
      // F5: the last review confirmed it open WITHOUT rows; the enumeration
      // an earlier review made is replayed as history, never as current.
      { id: "F5", severity: "blocking", file: "z.js", summary: "stale", evidence: "node -e 'g()' throws", opened: 0, rows: [], earlierRows: ["row one", "row two"], earlierRowsCycle: 1 },
      // A done-condition dispute, opened this cycle: tagged, and the reviewer
      // is told what a second confirmation of it costs.
      { id: "F6", severity: "blocking", category: "unmet-condition", file: "p.md", summary: "the budget the item asks for is not met", opened: 2 },
    ],
    // Two undemonstrated entries the review may re-raise by id. An upgrade
    // INHERITS the entry's category, so the line shows it (F1 on the fourth
    // cut of this gate — the inheritance was silently reading `correctness`).
    raised: [
      { id: "F7", severity: "blocking", file: "q.md", summary: "the deliverable was not attempted", opened: 1, category: "unmet-condition" },
      { id: "F8", severity: "blocking", file: "w.js", summary: "loses the last write", opened: 1, category: "correctness" },
    ],
    fix: { cycle: 1, runId: "fix-run-2", fromHead: head0, toHead: head1, findings: [{ id: "F1", blocking: true }] },
  });
  assert.strictEqual(third.ok, true, third.reason);
  const p2 = launches[2].prompt;
  assert.match(p2, /F1 \[blocking, carried 2 fix cycles\] x\.js — off by one\n    evidence: [^\n]*\n    row \(enumerated by the last review, cycle 1\): the empty list/);
  assert.match(p2, /F4 \[blocking, carried 1 fix cycle\] y\.js — new/);
  assert.match(p2, /F5 \[blocking, carried 2 fix cycles\] z\.js — stale\n    evidence: [^\n]*\n    row \(enumerated at cycle 1, NOT re-confirmed by the last review — re-enumerate if it still stands\): row one\n    row \(enumerated at cycle 1, NOT re-confirmed by the last review — re-enumerate if it still stands\): row two/);
  assert.match(p2, /F1, F5 have already been carried through 2 or more fix cycles: if you confirm any of them open, `rows`\nis REQUIRED — a confirmation naming fewer than two rows is recorded as row-by-row/);
  assert.match(p2, /F6 \[blocking, unmet-condition\] p\.md — the budget the item asks for is not met/);
  assert.match(p2, /F6 is recorded as an UNMET DONE CONDITION — a scope dispute, not a defect\./);
  assert.match(p2, /ENDS this gate's fix cycles: no further implementer is\ndispatched at it and the refusal goes to the rescue lane or to a person/);
  assert.match(p2, /Confirm it open anyway if the condition is still unmet/);
  assert.match(p2, /If the condition can only be met OUTSIDE this repo, it is not a dispute a\nfix cycle or a rescue here can settle: reclassify it `out-of-repo` on its `prior` entry instead\./);
  assert.match(p2, /F7 \[blocking, unmet-condition, undemonstrated at cycle 1\] q\.md — the deliverable was not attempted/);
  assert.match(p2, /F8 \[blocking, undemonstrated at cycle 1\] w\.js — loses the last write/);
  // issue-spor-review-prompt-induces-finding-id-collisions: with raised
  // findings on the prompt too, the section adds the upgrade clause.
  assert.match(p2, /and re-raising one of the undemonstrated findings above under `findings` with ITS id to upgrade it\./);
  assert.match(p2, /a numbering scheme of your own \(`F1`, `F2`, …\) can land on a name/);

  // And the fix prompt names the findings by id, splits advisory from blocking,
  // and lists what earlier cycles already resolved.
  let fixLaunch = null;
  // The fix launch now checks its durable parent stamp instead of silently
  // continuing when the prompt-only fixture has no parent run record.
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee").record, {
    run_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", node_id: "task-fix-me", state: "done",
  });
  const fixDeps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo }, entry: { run_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", node_id: "task-fix-me", project: null },
    factory: { id: "factory-test" }, slug: null, passthrough: { sandbox: "danger-full-access", "permission-mode": "bypassPermissions", model: "worker-model" },
    warn: () => {}, log: () => {}, stopping: () => false, home, runMaxMs: 50,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async (_cfg, values, positionals) => {
      fixLaunch = { values, prompt: positionals[0] };
      return { ok: true, run: { run_id: "fix-run-2", harness: "fake" } };
    },
  });
  await fixDeps.changedPaths({ trustedRef: "main" });
  await fixDeps.fix({
    gate, cycle: 1, detail: "the review requested changes — 1 blocking finding(s)",
    findings: [
      { id: "F2", severity: "blocking", file: "x.js", summary: "still over-reads on empty input", blocking: true, evidence: "node -e ..." },
      { id: "F3", severity: "major", file: "x.js", summary: "name the constant", blocking: false, note: null },
    ],
    ledger: [{ id: "F1", severity: "blocking", file: "x.js", summary: "off by one", status: "resolved", opened: 0, closed: 1 }],
  });
  assert.ok(fixLaunch, "the fix cycle was dispatched");
  assert.strictEqual(fixLaunch.values["read-only"], undefined, "the FIXER is not read-only");
  assert.deepStrictEqual(
    [fixLaunch.values.sandbox, fixLaunch.values["permission-mode"], fixLaunch.values.model],
    ["danger-full-access", "bypassPermissions", "worker-model"],
    "…and runs in the worker's own lane, full passthrough intact"
  );
  assert.match(fixLaunch.prompt, /\(fix cycle 2 of 2\)/);
  assert.match(fixLaunch.prompt, /Blocking findings — fix each, by id:\nF2 \[blocking\] x\.js — still over-reads on empty input/);
  assert.match(fixLaunch.prompt, /Advisory \(recorded, not enforced — fix if cheap\):\nF3 \[major\] x\.js — name the constant/);
  assert.match(fixLaunch.prompt, /Already resolved by earlier cycles \(do not regress\):\nF1 \[blocking\] x\.js — off by one/);
  assert.match(fixLaunch.prompt, /naming the finding ids you addressed in the commit message/);
  // …and hands the fixer the same durable-debt table the reviewer walks.
  assert.match(fixLaunch.prompt, /If the fix touches a durable retry\/debt flag[\s\S]*say how each is handled in the commit message[\s\S]*\(a\) the flag write itself fails[\s\S]*\(d\) a stale flag against already-settled state/);
  // …and the same outcome-field-forwarding check.
  assert.match(fixLaunch.prompt, /If the fix adds a field to an outcome\/result object recorded at more than one write site, forward it at\nEVERY site that records that object[\s\S]*more than one write site — a pass[\s\S]*F7: a `flake` flag reached the/);
  assert.doesNotMatch(fixLaunch.prompt, /Carried findings — close the MECHANISM/, "nothing here has survived a fix cycle yet");

  // A fix cycle for a finding that already survived one: the fixer is told
  // how long it has been carried, shown the rows the review enumerated (and
  // the row-by-row tag when it named only the next), and asked to enumerate
  // the rows itself and say in the commit which the fix closes and leaves.
  fixLaunch = null;
  await fixDeps.fix({
    gate, cycle: 2, detail: "the review requested changes — 2 blocking finding(s)",
    findings: [
      { id: "F2", severity: "blocking", file: "x.js", summary: "still over-reads on empty input", blocking: true, evidence: "node -e ...", origin: "prior", status: "open", opened: 0, rowByRow: true, rows: ["the empty list"] },
      { id: "F4", severity: "blocking", file: "x.js", summary: "the reader drops the last item", blocking: true, evidence: "node -e ...", origin: "prior", status: "open", opened: 1, rows: ["a one-item list", "a list ending in a separator"] },
    ],
    ledger: [],
  });
  assert.ok(fixLaunch, "the fix cycle was dispatched");
  assert.match(fixLaunch.prompt, /Blocking findings — fix each, by id:\nF2 \[blocking, row-by-row\] x\.js — still over-reads on empty input\n    row: the empty list\nF4 \[blocking\] x\.js — the reader drops the last item\n    row: a one-item list\n    row: a list ending in a separator/);
  assert.match(fixLaunch.prompt, /Carried findings — close the MECHANISM, not the next row:\nF2 has survived 2 fix cycles and the review named only the next row \(row-by-row\)\nF4 has survived 1 fix cycle\n/);
  assert.match(fixLaunch.prompt, /enumerate the mechanism's rows yourself[\s\S]*state in the commit message which rows\nthe fix closes and which it deliberately leaves and why/);
  assert.doesNotMatch(fixLaunch.prompt, /Unmet done condition/, "both of those are defects");
  // …and on any fix cycle the fixer is told to prefer deleting mechanism a
  // previous cycle added to guarding it (task-spor-factory-review-gate-fix-
  // cycles-grow-unrequested-mechanism).
  assert.match(fixLaunch.prompt, /Before you extend anything, ask whether a PREVIOUS fix cycle added it\./);
  assert.match(fixLaunch.prompt, /prefer deleting or simplifying\nit to guarding it, and keep the change inside what the work item asked for/);
  assert.doesNotMatch(fixLaunch.prompt, /Unrequested mechanism — DELETE it/, "nothing here is categorized as one");

  // A fix cycle at an UNMET DONE CONDITION is told the two are answered
  // differently, and given the two exits that actually close one: a fresh
  // materially different attempt, or a filed re-scope decision.
  fixLaunch = null;
  await fixDeps.fix({
    gate, cycle: 1, detail: "the review requested changes — 1 blocking finding(s)",
    findings: [
      { id: "F1", severity: "blocking", category: "unmet-condition", file: "p.md", summary: "suppresses 6.78% against the 6% budget the item asks for", blocking: true, evidence: "node scripts/intent-eval", origin: "prior", status: "open", opened: 0 },
    ],
    ledger: [],
  });
  assert.ok(fixLaunch, "the fix cycle was dispatched");
  assert.match(fixLaunch.prompt, /Blocking findings — fix each, by id:\nF1 \[blocking, unmet-condition\] p\.md — suppresses 6\.78%/);
  assert.match(fixLaunch.prompt, /Unmet done condition — meet it or re-scope it; do not argue it:\nF1 suppresses 6\.78% against the 6% budget the item asks for/);
  assert.match(fixLaunch.prompt, /does not do what the work item ASKED — not that it is wrong/);
  assert.match(fixLaunch.prompt, /\(1\) make a fresh attempt at the condition that is materially DIFFERENT/);
  assert.match(fixLaunch.prompt, /\(2\) if you have concluded the condition cannot be met, file a Spor DECISION that re-scopes the item/);
  assert.match(fixLaunch.prompt, /to task-fix-me, and name its id in the commit message\./);
  assert.match(fixLaunch.prompt, /Filing \(2\) does not clear the gate and is not meant to/);

  // A fix cycle carrying an UNREQUESTED-MECHANISM finding (always advisory —
  // the parser's acceptance floor downgrades it) gets the opposite
  // instruction: delete the surface, do not harden it.
  fixLaunch = null;
  await fixDeps.fix({
    gate, cycle: 2, detail: "the review requested changes — 1 blocking finding(s)",
    findings: [
      { id: "F2", severity: "blocking", file: "lib/x.js", summary: "drops the last row", blocking: true, evidence: "npm test" },
      { id: "F3", severity: "blocking", category: "unrequested-mechanism", file: "skills/y.md", summary: "the derived sibling id is not injective", blocking: false, note: "recorded as advisory" },
    ],
    ledger: [],
  });
  assert.ok(fixLaunch, "the fix cycle was dispatched");
  assert.match(fixLaunch.prompt, /Unrequested mechanism — DELETE it, do not extend it:\nF3 \[blocking, advisory, unrequested-mechanism\] skills\/y\.md — the derived sibling id is not injective/);
  assert.match(fixLaunch.prompt, /removing that mechanism would close it\. So remove it: delete the surface/);
  assert.match(fixLaunch.prompt, /Do NOT answer these by hardening the mechanism/);
  assert.match(fixLaunch.prompt, /does not block the gate; they are here because deleting is cheap and the right answer\./);
  // …and it appears ONLY there: "fix if cheap" is the opposite instruction.
  assert.doesNotMatch(fixLaunch.prompt, /Advisory \(recorded, not enforced/);
  assert.doesNotMatch(fixLaunch.prompt, /Out of this repo/, "nothing here is placed outside the repo");

  // An OUT-OF-REPO finding (task-spor-factory-review-gate-cross-repo-
  // acceptance-is-rescope-not-blocking) rides the fixer's prompt under its own
  // heading — leave it, neither fix nor argue it — and never under "fix if cheap".
  fixLaunch = null;
  await fixDeps.fix({
    gate, cycle: 2, detail: "the review requested changes — 1 blocking finding(s)",
    findings: [
      { id: "F2", severity: "blocking", file: "lib/x.js", summary: "drops the last row", blocking: true, evidence: "npm test" },
      { id: "F4", severity: "blocking", category: "out-of-repo", file: "server/candidate-bundle.js", summary: "the hosted card needs spor-server to read the bundle", blocking: false, note: "recorded as advisory" },
    ],
    ledger: [],
  });
  assert.ok(fixLaunch, "the fix cycle was dispatched");
  assert.match(fixLaunch.prompt, /Out of this repo — leave it for a re-scope:\nF4 \[blocking, advisory, out-of-repo\] server\/candidate-bundle\.js — the hosted card needs spor-server/);
  assert.match(fixLaunch.prompt, /Do not attempt it, and do not argue it in code or docs/);
  assert.doesNotMatch(fixLaunch.prompt, /Advisory \(recorded, not enforced/);
  assert.doesNotMatch(fixLaunch.prompt, /Unrequested mechanism — DELETE it/);
});

// A legacy native-background reviewer record keeps no report_path, and its
// session transcript is no longer read (task-spor-deprecate-native-bg-dispatch,
// retiring task-spor-agent-review-gate-accept-native-bg-reviewer's fallback):
// with or without a transcript on disk it is report-less, and fails closed.
test("a legacy native-background reviewer is report-less — its transcript is never read, and the gate fails closed", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-native-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "nodes", "task-fix-me.md"),
    "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-05\n---\n\nAcceptance: reading N items yields N.\n"
  );
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-native-repo-"));
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "task-fix-me");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 1;\n");
  g("commit", "-q", "-am", "implement");

  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const gate = { id: "adversarial-review", kind: "agent-review", profile: "profile-review", cycles: 2, awaitMs: 5000 };
  const line = (o) => `${JSON.stringify(o)}\n`;
  const verdict = '```json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved"}]}\n```';

  let which = "with-transcript";
  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo },
    entry: { run_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", node_id: "task-fix-me", project: null },
    factory: { id: "factory-test" },
    slug: null, passthrough: {},
    warn: () => {}, log: () => {}, stopping: () => false, home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async (_cfg, _values) => {
      const runId = `native-review-run-${which}`;
      const p = dispatchRuns.runPaths(home, runId);
      const record = { run_id: runId, node_id: "task-fix-me", state: "done", created_at: new Date().toISOString(), launch_mode: "native-background", harness: "claude-code" };
      if (which === "with-transcript") {
        const transcript = path.join(home, `${runId}.transcript.jsonl`);
        fs.writeFileSync(
          transcript,
          line({ type: "system", subtype: "init" }) +
            line({ type: "assistant", message: { content: [{ type: "text", text: "Reviewing." }] } }) +
            line({ type: "assistant", message: { content: [{ type: "text", text: verdict }] } }) +
            line({ type: "result", subtype: "success", is_error: false, result: verdict })
        );
        record.transcript_path = transcript;
      }
      // Deliberately no report_path: a native-background run keeps none.
      dispatchRuns.atomicJson(p.record, record);
      return { ok: true, run: { run_id: runId, harness: "claude-code" } };
    },
  });
  assert.ok((await deps.changedPaths({ trustedRef: "main" })).ok);

  const withTranscript = await deps.review({ gate, cycle: 0, prior: [], fix: null });
  assert.strictEqual(withTranscript.ok, false, "a PASS verdict sitting in the transcript is not read — fail closed");
  assert.match(withTranscript.reason, /left no final report to read a verdict from/);

  which = "no-transcript";
  const withoutTranscript = await deps.review({ gate, cycle: 0, prior: [], fix: null });
  assert.strictEqual(withoutTranscript.ok, false, "a native record with no transcript still fails closed");
  assert.match(withoutTranscript.reason, /left no final report to read a verdict from/);
  assert.match(withoutTranscript.reason, /a supervised launch/);
});

// issue-spor-review-gate-reportless-run-blamed-on-routing: the mirror case of
// the test above. A SUPERVISED reviewer that dies before it writes anything
// also comes back report-less — but it had a report channel, so the routing
// advice above is false about it. Two fix cycles were dispatched at a
// credit-dead Codex reviewer's "plumbing" while the record's own termination
// and the provider's message in its log went unread; the refusal must name the
// run's own ending instead.
test("a report-less reviewer that HAD a report channel is refused on its own ending, not on routing", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-reportless-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "nodes", "task-fix-me.md"),
    "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-05\n---\n\nAcceptance: reading N items yields N.\n"
  );
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-reportless-repo-"));
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "task-fix-me");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 1;\n");
  g("commit", "-q", "-am", "implement");

  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const gate = { id: "adversarial-review", kind: "agent-review", profile: "profile-codex-sol", cycles: 2, awaitMs: 5000 };
  // The real ending of run 57a6143f: codex exec declared the turn failed on a
  // usage limit, wrote no --output-last-message file, and exited 1.
  const logPath = path.join(home, "reportless.log");
  fs.writeFileSync(
    logPath,
    '{"type":"thread.started","thread_id":"01a07746"}\n' +
      '{"type":"turn.started"}\n' +
      '{"type":"error","message":"You\'ve hit your usage limit. Visit https://chatgpt.com/codex/settings/usage to purchase more credits."}\n'
  );

  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo },
    entry: { run_id: "aaaaaaaa-bbbb-cccc-dddd-ffffffffffff", node_id: "task-fix-me", project: null },
    factory: { id: "factory-test" },
    slug: null, passthrough: {},
    warn: () => {}, log: () => {}, stopping: () => false, home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async () => {
      const runId = "reportless-review-run";
      const p = dispatchRuns.runPaths(home, runId);
      dispatchRuns.atomicJson(p.record, {
        run_id: runId, node_id: null, name: "gate-adversarial-review", harness: "codex",
        launch_mode: "supervised-jsonl", state: "failed", created_at: new Date().toISOString(),
        // The channel EXISTED — codex exec was given a report file to write —
        // it just died before writing it, so the path names no file.
        report_path: path.join(home, "never-written.report.md"),
        log_path: logPath, exit_code: 1,
        termination_class: "failed", termination_signal: "nonzero-exit",
        termination_reason: "the supervised child exited 1",
      });
      return { ok: true, run: { run_id: runId, harness: "codex" } };
    },
  });
  assert.ok((await deps.changedPaths({ trustedRef: "main" })).ok);

  const res = await deps.review({ gate, cycle: 0, prior: [], fix: null });
  assert.strictEqual(res.ok, false, "a reviewer that wrote no verdict still fails closed");
  assert.doesNotMatch(res.reason, /must route to a harness/, "the run was supervised — routing advice is false about it");
  assert.match(res.reason, /supervised-jsonl/);
  assert.match(res.reason, /not a routing fault/);
  assert.match(res.reason, /the supervised child exited 1/);
  assert.match(res.reason, /nonzero-exit/);
  // The record explained nothing past the exit status, so the provider's own
  // message — the only place the reason exists — rides along bounded.
  assert.match(res.reason, /Its log ends:/);
  assert.match(res.reason, /usage limit/);
  // `failed` is not an outage, so `outageOf` still declines it and the
  // infrastructure pool is not charged. What the PIPELINE then does with a
  // report-less refusal depends on whether any prior finding is open — with
  // none it refuses without a fix cycle, asserted over runGatePipeline in
  // "a review that produced NO verdict and carries no prior finding …".
  assert.strictEqual(res.classification.outcome, "failed");
});

// --- the dirty-tree round-trip (task-spor-worker-declined-outcome) --------
// An uncommitted tree gets ONE commit-or-discard dispatch into the same
// checkout before the first gate refuses it; every other unreadable reason
// still goes straight to the gate.

const DIRTY = { ok: false, dirty: true, cwd: "/wt/task-demo", reason: "the run left uncommitted changes to tracked files in /wt/task-demo — a gate judges committed work, so this one cannot judge it at all" };

test("a dirty tree gets one commit-or-discard round-trip, and a tree that is clean afterwards is judged normally", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review" }] });
  const { deps, seen } = fakes({ changedSeq: [DIRTY, { ok: true, paths: ["lib/x.js"] }] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.strictEqual(seen.fixes.length, 1);
  assert.strictEqual(seen.fixes[0].gate, "acceptance", "the round-trip is dispatched in the first gate's name");
  assert.strictEqual(seen.fixes[0].cycle, "tree");
  assert.deepStrictEqual(seen.fixes[0].findings, []);
  assert.strictEqual(seen.reads, 2, "the tree is re-read after the round-trip");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "the suite ran once the tree was clean");
  assert.deepStrictEqual(seen.escalations, [], "nobody was paged");
  // The round-trip is recorded on the first gate's fact as an attempt.
  assert.match(seen.facts[0].markdown, /dirty-tree/);
});

test("a tree still dirty after its one round-trip is refused by the first gate, unretried, with the round-trip on the escalation", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 3 }] });
  const { deps, seen } = fakes({ changedSeq: [DIRTY] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /uncommitted changes/);
  assert.strictEqual(seen.fixes.length, 1, "exactly one round-trip — never a second, whatever the gate's cycle cap says");
  assert.strictEqual(seen.reads, 2);
  assert.deepStrictEqual(seen.suites, []);
  assert.strictEqual(seen.escalations.length, 1);
  assert.deepStrictEqual(
    seen.escalations[0].attempts.map((a) => a.verdict),
    ["dirty-tree", "failed"],
    "the escalation shows the person the round-trip was tried before they were paged"
  );
});

test("a round-trip that cannot be dispatched falls through to the gate's own refusal", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps, seen } = fakes({ changedSeq: [DIRTY], fix: () => ({ ok: false, reason: "no harness" }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.fixes.length, 1);
  assert.strictEqual(seen.reads, 1, "no re-read when the round-trip never ran");
  assert.strictEqual(seen.escalations.length, 1);
});

test("every OTHER unreadable-change reason skips the round-trip and goes straight to the gate", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps, seen } = fakes({ changedSeq: [{ ok: false, reason: "the trusted ref 'main' does not resolve" }] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.fixes, [], "a missing ref is not the implementer's to fix");
  assert.strictEqual(seen.reads, 1);
});

test("the round-trip is saved on the first gate's progress BEFORE it is dispatched, stays out of the ledger's cycle-indexed attempts, and is never repeated on a resume", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 2 }] });
  // First worker: dirty tree, one round-trip, still dirty afterwards.
  const saves = [];
  const a = fakes({ changedSeq: [DIRTY], review: () => ({ ok: true, text: '```json\n{"verdict":"pass"}\n```' }) });
  let store = null;
  a.deps.loadGateProgress = async () => store;
  a.deps.saveGateProgress = async ({ gate, progress }) => {
    saves.push({ gate: gate.id, fixes: a.seen.fixes.length, progress: JSON.parse(JSON.stringify(progress)) });
    store = JSON.parse(JSON.stringify(progress));
  };
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps });
  assert.strictEqual(a.seen.fixes.length, 1);
  assert.strictEqual(saves[0].fixes, 0, "the round-trip is on the record before its dispatch");
  assert.deepStrictEqual(saves[0].progress.preAttempts.map((x) => x.verdict), ["dirty-tree"]);
  const last = saves[saves.length - 1].progress;
  assert.deepStrictEqual(last.preAttempts.map((x) => x.verdict), ["dirty-tree"], "later ledger saves keep the round-trip on the record");
  assert.ok(!last.attempts.some((x) => x.verdict === "dirty-tree"), "the ledger's cycle-indexed attempts never carry it");

  // Second worker resumes the same pipeline with the tree still dirty: no second round-trip.
  const b = fakes({ changedSeq: [DIRTY] });
  b.deps.loadGateProgress = async () => store;
  b.deps.saveGateProgress = async () => {};
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.deepStrictEqual(b.seen.fixes, [], "a resumed pipeline does not spend the round-trip again");
  assert.strictEqual(res.state === "passed" || res.state === "failed", true);
});

test("a pipeline resumed AFTER its spent round-trip with an already-clean tree still shows the round-trip on the first gate's fact, its escalation, and its later saves (review F1)", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 1 }] });
  // Worker A: dirty tree, one round-trip, still dirty afterwards → refused.
  const a = fakes({ changedSeq: [DIRTY] });
  let store = null;
  a.deps.loadGateProgress = async () => store;
  a.deps.saveGateProgress = async ({ progress }) => { store = JSON.parse(JSON.stringify(progress)); };
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps });
  assert.strictEqual(a.seen.fixes.length, 1);
  assert.deepStrictEqual(store.preAttempts.map((x) => x.verdict), ["dirty-tree"]);

  // Worker B resumes with the tree CLEAN (the implementer committed after the
  // round-trip, before the worker died) and the suite passing: no second
  // round-trip, and the fact still records that one was spent.
  const saves = [];
  const b = fakes({ changedSeq: [CLEAN] });
  b.deps.loadGateProgress = async () => store;
  b.deps.saveGateProgress = async ({ progress }) => { saves.push(JSON.parse(JSON.stringify(progress))); };
  const resB = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(resB.state, "passed", resB.reason);
  assert.deepStrictEqual(b.seen.fixes, [], "a clean resumed tree never spends a round-trip");
  assert.deepStrictEqual(b.seen.suites, ["acceptance"]);
  assert.match(b.seen.facts[0].markdown, /dirty-tree/, "the passing fact still shows the round-trip that was spent before the resume");
  assert.ok(saves.length && saves.every((p) => Array.isArray(p.preAttempts) && p.preAttempts[0].verdict === "dirty-tree"), "the resumed pipeline's saves keep the round-trip on the record");

  // Worker C resumes with the tree clean but the suite FAILING: the escalation
  // still shows the person the round-trip was tried.
  const c = fakes({ changedSeq: [CLEAN], suite: () => ({ ok: false, reason: "2 tests failed" }) });
  c.deps.loadGateProgress = async () => store;
  c.deps.saveGateProgress = async () => {};
  const resC = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c.deps });
  assert.strictEqual(resC.state, "failed");
  assert.strictEqual(c.seen.fixes.length, 1, "the suite failure gets its ordinary fix cycle — not a round-trip");
  assert.strictEqual(c.seen.fixes[0].cycle, 0);
  assert.strictEqual(c.seen.escalations.length, 1);
  assert.strictEqual(c.seen.escalations[0].attempts[0].verdict, "dirty-tree", "the escalation opens with the round-trip spent before the resume");
});

// --- the rescue lane (task-spor-factory-rescue-lane, WORKERS.md §10.10) ---
// Before any human escalation a declared strong-model profile is handed the
// refusal, the WHOLE gate list re-runs on what it committed under a fresh
// fix-cycle budget, and only a refusal of that pass pages a person — with the
// rescue's diagnosis first. The rescue never marks anything passed.

const RESCUE = { profile: "profile-claude-fable" };
const confirmOpen = ({ prior }) => ({
  ok: true,
  text: prior.length
    ? `\`\`\`json\n{"verdict":"changes_requested","prior":[${prior.map((p) => `{"id":"${p.id}","status":"open"}`).join(",")}],"findings":[]}\n\`\`\``
    : changesRequested,
});
const clearAll = ({ prior }) => ({ ok: true, text: `\`\`\`json\n{"verdict":"pass","prior":[${prior.map((p) => `{"id":"${p.id}","status":"resolved"}`).join(",")}],"findings":[]}\n\`\`\`` });
function withRescue(world, answer = () => ({ ok: true, runId: "run-rescue-1", diagnosis: "the reviewer kept demanding a refactor the item never asked for", category: "reviewer-drift", fixed: true, filed: ["task-tighten-review-instructions"] })) {
  world.seen.rescues = [];
  world.deps.rescue = async (args) => {
    world.seen.rescues.push(args);
    if (args.onLaunch) await args.onLaunch({ runId: `run-rescue-${args.attempt}` });
    return answer(args, world.seen);
  };
  return world;
}

test("a rescue that lands: the refused gate's fact is written first, the rescue is handed the ledger and that fact, the gates re-run as a rescue pass, and nobody is paged", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  let rescued = false;
  const world = withRescue(
    fakes({ review: (args) => (rescued ? clearAll(args) : confirmOpen(args)) }),
    (args) => {
      rescued = true;
      return { ok: true, runId: "run-rescue-1", diagnosis: "F1 was a real off-by-one the fixer kept patching around", category: "real-defect", fixed: true, filed: ["task-review-instructions-name-the-bound"] };
    }
  );
  const { deps, seen } = world;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.strictEqual(res.reason, "4 gate(s) passed (after rescue attempt 1)");
  assert.deepStrictEqual(res.rescues.map((r) => [r.n, r.gate, r.category, r.fixed, r.filed]), [[1, "review", "real-defect", true, ["task-review-instructions-name-the-bound"]]]);
  assert.strictEqual(seen.escalations.length, 0, "the person was never paged");
  assert.strictEqual(seen.demotions.length, 0, "a rescued item stands — nothing to demote");
  // The rescue's context.
  assert.strictEqual(seen.rescues.length, 1);
  const r = seen.rescues[0];
  assert.strictEqual(r.gate.id, "review");
  assert.strictEqual(r.attempt, 1);
  assert.deepStrictEqual(r.ledger.map((e) => [e.id, e.status]), [["F1", "open"]], "the finding ledger rides to the rescue");
  assert.strictEqual(r.attempts.length, 2, "the initial review plus the one fix cycle");
  assert.match(r.fact, /^art-gate-review-demo-runabcde-[0-9a-f]{8}$/, "the refused gate's fact exists BEFORE the rescue, so it can link its proposals to it");
  assert.deepStrictEqual(r.previous, []);
  // The gate list re-ran as pass 1: both gates again, keyed one segment deeper.
  assert.deepStrictEqual(seen.suites, ["acceptance", "acceptance"], "the command gate re-runs on the rescue's tree");
  assert.deepStrictEqual(seen.reviews.map((x) => x.cycle), [0, 1, 2], "the rescue pass's review continues the cycle numbering — the rescue's commits are judged as a fix");
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict, g.rescue || 0]), [["acceptance", "passed", 0], ["review", "failed", 0], ["acceptance", "passed", 1], ["review", "passed", 1]]);
  const ids = seen.facts.map((f) => f.id);
  assert.match(ids[1], /^art-gate-review-demo-runabcde-[0-9a-f]{8}$/);
  assert.match(seen.facts[1].markdown, /Rescue: attempt 1 of 1 under `profile-claude-fable` follows this refusal before any human escalation\./);
  assert.doesNotMatch(seen.facts[1].markdown, /Escalated to/);
  assert.match(ids[2], /^art-rescue-demo-runabcde-x1-[0-9a-f]{8}$/, "the rescue leaves its own fact");
  assert.match(seen.facts[2].markdown, /- \{type: relates-to, to: task-demo\}\n  - \{type: relates-to, to: art-gate-review-demo-runabcde-[0-9a-f]{8}\}\n  - \{type: relates-to, to: task-review-instructions-name-the-bound\}/, "linked to the item, the refused gate's fact, and what it filed");
  assert.match(seen.facts[2].markdown, /Diagnosis \(real-defect\): F1 was a real off-by-one/);
  assert.match(seen.facts[2].markdown, /not a resolution/);
  assert.match(ids[3], /^art-gate-acceptance-demo-runabcde-x1-[0-9a-f]{8}$/, "a rescue-pass fact never collides with the original pass's");
  assert.match(ids[4], /^art-gate-review-demo-runabcde-x1-[0-9a-f]{8}$/);
  assert.match(seen.facts[4].markdown, /\(rescue pass 1 — the gates re-run on the tree the rescue lane left\)/);
  assert.strictEqual(new Set(ids).size, 5);
});

test("a rescue that also fails: a FRESH fix-cycle budget on the rescue pass, then the escalation opens with the diagnosis and the item is demoted once", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  const handed = [];
  const { deps, seen } = withRescue(fakes({ review: (args) => { handed.push(args); return confirmOpen(args); } }));
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.rescues.length, 1);
  assert.strictEqual(seen.fixes.length, 2, "one fix cycle on the original pass, one on the rescue pass — the cap restarts for the rescue");
  assert.deepStrictEqual(seen.reviews.map((x) => x.cycle), [0, 1, 2, 3]);
  assert.deepStrictEqual(handed.slice(2).map((h) => [h.rescue, h.base, h.prior.map((p) => p.id)]), [[1, 2, ["F1"]], [1, 2, ["F1"]]], "the rescue pass's reviews are told which pass they are, its base, and the carried prior set");
  assert.strictEqual(seen.fixes[1].cycle, 2, "the rescue pass's fix is at absolute cycle 2");
  assert.strictEqual(seen.escalations.length, 1, "escalated exactly once, after the rescue");
  const esc = seen.escalations[0];
  assert.strictEqual(esc.rescue, 1);
  assert.deepStrictEqual(esc.rescues.map((r) => [r.n, r.category, r.diagnosis, r.run_id]), [[1, "reviewer-drift", "the reviewer kept demanding a refactor the item never asked for", "run-rescue-1"]], "the escalation carries the diagnosis");
  assert.strictEqual(esc.attempts.length, 2, "the rescue pass's own attempt history");
  assert.strictEqual(seen.demotions.length, 1, "demoted once, at the final refusal");
  assert.strictEqual(seen.demotions[0].blockerId, "task-gate-review");
  assert.deepStrictEqual(res.rescues.map((r) => r.n), [1]);
  assert.strictEqual(res.escalated_to, "task-gate-review");
  // Facts: the original refusal (rescue follows), the rescue, the final refusal (escalated).
  assert.deepStrictEqual(seen.facts.map((f) => f.id.replace(/-[0-9a-f]{8}$/, "")), ["art-gate-review-demo-runabcde", "art-rescue-demo-runabcde-x1", "art-gate-review-demo-runabcde-x1"]);
  assert.match(seen.facts[2].markdown, /Escalated to task-gate-review\./);
});

test("the rescue lane is bounded and scoped: `attempts: 2` hands the second rescue the first's diagnosis, a refusal that already filed a person's item or is BLOCKED is never rescued, and a factory without the block never calls it", async () => {
  // Two attempts, both fail: the second sees the first.
  const two = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review" }], rescue: { ...RESCUE, attempts: 2 } });
  const a = withRescue(fakes({ review: confirmOpen }));
  const resA = await gateRunner.runGatePipeline({ item: ITEM, factory: two, deps: a.deps });
  assert.strictEqual(resA.state, "failed");
  assert.strictEqual(a.seen.rescues.length, 2);
  assert.deepStrictEqual(a.seen.rescues[1].previous.map((p) => [p.n, p.category]), [[1, "reviewer-drift"]]);
  assert.strictEqual(a.seen.escalations.length, 1);
  assert.strictEqual(a.seen.escalations[0].rescues.length, 2);
  assert.deepStrictEqual(a.seen.facts.map((f) => f.id.replace(/-[0-9a-f]{8}$/, "")), ["art-gate-review-demo-runabcde", "art-rescue-demo-runabcde-x1", "art-gate-review-demo-runabcde-x1", "art-rescue-demo-runabcde-x2", "art-gate-review-demo-runabcde-x2"]);
  // A protected-path hit routed to the test lane: that lane item IS the route.
  const lane = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }], rescue: RESCUE });
  const b = withRescue(fakes({ changed: ["test/x.test.js"] }));
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory: lane, deps: b.deps })).state, "failed");
  assert.strictEqual(b.seen.rescues.length, 0, "a fail-closed refusal with a lane item is not rescued");
  // A human gate nobody answered: the approval item is the person's already.
  const human = factoryOf({ ...BASE, gates: [{ id: "security", kind: "human", risk: ["touches:auth"], approval_timeout_ms: 1000, poll_ms: 1000 }], rescue: RESCUE });
  const c = withRescue(fakes({ changed: ["lib/auth.js"], approval: () => ({ state: "pending" }) }));
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory: human, deps: c.deps })).state, "blocked");
  assert.strictEqual(c.seen.rescues.length, 0, "a blocked approval is not rescued");
  const d = withRescue(fakes({ changed: ["lib/auth.js"], approval: () => ({ state: "rejected", by: "abandoned" }) }));
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory: human, deps: d.deps })).state, "failed");
  assert.strictEqual(d.seen.rescues.length, 0, "a refused approval is not rescued");
  // No block: the dep is present but never called, and the result carries no rescue key.
  const bare = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review" }] });
  const e = withRescue(fakes({ review: confirmOpen }));
  const resE = await gateRunner.runGatePipeline({ item: ITEM, factory: bare, deps: e.deps });
  assert.strictEqual(e.seen.rescues.length, 0);
  assert.strictEqual("rescues" in resE, false);
  assert.strictEqual(e.seen.escalations[0].rescue, undefined, "byte-identical escalate args without a lane");
});

test("an UNFOLLOWABLE fix cycle never reaches the rescue lane: the refusal says the fixer may still hold the checkout and escalates straight to a person, while a fix that merely could not run is still rescued", async () => {
  // issue-spor-unfollowable-fix-may-still-dispatch-rescue: a fix this worker
  // stopped following (an idle stop that did not take, the age watchdog) is
  // not evidence the fixer stopped, and the rescue lane dispatches
  // `--no-worktree --force` into that same checkout.
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  const world = withRescue(
    fakes({ review: confirmOpen, fix: () => ({ ok: false, reason: "this worker stopped following the run", unfollowable: true }) }),
    () => {
      throw new Error("no rescue may be dispatched into a checkout the unfollowed fixer may still hold");
    }
  );
  const { deps, seen } = world;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", res.reason);
  assert.strictEqual(seen.rescues.length, 0, "no rescue was dispatched");
  assert.strictEqual(seen.escalations.length, 1, "escalated straight to a person");
  assert.match(seen.escalations[0].detail, /the fix cycle could not be followed to its end \(this worker stopped following the run\) and may still hold the checkout/);
  assert.strictEqual(res.gates[0].verdict, "failed");

  // The control: the same refusal WITHOUT the unfollowable reading (a fix
  // that could not run at all) still reaches the rescue lane, as before.
  const control = withRescue(fakes({ review: confirmOpen, fix: () => ({ ok: false, reason: "no response" }) }));
  const r2 = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: control.deps });
  assert.strictEqual(control.seen.rescues.length, 1, "a fix that merely could not run is still rescued");
  assert.match(control.seen.rescues[0].attempts.map((a) => a.detail).join("\n"), /the fix cycle could not run \(no response\)/);
  assert.ok(["passed", "failed"].includes(r2.state));
});

test("a rescue that could not run escalates the refusal it was handed, saying so — and records the unrun attempt", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review" }], rescue: RESCUE });
  const { deps, seen } = withRescue(fakes({ review: confirmOpen }), () => ({ ok: false, reason: "profile-claude-fable is not satisfiable on this box" }));
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "no rescue pass ran");
  assert.strictEqual(seen.escalations.length, 1);
  assert.deepStrictEqual(seen.escalations[0].rescues.map((r) => [r.n, r.error, r.run_id]), [[1, "profile-claude-fable is not satisfiable on this box", "run-rescue-1"]]);
  assert.match(seen.facts[1].markdown, /could not run: profile-claude-fable is not satisfiable/);
  assert.strictEqual(seen.facts.length, 3, "the original refusal, the unrun rescue, the escalated refusal");
  assert.match(seen.facts[2].markdown, /Escalated to task-gate-review/);
});

// --- the rescue pass's own round-trip (task-spor-rescue-pass-dirty-tree-round-trip-and-fixtures) ---
// A rescue is an implementer in the same checkout; one that leaves its fix
// uncommitted gets the same ONE commit-or-discard round-trip the implementer
// pass had, keyed by pass so neither pass's spent round-trip denies the other.

const CLEAN = { ok: true, paths: ["lib/x.js"] };

test("a rescue that leaves the tree dirty gets one commit-or-discard round-trip on its own pass, and a clean tree afterwards is judged normally", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  let rescued = false;
  // Reads: 1 initial (clean), 2 after the original pass's fix cycle (clean),
  // 3 after the rescue (DIRTY), 4 after the round-trip (clean).
  const world = withRescue(
    fakes({ changedSeq: [CLEAN, CLEAN, DIRTY, CLEAN], review: (args) => (rescued ? clearAll(args) : confirmOpen(args)) }),
    () => { rescued = true; return { ok: true, runId: "run-rescue-1", diagnosis: "forgot to commit", category: "real-defect", fixed: true, filed: [] }; }
  );
  const { deps, seen } = world;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.strictEqual(seen.escalations.length, 0, "nobody was paged");
  const trips = seen.fixes.filter((f) => f.cycle === "tree");
  assert.strictEqual(trips.length, 1, "exactly one round-trip, on the rescue pass");
  assert.strictEqual(trips[0].gate, "acceptance", "dispatched in the first gate's name");
  const tripCall = seen.fixes.indexOf(trips[0]);
  assert.strictEqual(tripCall, 1, "after the original pass's fix cycle, before any rescue-pass gate");
  assert.strictEqual(seen.reads, 4, "the tree is re-read after the round-trip");
  assert.deepStrictEqual(seen.suites, ["acceptance", "acceptance"], "the rescue pass's command gate ran once the tree was clean");
  // The round-trip is recorded on the rescue pass's first-gate fact, and only there.
  const rescuePassAcceptance = seen.facts.find((f) => /^art-gate-acceptance-demo-runabcde-x1-/.test(f.id));
  assert.ok(rescuePassAcceptance);
  assert.match(rescuePassAcceptance.markdown, /dirty-tree/);
  const originalAcceptance = seen.facts.find((f) => /^art-gate-acceptance-demo-runabcde-[0-9a-f]{8}$/.test(f.id));
  assert.doesNotMatch(originalAcceptance.markdown, /dirty-tree/, "the original pass's fact never carries the rescue pass's round-trip");
});

test("a rescue tree still dirty after its one round-trip is refused by the first gate unretried, the escalation carries that round-trip, and the fix is keyed to the rescue pass", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 3 }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  const fixArgs = [];
  const { deps, seen } = withRescue(fakes({ changedSeq: [CLEAN, CLEAN, DIRTY], review: confirmOpen, fix: (args) => { fixArgs.push(args); return { ok: true }; } }));
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /uncommitted changes/);
  const trips = seen.fixes.filter((f) => f.cycle === "tree");
  assert.strictEqual(trips.length, 1, "exactly one round-trip on the rescue pass — never a second, whatever the first gate's cycle cap says");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "the rescue pass's suite never ran on a dirty tree");
  const trip = fixArgs.find((a) => a.cycle === "tree");
  assert.strictEqual(trip.kind, "commit-or-discard");
  assert.strictEqual(trip.rescue, 1, "the round-trip dispatch is keyed to the rescue pass, so its run name never collides with an original-pass round-trip");
  assert.strictEqual(seen.escalations.length, 1);
  const esc = seen.escalations[0];
  assert.strictEqual(esc.rescue, 1);
  assert.strictEqual(esc.gate.id, "acceptance");
  assert.deepStrictEqual(esc.attempts.map((a) => a.verdict), ["dirty-tree", "failed"], "the person sees the rescue's round-trip was tried before they were paged");
});

test("the two passes' round-trips are independent: an implementer round-trip spent on the original pass does not deny the rescue its own, and the rescue-pass save carries the seeded ledger", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  let rescued = false;
  const saves = [];
  const world = withRescue(
    // Reads: 1 DIRTY (original round-trip), 2 clean, 3 after the original fix (clean), 4 after the rescue (DIRTY), 5 after its round-trip (clean).
    fakes({ changedSeq: [DIRTY, CLEAN, CLEAN, DIRTY, CLEAN], review: (args) => (rescued ? clearAll(args) : confirmOpen(args)) }),
    () => { rescued = true; return { ok: true, runId: "run-rescue-1", diagnosis: "d", category: "real-defect", fixed: true, filed: [] }; }
  );
  const store = {};
  world.deps.loadGateProgress = async ({ gate, rescue = 0 }) => store[rescue ? `${gate.id}#x${rescue}` : gate.id] || null;
  world.deps.saveGateProgress = async ({ gate, progress, rescue = 0 }) => {
    const key = rescue ? `${gate.id}#x${rescue}` : gate.id;
    saves.push({ key, progress: JSON.parse(JSON.stringify(progress)) });
    store[key] = JSON.parse(JSON.stringify(progress));
  };
  const { deps, seen } = world;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.deepStrictEqual(seen.fixes.filter((f) => f.cycle === "tree").length, 2, "one round-trip per pass");
  const firstRescueSave = saves.find((s) => s.key === "review#x1");
  assert.deepStrictEqual(firstRescueSave.progress.preAttempts.map((x) => x.verdict), ["dirty-tree"], "the rescue pass's round-trip is on its own record before its dispatch");
  assert.deepStrictEqual(firstRescueSave.progress.ledger.map((e) => e.id), ["F1"], "…and that first save carries the seeded ledger, so the review after it is still a fix-cycle review");
  assert.strictEqual(firstRescueSave.progress.base, 2);
  assert.deepStrictEqual(seen.reviews.map((x) => x.cycle), [0, 1, 2], "the rescue pass's review continues the cycle numbering");
  assert.deepStrictEqual(store.review.preAttempts.map((x) => x.verdict), ["dirty-tree"], "the original pass keeps its own");
  assert.ok(!store["review#x1"].attempts.some((x) => x.verdict === "dirty-tree"), "the ledger's cycle-indexed attempts never carry it");
});

test("a pipeline resumed inside a rescue whose round-trip was already spent does not run it again", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  // Worker A: rescue lands, tree dirty afterwards, round-trip spent, still dirty → refused.
  const a = withRescue(fakes({ changedSeq: [CLEAN, CLEAN, DIRTY], review: confirmOpen }));
  const store = {};
  let rescueState = null;
  a.deps.loadGateProgress = async ({ gate, rescue = 0 }) => store[rescue ? `${gate.id}#x${rescue}` : gate.id] || null;
  a.deps.saveGateProgress = async ({ gate, progress, rescue = 0 }) => { store[rescue ? `${gate.id}#x${rescue}` : gate.id] = JSON.parse(JSON.stringify(progress)); };
  a.deps.saveRescueState = async ({ rescues }) => { rescueState = JSON.parse(JSON.stringify(rescues)); };
  const resA = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps });
  assert.strictEqual(resA.state, "failed");
  assert.strictEqual(a.seen.fixes.filter((f) => f.cycle === "tree").length, 1);
  // Worker B resumes inside the (done) rescue with the tree still dirty: no second round-trip.
  const b = withRescue(fakes({ changedSeq: [DIRTY], review: confirmOpen }));
  b.deps.loadRescueState = async () => rescueState.map((e) => ({ ...e, done: true, dispatched: true }));
  b.deps.loadGateProgress = async ({ gate, rescue = 0 }) => store[rescue ? `${gate.id}#x${rescue}` : gate.id] || null;
  b.deps.saveGateProgress = async () => {};
  const resB = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(resB.state, "failed");
  assert.deepStrictEqual(b.seen.fixes, [], "a resumed rescue pass does not spend its round-trip again");
  assert.strictEqual(b.seen.rescues.length, 0, "the done rescue is not re-dispatched");
  assert.deepStrictEqual(b.seen.suites, [], "the suite never runs on the still-dirty tree");
  assert.strictEqual(b.seen.escalations[0].gate.id, "acceptance");
  assert.deepStrictEqual(b.seen.escalations[0].attempts.map((x) => x.verdict), ["dirty-tree", "failed"], "the spent round-trip is still shown on the escalation");
});

test("a pipeline resumed inside a rescue AFTER its spent round-trip with an already-clean tree still shows the round-trip on the rescue pass's fact and escalation (review F1)", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 1 }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  // Worker A: rescue lands, tree dirty afterwards, round-trip spent, still dirty → refused.
  const a = withRescue(fakes({ changedSeq: [CLEAN, CLEAN, DIRTY], review: confirmOpen }));
  const store = {};
  let rescueState = null;
  a.deps.loadGateProgress = async ({ gate, rescue = 0 }) => store[rescue ? `${gate.id}#x${rescue}` : gate.id] || null;
  a.deps.saveGateProgress = async ({ gate, progress, rescue = 0 }) => { store[rescue ? `${gate.id}#x${rescue}` : gate.id] = JSON.parse(JSON.stringify(progress)); };
  a.deps.saveRescueState = async ({ rescues }) => { rescueState = JSON.parse(JSON.stringify(rescues)); };
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps })).state, "failed");
  assert.deepStrictEqual(store["acceptance#x1"].preAttempts.map((x) => x.verdict), ["dirty-tree"]);

  // Worker B resumes inside the (done) rescue with the tree CLEAN and the
  // suite passing: the rescue pass's acceptance fact carries the round-trip.
  const resume = (world) => {
    world.deps.loadRescueState = async () => rescueState.map((e) => ({ ...e, done: true, dispatched: true }));
    world.deps.loadGateProgress = async ({ gate, rescue = 0 }) => store[rescue ? `${gate.id}#x${rescue}` : gate.id] || null;
    world.deps.saveGateProgress = async () => {};
    return world;
  };
  const b = resume(withRescue(fakes({ changedSeq: [CLEAN], review: clearAll })));
  const resB = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(resB.state, "passed", resB.reason);
  assert.deepStrictEqual(b.seen.fixes, [], "a clean resumed rescue tree never spends a round-trip");
  assert.strictEqual(b.seen.rescues.length, 0, "the done rescue is not re-dispatched");
  const rescueAcceptance = b.seen.facts.find((f) => /^art-gate-acceptance-demo-runabcde-x1-/.test(f.id));
  assert.ok(rescueAcceptance, "the rescue pass's acceptance fact is written");
  assert.match(rescueAcceptance.markdown, /dirty-tree/, "it still shows the round-trip spent before the resume");

  // Worker C: same resume, suite failing → the escalation opens with it.
  const c = resume(withRescue(fakes({ changedSeq: [CLEAN], review: clearAll, suite: () => ({ ok: false, reason: "2 tests failed" }) })));
  const resC = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c.deps });
  assert.strictEqual(resC.state, "failed");
  assert.strictEqual(c.seen.escalations.length, 1);
  assert.strictEqual(c.seen.escalations[0].gate.id, "acceptance");
  assert.strictEqual(c.seen.escalations[0].attempts[0].verdict, "dirty-tree", "the rescue-pass escalation opens with the round-trip spent before the resume");
});

test("a pipeline killed inside a rescue is resumed INSIDE it: the rescue run is adopted, the original pass is not re-judged, and the carried ledger seeds the rescue pass", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], rescue: RESCUE });
  // Worker A: the rescue launched (onLaunch fired) and then A died waiting on it.
  const states = [];
  const a = withRescue(fakes({ review: confirmOpen }), async () => {
    throw new Error("worker A was killed here");
  });
  a.deps.saveRescueState = async ({ rescues }) => states.push(JSON.parse(JSON.stringify(rescues)));
  const gateSaves = {};
  a.deps.saveGateProgress = async ({ gate, progress, rescue = 0 }) => {
    gateSaves[rescue ? `${gate.id}#x${rescue}` : gate.id] = JSON.parse(JSON.stringify(progress));
  };
  const resA = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps });
  assert.strictEqual(resA.state, "failed", "A's own throw is a could-not-run for A");
  const launched = states.find((s) => s[0].dispatched === true && !s[0].done);
  assert.ok(launched, "the launch was saved before the long wait");
  assert.strictEqual(launched[0].runId, "run-rescue-1");
  assert.deepStrictEqual(launched[0].seed.review.ledger.map((e) => e.id), ["F1"]);
  assert.strictEqual(launched[0].seed.review.base, 2);

  // Worker B adopts: its rescue dep is called again for attempt 1 (the real
  // one adopts the run by name), answers, and the rescue pass runs.
  const b = withRescue(fakes({ review: clearAll }));
  b.deps.loadRescueState = async () => launched;
  b.deps.loadGateProgress = async ({ gate, rescue = 0 }) => gateSaves[rescue ? `${gate.id}#x${rescue}` : gate.id] || null;
  const resB = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(resB.state, "passed", resB.reason);
  assert.strictEqual(b.seen.rescues.length, 1);
  assert.strictEqual(b.seen.rescues[0].attempt, 1, "the SAME attempt, re-entered — not a second rescue");
  assert.deepStrictEqual(b.seen.reviews.map((x) => x.cycle), [2], "no original-pass review: straight to the rescue pass at the carried cycle");
  assert.strictEqual(b.seen.escalations.length, 0);
  assert.deepStrictEqual(b.seen.facts.map((f) => f.id.replace(/-[0-9a-f]{8}$/, "")), ["art-rescue-demo-runabcde-x1", "art-gate-review-demo-runabcde-x1"], "B writes the rescue fact and the rescue-pass fact; the original refusal's fact was A's");
});

// issue-spor-rescue-and-fix-sessions-end-turn-waiting-on-background-job (F2):
// the rescue is told to emit its diagnosis block EARLY, but the supervisor
// keeps only the LAST assistant text as the report — so a rescue that
// diagnosed, then ended on "I'll commit once the suite notifies me", has its
// block only on the run log. The diagnosis read falls back to the last block
// of any earlier message on that log (through the harness adapter's own
// report hook), so the truncated session still yields its category instead
// of "unknown"; a report that carries a block is read as before, and a run
// with no block anywhere is still unread.
test("the rescue's early diagnosis block survives a final message that overwrote it: read back off the run log when the final report has none", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-early-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(path.join(home, "nodes", "task-fix-me.md"), "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-03\n---\n\nAcceptance: reading N items yields N.\n");
  fs.writeFileSync(path.join(home, "nodes", "profile-claude-fable.md"), "---\nid: profile-claude-fable\ntype: profile\ntitle: The strong-model rescue profile\nharness: claude-code\nsummary: The strong-model rescue profile.\ndate: 2026-09-03\n---\n\nThe rescue lane's profile.\n");
  fs.writeFileSync(path.join(home, "nodes", "profile-codex-sol.md"), "---\nid: profile-codex-sol\ntype: profile\ntitle: The Codex rescue profile\nharness: codex\nsummary: The Codex rescue profile.\ndate: 2026-09-03\n---\n\nA rescue lane profile on a harness that writes its own report.\n");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-early-repo-"));
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "task-fix-me");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 1;\n");
  g("commit", "-q", "-am", "implement");
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-fix-me", state: "done", created_at: new Date().toISOString() });
  const line = (o) => `${JSON.stringify(o)}\n`;
  const waiting = "Fix committed to the tree. The full suite is running in the background; I'll commit the test as soon as its notification arrives.";
  const early = 'Diagnosed.\n```json\n{"diagnosis":"the fixer widened the bound instead of tightening it","category":"real-defect","fixed":false,"filed":["task-review-say-which-way"]}\n```\nNow fixing.';
  const logs = [];
  const streams = {
    // The shape the issue observed: block early, prose last — the report is the prose.
    early: { report: waiting, log: line({ type: "system", subtype: "init" }) + line({ type: "assistant", message: { content: [{ type: "text", text: early }] } }) + line({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash" }] } }) + line({ type: "assistant", message: { content: [{ type: "text", text: waiting }] } }) + line({ type: "result", subtype: "success", is_error: false, result: waiting }) },
    // A block in the final report is read as before — the log is never consulted.
    final: { report: `${waiting}\n\x60\x60\x60json\n{"diagnosis":"restated at the end","category":"stale-premise","fixed":true,"filed":[]}\n\x60\x60\x60`, log: line({ type: "assistant", message: { content: [{ type: "text", text: early }] } }) },
    // No block anywhere: still unread, the tail of the prose salvaged.
    none: { report: waiting, log: line({ type: "assistant", message: { content: [{ type: "text", text: "Looking at the diff." }] } }) + line({ type: "assistant", message: { content: [{ type: "text", text: waiting }] } }) },
    // The same shape on a CODEX stream (F2's residual): Codex writes its own
    // report through --output-last-message and declares no report hook, so
    // the salvage reads its `agent_message` items through the read-only
    // message hook instead of coming back empty.
    codex: { harness: "codex", report: waiting, log: line({ type: "thread.started", thread_id: "thread-1" }) + line({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: early } }) + line({ type: "item.completed", item: { id: "item_1", type: "command_execution", command: "npm test" } }) + line({ type: "item.completed", item: { id: "item_2", type: "agent_message", text: waiting } }) + line({ type: "turn.completed" }) },
  };
  let which = "early";
  const factory = { id: "factory-test", rescue: { profile: "profile-claude-fable", attempts: 4, awaitMs: 5000 } };
  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo },
    entry: { run_id: runId, node_id: "task-fix-me", project: null },
    factory,
    slug: null, passthrough: {},
    warn: () => {}, log: (l) => logs.push(l), stopping: () => false, home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async (_cfg, values) => {
      const id = `rescue-run-${which}`;
      const p = dispatchRuns.runPaths(home, id);
      fs.writeFileSync(p.report, `${streams[which].report}\n`);
      fs.writeFileSync(p.log, streams[which].log);
      const harness = streams[which].harness || "claude-code";
      dispatchRuns.atomicJson(p.record, { run_id: id, node_id: "task-fix-me", name: values.name, harness, state: "done", created_at: new Date().toISOString(), log_path: p.log, report_path: p.report });
      return { ok: true, run: { run_id: id, harness } };
    },
  });
  const gate = { id: "adversarial-review", kind: "agent-review", profile: "profile-review", cycles: 1 };
  const base = { gate, detail: "changes requested", evidence: "", findings: [], attempts: [], ledger: [], fact: "art-gate-x", facts: ["art-gate-x"], previous: [] };
  assert.ok((await deps.changedPaths({ trustedRef: "main" })).ok);

  const r1 = await deps.rescue({ ...base, attempt: 1 });
  assert.strictEqual(r1.ok, true, r1.reason);
  assert.deepStrictEqual([r1.category, r1.fixed, r1.filed, r1.unread], ["real-defect", false, ["task-review-say-which-way"], false], "the early block is the diagnosis, not 'unknown'");
  assert.match(r1.diagnosis, /widened the bound/);
  assert.ok(logs.some((l) => /left no diagnosis block in its final report — read the last one from an earlier message/.test(l)), `the salvage is logged (saw ${JSON.stringify(logs)})`);

  which = "final";
  const r2 = await deps.rescue({ ...base, attempt: 2 });
  assert.deepStrictEqual([r2.category, r2.fixed, r2.unread, r2.diagnosis], ["stale-premise", true, false, "restated at the end"], "a block in the final report wins; the log is not consulted");

  which = "none";
  logs.length = 0;
  const r3 = await deps.rescue({ ...base, attempt: 3 });
  assert.deepStrictEqual([r3.category, r3.unread], ["unknown", true], "no block anywhere is still unread");
  assert.match(r3.diagnosis, /commit the test as soon as its notification arrives\.$/, "the tail of the prose is salvaged as before");
  assert.ok(logs.some((l) => /left no structured diagnosis/.test(l)));

  which = "codex";
  logs.length = 0;
  factory.rescue.profile = "profile-codex-sol";
  const r4 = await deps.rescue({ ...base, attempt: 4 });
  assert.strictEqual(r4.ok, true, r4.reason);
  assert.deepStrictEqual([r4.category, r4.fixed, r4.filed, r4.unread], ["real-defect", false, ["task-review-say-which-way"], false], "a Codex rescue's early block is the diagnosis too, not 'unknown'");
  assert.match(r4.diagnosis, /widened the bound/);
  assert.ok(logs.some((l) => /left no diagnosis block in its final report — read the last one from an earlier message/.test(l)), `the salvage is logged (saw ${JSON.stringify(logs)})`);
});

// issue-spor-rescue-and-fix-sessions-end-turn-waiting-on-background-job (F2,
// the mechanism rather than its next row): the stream salvage above can only
// read a harness whose events carry a text path the client knows — a
// declared harness that writes its own report file (`report: file`) describes
// no message shape at all, so its stream reads [] by construction and an early
// block was still lost there. The rescue is therefore also told to write the
// block to a named, git-excluded file in its own checkout, and the diagnosis
// read consults that file before the stream: whatever the harness, an
// implementer can write a file into its workspace.
test("the rescue's diagnosis file is read when the final report has no block and the harness's stream is unreadable", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-file-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(path.join(home, "nodes", "task-fix-me.md"), "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-03\n---\n\nAcceptance: reading N items yields N.\n");
  fs.writeFileSync(path.join(home, "nodes", "profile-claude-fable.md"), "---\nid: profile-claude-fable\ntype: profile\ntitle: The strong-model rescue profile\nharness: claude-code\nsummary: The strong-model rescue profile.\ndate: 2026-09-03\n---\n\nThe rescue lane's profile.\n");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-file-repo-"));
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "task-fix-me");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 1;\n");
  g("commit", "-q", "-am", "implement");
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "aaaaaaaa-bbbb-cccc-dddd-ffffffffffff";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-fix-me", state: "done", created_at: new Date().toISOString() });
  const waiting = "Fix committed to the tree. The full suite is running in the background; I'll commit the test as soon as its notification arrives.";
  const block = { diagnosis: "the fixer widened the bound instead of tightening it", category: "real-defect", fixed: false, filed: ["task-review-say-which-way"] };
  const logs = [];
  const launches = [];
  let writeFile = true;
  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo },
    entry: { run_id: runId, node_id: "task-fix-me", project: null },
    factory: { id: "factory-test", rescue: { profile: "profile-claude-fable", attempts: 3, awaitMs: 5000 } },
    slug: null, passthrough: {},
    warn: () => {}, log: (l) => logs.push(l), stopping: () => false, home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async (_cfg, values, positionals) => {
      launches.push({ values, prompt: positionals[0] });
      const id = `rescue-run-${values.name}`;
      const p = dispatchRuns.runPaths(home, id);
      fs.writeFileSync(p.report, `${waiting}\n`);
      // A stream with a message shape the client has no adapter for: a
      // declared `report: file` harness, whose declaration names no text
      // path — runReportTexts reads nothing off it.
      fs.writeFileSync(p.log, `${JSON.stringify({ kind: "msg", body: "Diagnosed: " + JSON.stringify(block) })}\n${JSON.stringify({ kind: "msg", body: waiting })}\n`);
      // The agent, doing what the prompt asks: the object alone, in the named file.
      if (writeFile) {
        const file = sporCli.rescueDiagnosisPath(repo, values.name);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, `${JSON.stringify(block)}\n`);
      }
      dispatchRuns.atomicJson(p.record, { run_id: id, node_id: "task-fix-me", name: values.name, harness: "own-report-harness", state: "done", created_at: new Date().toISOString(), log_path: p.log, report_path: p.report });
      return { ok: true, run: { run_id: id, harness: "own-report-harness" } };
    },
  });
  const gate = { id: "adversarial-review", kind: "agent-review", profile: "profile-review", cycles: 1 };
  const base = { gate, detail: "changes requested", evidence: "", findings: [], attempts: [], ledger: [], fact: "art-gate-x", facts: ["art-gate-x"], previous: [] };
  assert.ok((await deps.changedPaths({ trustedRef: "main" })).ok);

  const r1 = await deps.rescue({ ...base, attempt: 1 });
  assert.strictEqual(r1.ok, true, r1.reason);
  assert.deepStrictEqual([r1.category, r1.fixed, r1.filed, r1.unread], ["real-defect", false, ["task-review-say-which-way"], false], "the file's block is the diagnosis, not 'unknown'");
  assert.match(r1.diagnosis, /widened the bound/);
  const file1 = sporCli.rescueDiagnosisPath(repo, "rescue-aaaaaaaa-1");
  assert.ok(logs.some((l) => l.includes(`left no diagnosis block in its final report — read the one it wrote to ${file1}`)), `the file read is logged (saw ${JSON.stringify(logs)})`);
  // The prompt names the file, absolute, and says it must never be committed.
  assert.ok(launches[0].prompt.includes(`\`${file1}\``), "the prompt names the diagnosis file");
  assert.match(launches[0].prompt, /never `git add` or commit it/);
  // The checkout excludes the directory: the file is invisible to git, so the
  // gates' tracked-only judgement and a `git add -A` both leave it alone.
  assert.strictEqual(g("status", "--porcelain"), "", "the diagnosis file is neither tracked nor untracked-visible");
  assert.match(fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8"), /^\/\.spor-rescue\/$/m);
  assert.strictEqual(fs.existsSync(file1), true);

  // No file (a rescue that never wrote one) and an unreadable stream: unread, as before.
  writeFile = false;
  logs.length = 0;
  const r2 = await deps.rescue({ ...base, attempt: 2 });
  assert.deepStrictEqual([r2.category, r2.unread], ["unknown", true]);
  assert.ok(logs.some((l) => /left no structured diagnosis/.test(l)));
  // The exclude entry is written once, however many rescues the checkout sees.
  assert.strictEqual((fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").match(/^\/\.spor-rescue\/$/gm) || []).length, 1);
  assert.strictEqual(sporCli.excludeRescueDiagnosisDir(repo), true);
  assert.strictEqual((fs.readFileSync(path.join(repo, ".git", "info", "exclude"), "utf8").match(/^\/\.spor-rescue\/$/gm) || []).length, 1, "idempotent");
  assert.strictEqual(sporCli.excludeRescueDiagnosisDir(fs.mkdtempSync(path.join(os.tmpdir(), "spor-not-a-repo-"))), false, "fail-soft outside a repo");

  // Precedence, read directly: a block in the final report beats the file,
  // the file beats the stream, and each source stands in for a missing one.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-prec-"));
  const report = path.join(dir, "r.md");
  const log = path.join(dir, "r.log");
  const file = path.join(dir, "d.json");
  const line = (o) => `${JSON.stringify(o)}\n`;
  fs.writeFileSync(log, line({ type: "assistant", message: { content: [{ type: "text", text: '```json\n{"diagnosis":"from the stream","category":"environment"}\n```' }] } }));
  fs.writeFileSync(file, JSON.stringify({ diagnosis: "from the file", category: "reviewer-drift", fixed: true, filed: [] }));
  fs.writeFileSync(report, 'done\n```json\n{"diagnosis":"from the report","category":"stale-premise"}\n```\n');
  const rec = { harness: "claude-code", report_path: report, log_path: log };
  assert.deepStrictEqual([sporCli.gateRescueDiagnosis(rec, home, { file }).diagnosis, sporCli.gateRescueDiagnosis(rec, home, { file }).salvaged], ["from the report", undefined]);
  fs.writeFileSync(report, "just prose\n");
  assert.deepStrictEqual([sporCli.gateRescueDiagnosis(rec, home, { file }).diagnosis, sporCli.gateRescueDiagnosis(rec, home, { file }).salvaged, sporCli.gateRescueDiagnosis(rec, home, { file }).fixed], ["from the file", "file", true]);
  fs.writeFileSync(file, "{not json");
  assert.deepStrictEqual([sporCli.gateRescueDiagnosis(rec, home, { file }).diagnosis, sporCli.gateRescueDiagnosis(rec, home, { file }).salvaged], ["from the stream", "stream"], "an unparseable file falls through to the stream");
  fs.unlinkSync(file);
  assert.strictEqual(sporCli.gateRescueDiagnosis(rec, home, { file }).salvaged, "stream", "a missing file falls through to the stream");
  assert.strictEqual(sporCli.gateRescueDiagnosis(rec, home).salvaged, "stream", "no file named at all: as before");
});

test("the real rescue dispatch runs under the rescue profile in the run's own checkout with the full history, its diagnosis is read in code, and the escalation body opens with it", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-prompt-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(path.join(home, "nodes", "task-fix-me.md"), "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-03\n---\n\nAcceptance: reading N items yields N.\n");
  fs.writeFileSync(path.join(home, "nodes", "profile-claude-fable.md"), "---\nid: profile-claude-fable\ntype: profile\ntitle: The strong-model rescue profile\nharness: claude-code\nmodel: fable\nsummary: The strong-model rescue profile.\ndate: 2026-09-03\n---\n\nThe rescue lane's profile.\n");
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-repo-"));
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "task-fix-me");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 1;\n");
  g("commit", "-q", "-am", "implement");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 2;\n");
  g("commit", "-q", "-am", "fix F1: adjust the bound");
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const runId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-fix-me", state: "done", created_at: new Date().toISOString() });
  const launches = [];
  const deps = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo },
    entry: { run_id: runId, node_id: "task-fix-me", project: null },
    factory: { id: "factory-test", rescue: { profile: "profile-claude-fable", attempts: 1, awaitMs: 5000, instructions: "Prefer the smallest correct fix." } },
    slug: null,
    passthrough: { sandbox: "danger-full-access", "permission-mode": "bypassPermissions", model: "worker-model", as: "agent-worker" },
    warn: () => {}, log: () => {}, stopping: () => false, home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async (_cfg, values, positionals) => {
      const id = `rescue-run-${launches.length + 1}`;
      const p = dispatchRuns.runPaths(home, id);
      fs.writeFileSync(p.record.replace(/\.run\.json$/, ".report.md"), 'Diagnosed.\n```json\n{"diagnosis":"the fixer widened the bound instead of tightening it","category":"real-defect","fixed":true,"filed":["task-review-say-which-way"]}\n```');
      dispatchRuns.atomicJson(p.record, { run_id: id, node_id: "task-fix-me", name: values.name, state: "done", created_at: new Date().toISOString(), report_path: p.record.replace(/\.run\.json$/, ".report.md") });
      launches.push({ values, prompt: positionals[0] });
      return { ok: true, run: { run_id: id, harness: "fake" } };
    },
  });
  const gate = { id: "adversarial-review", kind: "agent-review", profile: "profile-review", cycles: 1 };
  assert.ok((await deps.changedPaths({ trustedRef: "main" })).ok);
  const ledger = [{ id: "F1", severity: "blocking", file: "x.js", summary: "off by one", status: "open", opened: 0, closed: null, blocking: true, evidence: "node -e 'f(1)'" }];
  const launchedIds = [];
  const r = await deps.rescue({
    gate, attempt: 1, detail: "the review under profile-review requested changes — 1 blocking finding(s)", evidence: "F1 [blocking] x.js — off by one",
    findings: [{ id: "F1", severity: "blocking", file: "x.js", summary: "off by one", blocking: true }],
    attempts: [{ verdict: "failed", detail: "1 blocking" }, { verdict: "failed", detail: "F1 still open" }],
    ledger, fact: "art-gate-adversarial-review-fix-me-aaaaaaaa-deadbeef", facts: ["art-gate-adversarial-review-fix-me-aaaaaaaa-deadbeef"], previous: [],
    onLaunch: async (l) => launchedIds.push(l.runId),
  });
  assert.strictEqual(r.ok, true, r.reason);
  assert.deepStrictEqual([r.runId, r.category, r.fixed, r.filed, r.unread], ["rescue-run-1", "real-defect", true, ["task-review-say-which-way"], false]);
  assert.match(r.diagnosis, /widened the bound/);
  assert.deepStrictEqual(launchedIds, ["rescue-run-1"], "the launch is reported before the wait");
  const v = launches[0].values;
  assert.strictEqual(v.profile, "profile-claude-fable");
  assert.strictEqual(v.node, "task-fix-me");
  assert.strictEqual(v.dir, repo, "in the run's own checkout");
  assert.strictEqual(v.force, true);
  assert.strictEqual(v["no-worktree"], true);
  assert.strictEqual(v["read-only"], undefined, "the rescue WRITES");
  assert.strictEqual(v.name, "rescue-aaaaaaaa-1");
  // issue-spor-rescue-dispatch-drops-harness-flags: the rescue is an
  // IMPLEMENTER, so the worker's unattended POSTURE rides — filtered to what
  // the lane's own harness reads. This lane is claude-code: it takes the
  // permission mode and refuses Codex's --sandbox, which is dropped (and
  // warned about) rather than taking the permission mode down with it.
  assert.strictEqual(v["permission-mode"], "bypassPermissions", "the worker's --permission-mode rides to a claude-code rescue");
  assert.strictEqual(v.sandbox, undefined, "…and Codex's --sandbox does not");
  assert.strictEqual(v.model, undefined, "--model never rides: the lane's profile is what names the strong model");
  assert.strictEqual(v.agent, undefined);
  assert.strictEqual(v.as, "agent-worker");
  const p = launches[0].prompt;
  assert.match(p, /rescue attempt 1 of 1/);
  assert.match(p, /DIAGNOSE[\s\S]*`reviewer-drift`[\s\S]*`real-defect`[\s\S]*`stale-premise`[\s\S]*`environment`/);
  // issue-spor-rescue-and-fix-sessions-end-turn-waiting-on-background-job: the
  // diagnosis block is mandatory and asked for EARLY (a truncated session still
  // yields a category; the parser takes the LAST block, so restating is safe),
  // and the rescue carries the same one-turn notice every dispatched
  // implementer gets — a rescue that backgrounds its suite and ends its turn
  // waiting commits nothing.
  assert.match(p, /The fenced diagnosis block is MANDATORY\. Write it the moment you have diagnosed — BEFORE any fix or long\nverification/);
  assert.match(p, /restate it at the end of your final message[\s\S]*the runner reads the LAST block/);
  assert.match(p, /Verify in the FOREGROUND and read the exit before you commit — never background a suite/);
  assert.ok(p.endsWith(require("../lib/shell/worker-contract.js").ONE_TURN_NOTICE), "the rescue prompt ends with the shared one-turn notice");
  assert.match(p, /## The work item\n\ntask-fix-me: Make the bound exclusive/);
  assert.match(p, /Gate fact on the graph: art-gate-adversarial-review-fix-me-aaaaaaaa-deadbeef/);
  assert.match(p, /derived-from, to: art-gate-adversarial-review-fix-me-aaaaaaaa-deadbeef/, "told to link its proposals to the gate fact");
  assert.match(p, /Cycles \(2 attempts: the initial one plus 1 fix cycle, cap 1\)/);
  assert.match(p, /Finding ledger[\s\S]*F1 \[blocking\] OPEN since cycle 0 — x\.js — off by one/);
  assert.match(p, /```diff\n[\s\S]*\+module\.exports = \(n\) => n \+ 2;/);
  assert.match(p, /## Every commit on the branch[\s\S]*fix F1: adjust the bound[\s\S]*implement/, "every fix cycle's commits, not just the last");
  assert.match(p, /Prefer the smallest correct fix\./);
  assert.match(p, /never mark a gate passed/);
  assert.match(p, /"category": "reviewer-drift" \| "real-defect" \| "stale-premise" \| "environment"/);
  // Adopted on a second call (a resumed pipeline), never dispatched twice.
  const again = await deps.rescue({ gate, attempt: 1, detail: "", evidence: "", findings: [], attempts: [], ledger: [], fact: null });
  assert.strictEqual(again.runId, "rescue-run-1");
  assert.strictEqual(launches.length, 1);
  // The launch stamp landed on the pipeline's own record, and the rescue
  // state survives a gate-progress save.
  const rec0 = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.deepStrictEqual([rec0.gate_rescue_run_id, rec0.gate_rescue_attempt], ["rescue-run-1", 1]);
  await deps.saveRescueState({ rescues: [{ n: 1, gate: "adversarial-review", dispatched: false, done: false }] });
  await deps.saveGateProgress({ gate, progress: { fixes: 0, attempts: [], ledger: [], lastFix: null } });
  await deps.saveGateProgress({ gate, progress: { base: 2, fixes: 2, attempts: [], ledger, lastFix: null }, rescue: 1 });
  const state = await deps.loadRescueState();
  assert.deepStrictEqual([state[0].n, state[0].runId, state[0].dispatched], [1, "rescue-run-1", true], "the stamped launch is read back into an entry saved before it");
  assert.deepStrictEqual((await deps.loadGateProgress({ gate })).fixes, 0);
  assert.deepStrictEqual((await deps.loadGateProgress({ gate, rescue: 1 })).base, 2, "the rescue pass keeps its own progress key");
  // The escalation body opens with the diagnosis.
  const esc = await deps.escalate({
    gate, attempts: [{ verdict: "failed", detail: "F1 still open" }], detail: "F1 still open", evidence: "", findings: [], ledger,
    rescue: 1, rescues: [{ n: 1, gate: "adversarial-review", run_id: "rescue-run-1", category: "real-defect", diagnosis: "the fixer widened the bound instead of tightening it", fixed: true, filed: ["task-review-say-which-way"] }],
  });
  assert.strictEqual(esc.ok, true, esc.reason);
  assert.match(esc.id, /^task-gate-adversarial-review-fix-me-aaaaaaaa-x1-[0-9a-f]{8}$/, "keyed to the rescue pass");
  const md = fs.readFileSync(path.join(home, "nodes", `${esc.id}.md`), "utf8");
  const body = md.slice(md.indexOf("\n---", 4) + 4).trim();
  assert.match(body, /^Rescue diagnosis \(attempt 1, real-defect\): the fixer widened the bound instead of tightening it\n/, "the body OPENS with the diagnosis");
  assert.match(body, /The rescue ran as `rescue-run-1` and committed a fix; the gates below refused the tree it left\./);
  assert.match(body, /Filed by the rescue: task-review-say-which-way\./);
  assert.match(md, /summary: Rescue diagnosed real-defect: the fixer widened/);
  assert.match(md, /title: Gate escalation — adversarial-review refused task-fix-me after rescue/);
  assert.match(md, /requires: \[human\]/);
});

// issue-spor-rescue-dispatch-drops-harness-flags: a rescue is an IMPLEMENTER,
// so unlike a review it inherits the worker's unattended POSTURE — a
// claude-code rescue launched without `--permission-mode bypassPermissions`
// stalls on its first write prompt on a box with nobody to answer it. The
// posture is filtered by the LANE harness's own adapter, so a profile on
// another harness is never handed a flag it refuses; the worker's ROUTING
// (--model/--agent) never rides, because the lane's profile is what names the
// strong model.
test("the rescue inherits the worker's unattended posture, filtered per harness — and never its --model", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-rescue-posture-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  fs.writeFileSync(path.join(nodes, "task-fix-me.md"), "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-03\n---\n\nAcceptance: reading N items yields N.\n");
  for (const [id, harness] of [["profile-rescue-claude", "claude-code"], ["profile-rescue-codex", "codex"], ["profile-rescue-opencode", "opencode"]]) {
    fs.writeFileSync(path.join(nodes, `${id}.md`), `---\nid: ${id}\ntype: profile\ntitle: A rescue profile on ${harness}\nharness: ${harness}\nmodel: strong\nsummary: A rescue profile on ${harness}.\ndate: 2026-09-03\n---\n\nThe rescue lane's profile.\n`);
  }
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  let n = 0;
  // One rescue launch under `profile`, with the worker's passthrough. Each
  // gets its own pipeline run id: the adoption-by-name guard is keyed to it,
  // and two launches sharing one would adopt instead of dispatching.
  const launchUnder = async (profile, passthrough) => {
    n += 1;
    const pipelineRun = `${n.toString(16).padStart(8, "0")}-bbbb-cccc-dddd-eeeeeeeeeeee`;
    dispatchRuns.atomicJson(dispatchRuns.runPaths(home, pipelineRun).record, { run_id: pipelineRun, node_id: "task-fix-me", state: "done", created_at: new Date().toISOString() });
    const warnings = [];
    let values = null;
    let dispatchOpts = null;
    let dispatches = 0;
    const deps = sporCli.makeGateDeps(cfg, {
      record: { node_id: "task-fix-me", cwd: home },
      entry: { run_id: pipelineRun, node_id: "task-fix-me", project: null },
      factory: { id: "factory-test", rescue: { profile, attempts: 1, awaitMs: 5000 } },
      slug: null,
      passthrough,
      warn: (line) => warnings.push(line), log: () => {}, stopping: () => false, home,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      dispatch: async (_cfg, vals, _positionals, opts) => {
        values = vals;
        dispatchOpts = opts;
        dispatches += 1;
        const id = `rescue-run-${n}`;
        const p = dispatchRuns.runPaths(home, id);
        fs.writeFileSync(p.record.replace(/\.run\.json$/, ".report.md"), '```json\n{"diagnosis":"d","category":"environment","fixed":false,"filed":[]}\n```');
        dispatchRuns.atomicJson(p.record, { run_id: id, node_id: "task-fix-me", name: vals.name, state: "done", created_at: new Date().toISOString(), report_path: p.record.replace(/\.run\.json$/, ".report.md") });
        return { ok: true, run: { run_id: id, harness: "fake" } };
      },
    });
    const r = await deps.rescue({
      gate: { id: "adversarial-review", kind: "agent-review", profile: "profile-review", cycles: 1 },
      attempt: 1, detail: "the review requested changes", evidence: "", findings: [], attempts: [], ledger: [], fact: null,
    });
    assert.strictEqual(r.ok, true, r.reason);
    return { values, warnings, deps, dispatchOpts: () => dispatchOpts, dispatches: () => dispatches };
  };

  // A claude-code worker rescuing to a claude-code profile: the bypass rides.
  const claude = await launchUnder("profile-rescue-claude", { "permission-mode": "bypassPermissions", model: "worker-model", agent: "worker-agent", as: "agent-worker" });
  assert.strictEqual(claude.values["permission-mode"], "bypassPermissions", "an unattended claude-code rescue keeps the worker's bypass");
  assert.deepStrictEqual([claude.values.model, claude.values.agent], [undefined, undefined], "the lane's profile names the model, not the worker");
  assert.strictEqual(claude.values.as, "agent-worker", "harness-neutral keys still ride");
  assert.deepStrictEqual(claude.warnings, []);
  assert.deepStrictEqual(claude.dispatchOpts(), { allowAttended: false }, "an unattended posture never needs the acknowledgement");

  // …to a Codex profile: the flag rides too, and the Codex adapter is what
  // translates it into `--sandbox danger-full-access --approval-policy never`
  // — exactly the translation the fix cycle's dispatch gets.
  const codex = await launchUnder("profile-rescue-codex", { "permission-mode": "bypassPermissions", model: "worker-model" });
  assert.strictEqual(codex.values["permission-mode"], "bypassPermissions");
  assert.deepStrictEqual(codex.warnings, []);
  assert.deepStrictEqual(
    require("../lib/shell/dispatch-harnesses.js").getHarness("codex").validateOptions({ permissionMode: "bypassPermissions" }).translate,
    { sandbox: "danger-full-access", approvalPolicy: "never" },
    "…and that is what Codex reads it as"
  );

  // A Codex worker rescuing to a Codex profile: its own posture rides whole.
  const codexWorker = await launchUnder("profile-rescue-codex", { sandbox: "danger-full-access", "approval-policy": "never" });
  assert.deepStrictEqual([codexWorker.values.sandbox, codexWorker.values["approval-policy"]], ["danger-full-access", "never"]);

  // …and to a harness that reads NEITHER vocabulary: dropped, not refused —
  // OpenCode is unattended by default — but said out loud, since dropping a
  // posture changes what the rescue may do.
  const opencode = await launchUnder("profile-rescue-opencode", { "permission-mode": "bypassPermissions", sandbox: "danger-full-access" });
  assert.deepStrictEqual([opencode.values["permission-mode"], opencode.values.sandbox], [undefined, undefined]);
  assert.strictEqual(opencode.warnings.length, 1);
  assert.match(opencode.warnings[0], /--permission-mode, --sandbox does not ride to the rescue under profile-rescue-opencode/);

  // The mirror of the filed bug: a CODEX worker rescuing into a claude-code
  // lane. Its posture is spelled in Codex flags — or, since Codex is
  // unattended with no flags at all, is EMPTY — and claude-code is the one
  // harness that stalls without an explicit one. The lane harness's own
  // declared unattended posture is applied instead of launching attended.
  const codexToClaude = await launchUnder("profile-rescue-claude", { sandbox: "danger-full-access", "approval-policy": "never" });
  assert.strictEqual(codexToClaude.values["permission-mode"], "bypassPermissions", "the lane harness's unattended posture replaces a posture it cannot read");
  assert.deepStrictEqual([codexToClaude.values.sandbox, codexToClaude.values["approval-policy"]], [undefined, undefined]);
  assert.strictEqual(codexToClaude.warnings.length, 2, "the drop and the substitution are both said out loud");
  assert.match(codexToClaude.warnings[1], /runs unattended with --permission-mode bypassPermissions/);
  const noPosture = await launchUnder("profile-rescue-claude", { as: "agent-worker" });
  assert.strictEqual(noPosture.values["permission-mode"], "bypassPermissions", "a worker on a harness that needs no posture flag still gets a claude-code rescue that runs");
  assert.strictEqual(noPosture.warnings.length, 1);
  // …and a harness that needs none is not handed one.
  const noPostureCodex = await launchUnder("profile-rescue-codex", { as: "agent-worker" });
  assert.deepStrictEqual(
    [noPostureCodex.values["permission-mode"], noPostureCodex.values.sandbox, noPostureCodex.values["approval-policy"]],
    [undefined, undefined, undefined],
    "Codex is unattended with no flags — nothing to apply"
  );
  assert.deepStrictEqual(noPostureCodex.warnings, []);
  for (const a of require("../lib/shell/dispatch-harnesses.js").harnesses()) assert.ok(a.unattended, `${a.id} declares an unattended posture`);

  // A profile that cannot be read resolves no harness: the posture rides
  // untouched, so a mistake surfaces as dispatch's own loud refusal rather
  // than as a silently attended rescue.
  const unknown = await launchUnder("profile-not-in-the-graph", { "permission-mode": "bypassPermissions", model: "worker-model" });
  assert.strictEqual(unknown.values["permission-mode"], "bypassPermissions");
  assert.strictEqual(unknown.values.model, undefined, "--model is dropped whatever the harness is");

  // issue-spor-rescue-posture-foreign-restrictive-flag-becomes-bypass: a flag
  // the lane cannot read is translated BY MEANING, never replaced by the
  // lane's unattended posture. A Codex worker deliberately held to `--sandbox
  // read-only` rescuing into a claude-code lane gets claude-code's OWN
  // read-only posture (`--read-only`, which dispatch applies as plan mode),
  // not bypassPermissions — a rescue never widens the worker's posture.
  const readOnlyToClaude = await launchUnder("profile-rescue-claude", { sandbox: "read-only", "approval-policy": "never", as: "agent-worker" });
  assert.strictEqual(readOnlyToClaude.values["read-only"], true, "read-only is re-expressed as the lane's --read-only posture");
  assert.strictEqual(readOnlyToClaude.values["permission-mode"], undefined, "…and NOT substituted with bypassPermissions");
  assert.deepStrictEqual([readOnlyToClaude.values.sandbox, readOnlyToClaude.values["approval-policy"]], [undefined, undefined]);
  assert.strictEqual(readOnlyToClaude.values.as, "agent-worker");
  assert.strictEqual(readOnlyToClaude.warnings.length, 2);
  assert.match(readOnlyToClaude.warnings[1], /reads as read-only, so the rescue under profile-rescue-claude runs under that harness's own read-only posture \(--read-only\)/);
  // The mirror: a claude-code worker in plan mode rescuing into a Codex lane
  // (Codex hard-errors on `--permission-mode plan`) gets Codex's read-only
  // sandbox through the same `--read-only`, not the unattended default.
  const planToCodex = await launchUnder("profile-rescue-codex", { "permission-mode": "plan" });
  assert.strictEqual(planToCodex.values["read-only"], true);
  assert.strictEqual(planToCodex.values["permission-mode"], undefined);
  assert.match(planToCodex.warnings[1], /--permission-mode plan\) reads as read-only/);
  // The most restrictive reading of a mixed posture wins: a read-only sandbox
  // beside a bypass the lane DOES read still yields read-only, and the bypass
  // is displaced rather than left to re-open what the sandbox closed.
  const mixed = await launchUnder("profile-rescue-claude", { "permission-mode": "bypassPermissions", sandbox: "read-only" });
  assert.strictEqual(mixed.values["read-only"], true);
  assert.strictEqual(mixed.values["permission-mode"], undefined, "the surviving bypass is displaced by the more restrictive reading");
  // An ATTENDED posture with no spelling in the lane (a Codex approval policy
  // that gates on prompts) applies NOTHING — the more restrictive of the two —
  // and says so, rather than silently becoming the bypass.
  const attendedToClaude = await launchUnder("profile-rescue-claude", { sandbox: "workspace-write", "approval-policy": "on-request" });
  assert.deepStrictEqual(
    [attendedToClaude.values["permission-mode"], attendedToClaude.values["read-only"], attendedToClaude.values.sandbox],
    [undefined, undefined, undefined],
    "attended is expressed as the absence of a posture, never widened"
  );
  assert.strictEqual(attendedToClaude.warnings.length, 2);
  assert.match(attendedToClaude.warnings[1], /reads as attended and has no profile-rescue-claude spelling, so the rescue runs attended there/);
  // issue-spor-rescue-posture-attended-translation-hard-refuses: a genuinely
  // attended reading (no narrowing available) still tells the dispatcher to
  // proceed rather than let the worker preflight hard-refuse the launch —
  // the warn-and-narrow branch above must stay reachable.
  assert.deepStrictEqual(attendedToClaude.dispatchOpts(), { allowAttended: true }, "claude-code: no lane spelling still dispatches, acknowledged");
  // F1 of the review of that fix: attended is ENFORCED on the lane, not left
  // to whatever survived or to the lane's default. A claude-code worker in
  // `acceptEdits` rescuing into a Codex lane (Codex hard-errors on it) gets
  // Codex's declared attended posture — `--approval-policy on-request`, since
  // Codex otherwise runs with `--ask-for-approval never` — never that
  // unattended default.
  const acceptEditsToCodex = await launchUnder("profile-rescue-codex", { "permission-mode": "acceptEdits" });
  assert.strictEqual(acceptEditsToCodex.values["approval-policy"], "on-request", "attended is said in the lane's own declaration");
  assert.deepStrictEqual([acceptEditsToCodex.values["permission-mode"], acceptEditsToCodex.values["read-only"]], [undefined, undefined]);
  assert.strictEqual(acceptEditsToCodex.warnings.length, 2);
  assert.match(acceptEditsToCodex.warnings[1], /reads as attended, so the rescue under profile-rescue-codex runs attended there as --approval-policy on-request/);
  // Codex's OWN declared attended posture is also acknowledged, not refused.
  assert.deepStrictEqual(acceptEditsToCodex.dispatchOpts(), { allowAttended: true }, "codex: its own attended posture still dispatches, acknowledged");
  // …and a surviving UNATTENDED flag is displaced by the attended reading: a
  // Codex worker's translated bypass beside an approval policy that gates on
  // prompts reads as attended, so the bypass must not ride into a claude-code
  // lane that reads it natively.
  const bypassBesideAttended = await launchUnder("profile-rescue-claude", { "permission-mode": "bypassPermissions", "approval-policy": "on-request" });
  assert.strictEqual(bypassBesideAttended.values["permission-mode"], undefined, "the surviving bypass is displaced by the attended reading");
  assert.deepStrictEqual([bypassBesideAttended.values["read-only"], bypassBesideAttended.values["approval-policy"]], [undefined, undefined]);
  assert.match(bypassBesideAttended.warnings[1], /reads as attended and has no profile-rescue-claude spelling/);
  assert.deepStrictEqual(bypassBesideAttended.dispatchOpts(), { allowAttended: true }, "the displaced-bypass case is also acknowledged, not refused");
  // A lane whose harness has NO attended posture (OpenCode's `--auto` cannot
  // be unsaid) narrows to read-only — the next reading down — rather than
  // running attended-in-name-only at its unattended default.
  const attendedToOpencode = await launchUnder("profile-rescue-opencode", { "permission-mode": "acceptEdits" });
  assert.strictEqual(attendedToOpencode.values["read-only"], true, "no attended spelling narrows to the lane's read-only posture");
  assert.strictEqual(attendedToOpencode.values["permission-mode"], undefined);
  assert.match(attendedToOpencode.warnings[1], /reads as attended, and profile-rescue-opencode's harness has no attended posture \(it never asks\), so the rescue narrows to that harness's read-only posture \(--read-only\)/);
  // Narrowed to read-only already runs fine under the worker preflight (the
  // read-only flag short-circuits its posture gate), so the caller needs no
  // acknowledgement here — unlike the three genuinely-attended cases above.
  assert.deepStrictEqual(attendedToOpencode.dispatchOpts(), { allowAttended: false }, "opencode: narrowed to read-only needs no acknowledgement");
  // A posture the lane reads NATIVELY is untouched by the translation: the
  // Codex lane keeps the worker's own `--sandbox read-only` verbatim.
  const readOnlyToCodex = await launchUnder("profile-rescue-codex", { sandbox: "read-only" });
  assert.deepStrictEqual([readOnlyToCodex.values.sandbox, readOnlyToCodex.values["read-only"]], ["read-only", undefined]);
  assert.deepStrictEqual(readOnlyToCodex.warnings, []);
  // A resumed pipeline ADOPTS the run it already launched: no second dispatch,
  // and no posture is shaped (or warned about) for a launch that happened.
  const before = opencode.warnings.length;
  const again = await opencode.deps.rescue({
    gate: { id: "adversarial-review", kind: "agent-review", profile: "profile-review", cycles: 1 },
    attempt: 1, detail: "", evidence: "", findings: [], attempts: [], ledger: [], fact: null,
  });
  assert.strictEqual(again.ok, true, again.reason);
  assert.strictEqual(opencode.dispatches(), 1, "adopted, not dispatched twice");
  assert.strictEqual(opencode.warnings.length, before, "an adopted run re-shapes nothing");
});

// The meaning reading lives on the adapters that own the flags, most
// restrictive first, and the flag membership lists the rescue, the review and
// the work loop split a passthrough by all derive from the harness module's
// one HARNESS_OPTION_FLAGS map.
test("posture meaning is read by the owning adapters, most restrictive first, and the harness flag lists derive from one map", () => {
  const h = require("../lib/shell/dispatch-harnesses.js");
  assert.deepStrictEqual(h.POSTURE_MEANINGS, ["read-only", "attended", "unattended"]);
  assert.strictEqual(h.postureMeaning({}), null, "an empty posture has no reading");
  assert.strictEqual(h.postureMeaning({ permissionMode: "plan" }), "read-only");
  assert.strictEqual(h.postureMeaning({ permissionMode: "bypassPermissions" }), "unattended");
  assert.strictEqual(h.postureMeaning({ permissionMode: "acceptEdits" }), "attended");
  assert.strictEqual(h.postureMeaning({ sandbox: "read-only", approvalPolicy: "never" }), "read-only");
  assert.strictEqual(h.postureMeaning({ sandbox: "danger-full-access", approvalPolicy: "never" }), "unattended");
  assert.strictEqual(h.postureMeaning({ sandbox: "workspace-write" }), "unattended", "Codex's default sandbox with no approval policy is its unattended default");
  assert.strictEqual(h.postureMeaning({ approvalPolicy: "on-request" }), "attended");
  assert.strictEqual(h.postureMeaning({ permissionMode: "bypassPermissions", sandbox: "read-only" }), "read-only", "the most restrictive reading wins across vocabularies");
  assert.strictEqual(h.postureMeaning({ permissionMode: "bypassPermissions", approvalPolicy: "untrusted" }), "attended");
  assert.strictEqual(h.postureMeaning({ agent: "x" }), null, "--agent is routing, not posture");
  // Only the adapters that own a posture flag read one; the rest declare none.
  assert.strictEqual(typeof h.getHarness("claude-code").postureMeaning, "function");
  assert.strictEqual(typeof h.getHarness("codex").postureMeaning, "function");
  assert.strictEqual(h.getHarness("opencode").postureMeaning, undefined);
  assert.strictEqual(h.getHarness("copilot").postureMeaning, undefined);
  // The attended declaration: empty where the harness asks by default, the
  // explicit approval policy on Codex, absent where unattended cannot be unsaid.
  assert.deepStrictEqual(h.getHarness("claude-code").attended, {});
  assert.deepStrictEqual(h.getHarness("codex").attended, { approvalPolicy: "on-request" });
  assert.strictEqual(h.getHarness("opencode").attended, undefined);
  assert.strictEqual(h.getHarness("copilot").attended, undefined);
  // The one membership list, split by role.
  assert.deepStrictEqual(Object.keys(h.HARNESS_OPTION_FLAGS), ["permission-mode", "agent", "sandbox", "approval-policy"]);
  assert.deepStrictEqual(h.harnessOptionFlags("posture"), { "permission-mode": "permissionMode", sandbox: "sandbox", "approval-policy": "approvalPolicy" });
  assert.deepStrictEqual(h.harnessOptionFlags("routing"), { agent: "agent" });
  // …and every option key it names is one the adapters' validateOptions read
  // (a foreign flag under each key is refused by a harness that owns none).
  for (const spec of Object.values(h.HARNESS_OPTION_FLAGS)) {
    const check = h.getHarness("opencode").validateOptions({ [spec.option]: "x" });
    assert.ok(check && /is .*-specific/.test(check.message), `${spec.option} is a key OpenCode's validateOptions refuses as foreign`);
    assert.match(check.message, new RegExp(`that flag is ${spec.owner}-specific`));
  }
});

test("a resumed rescue that had already failed to run escalates the handed refusal — never re-judging a rescue pass that never happened — and the resumed seed carries every gate", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review" }], rescue: { ...RESCUE, attempts: 2 } });
  // Worker A: the rescue could not be dispatched; A died before the escalation landed.
  const states = [];
  const a = withRescue(fakes({ review: confirmOpen }), () => ({ ok: false, reason: "not satisfiable" }));
  a.deps.saveRescueState = async ({ rescues }) => states.push(JSON.parse(JSON.stringify(rescues)));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps });
  const failed = states.find((s) => s[0].done && s[0].error);
  assert.ok(failed);
  const b = withRescue(fakes({ review: confirmOpen }));
  b.deps.loadRescueState = async () => failed;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(b.seen.rescues.length, 0, "no second rescue is minted for a first that never ran");
  assert.deepStrictEqual(b.seen.suites, [], "no rescue pass ran");
  assert.strictEqual(b.seen.escalations.length, 1);
  assert.deepStrictEqual(b.seen.escalations[0].rescues.map((r) => [r.n, r.error]), [[1, "not satisfiable"]]);

  // Resumed inside a launched rescue whose pass then refuses at the FIRST
  // gate: the second rescue's seed still carries the review gate's ledger.
  const c = withRescue(fakes({ review: confirmOpen }), () => ({ ok: true, runId: "run-rescue-1", diagnosis: "d", category: "environment", fixed: true, filed: [] }));
  const launched = { n: 1, gate: "review", verdict: "failed", detail: "F1 open", evidence: "", findings: [], attempts: [{ verdict: "failed" }], ledger: [{ id: "F1", severity: "blocking", file: "lib/x.js", summary: "off by one", status: "open", blocking: true, opened: 0, closed: null, evidence: "e" }], fact: "art-gate-review-demo-runabcde-deadbeef", seed: { acceptance: { ledger: [], base: 1 }, review: { ledger: [{ id: "F1", severity: "blocking", file: "lib/x.js", summary: "off by one", status: "open", blocking: true, opened: 0, closed: null, evidence: "e" }], base: 1 } }, dispatched: true, runId: "run-rescue-1", done: false, diagnosis: null, category: null, fixed: null, filed: [], error: null };
  let suiteRuns = 0;
  c.deps.runSuite = async () => ({ ok: ++suiteRuns > 1 }); // the resumed pass fails the suite; the second rescue's pass gets past it
  c.deps.loadRescueState = async () => [launched];
  const resC = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c.deps });
  assert.strictEqual(resC.state, "failed");
  assert.strictEqual(c.seen.rescues.length, 2);
  assert.deepStrictEqual(c.seen.rescues[1].previous.map((p) => p.n), [1]);
  assert.strictEqual(c.seen.rescues[0].attempt, 1, "the launched rescue is re-entered, not re-minted");
  const reviewInPass2 = c.seen.reviews.find((r) => r.cycle === 1);
  assert.ok(reviewInPass2, "the review gate in rescue pass 2 runs at the carried base, with the carried ledger");
  assert.deepStrictEqual(c.seen.escalations[0].ledger.map((e) => e.id), ["F1"]);
});

// --- an adopted pipeline whose work was already landed by hand ---------------
// (issue-spor-work-adopts-orphaned-pipeline-of-hand-landed-run). A resumed
// orphan — or any run whose checkout is gone — first asks the graph and git
// whether there is anything left to judge; a run that is resolved AND whose
// head is on the trusted ref settles `superseded`, touching nothing. A gone
// checkout whose item is NOT landed refuses as before, minus the rescue.

const GONE = { ok: false, gone: true, cwd: "/nowhere/.claude/worktrees/task-demo", reason: "the run's working directory (/nowhere/.claude/worktrees/task-demo) is gone, so its change cannot be read" };
function withLanded(world, { resolved = { terminal_state: "resolved", resolved_by: "dec-demo-done" }, landed = { known: true, landed: true, head: "abcdef1234567890" } } = {}) {
  world.seen.resolvedReads = 0;
  world.seen.landedReads = 0;
  world.deps.resolved = async () => {
    world.seen.resolvedReads += 1;
    return typeof resolved === "function" ? resolved() : resolved;
  };
  world.deps.landed = async ({ trustedRef }) => {
    world.seen.landedReads += 1;
    world.seen.landedRef = trustedRef;
    return typeof landed === "function" ? landed() : landed;
  };
  return world;
}
const RESUMED = { ...ITEM, resumed: true };

test("a resumed orphan whose item is resolved and whose head is on the trusted ref settles SUPERSEDED — no gate fact, no escalation, no demotion, no rescue", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review" }], rescue: RESCUE });
  const log = [];
  // The checkout is GONE (the incident's shape): the change is unreadable.
  const { deps, seen } = withLanded(withRescue(fakes({ changedSeq: [GONE] })));
  const res = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps, log: (l) => log.push(l) });
  assert.strictEqual(res.state, "superseded");
  assert.deepStrictEqual(res.gates, []);
  assert.deepStrictEqual(res.facts, []);
  assert.strictEqual(res.resolved_by, "dec-demo-done");
  assert.match(res.reason, /already resolved on the graph \(by dec-demo-done\) and abcdef12 is already contained in main — its checkout is gone/);
  assert.deepStrictEqual(seen.facts, [], "no gate fact");
  assert.deepStrictEqual(seen.escalations, [], "no escalation");
  assert.deepStrictEqual(seen.demotions, [], "no demotion");
  assert.deepStrictEqual(seen.rescues, [], "no rescue");
  assert.deepStrictEqual(seen.suites, []);
  assert.deepStrictEqual(seen.reviews, []);
  assert.strictEqual(seen.landedRef, "main", "containment is asked of the factory's trusted ref");
  assert.ok(log.some((l) => /superseded/.test(l)), log.join("\n"));

  // The checkout still PRESENT: a resumed orphan is checked all the same, and
  // settles the same way.
  const present = withLanded(withRescue(fakes({ changed: ["lib/x.js"] })));
  const r2 = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: present.deps });
  assert.strictEqual(r2.state, "superseded");
  assert.doesNotMatch(r2.reason, /checkout is gone/);
  assert.deepStrictEqual(present.seen.suites, []);
});

test("a gone checkout whose item is NOT landed refuses its first gate and escalates WITHOUT attempting a rescue", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }], rescue: RESCUE });
  const log = [];
  // Unresolved on the graph: the claim stands un-judged, so it is judged.
  const a = withLanded(withRescue(fakes({ changedSeq: [GONE] })), { resolved: null });
  const ra = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: a.deps, log: (l) => log.push(l) });
  assert.strictEqual(ra.state, "failed");
  assert.strictEqual(ra.escalated_to, "task-gate-acceptance");
  assert.strictEqual(a.seen.escalations.length, 1);
  assert.match(a.seen.escalations[0].detail, /working directory .* is gone/);
  assert.deepStrictEqual(a.seen.rescues, [], "no rescue is dispatched into a directory that does not exist");
  assert.strictEqual(a.seen.facts.length, 1, "the refused gate's fact, and no rescue fact");
  assert.match(a.seen.facts[0].id, /^art-gate-acceptance-/);
  assert.strictEqual(a.seen.demotions.length, 1);
  assert.strictEqual(a.seen.landedReads, 0, "an unresolved item never has its head checked");
  assert.ok(log.some((l) => /checkout is gone — no rescue can work in it/.test(l)), log.join("\n"));

  // Resolved, but its head is NOT (or not knowably) on the trusted ref —
  // e.g. the branch was deleted with the worktree: fail closed, judge it.
  for (const landed of [{ known: true, landed: false, head: "1234567890abcdef" }, { known: false, landed: null, head: null }]) {
    const b = withLanded(withRescue(fakes({ changedSeq: [GONE] })), { landed });
    const rb = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: b.deps });
    assert.strictEqual(rb.state, "failed", JSON.stringify(landed));
    assert.strictEqual(b.seen.escalations.length, 1);
    assert.deepStrictEqual(b.seen.rescues, []);
  }

  // A dep that THROWS is a doubt, not evidence: judged as before.
  const c = withLanded(withRescue(fakes({ changedSeq: [GONE] })), { resolved: () => { throw new Error("graph down"); } });
  const rc = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: c.deps });
  assert.strictEqual(rc.state, "failed");
  assert.strictEqual(c.seen.escalations.length, 1);

  // Not gone, not resumed, but the tree is unreadable for another reason: the
  // rescue lane is offered exactly as before.
  const d = withLanded(withRescue(fakes({ changed: null })));
  const rd = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: d.deps });
  assert.strictEqual(d.seen.rescues.length, 1, "an ordinary unreadable tree is still rescuable");
  assert.ok(["failed", "passed"].includes(rd.state));
});

test("a persisted rescue entry the worker died BEFORE launching is settled unrun when the checkout is gone — deps.rescue is never invoked, and a launched one is still adopted by name", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }], rescue: { ...RESCUE, attempts: 2 } });
  const pending = { n: 1, gate: "acceptance", verdict: "failed", detail: "suite failed", evidence: "", findings: [], attempts: [{ verdict: "failed" }], ledger: [], fact: "art-gate-acceptance-demo-runabcde-deadbeef", seed: { acceptance: { ledger: [], base: 0 } }, dispatched: false, runId: null, done: false, diagnosis: null, category: null, fixed: null, filed: [], error: null };
  const log = [];
  const states = [];
  // Unresolved on the graph, checkout gone: the refusal the entry holds escalates.
  const a = withLanded(withRescue(fakes({ changedSeq: [GONE] })), { resolved: null });
  a.deps.loadRescueState = async () => [JSON.parse(JSON.stringify(pending))];
  a.deps.saveRescueState = async ({ rescues }) => states.push(JSON.parse(JSON.stringify(rescues)));
  const ra = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: a.deps, log: (l) => log.push(l) });
  assert.strictEqual(ra.state, "failed");
  assert.deepStrictEqual(a.seen.rescues, [], "the not-yet-launched rescue is never dispatched into the missing directory");
  assert.deepStrictEqual(a.seen.suites, [], "no rescue pass is judged");
  assert.strictEqual(a.seen.escalations.length, 1);
  assert.deepStrictEqual(a.seen.escalations[0].rescues.map((r) => [r.n, /checkout is gone/.test(r.error)]), [[1, true]], "the escalation says the rescue never ran, and why");
  assert.ok(a.seen.facts.some((f) => /^art-rescue-/.test(f.id)), "the rescue's own unrun fact is recorded");
  assert.ok(!a.seen.facts.some((f) => /^art-gate-acceptance-.*-x0-|^art-gate-acceptance-demo-runabcde-deadbeef$/.test(f.id)), "the pre-rescue gate fact was written before the worker died and is not re-minted");
  assert.ok(states.length >= 1 && states[states.length - 1][0].done && /checkout is gone/.test(states[states.length - 1][0].error), "settled unrun on the record, so a further resume never re-tries it");
  assert.ok(log.some((l) => /never launched and the run's checkout is gone/.test(l)), log.join("\n"));
  assert.deepStrictEqual(a.seen.demotions.length, 1);

  // The same entry, resolved AND landed: supersession still wins first.
  const b = withLanded(withRescue(fakes({ changedSeq: [GONE] })));
  b.deps.loadRescueState = async () => [JSON.parse(JSON.stringify(pending))];
  const rb = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: b.deps });
  assert.strictEqual(rb.state, "superseded");
  assert.deepStrictEqual(b.seen.rescues, []);

  // A rescue that DID launch is adopted by its run name, not its directory.
  const c = withLanded(withRescue(fakes({ changedSeq: [GONE] }), () => ({ ok: true, runId: "run-rescue-1", diagnosis: "d", category: "environment", fixed: false, filed: [] })), { resolved: null });
  c.deps.loadRescueState = async () => [{ ...JSON.parse(JSON.stringify(pending)), dispatched: true, runId: "run-rescue-1" }];
  const rc = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: c.deps });
  assert.strictEqual(c.seen.rescues.length, 1, "the launched rescue is re-entered");
  assert.strictEqual(c.seen.rescues[0].attempt, 1);
  assert.strictEqual(rc.state, "failed");
  assert.deepStrictEqual(c.seen.rescues.length, 1, "and no second rescue is minted into the gone checkout");
});

test("a pipeline the worker starts off its OWN harvest never consults the supersession reads, and without the deps a resumed one judges as before", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const fresh = withLanded(fakes({ changed: ["lib/x.js"] }));
  const r = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: fresh.deps });
  assert.strictEqual(r.state, "passed");
  assert.strictEqual(fresh.seen.resolvedReads, 0);
  assert.strictEqual(fresh.seen.landedReads, 0);

  const bare = fakes({ changed: ["lib/x.js"] });
  const r2 = await gateRunner.runGatePipeline({ item: RESUMED, factory, deps: bare.deps });
  assert.strictEqual(r2.state, "passed");
  assert.strictEqual(bare.seen.suites.length, 1, "no deps, no check — the gates run");
});

test("the loop settles a SUPERSEDED verdict like a pass: tallied, stamped settled, no cooldown, and never re-offered by the orphan scan", async () => {
  const stamps = [];
  const { deps, control, state } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "superseded", reason: "superseded: task-a is already resolved on the graph and abcdef12 is already contained in main; nothing left to judge" }),
  });
  deps.markGate = (runId, patch) => stamps.push({ runId, ...patch });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, retryAfterMs: 600000, max: 1 }, deps, control });
  assert.strictEqual(state.gateCalls.length, 1);
  assert.strictEqual(status.gates.superseded, 1);
  assert.strictEqual(status.gates.passed, 0);
  assert.deepStrictEqual(status.skipped, [], "a superseded item is done — no cooldown");
  assert.strictEqual(status.recent[0].gate, "superseded");
  assert.deepStrictEqual(stamps.map((s) => s.gate_state), ["superseded"]);
  assert.ok(gates.SETTLED_GATE_STATES.has("superseded"));
  assert.deepStrictEqual(workLoop.openPipelines([cand({ ...ORPHAN_RECORD, gate_state: "superseded" }, { lease: leaseOf(), projection: RUNNING })], { now: () => ORPHAN_AT + 1 }), []);
  // A pipeline this worker started off its own harvest is called exactly as
  // before; only an ADOPTED slot carries `resumed`.
  assert.strictEqual(state.gateCalls[0].entry.resumed, undefined);
});

test("the resumed flag rides the gate call only for an adopted orphan", async () => {
  const { deps, control, state } = loopHarness({ gate: () => ({ state: "superseded", reason: "superseded" }) });
  const record = { ...ORPHAN_RECORD };
  deps.pendingGates = async () => [{ run_id: "run-orphan", node_id: "task-orphan", harness: "fake", record }];
  await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, once: true }, deps, control });
  assert.strictEqual(state.gateCalls.length, 1);
  assert.strictEqual(state.gateCalls[0].entry.resumed, true);
  assert.strictEqual(state.gateCalls[0].entry.node_id, "task-orphan");
});

test("gateChangeSet marks a missing checkout `gone`, and gateHeadLanded reads the run's head from the checkout or, once it is removed, from the dispatch worktree's branch", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spor-landed-"));
  const g = (dir, args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  g(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g(repo, ["add", "."]);
  g(repo, ["commit", "-q", "-m", "base"]);
  const wt = path.join(repo, ".claude", "worktrees", "task-demo");
  fs.mkdirSync(path.dirname(wt), { recursive: true });
  g(repo, ["worktree", "add", "-q", "-b", "task-demo", wt, "HEAD"]);
  fs.writeFileSync(path.join(wt, "b.txt"), "b\n");
  g(wt, ["add", "."]);
  g(wt, ["commit", "-q", "-m", "work"]);
  const head = g(wt, ["rev-parse", "HEAD"]);
  const record = { cwd: wt };

  assert.strictEqual(gateRunner.gateChangeSet(record, "main").ok, true);
  assert.deepStrictEqual(gateRunner.gateHeadLanded(record, "main"), { known: true, landed: false, head }, "present, unlanded");

  // Landed by hand: fast-forward main to the branch, then remove the worktree.
  g(repo, ["update-ref", "refs/heads/main", head]);
  assert.deepStrictEqual(gateRunner.gateHeadLanded(record, "main"), { known: true, landed: true, head }, "present, landed");
  g(repo, ["worktree", "remove", "--force", wt]);
  const gone = gateRunner.gateChangeSet(record, "main");
  assert.strictEqual(gone.ok, false);
  assert.strictEqual(gone.gone, true);
  assert.strictEqual(gone.cwd, wt);
  assert.match(gone.reason, /is gone/);
  assert.deepStrictEqual(gateRunner.gateHeadLanded(record, "main"), { known: true, landed: true, head }, "gone, read off the branch");
  // A trusted ref that does not resolve, or a branch that was deleted with
  // the worktree, is NOT knowable — never "unlanded".
  assert.deepStrictEqual(gateRunner.gateHeadLanded(record, "nope"), { known: false, landed: null, head });
  g(repo, ["branch", "-D", "task-demo"]);
  assert.deepStrictEqual(gateRunner.gateHeadLanded(record, "main"), { known: false, landed: null, head: null });
  // A gone checkout that is not a dispatch worktree names no ref at all.
  assert.deepStrictEqual(gateRunner.gateHeadLanded({ cwd: path.join(root, "elsewhere") }, "main"), { known: false, landed: null, head: null });
  assert.deepStrictEqual(gateRunner.gateHeadLanded({ cwd: null }, "main"), { known: false, landed: null, head: null });
  fs.rmSync(root, { recursive: true, force: true });
});

test("gateCommitsLanded checks an item's recorded commit stamps against the trusted ref, scoped to its own repo", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "spor-commits-landed-"));
  const g = (dir, args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  const repo = path.join(root, "repo");
  fs.mkdirSync(repo);
  g(repo, ["init", "-q", "-b", "main"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  g(repo, ["add", "."]);
  g(repo, ["commit", "-q", "-m", "base"]);
  // A commit that lands on main via a SIBLING branch — the first live case:
  // a different task's fix happened to already cover this item.
  g(repo, ["checkout", "-q", "-b", "sibling"]);
  fs.writeFileSync(path.join(repo, "b.txt"), "b\n");
  g(repo, ["add", "."]);
  g(repo, ["commit", "-q", "-m", "the sibling fix"]);
  const landedSha = g(repo, ["rev-parse", "HEAD"]);
  g(repo, ["checkout", "-q", "main"]);
  g(repo, ["merge", "-q", "--no-ff", "-m", "land the sibling fix", "sibling"]);
  // An UNLANDED commit — on a branch main never merged.
  g(repo, ["checkout", "-q", "-b", "unmerged"]);
  fs.writeFileSync(path.join(repo, "c.txt"), "c\n");
  g(repo, ["add", "."]);
  g(repo, ["commit", "-q", "-m", "not yet landed"]);
  const unlandedSha = g(repo, ["rev-parse", "HEAD"]);
  g(repo, ["checkout", "-q", "main"]);
  const record = { cwd: repo };

  // No commits: stamps at all is not evidence of anything.
  assert.deepStrictEqual(gateRunner.gateCommitsLanded(record, "main", [], "spor"), { known: true, checked: [], landed: null, unlanded: [] });
  assert.deepStrictEqual(gateRunner.gateCommitsLanded(record, "main", null, "spor"), { known: true, checked: [], landed: null, unlanded: [] });

  // A single already-landed stamp for THIS repo.
  assert.deepStrictEqual(gateRunner.gateCommitsLanded(record, "main", [`spor@${landedSha}`], "spor"), {
    known: true,
    checked: [`spor@${landedSha}`],
    landed: true,
    unlanded: [],
  });

  // A stamp for a SIBLING repo is unverifiable in this checkout and is
  // silently excluded — never counted as landed OR unlanded.
  assert.deepStrictEqual(gateRunner.gateCommitsLanded(record, "main", [`spor-server@${landedSha}`], "spor"), {
    known: true,
    checked: [],
    landed: null,
    unlanded: [],
  });

  // A mix of landed and unlanded: `landed` is false and only the unlanded one
  // is named, but both are counted as CHECKED.
  const mixed = gateRunner.gateCommitsLanded(record, "main", [`spor@${landedSha}`, `spor@${unlandedSha}`], "spor");
  assert.strictEqual(mixed.known, true);
  assert.strictEqual(mixed.landed, false);
  assert.deepStrictEqual(mixed.checked, [`spor@${landedSha}`, `spor@${unlandedSha}`]);
  assert.deepStrictEqual(mixed.unlanded, [`spor@${unlandedSha}`]);

  // Unreadable evidence is UNKNOWN, never "unlanded": a bogus sha, a trusted
  // ref that does not resolve, a missing checkout.
  assert.strictEqual(gateRunner.gateCommitsLanded(record, "main", ["spor@deadbeef"], "spor").known, false);
  assert.strictEqual(gateRunner.gateCommitsLanded(record, "nope", [`spor@${landedSha}`], "spor").known, false);
  assert.strictEqual(gateRunner.gateCommitsLanded({ cwd: path.join(root, "gone") }, "main", [`spor@${landedSha}`], "spor").known, false);
  assert.strictEqual(gateRunner.gateCommitsLanded({ cwd: null }, "main", [`spor@${landedSha}`], "spor").known, false);
  fs.rmSync(root, { recursive: true, force: true });
});

// ------------------------------------------------ no-code outcomes (§10.11) --
// task-spor-factory-no-code-outcome-convention: a run whose item's premise turned
// out to be stale legitimately commits nothing, and the empty-diff refusal above
// cannot tell it from a run that did nothing. So a run may DECLARE the outcome
// and the runner CHECKS the declaration against the graph — a claim that does
// not check out falls straight through to that same refusal, carrying why.

const SCOPING_NODE = {
  id: "art-scoping-x",
  type: "artifact",
  status: "",
  repo: "demo",
  outcome: "rescoped",
  edges: [{ type: "resolves", to: "task-demo" }],
};

// The item as the graph reads it AFTER the scoping: re-stamped to the repo that
// owns the remainder, still open. `ITEM.project` ("demo") is the repo this
// pipeline claimed it under, which is the "before" the check compares against.
const SCOPED_ITEM_NODE = { id: "task-demo", type: "task", status: "open", repo: "elsewhere", edges: [] };

function withNoCode(world, { report = "SCOPED: rescoped art-scoping-x — the server half already shipped", nodes = { "art-scoping-x": SCOPING_NODE, "task-demo": SCOPED_ITEM_NODE } } = {}) {
  world.seen.nodeReads = [];
  world.deps.noCodeClaim = () => gates.parseNoCodeReport(report);
  world.deps.node = async ({ id }) => {
    world.seen.nodeReads.push(id);
    const node = nodes[id];
    return node ? { ok: true, node } : { ok: false, reason: `${id} could not be read from the graph` };
  };
  return world;
}

const NO_CODE_FACTORY = {
  ...BASE,
  gates: [
    { id: "acceptance", kind: "command", command: "npm test" },
    { id: "review", kind: "agent-review", profile: "profile-reviewer", cycles: 3 },
  ],
};

test("a VERIFIED no-code outcome settles SCOPED: one art-gate-scoping fact, no gate run, no escalation, no demotion", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const log = [];
  const { deps, seen } = withNoCode(fakes({ changed: [] }));
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps, log: (l) => log.push(l) });
  assert.strictEqual(res.state, "scoped");
  assert.strictEqual(res.outcome, "rescoped");
  assert.strictEqual(res.resolver, "art-scoping-x");
  assert.match(res.reason, /re-stamped from repo 'demo' to 'elsewhere'/);
  assert.match(res.reason, /the server half already shipped/);
  assert.deepStrictEqual(seen.suites, [], "no command gate runs");
  assert.deepStrictEqual(seen.reviews, [], "no reviewer is dispatched");
  assert.strictEqual(seen.fixes.length, 0, "no fix cycle, and no commit-or-discard round-trip");
  assert.strictEqual(seen.escalations.length, 0, "nobody is paged for a verified scoping result");
  assert.strictEqual(seen.demotions.length, 0, "the item is left exactly where the scoping put it");
  // The fact: one, under the reserved scoping gate id, `relates-to` the item
  // and never `resolves` it — a gate outcome records, it does not retire.
  assert.strictEqual(seen.facts.length, 1);
  assert.match(seen.facts[0].id, /^art-gate-scoping-demo-runabcde-[0-9a-f]{8}$/);
  assert.deepStrictEqual(res.facts, [seen.facts[0].id]);
  assert.match(seen.facts[0].markdown, /- \{type: relates-to, to: task-demo\}/);
  assert.doesNotMatch(seen.facts[0].markdown, /type: resolves/);
  assert.match(seen.facts[0].markdown, /scoped on task-demo/);
  assert.match(seen.facts[0].markdown, /recorded a verified no-code outcome/);
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict]), [["scoping", "scoped"]]);
  assert.ok(gates.SETTLED_GATE_STATES.has("scoped"));
});

// The hole this route must not open (review finding 1): a live resolving edge
// is the PRECONDITION for being gated (`shouldGate`), so a run that did nothing
// but write its resolver already has one. If "the item reads resolved" counted
// as the movement, one extra frontmatter key would route exactly the "resolved
// with nothing behind it" run the empty-diff refusal names in its own text.
test("a resolver alone is NOT movement: a do-nothing run that resolved its item and declared `rescoped` is still refused", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const { deps, seen } = withNoCode(fakes({ changed: [] }), {
    nodes: {
      // Everything a do-nothing run controls: the artifact it had to write to
      // reach the gates at all, plus one `outcome:` line.
      "art-scoping-x": SCOPING_NODE,
      // ...and an item that is resolved (by that very artifact) but otherwise
      // untouched: same repo, not superseded.
      "task-demo": { id: "task-demo", type: "task", status: "done", repo: "demo", edges: [] },
    },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /task-demo is unchanged/);
  assert.match(res.reason, /being resolved is what got this run gated in the first place/);
  assert.match(res.reason, /has to re-stamp the item to the repo that owns it/);
  assert.strictEqual(seen.escalations.length, 1);
  assert.strictEqual(seen.demotions.length, 1);
  assert.ok(!seen.facts.some((f) => f.id.startsWith("art-gate-scoping-")));
});

test("supersession is the other movement for a FINDING outcome — but never a supersession the run wrote itself", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const same = { id: "task-demo", type: "task", status: "open", repo: "demo", edges: [] };
  const dup = { ...SCOPING_NODE, outcome: "duplicate", edges: [{ type: "relates-to", to: "task-demo" }, { type: "derived-from", to: "task-canonical" }] };
  const report = "SCOPED: duplicate art-scoping-x — the same work as task-canonical";
  const canonical = { id: "task-canonical", type: "task", edges: [] };

  // Another node asserts the supersession: a write this run could not have
  // made on its own.
  const ok = withNoCode(fakes({ changed: [] }), { report, nodes: { "art-scoping-x": dup, "task-demo": { ...same, superseded_by: "task-canonical" }, "task-canonical": canonical } });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: ok.deps });
  assert.strictEqual(res.state, "scoped");
  assert.match(res.reason, /superseded by task-canonical/);

  // The SAME shape where the only thing superseding the item is the node this
  // run declared is refused: the resolver is the one node the route already
  // requires, so a supersession it asserts rides along on a write that had to
  // happen anyway.
  const self = withNoCode(fakes({ changed: [] }), { report, nodes: { "art-scoping-x": { ...dup, edges: [...dup.edges, { type: "supersedes", to: "task-demo" }] }, "task-demo": { ...same, superseded_by: ["art-scoping-x"] }, "task-canonical": canonical } });
  const refused = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: self.deps });
  assert.strictEqual(refused.state, "failed");
  assert.match(refused.reason, /the only thing superseding it is `art-scoping-x`, the very node this run declared/);

  // ...and a `rescoped` claim is a MOVE and only a move: even a third party's
  // supersession is the wrong evidence for it.
  const wrong = withNoCode(fakes({ changed: [] }), { nodes: { "art-scoping-x": SCOPING_NODE, "task-demo": { ...same, superseded_by: "task-canonical" } } });
  const no = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: wrong.deps });
  assert.strictEqual(no.state, "failed");
  assert.match(no.reason, /a 'rescoped' outcome has to re-stamp the item to the repo that owns it/);

  // `superseded_by` is a LIST because one id cannot answer "is there a
  // superseder other than the declared node" — the resolver's own entry beside
  // a third party's must not hide it (which a single-winner index would, on
  // whichever box happened to read the resolver's file last).
  const both = withNoCode(fakes({ changed: [] }), { report, nodes: { "art-scoping-x": { ...dup, edges: [...dup.edges, { type: "supersedes", to: "task-demo" }] }, "task-demo": { ...same, superseded_by: ["art-scoping-x", "task-canonical"] }, "task-canonical": canonical } });
  const seen = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: both.deps });
  assert.strictEqual(seen.state, "scoped");
  assert.match(seen.reason, /superseded by task-canonical/);
});

// issue-spor-scoped-duplicate-outcome-check-misses-supersedes-then-empty-bundle-
// escalates: the server's `superseded_by` enrichment is an OBJECT
// (`{by, title, date, note}`, API.md §3), and a third party's supersession in
// that spelling must count exactly as the bare-id spelling does.
test("a 'duplicate' outcome honours the server's `{by: …}` superseded_by spelling", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const same = { id: "task-demo", type: "task", status: "open", repo: "demo", edges: [] };
  const dup = { ...SCOPING_NODE, outcome: "duplicate", edges: [{ type: "relates-to", to: "task-demo" }, { type: "derived-from", to: "task-canonical" }] };
  const report = "SCOPED: duplicate art-scoping-x — the same work as task-canonical";
  const canonical = { id: "task-canonical", type: "task", status: "done", edges: [{ type: "supersedes", to: "task-demo" }] };
  const spelled = { by: "task-canonical", title: "Canonical", date: "2026-10-15", note: "superseded by task-canonical" };
  for (const superseded_by of [spelled, [spelled], ["art-scoping-x", { id: "task-canonical" }]]) {
    const w = withNoCode(fakes({ changed: [] }), { report, nodes: { "art-scoping-x": dup, "task-demo": { ...same, superseded_by }, "task-canonical": canonical } });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: w.deps });
    assert.strictEqual(res.state, "scoped", JSON.stringify(superseded_by));
    assert.match(res.reason, /superseded by task-canonical/);
    assert.strictEqual(w.seen.escalations.length, 0);
  }
  assert.deepStrictEqual(gates.supersederIds([spelled, "task-b", { id: "task-b" }, null, ""]), ["task-canonical", "task-b"]);
});

// ...and when the claim does NOT check out on an empty diff under a factory
// that submits candidates, the escalation names the empty diff and the failed
// verification — once — never the publish failure an empty range produces.
test("an empty diff with a refused no-code claim escalates once naming the verification, not 'no candidate could be submitted'", async () => {
  const factory = factoryOf({ ...NO_CODE_FACTORY, implementation: {} });
  const same = { id: "task-demo", type: "task", status: "open", repo: "demo", edges: [] };
  const dup = { ...SCOPING_NODE, outcome: "duplicate", edges: [{ type: "relates-to", to: "task-demo" }, { type: "derived-from", to: "task-canonical" }] };
  const w = withNoCode(fakes({ changed: [] }), { report: "SCOPED: duplicate art-scoping-x — dup", nodes: { "art-scoping-x": dup, "task-demo": same, "task-canonical": { id: "task-canonical", edges: [] } } });
  w.deps.pinCandidate = async () => ({ ok: true, change: "created", candidate: { candidate_id: "cand-a" }, publish_pending: { reason: "git bundle create failed: fatal: Refusing to create empty bundle." } });
  const log = [];
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: w.deps, log: (l) => log.push(l) });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(w.seen.escalations.length, 1);
  assert.doesNotMatch(res.reason, /no candidate could be submitted|empty bundle/);
  assert.match(res.reason, /no committed change against main, so there is no candidate to submit/);
  assert.match(res.reason, /declared a no-code outcome, but it does not check out: task-demo is unchanged/);
  assert.ok(!log.some((l) => /no candidate could be submitted/.test(l)), log.join("\n"));
  assert.deepStrictEqual(w.seen.suites, [], "no gate ran");
});

test("a premise-stale outcome must name a node that EXISTS — a dangling edge demonstrates nothing", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const resolver = {
    ...SCOPING_NODE,
    outcome: "premise-stale",
    edges: [
      { type: "resolves", to: "task-demo" },
      { type: "derived-from", to: "art-already-shipped" },
    ],
  };
  const ok = withNoCode(fakes({ changed: [] }), {
    report: "SCOPED: premise-stale art-scoping-x — GET /v1/queue?offset= already shipped",
    nodes: { "art-scoping-x": resolver, "task-demo": SCOPED_ITEM_NODE, "art-already-shipped": { id: "art-already-shipped", type: "artifact", edges: [] } },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: ok.deps });
  assert.strictEqual(res.state, "scoped");
  assert.strictEqual(res.found, "art-already-shipped");
  assert.match(res.reason, /names `art-already-shipped` as what it found/);
  assert.ok(ok.seen.nodeReads.includes("art-already-shipped"), "the named node is read back, not taken from the edge");

  // The SAME claim with nothing behind the edge is refused: the graph accepts
  // a dangling edge by design, so its presence proves nothing.
  const dangling = withNoCode(fakes({ changed: [] }), {
    report: "SCOPED: premise-stale art-scoping-x — trust me",
    nodes: { "art-scoping-x": resolver, "task-demo": SCOPED_ITEM_NODE },
  });
  const refused = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: dangling.deps });
  assert.strictEqual(refused.state, "failed");
  assert.match(refused.reason, /names `art-already-shipped` as what it found, and no such node is on the graph/);

  // ...and with no such edge at all, the refusal says what is missing instead.
  const naked = withNoCode(fakes({ changed: [] }), {
    report: "SCOPED: duplicate art-scoping-x — dup",
    nodes: { "art-scoping-x": { ...resolver, outcome: "duplicate", edges: [{ type: "resolves", to: "task-demo" }] }, "task-demo": SCOPED_ITEM_NODE },
  });
  const bare = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: naked.deps });
  assert.strictEqual(bare.state, "failed");
  assert.match(bare.reason, /names nothing it found/);
});

test("a no-code claim that does not check out falls through to the empty-diff refusal, carrying WHY", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-reviewer", cycles: 3 }] });
  const cases = [
    // The named node is not on the graph at all.
    [{ nodes: { "task-demo": SCOPED_ITEM_NODE } }, /could not be read from the graph/],
    // It is there, but declares nothing.
    [{ nodes: { "art-scoping-x": { ...SCOPING_NODE, outcome: null }, "task-demo": SCOPED_ITEM_NODE } }, /carries no `outcome:`/],
    // It declares a DIFFERENT outcome than the report claims.
    [{ nodes: { "art-scoping-x": { ...SCOPING_NODE, outcome: "duplicate" }, "task-demo": SCOPED_ITEM_NODE } }, /declares `outcome: duplicate`, but the report claims 'rescoped'/],
    // It is not linked to the item.
    [{ nodes: { "art-scoping-x": { ...SCOPING_NODE, edges: [] }, "task-demo": SCOPED_ITEM_NODE } }, /carries no resolves\/answers\/relates-to\/derived-from\/supersedes edge to task-demo/],
    // The ITEM could not be read: that is not "unchanged", and the refusal says so.
    [{ nodes: { "art-scoping-x": SCOPING_NODE } }, /task-demo itself could not be read from the graph/],
    // The declaration itself is unreadable — refused on its own terms, without
    // a single graph read.
    [{ report: "SCOPED: rescoped" }, /does not read as `SCOPED: <outcome> <resolver-id>/, []],
    // ...including the dropped-dash case, which must not silently truncate the id.
    [{ report: "SCOPED: rescoped art-scoping-x the premise is stale" }, /does not read as `SCOPED: <outcome> <resolver-id>/],
    // ...or names a word that is not a declared outcome.
    [{ report: "SCOPED: vibes art-scoping-x — no" }, /is not a declared no-code outcome/],
  ];
  for (const [world, expected, reads] of cases) {
    const { deps, seen } = withNoCode(fakes({ changed: [] }), world);
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
    assert.strictEqual(res.state, "failed", `${expected} should refuse`);
    if (reads) assert.deepStrictEqual(seen.nodeReads, reads, `${expected}`);
    assert.match(res.reason, /no committed change against main/, "the refusal is the one an unexplained empty diff already gets");
    assert.match(res.reason, /The run declared a no-code outcome, but it does not check out/);
    assert.match(res.reason, expected);
    assert.strictEqual(seen.reviews.length, 0);
    assert.strictEqual(seen.escalations.length, 1, "a person is still asked");
    assert.strictEqual(seen.demotions.length, 1, "and the item is still demoted");
    assert.ok(!seen.facts.some((f) => f.id.startsWith("art-gate-scoping-")), "no scoping fact for a claim that failed its check");
  }
});

test("a failed no-code claim is carried into the COMMAND gate's empty-diff refusal too, before any suite run", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps, seen } = withNoCode(fakes({ changed: [] }), { nodes: { "task-demo": SCOPED_ITEM_NODE } });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /`npm test` would judge main itself/);
  assert.match(res.reason, /The run declared a no-code outcome, but it does not check out: .*could not be read from the graph/);
  assert.deepStrictEqual(seen.suites, [], "the suite is never spent on a claim that failed its check");
  assert.strictEqual(seen.escalations.length, 1);
  assert.match(seen.escalations[0].detail, /declared a no-code outcome, but it does not check out/);
});

test("the route never fires on a NON-empty diff, however the run declares itself — the gates judge the code", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const { deps, seen } = withNoCode(fakes({ changed: ["lib/x.js"] }));
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(seen.suites, ["acceptance"]);
  assert.strictEqual(seen.reviews.length, 1);
  assert.deepStrictEqual(seen.nodeReads, [], "not one graph read: the claim is never even consulted");
});

test("a run that declares NOTHING is judged exactly as before — the deps are present but never read", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-reviewer", cycles: 3 }] });
  const { deps, seen } = withNoCode(fakes({ changed: [] }), { report: "Done — nothing to report.\n" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /no committed change against main/);
  assert.doesNotMatch(res.reason, /no-code outcome/, "a run that claimed nothing is not told its claim failed");
  assert.deepStrictEqual(seen.nodeReads, []);
});

test("the scoping gate id is RESERVED — a factory declaring it refuses to parse rather than minting a colliding fact", () => {
  const body = ["```json", JSON.stringify({ ...BASE, gates: [{ id: "scoping", kind: "command", command: "npm test" }] }), "```"].join("\n");
  const { factory, errors } = gates.parseFactory(body, { id: "factory-test" });
  assert.strictEqual(factory, null);
  assert.ok(
    errors.some((e) => /id 'scoping' is reserved for the no-code-outcome route/.test(e)),
    errors.join("; ")
  );
});

test("the candidate gate id is RESERVED — a factory declaring it refuses to parse rather than minting a colliding fact", () => {
  const body = ["```json", JSON.stringify({ ...BASE, gates: [{ id: "candidate", kind: "command", command: "npm test" }] }), "```"].join("\n");
  const { factory, errors } = gates.parseFactory(body, { id: "factory-test" });
  assert.strictEqual(factory, null);
  assert.ok(
    errors.some((e) => /id 'candidate' is reserved for the candidate-submission check/.test(e)),
    errors.join("; ")
  );
});

test("the loop tallies SCOPED, stamps it settled, and cools the item off — it may still be open under its new repo", async () => {
  const stamps = [];
  const { deps, control, state } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "scoped", reason: "scoped: the run declared `rescoped` and it checks out" }),
  });
  deps.markGate = (runId, patch) => stamps.push({ runId, ...patch });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, retryAfterMs: 600000, max: 1 }, deps, control });
  assert.strictEqual(state.gateCalls.length, 1);
  assert.strictEqual(status.gates.scoped, 1);
  assert.strictEqual(status.gates.passed, 0);
  assert.strictEqual(status.gates.failed, 0);
  assert.strictEqual(status.recent[0].gate, "scoped");
  assert.deepStrictEqual(stamps.map((s) => s.gate_state), ["scoped"]);
  assert.deepStrictEqual(
    status.skipped.map((s) => s.id),
    ["task-a"],
    "unlike a superseded item, a scoped one may still be live — the worker walks on"
  );
  // Settled: a later worker never re-offers the run, and --regate refuses it.
  assert.deepStrictEqual(workLoop.openPipelines([cand({ ...ORPHAN_RECORD, gate_state: "scoped" }, { lease: leaseOf(), projection: RUNNING })], { now: () => ORPHAN_AT + 1 }), []);
});

// -------------------------------------------------- stale premise (§10.11) --
// task-spor-factory-skip-resolved-items-with-empty-diff: the same SCOPED
// route as above, but AUTOMATIC — an item's own `commits:` stamps already
// landed on the trusted ref before this run's dispatch, so nothing needed
// declaring.

function withStalePremise(world, { commitsLanded = { known: true, checked: ["spor@0efea66"], landed: true, unlanded: [] } } = {}) {
  world.deps.commitsLanded = async () => commitsLanded;
  return world;
}

test("a fully-landed recorded commit list settles SCOPED automatically — no declaration, no gate run, no escalation, no demotion", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const { deps, seen } = withStalePremise(fakes({ changed: [] }));
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "scoped");
  assert.strictEqual(res.outcome, "already-landed");
  assert.match(res.reason, /task-demo's recorded commit \(spor@0efea66\) is already an ancestor of the trusted ref/);
  assert.deepStrictEqual(seen.suites, [], "no command gate runs");
  assert.deepStrictEqual(seen.reviews, [], "no reviewer is dispatched");
  assert.strictEqual(seen.fixes.length, 0, "no fix cycle, and no commit-or-discard round-trip");
  assert.strictEqual(seen.escalations.length, 0, "nobody is paged for a verified stale premise");
  assert.strictEqual(seen.demotions.length, 0);
  assert.strictEqual(seen.facts.length, 1);
  assert.match(seen.facts[0].id, /^art-gate-scoping-demo-runabcde-[0-9a-f]{8}$/);
  assert.match(seen.facts[0].markdown, /- \{type: relates-to, to: task-demo\}/);
  assert.doesNotMatch(seen.facts[0].markdown, /type: resolves/);
  assert.match(seen.facts[0].markdown, /recorded a verified no-code outcome/);
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict]), [["scoping", "scoped"]]);
});

test("a recorded commit list that is not (fully) landed falls straight through to the ordinary empty-diff refusal", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-reviewer", cycles: 3 }] });
  const cases = [
    { known: true, checked: ["spor@aaa"], landed: false, unlanded: ["spor@aaa"] },
    { known: true, checked: [], landed: null, unlanded: [] }, // nothing this checkout could verify
    { known: false, checked: [], landed: null, unlanded: [] }, // unreadable evidence
    null, // no claim to check at all — no commits: on the item
  ];
  for (const commitsLanded of cases) {
    const { deps, seen } = withStalePremise(fakes({ changed: [] }), { commitsLanded });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
    assert.strictEqual(res.state, "failed", JSON.stringify(commitsLanded));
    assert.match(res.reason, /no committed change against main/);
    assert.strictEqual(seen.reviews.length, 0);
    assert.strictEqual(seen.escalations.length, 1);
    assert.strictEqual(seen.demotions.length, 1);
    assert.ok(!seen.facts.some((f) => f.id.startsWith("art-gate-scoping-")), "no scoping fact for evidence that did not check out");
  }
});

test("a run that also declares a no-code outcome is unaffected when the automatic stale-premise check does not fire", async () => {
  const factory = factoryOf(NO_CODE_FACTORY);
  const withBoth = withStalePremise(withNoCode(fakes({ changed: [] })), { commitsLanded: { known: true, checked: [], landed: null, unlanded: [] } });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: withBoth.deps });
  // The automatic check found nothing to settle on, so the declared claim
  // (a genuine `rescoped` in withNoCode's default report) still runs and
  // settles the pipeline exactly as the no-code-outcome tests above show.
  assert.strictEqual(res.state, "scoped");
  assert.strictEqual(res.outcome, "rescoped");
});

test("the stale-premise route is not consulted at all without the dependency, and never fires on a non-empty diff", async () => {
  const reviewOnly = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-reviewer", cycles: 3 }] });
  const { deps: noDep, seen: seenNoDep } = fakes({ changed: [] });
  assert.strictEqual(noDep.commitsLanded, undefined);
  const resNoDep = await gateRunner.runGatePipeline({ item: ITEM, factory: reviewOnly, deps: noDep });
  assert.strictEqual(resNoDep.state, "failed", "an empty diff with no evidence at all is refused exactly as before");
  assert.strictEqual(seenNoDep.escalations.length, 1);

  const factory = factoryOf(NO_CODE_FACTORY);
  const { deps, seen } = withStalePremise(fakes({ changed: ["lib/x.js"] }));
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(seen.suites, ["acceptance"]);
});

// ----------------------------------- the execution outcome classifier (§5.3) --
//
// task-spor-factory-execution-outcome-classifier: one shared reading of what
// happened to a factory dispatch, so an infrastructure OUTAGE and a code
// FAILURE stop being the same event. The case that motivated it
// (issue-spor-review-gate-reviewer-outage-read-as-rejection): on 2026-09-03 the
// codex backend answered 404 on every call, and the gate read the reviewer's
// silence as `changes_requested` and dispatched a fixer at a finding nobody
// made.

const OUTAGE_BASE = {
  ...BASE,
  gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 2 }],
};

test("a reviewer OUTAGE is not a rejection: the pool pays for asking again, no fix cycle is charged", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1, backoff_ms: 60000 } } });
  let call = 0;
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    review: () => {
      call += 1;
      return call === 1 ? outageReview() : { ok: true, text: '```json\n{"verdict":"pass"}\n```' };
    },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", "the second ask answered, so the gate passed");
  assert.strictEqual(seen.reviews.length, 2, "the SAME gate was asked again");
  assert.deepStrictEqual(seen.reviews.map((r) => r.cycle), [0, 0], "at the same cycle — an outage charges no fix cycle");
  assert.strictEqual(seen.fixes.length, 0, "no fixer is dispatched at a finding nobody made");
  assert.strictEqual(seen.pools.retry.spent, 1, "one charge on the shared infrastructure pool");
  assert.strictEqual(seen.slept > 0, true, "the declared backoff was waited out");
  assert.strictEqual(seen.facts.length, 1, "one gate fact — the pass, not the outage");
});

test("an exhausted infrastructure pool refuses naming the OUTAGE, never the code, and is never rescued", async () => {
  const factory = factoryOf({
    ...OUTAGE_BASE,
    implementation: { profile: "profile-impl", retry: { attempts: 1, backoff_ms: 1000 } },
    rescue: { profile: "profile-rescue" },
  });
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  deps.rescue = async () => {
    throw new Error("the rescue lane must never be entered for an outage");
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 2, "the initial ask plus exactly one pool-funded retry");
  assert.strictEqual(seen.fixes.length, 0);
  assert.strictEqual(seen.pools.retry.spent, 1);
  assert.strictEqual(res.gates[0].verdict, "reviewer-unavailable", "a review outage is named for what it is, not `infrastructure`");
  assert.match(seen.escalations[0].detail, /never answered/);
  assert.match(seen.escalations[0].detail, /not a verdict on the change/);
  assert.match(seen.facts[0].markdown, /infrastructure/);
  assert.match(seen.facts[0].markdown, /could not judge the change/, "the fact body says the same thing, not `failed`");
  assert.doesNotMatch(seen.facts[0].markdown, /gate `review` \(agent-review\)\nfailed/);
  // The escalation must say WHICH story it is: an outage refusal spent no fix
  // cycles, and a person paged with "its fix cycles are spent" goes looking
  // for a defect that is not there.
  assert.strictEqual(seen.escalations[0].outage.outcome, "infrastructure");
});

test("a factory that declared NO implementation block has NO pool: an outage stops at once, still without a fix cycle", async () => {
  const factory = factoryOf(OUTAGE_BASE);
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "nothing is retried on a budget nobody declared");
  assert.strictEqual(seen.poolSaves, 0, "and nothing is charged");
  assert.strictEqual(seen.fixes.length, 0, "but the outage is still not read as a rejection");
});

test("a caller with no pool deps gets no infrastructure retry — the fail-closed reading", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3 } } });
  const { deps, seen } = fakes({ review: () => outageReview() });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "an uncounted retry is an unbounded one");
  assert.strictEqual(seen.fixes.length, 0);
});

test("a charge that does not land refuses the retry it was paying for", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 2 } } });
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    savePools: () => {
      throw new Error("the run record could not be updated");
    },
    review: () => outageReview(),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "owe before you clear — a retry nobody recorded is one the next resume grants again");
  assert.deepStrictEqual(seen.pools, { retry: { spent: 0 } });
});

test("a pool that RESUMES already spent is not handed a fresh allowance", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } } });
  const { deps, seen } = fakes({ pools: { retry: { spent: 1 } }, review: () => outageReview() });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "the killed worker's charge still counts");
  assert.strictEqual(seen.poolSaves, 0);
});

// The `retry` a review is asked with is its LAUNCH IDENTITY's count: the
// dispatch door adopts a run already launched under a name, and the review
// name folds this count in, so a re-ask after an outage must carry a count
// the dead reviewer's launch did not (dec-spor-adopt-by-name-returns-existing).
test("a review is asked with the pool's durable count as its launch identity: 0, then 1 after an outage re-ask; a resumed spent pool names its count", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1, backoff_ms: 60000 } } });
  let call = 0;
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    review: () => {
      call += 1;
      return call === 1 ? outageReview() : { ok: true, text: '```json\n{"verdict":"pass"}\n```' };
    },
  });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps })).state, "passed");
  assert.deepStrictEqual(seen.reviewRetries, [0, 1], "the re-ask is a different launch from the one that found the outage");
  const resumed = fakes({ pools: { retry: { spent: 1 } } });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: resumed.deps })).state, "passed");
  assert.deepStrictEqual(resumed.seen.reviewRetries, [1], "a resumed worker names the count the dead one had charged");
});

test("an UNREADABLE pool is spent for headroom but names retry 0, so a resumed worker spells the dead worker's review name and adopts it rather than launching a second reviewer", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 60000 } } });
  const ok = fakes({ poolsUnreadable: true });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: ok.deps })).state, "passed");
  assert.deepStrictEqual(ok.seen.reviewRetries, [0], "the sentinel never reaches the launch identity");
  const out = fakes({ poolsUnreadable: true, review: () => outageReview() });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: out.deps })).state, "failed", "no headroom: an outage read under the sentinel refuses, never re-asks");
  assert.strictEqual(out.seen.reviews.length, 1);
  assert.deepStrictEqual(out.seen.reviewRetries, [0]);
});

test("an UNREADABLE pool names the review by the LAST-KNOWN durable retry count, so a resumed worker adopts a reviewer the dead one launched at retry >= 1", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 60000 } } });
  const resumed = fakes({ poolsUnreadable: true, lastRetry: 1 });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: resumed.deps })).state, "passed");
  assert.deepStrictEqual(resumed.seen.reviewRetries, [1], "the dead worker's t1 name, not a retry-0 duplicate");
  const none = fakes({ poolsUnreadable: true, lastRetry: 0 });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: none.deps });
  assert.deepStrictEqual(none.seen.reviewRetries, [0], "no recorded retry: the original name");
});

test("an UNROUTABLE review dispatch spends neither pool and is never waited on", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 60000 } } });
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    review: () => outageReview("cannot dispatch: this box cannot satisfy profile-review", "unroutable"),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "waiting buys nothing for a refusal this box made");
  assert.deepStrictEqual(seen.pools, { retry: { spent: 0 } }, "a refusal is not an attempt");
  assert.strictEqual(seen.slept, 0);
  assert.strictEqual(seen.fixes.length, 0);
  assert.strictEqual(res.gates[0].verdict, "unroutable");
  assert.match(seen.escalations[0].detail, /a dispatch this box refused/);
});

test("T1: an UNROUTABLE review dispatch withdraws the execution hold; an outage or a real rejection keeps it", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 0 } } });
  const run = async (review) => {
    const f = fakes({ review });
    const withdrawn = [];
    f.deps.withdrawHold = async (args) => (withdrawn.push(args), { ok: true });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
    return { res, withdrawn };
  };
  const refused = await run(() => outageReview("cannot dispatch: this box cannot satisfy profile-review", "unroutable"));
  assert.strictEqual(refused.res.state, "failed");
  assert.strictEqual(refused.withdrawn.length, 1, "nothing is judging the item: the hold is released");
  assert.match(refused.withdrawn[0].reason, /cannot satisfy profile-review/);
  const outage = await run(() => outageReview());
  assert.strictEqual(outage.withdrawn.length, 0, "an outage keeps the hold (T1)");
  const rejected = await run(() => ({ ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran it"}]}\n```' }));
  assert.strictEqual(rejected.withdrawn.length, 0, "a judged rejection keeps the hold");
});

test("T1: an UNROUTABLE fix dispatch withdraws the hold too", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } } });
  const f = fakes({
    pools: { retry: { spent: 0 } },
    review: () => ({ ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran npm test, it failed"}]}\n```' }),
    fix: () => ({ ok: false, reason: "cannot dispatch task-demo: this box cannot satisfy profile-fix", classification: { outcome: "unroutable", pool: null, reason: "cannot dispatch task-demo: this box cannot satisfy profile-fix" } }),
  });
  const withdrawn = [];
  f.deps.withdrawHold = async (args) => (withdrawn.push(args), { ok: true });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(withdrawn.length, 1);
});

test("a reviewer that RAN and wrote garbage is still a rejection — the fail-closed rule is unchanged", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 2 } } });
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => ({ ok: true, text: "I had a look and it seemed fine" }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.fixes.length, 2, "an unreadable verdict still spends the declared fix cycles");
  assert.deepStrictEqual(seen.pools, { retry: { spent: 0 } }, "and never the infrastructure pool");
});

// task-spor-program-review-report-recovery-20260906: the classifier's table
// decides who PAYS for a reviewer that never answered; it does not decide
// whether there is anything to fix. Three program items burned all four
// attempts and then a rescue on a Codex reviewer that was credit-dead — 16
// dispatches, 0 verdicts — because a report-less review with no prior finding
// still read as a `failed` gate and a `failed` gate retries. The
// `infrastructure` reading now routes that particular ending to the pool, but
// only when the signature table recognizes its wording, so the rule here is
// stated over what the review PRODUCED instead: no verdict and nothing carried
// is nothing to fix.
test("a review that produced NO verdict and carries no prior finding charges no fix cycle and no rescue", async () => {
  const factory = factoryOf({
    ...OUTAGE_BASE,
    gates: [{ id: "review", kind: "agent-review", profile: "profile-codex-sol", cycles: 3 }],
    rescue: { profile: "profile-rescue" },
  });
  // The shape the shell hands back for a reviewer that HAD a report channel and
  // died before writing to it, with an ending the signature table did not
  // recognize — so `classification` is `failed`, not an outage.
  const reportless = {
    ok: false,
    reason: "the review run under profile-codex-sol wrote no final report to read a verdict from, and it was launched supervised-jsonl",
    classification: { outcome: "failed", pool: "implementation", reason: "the supervised child exited 1 (nonzero-exit)" },
  };
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => reportless });
  deps.rescue = async () => {
    throw new Error("a reviewer that produced no verdict left no defect to diagnose");
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "the gate refuses on the first report-less review");
  assert.strictEqual(seen.fixes.length, 0, "an implementer dispatched at an empty findings list is dispatched at nothing");
  assert.deepStrictEqual(seen.pools, { retry: { spent: 0 } }, "and this is not an outage reading, so no pool is charged either");
  assert.strictEqual(seen.escalations.length, 1);
  assert.deepStrictEqual(seen.escalations[0].findings, []);
  assert.strictEqual(seen.escalations[0].attempts.length, 1, "one attempt, not the declared four");
  assert.match(seen.escalations[0].detail, /wrote no final report/);
  assert.match(seen.escalations[0].detail, /nothing for a fix cycle to fix/);
});

// The mirror half (task-spor-no-verdict-ladder-not-on-main-land-before-worker-
// restart, item 5). A review that never answered cleared nothing — but it
// CONFIRMED nothing either: whether the last fix closed the prior finding is
// exactly what it never said. So an UNRECOGNIZED report-less ending after a
// findings cycle charges no further fix cycle and is never rescued; the prior
// set rides the escalation still open, so a person sees what is unconfirmed.
// (This test used to pin the opposite — two cycles spent re-sending a fixer at
// a finding no reviewer had looked at since the fix.)
test("a review that produced no verdict after a findings cycle charges no fix cycle and no rescue, carrying the prior finding open", async () => {
  const factory = factoryOf({
    ...OUTAGE_BASE,
    gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 2 }],
    rescue: { profile: "profile-rescue" },
  });
  const raise = { ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"the bound over-reads","evidence":"ran npm test -- x.test.js, it failed"}]}\n```' };
  let call = 0;
  const { deps, seen } = fakes({
    review: () => {
      call += 1;
      // The ending the signature table does NOT recognize: classified
      // `failed`, so `outageOf` declines it and only this rule stands.
      return call === 1
        ? raise
        : { ok: false, reason: "the review run under profile-review wrote no final report to read a verdict from", classification: { outcome: "failed", pool: "implementation", reason: "the supervised child exited 1 (nonzero-exit)" } };
    },
  });
  deps.rescue = async () => {
    throw new Error("a reviewer that never answered refused nothing a rescue could diagnose");
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 2, "the initial review, then the one review after the one fix — no further cycle");
  assert.strictEqual(seen.fixes.length, 1, "only the fix the readable verdict earned; none for the absent reviewer");
  assert.strictEqual(seen.escalations.length, 1);
  assert.strictEqual(seen.escalations[0].findings.length, 1, "the prior finding rides the escalation");
  assert.strictEqual(seen.escalations[0].findings[0].origin, "prior");
  assert.strictEqual(seen.escalations[0].findings[0].status, "open", "still open — nobody confirmed it fixed");
  assert.match(seen.escalations[0].detail, /none of the 1 earlier finding\(s\) still open was confirmed/);
  assert.match(seen.escalations[0].detail, /no fix cycle is charged/);
});

test("a FIX dispatch refused before any run record is unroutable: no rescue, and the refusal says so", async () => {
  const factory = factoryOf({
    ...OUTAGE_BASE,
    implementation: { profile: "profile-impl", retry: { attempts: 1 } },
    rescue: { profile: "profile-rescue" },
  });
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    review: () => ({ ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran npm test, it failed"}]}\n```' }),
    fix: () => ({ ok: false, reason: "cannot dispatch task-demo: this box cannot satisfy profile-fix", classification: { outcome: "unroutable", pool: null, reason: "cannot dispatch task-demo: this box cannot satisfy profile-fix" } }),
  });
  deps.rescue = async () => {
    throw new Error("a fixer that never ran left no defect to diagnose");
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.pools, { retry: { spent: 0 } }, "a refusal is not an attempt");
  assert.match(seen.escalations[0].detail, /the fix cycle could not run/);
});

test("the infrastructure pool is DURABLE on the run record, keyed to the attempt, and carried by every other save", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "eeeeeeee-bbbb-cccc-dddd-eeeeeeeeeeee";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-demo", state: "done" });
  const entry = { node_id: "task-demo", run_id: runId, attempt: undefined };
  const gate = RETRY_FACTORY.gates[0];
  const deps = sporCli.makeGateDeps(cfg, { entry, factory: RETRY_FACTORY, slug: null, log: () => {} });

  assert.strictEqual(await deps.loadGatePools({ item: entry }), null, "a pipeline that never charged has no pool");
  await deps.saveGatePools({ item: entry, pools: { retry: { spent: 1 } } });
  assert.deepStrictEqual(await deps.loadGatePools({ item: entry }), { retry: { spent: 1 } }, "a resumed worker inherits the charge");

  // A gate-progress save must CARRY it: dropping it here would hand the next
  // outage a fresh allowance, which is the unbounded case the pool exists to
  // stop.
  await deps.saveGateProgress({ gate, item: entry, progress: { fixes: 0, attempts: [], ledger: [] } });
  assert.deepStrictEqual(await deps.loadGatePools({ item: entry }), { retry: { spent: 1 } });
  // …and so must a rescue-state save.
  await deps.saveRescueState({ rescues: [{ n: 1 }] });
  assert.deepStrictEqual(await deps.loadGatePools({ item: entry }), { retry: { spent: 1 } });
  assert.ok((await deps.loadGateProgress({ gate, item: entry })), "and neither drops the other's state");

  // A RE-GATE is a new attempt and starts with a fresh pool: the outage that
  // exhausted the last one may be long over.
  const regate = sporCli.makeGateDeps(cfg, { entry: { ...entry, attempt: 2 }, factory: RETRY_FACTORY, slug: null, log: () => {} });
  assert.strictEqual(await regate.loadGatePools({ item: entry }), null);
  fs.rmSync(home, { recursive: true, force: true });
});

test("the escalation an OUTAGE files says the reviewer never answered — never that the fix cycles are spent", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  const runId = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-demo", state: "done" });
  const entry = { node_id: "task-demo", run_id: runId, attempt: undefined };
  const factory = { id: "factory-test", gates: [{ id: "adversarial-review", kind: "agent-review", profile: "profile-codex", cycles: 3 }] };
  const deps = sporCli.makeGateDeps(cfg, { entry, factory, slug: null, log: () => {} });

  const outage = await deps.escalate({
    gate: factory.gates[0],
    attempts: [{ verdict: "infrastructure", detail: "the review never answered" }],
    detail: "the review under profile-codex never answered — the harness ended on an environment failure (credit-exhausted)",
    evidence: "",
    findings: [],
    ledger: [],
    outage: { outcome: "infrastructure", reason: "the harness ended on an environment failure (credit-exhausted)", pool: "retry", notRetried: "the pipeline's shared infrastructure retry pool is spent (1/1)" },
  });
  assert.ok(outage.ok);
  const md = fs.readFileSync(path.join(home, "nodes", `${outage.id}.md`), "utf8");
  assert.match(md, /retry pool is spent \(1\/1\)/, "and says WHY it stopped rather than asking again");
  assert.match(md, /reviewer unavailable/, "the title names the outage");
  assert.match(md, /could not JUDGE task-demo/);
  assert.match(md, /credit-exhausted/, "and carries the harness's own reason");
  assert.match(md, /Nothing here says the change is wrong/);
  assert.match(md, /spor work --regate/, "with the door back");
  assert.doesNotMatch(md, /fix cycles are spent/, "no fix cycle was charged, so the body must not say one was");
  assert.match(md, /requires: \[human\]/);

  // The ordinary refusal is untouched. A second run id, since the escalation's
  // id is deterministic on (gate, item, run) and a collision would have this
  // read the node above back.
  const runId2 = "ffffffff-bbbb-cccc-dddd-eeeeeeeeeeef";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId2).record, { run_id: runId2, node_id: "task-demo", state: "done" });
  const deps2 = sporCli.makeGateDeps(cfg, { entry: { node_id: "task-demo", run_id: runId2, attempt: undefined }, factory, slug: null, log: () => {} });
  const refusal = await deps2.escalate({
    gate: factory.gates[0],
    attempts: [{ verdict: "failed", detail: "a blocking finding" }, { verdict: "failed", detail: "still open" }],
    detail: "a blocking finding stands",
    evidence: "",
    findings: [],
    ledger: [],
  });
  const plain = fs.readFileSync(path.join(home, "nodes", `${refusal.id}.md`), "utf8");
  assert.match(plain, /fix cycles are spent/);
  assert.doesNotMatch(plain, /reviewer unavailable/);
  fs.rmSync(home, { recursive: true, force: true });
});

test("a fix cycle's OWN outage that left the tree untouched is re-dispatched from the pool, and stops once the pool is spent", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } }, rescue: { profile: "profile-rescue" } });
  const rejecting = { ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran npm test, it failed"}]}\n```' };
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    // HEAD never moves: the fixer died before it committed anything.
    changedSeq: [{ ok: true, paths: ["lib/x.js"], head: "aaaa" }],
    review: () => rejecting,
    // The fix RAN (a record exists) and its harness died on the environment.
    fix: () => ({ ok: true, runId: "run-fix-1", classification: { outcome: "infrastructure", pool: "retry", reason: "the harness ended on an environment failure (credit-exhausted)" } }),
  });
  deps.rescue = async () => {
    throw new Error("a fixer that produced nothing left no defect to diagnose");
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.fixes.map((f) => [f.cycle, f.retry]), [[0, 0], [0, 1]], "the fixer was re-asked once at the SAME cycle, under the new retry count (its run name)");
  assert.strictEqual(seen.pools.retry.spent, 1, "one charge on the shared pool");
  assert.strictEqual(seen.reviews.length, 1, "no second review of an unchanged tree");
  assert.strictEqual(res.gates[0].verdict, "infrastructure");
  assert.match(seen.escalations[0].detail, /never finished/);
  assert.match(seen.escalations[0].detail, /exactly where it was/);
  assert.strictEqual(seen.escalations[0].outage.outcome, "infrastructure");
});

test("an outaged fix dispatch (the run never ran) is re-made on the pool and the second fixer's tree is judged", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } } });
  const rejecting = { ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran npm test, it failed"}]}\n```' };
  let reviews = 0;
  let fixCalls = 0;
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    changedSeq: [
      { ok: true, paths: ["lib/x.js"], head: "aaaa" },
      { ok: true, paths: ["lib/x.js"], head: "bbbb" },
    ],
    review: () => ((reviews += 1) === 1 ? rejecting : { ok: true, text: '```json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved","note":"fixed"}]}\n```' }),
    fix: () => ((fixCalls += 1) === 1
      ? { ok: false, reason: "the harness died at boot", classification: { outcome: "infrastructure", pool: "retry", reason: "credit-exhausted" } }
      : { ok: true, runId: "run-fix-2" }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(seen.fixes.map((f) => f.retry), [0, 1]);
  assert.strictEqual(seen.pools.retry.spent, 1);
});

test("an outaged fix with NO retry pool declared is not re-dispatched", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE });
  const rejecting = { ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran npm test, it failed"}]}\n```' };
  const { deps, seen } = fakes({
    review: () => rejecting,
    fix: () => ({ ok: false, reason: "refused", classification: { outcome: "infrastructure", pool: "retry", reason: "credit-exhausted" } }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.fixes.length, 1);
});

test("...but a fix that COMMITTED before its harness died is judged like any other fix", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } } });
  let call = 0;
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    // HEAD MOVES: the fixer got its commit in before it died.
    changedSeq: [
      { ok: true, paths: ["lib/x.js"], head: "aaaa" },
      { ok: true, paths: ["lib/x.js"], head: "bbbb" },
    ],
    review: () => {
      call += 1;
      return call === 1
        ? { ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran npm test, it failed"}]}\n```' }
        : { ok: true, text: `\`\`\`json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved","note":"fixed"}]}\n\`\`\`` };
    },
    fix: () => ({ ok: true, runId: "run-fix-1", classification: { outcome: "infrastructure", pool: "retry", reason: "the harness ended on an environment failure (credit-exhausted)" } }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", "the work it committed is judged, whatever killed the run afterwards");
  assert.strictEqual(seen.reviews.length, 2);
  assert.deepStrictEqual(seen.pools, { retry: { spent: 0 } }, "and the infrastructure pool is untouched — the fix produced a tree to judge");
});

test("a stop inside an outage settles NOTHING — it is interrupted, not a refusal, and the retry it was owed is charged for the resume", async () => {
  // issue-spor-review-gate-reviewer-outage-read-as-rejection, F1/F3: a worker
  // stopped while a reviewer backend is down must not hand a person an
  // escalation for an outage nobody was allowed to wait out — and the resume
  // must not get a fresh, uncharged dispatch either.
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 60000 } } });
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  deps.stopping = () => true;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "interrupted");
  assert.match(res.reason, /asked to stop/);
  assert.doesNotMatch(res.reason, /spent \(/i, "the pool still has headroom — the reason must not say it ran out");
  assert.strictEqual(seen.reviews.length, 1, "no retry is dispatched by a stopping worker");
  assert.strictEqual(seen.escalations.length, 0, "no escalation — nothing was judged");
  assert.strictEqual(seen.demotions.length, 0, "no demotion");
  assert.strictEqual(seen.facts.length, 0, "no gate fact — an outage is not a verdict");
  assert.strictEqual(seen.pools.retry.spent, 1, "the retry is CHARGED before the pipeline is left, so a resume never takes it for free");
  assert.strictEqual(seen.pools.retry.due_at, 1_700_000_000_000 + 60000, "with the time it is owed at");
  assert.strictEqual(seen.slept, 0, "and nothing was waited on the way out");
});

test("a stop DURING the outage backoff is interrupted too, with the one charge it already paid", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 90000 } } });
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  deps.stopping = () => seen.slept >= 1; // the SIGTERM lands inside the first slice
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "interrupted");
  assert.match(res.reason, /backoff/);
  assert.strictEqual(seen.reviews.length, 1);
  assert.strictEqual(seen.pools.retry.spent, 1);
  assert.strictEqual(seen.pools.retry.due_at, 1_700_000_000_000 + 90000);
  assert.strictEqual(seen.escalations.length + seen.facts.length + seen.demotions.length, 0);
});

test("a RESUME waits out the rest of a charged backoff before dispatching, and takes the retry without charging it again (F2)", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 90000 } } });
  const due = 1_700_000_000_000 + 45000;
  const at = [];
  const { deps, seen } = fakes({ pools: { retry: { spent: 1, due_at: due } }, review: () => ({ ok: true, text: '```json\n{"verdict":"pass"}\n```' }) });
  const review = deps.review;
  deps.review = async (args) => {
    at.push(deps.now());
    return review(args);
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.strictEqual(seen.reviews.length, 1);
  assert.ok(at[0] >= due, `the review was dispatched at ${at[0]}, before the retry it was charged for was due (${due})`);
  assert.strictEqual(seen.pools.retry.spent, 1, "the resume takes the retry already paid for — no second charge");
  assert.strictEqual(seen.poolSaves, 0);
});

test("a resume whose due time has PASSED waits for nothing, and a stop during a resumed wait is interrupted again", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 90000 } } });
  const past = fakes({ pools: { retry: { spent: 1, due_at: 1_600_000_000_000 } } });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: past.deps })).state, "passed");
  assert.strictEqual(past.seen.slept, 0);

  const again = fakes({ pools: { retry: { spent: 1, due_at: 1_700_000_000_000 + 90000 } } });
  again.deps.stopping = () => again.seen.slept >= 1;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: again.deps });
  assert.strictEqual(res.state, "interrupted");
  assert.strictEqual(again.seen.reviews.length, 0, "nothing is dispatched before the owed backoff ends");
  assert.strictEqual(again.seen.pools.retry.spent, 1, "and nothing more is charged");
});

test("a stop with the pool EXHAUSTED is still the refusal it always was — waiting could not have helped", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } } });
  const { deps, seen } = fakes({ pools: { retry: { spent: 1 } }, review: () => outageReview() });
  deps.stopping = () => true;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(seen.escalations[0].outage.notRetried, /retry pool is spent \(1\/1\)/);
});

test("a stop whose charge cannot land refuses rather than leaving an uncounted retry for the resume", async () => {
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 3 } } });
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview(), savePools: () => { throw new Error("EROFS"); } });
  deps.stopping = () => true;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(seen.escalations[0].outage.notRetried, /could not be charged durably/);
});

test("an exhausted pool, an undeclared pool and a stop are three different reasons on the refusal", async () => {
  const spent = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } } });
  const a = fakes({ pools: { retry: { spent: 1 } }, review: () => outageReview() });
  await gateRunner.runGatePipeline({ item: ITEM, factory: spent, deps: a.deps });
  assert.match(a.seen.escalations[0].outage.notRetried, /retry pool is spent \(1\/1\)/);

  const none = factoryOf(OUTAGE_BASE);
  const b = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  await gateRunner.runGatePipeline({ item: ITEM, factory: none, deps: b.deps });
  assert.match(b.seen.escalations[0].outage.notRetried, /declares no infrastructure retry pool/);

  const c = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview("cannot dispatch: unsatisfiable profile", "unroutable") });
  await gateRunner.runGatePipeline({ item: ITEM, factory: spent, deps: c.deps });
  assert.match(c.seen.escalations[0].outage.notRetried, /waiting cannot help/);
});

test("a fix-outage stop leaves the progress shape a RESUME expects — it does not plant a stray attempt", async () => {
  // The resume logic reads `attempts.length > fixes - base` as "the last cycle
  // ran but what came next never landed — roll it back and re-run". A refusal
  // that saved its own attempt entry on top of the launch save would be read
  // as exactly that, and the resumed worker would dispatch a SECOND fixer at
  // the same unmoved tree. Both refusal paths (the fix that could not be
  // dispatched, and the fix whose own run hit an outage) must therefore leave
  // the same shape the launch save left.
  const factory = factoryOf({ ...OUTAGE_BASE, implementation: { profile: "profile-impl", retry: { attempts: 1 } } });
  const rejecting = { ok: true, text: '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/x.js","summary":"boom","evidence":"ran npm test, it failed"}]}\n```' };
  const saved = new Map();
  const shapes = [];
  const mk = (fix) => {
    const { deps, seen } = fakes({
      pools: { retry: { spent: 0 } },
      changedSeq: [{ ok: true, paths: ["lib/x.js"], head: "aaaa" }],
      review: () => rejecting,
      fix,
    });
    deps.loadGateProgress = async ({ gate }) => saved.get(gate.id) || null;
    deps.saveGateProgress = async ({ gate, progress }) => {
      saved.set(gate.id, JSON.parse(JSON.stringify(progress)));
      shapes.push({ fixes: progress.fixes, attempts: (progress.attempts || []).length });
    };
    return { deps, seen };
  };

  const outaged = mk(() => ({ ok: true, runId: "run-fix-1", classification: { outcome: "infrastructure", pool: "retry", reason: "credit-exhausted" } }));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: outaged.deps });
  const afterOutage = saved.get("review");
  // The fix LAUNCHED but OUTAGED with the tree untouched, so the cycle was
  // never spent: the progress is the PENDING-fix shape (`fixes` uncounted,
  // one attempt per review, `lastFix.dispatched: false` naming the dead run),
  // which a resume reads as "re-dispatch the fix" — under the pool's count,
  // so a resume after a spent pool adopts the dead run by name rather than
  // launching a second fixer — never as "the fix ran, ask the review again"
  // (issue-spor-fix-outage-redispatch-resume-skips-pending-redispatch), and
  // never as a stray entry to roll back.
  assert.strictEqual(afterOutage.fixes, 0, "an outaged fixer does not spend the cycle");
  assert.strictEqual(afterOutage.attempts.length, afterOutage.fixes + 1, "no stray attempt entry for the resume to roll back");
  assert.strictEqual(afterOutage.lastFix.dispatched, false);
  assert.strictEqual(afterOutage.lastFix.outagedRunId, "run-fix-1");

  // The other refusal path — the fix that could not be DISPATCHED — leaves the
  // same pending-fix shape the resume dispatches from. Pinned so a change to
  // either path has to say which one it meant.
  saved.clear();
  shapes.length = 0;
  const refused = mk(() => ({ ok: false, reason: "cannot dispatch: unsatisfiable", classification: { outcome: "unroutable", pool: null, reason: "cannot dispatch: unsatisfiable" } }));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: refused.deps });
  const afterRefusal = saved.get("review");
  assert.strictEqual(afterRefusal.fixes, 0, "nothing launched, so nothing is counted");
  assert.strictEqual(afterRefusal.lastFix.dispatched, false);
});

test("the gate FACT carries the outage and why the gate stopped asking, not just the escalation", async () => {
  const factory = factoryOf(OUTAGE_BASE);
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.match(seen.facts[0].markdown, /Outage: the dispatch never answered \(the harness ended on an environment failure \(credit-exhausted\)\)/);
  assert.match(seen.facts[0].markdown, /declares no infrastructure retry pool/);
});

// ------------------------------------------------ the implementation stage --
//
// task-spor-factory-implementation-stage-runner: the loop that spends the
// attempt budget and the infrastructure retry pool
// (lib/shell/implementation-stage.js, FACTORY-IMPLEMENTATION-STAGE.md §4.2
// rows I2-I11, §5.3, §6.5). Driven with a fake dispatcher: what the
// implementer's run ENDED as (a run record the shared classifier reads), what
// its tree holds (the same changedPaths read the gates make), and what the
// ledger stamps and the escalation writes actually carry.

const implementationStage = require("../lib/shell/implementation-stage.js");

// A run record in the shape the classifier reads.
const implRecord = (termination_class, extra = {}) => ({ run_id: extra.run_id || "run-impl-child", node_id: ITEM.node_id, state: "exited", termination_class, terminal_state: "reported", started_at: "2026-09-06T00:00:00.000Z", ...extra });

function stageFakes({ changedSeq = [{ ok: true, paths: ["lib/x.js"], head: "a".repeat(40) }], implement = null, pools = null, record = null, attempts = null, implState = null, noCodeClaim = null, commitsLanded = null, saveThrows = 0, stopping = () => false } = {}) {
  const seen = { attempts: attempts ? attempts.map((e) => ({ ...e })) : [], patches: [], implements: [], escalations: [], reads: 0, pools: pools ? { ...pools } : null, poolSaves: 0, slept: 0, saves: 0 };
  let clock = 1_700_000_000_000;
  const deps = {
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
      seen.slept += 1;
    },
    stopping,
    changedPaths: async () => {
      seen.reads += 1;
      return changedSeq[Math.min(seen.reads - 1, changedSeq.length - 1)];
    },
    loadImplAttempts: async () => ({ attempts: seen.attempts.map((e) => ({ ...e })), record: { ...(record || implRecord("completed", { run_id: ITEM.run_id })), ...(implState ? { impl_state: implState } : {}), impl_attempts: seen.attempts } }),
    saveImplAttempts: async ({ attempts: next, patch }) => {
      seen.saves += 1;
      if (seen.saves <= saveThrows) throw new Error("the run record could not be updated");
      seen.attempts = next.map((e) => ({ ...e }));
      seen.patches.push({ ...patch });
    },
    implement: async (args) => {
      seen.implements.push({ attempt: args.attempt, name: args.name, prior: args.prior, dirty: args.dirty, of: args.of });
      if (args.onLaunch) await args.onLaunch({ runId: `run-impl-${args.attempt}` });
      return implement ? implement(args, seen) : { ok: true, runId: `run-impl-${args.attempt}`, record: implRecord("completed", { run_id: `run-impl-${args.attempt}` }) };
    },
    escalateStage: async (args) => {
      seen.escalations.push(args);
      return { ok: true, id: `task-impl-${args.state}-demo` };
    },
    ...(noCodeClaim ? { noCodeClaim: async () => noCodeClaim } : {}),
    ...(commitsLanded ? { commitsLanded: async () => commitsLanded } : {}),
    ...(pools
      ? {
          loadGatePools: async () => seen.pools,
          saveGatePools: async ({ pools: next }) => {
            seen.poolSaves += 1;
            seen.pools = next;
          },
        }
      : {}),
  };
  return { deps, seen };
}

const stageFactory = (implementation = {}, extra = {}) => factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }], implementation, ...extra });
const runStage = (factory, fakes, item = ITEM) => implementationStage.runImplementationStage({ item, factory, record: implRecord("completed", { run_id: item.run_id }), deps: fakes.deps });
const ledger = (seen) => seen.attempts.map((e) => `${e.index}:${e.outcome}/${e.pool}`);

test("implementation stage — the kernel ledger: reserve is idempotent, settle is one stamp and refused twice, the caps read settled charges only", () => {
  let a = gates.reserveImplAttempt([], { index: 1, runId: "run-1", startedAt: "t0" });
  assert.deepStrictEqual(a, [{ index: 1, run_id: "run-1", outcome: "pending", pool: null, started_at: "t0", finished_at: null, reason: null }]);
  assert.deepStrictEqual(gates.reserveImplAttempt(a, { index: 1 }), a, "a second reservation of the same index is the same ledger");
  assert.strictEqual(gates.implAttemptsSpent(a, "implementation"), 0, "a pending entry charges nothing (I1)");
  const s1 = gates.settleImplAttempt(a, { index: 1, outcome: "failed", reason: "exit 1", finishedAt: "t1" });
  assert.strictEqual(s1.settled, true);
  assert.deepStrictEqual(s1.attempts[0], { index: 1, run_id: "run-1", outcome: "failed", pool: "implementation", started_at: "t0", finished_at: "t1", reason: "exit 1" }, "outcome and pool land together");
  const s2 = gates.settleImplAttempt(s1.attempts, { index: 1, outcome: "infrastructure" });
  assert.strictEqual(s2.settled, false, "a settled entry is never re-settled (§6.5 (c))");
  assert.deepStrictEqual(s2.attempts, s1.attempts);
  assert.strictEqual(gates.settleImplAttempt(s1.attempts, { index: 7, outcome: "failed" }).settled, false, "no reservation, no settle");
  a = gates.reserveImplAttempt(s1.attempts, { index: 2 });
  a = gates.settleImplAttempt(a, { index: 2, outcome: "infrastructure", reason: "credit-exhausted" }).attempts;
  assert.strictEqual(gates.implAttemptsSpent(a, "implementation"), 1);
  assert.strictEqual(gates.implAttemptsSpent(a, "retry"), 1, "an outage settles on the retry pool, not the code pool (F15)");
  for (const o of ["candidate", "no-candidate", "failed", "cancelled"]) assert.strictEqual(gates.implAttemptPool(o), "implementation", o);
  assert.strictEqual(gates.implAttemptPool("infrastructure"), "retry");
  assert.strictEqual(gates.implAttemptPool("declined"), null);
  assert.strictEqual(gates.implAttemptPool("candidate-mismatch"), null);
  assert.strictEqual(gates.implAttemptPool("pending"), null);
});

test("implementation stage — the decision table (I3-I11): which pool, retry or stop", () => {
  const impl = stageFactory({ budget: { attempts: 2 }, retry: { attempts: 1 } }).implementation;
  const d = (o, spent) => gates.implAttemptDecision(impl, o, spent);
  assert.deepStrictEqual(d("candidate", {}), { action: "candidate", pool: null });
  assert.deepStrictEqual(d("declined", {}), { action: "declined", pool: null });
  assert.deepStrictEqual(d("candidate-mismatch", {}), { action: "mismatch", pool: null });
  assert.deepStrictEqual(d("failed", { implementationSpent: 1 }), { action: "retry", pool: "implementation" }, "I9: attempts left");
  assert.deepStrictEqual(d("no-candidate", { implementationSpent: 2 }), { action: "exhausted", pool: "implementation" }, "I11: the code pool is spent");
  assert.deepStrictEqual(d("cancelled", { implementationSpent: 2 }), { action: "exhausted", pool: "implementation" }, "I10 at the cap");
  assert.deepStrictEqual(d("infrastructure", { retrySpent: 0 }), { action: "retry", pool: "retry" }, "I7: the retry pool has headroom");
  assert.deepStrictEqual(d("infrastructure", { retrySpent: 1 }), { action: "escalated", pool: "retry" }, "I8: the retry pool is spent");
  assert.deepStrictEqual(d("infrastructure", { implementationSpent: 5, retrySpent: 0 }), { action: "retry", pool: "retry" }, "the code pool never gates an outage retry");
  assert.deepStrictEqual(d("something-new", {}), { action: "exhausted", pool: "implementation" }, "an unknown word takes the bounded side");
  const none = stageFactory({ budget: { attempts: 1 }, retry: { attempts: 0 } }).implementation;
  assert.deepStrictEqual(gates.implAttemptDecision(none, "infrastructure", { retrySpent: 0 }), { action: "escalated", pool: "retry" }, "no declared retry pool: an outage escalates at once");
});

test("I3: a run that ended cleanly with a commit past the trusted ref is a CANDIDATE — attempt 1 settles {candidate, implementation}, nothing is re-dispatched", async () => {
  const f = stageFakes();
  const res = await runStage(stageFactory({ budget: { attempts: 3 } }), f);
  assert.strictEqual(res.state, "candidate");
  assert.deepStrictEqual(ledger(f.seen), ["1:candidate/implementation"]);
  assert.strictEqual(f.seen.attempts[0].run_id, ITEM.run_id, "attempt 1 IS the pipeline's own run");
  assert.strictEqual(f.seen.implements.length, 0);
  assert.strictEqual(f.seen.escalations.length, 0);
  assert.deepStrictEqual(f.seen.patches, [{ impl_attempt: 1 }], "the settle stamps the attempt index and touches no stage verdict — the pin owns `candidate`");
});

test("I5 + I11: an empty diff is `no-candidate`; with `budget.attempts: 1` that is the whole budget — exactly one dispatch, then `exhausted` with one escalation that blocks the item", async () => {
  const f = stageFakes({ changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }] });
  const res = await runStage(stageFactory({ budget: { attempts: 1 } }), f);
  assert.strictEqual(res.state, "exhausted");
  assert.deepStrictEqual(ledger(f.seen), ["1:no-candidate/implementation"]);
  assert.strictEqual(f.seen.implements.length, 0, "no re-dispatch: the one attempt was the budget");
  assert.strictEqual(f.seen.escalations.length, 1);
  assert.strictEqual(f.seen.escalations[0].state, "exhausted");
  assert.strictEqual(f.seen.escalations[0].attempts.length, 1, "the escalation carries the ledger");
  assert.strictEqual(res.escalated_to, "task-impl-exhausted-demo");
  assert.ok(f.seen.patches.some((p) => p.impl_state === "exhausted"), "the stage settles `exhausted` on the record");
  assert.match(res.reason, /budget is spent \(1\/1 attempts\)/);
});

test("I5 -> I10 -> I11: with `attempts: 2`, a no-candidate then a cancelled run is two dispatches then exhausted — the re-dispatch is named impl-<short>-2 and carries the prior attempt", async () => {
  const f = stageFakes({
    changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }],
    implement: (args) => ({ ok: true, runId: `run-impl-${args.attempt}`, record: implRecord("idle", { run_id: `run-impl-${args.attempt}`, termination_signal: "idle-timeout" }) }),
  });
  const res = await runStage(stageFactory({ budget: { attempts: 2 } }), f);
  assert.strictEqual(res.state, "exhausted");
  assert.deepStrictEqual(ledger(f.seen), ["1:no-candidate/implementation", "2:cancelled/implementation"]);
  assert.strictEqual(f.seen.implements.length, 1, "attempt 1 was the loop's own dispatch; the stage made exactly one more");
  assert.strictEqual(f.seen.implements[0].attempt, 2);
  assert.strictEqual(f.seen.implements[0].of, 2);
  assert.strictEqual(f.seen.implements[0].name, `impl-${gateRunner.shortRunAttempt(ITEM.run_id, 0)}-2`, "adopted by this name on resume");
  assert.deepStrictEqual(f.seen.implements[0].prior.map((p) => p.outcome), ["no-candidate"]);
  assert.strictEqual(f.seen.attempts[1].run_id, "run-impl-2", "the launch stamped its run id onto the reservation");
  assert.ok(f.seen.patches.some((p) => p.impl_attempt === 2 && p.impl_state === "running"), "the reservation moves the stage to attempt 2, running");
  assert.strictEqual(f.seen.escalations.length, 1);
  assert.strictEqual(f.seen.escalations[0].state, "exhausted");
});

test("I9 -> I3: a failed harness exit spends the code pool, the re-dispatch produces the candidate — the ledger reads failed then candidate, both on the implementation pool", async () => {
  const f = stageFakes({ changedSeq: [{ ok: true, paths: ["lib/x.js"], head: "b".repeat(40) }] });
  const failed = implRecord("failed", { run_id: ITEM.run_id, termination_reason: "exit 1" });
  const res = await implementationStage.runImplementationStage({ item: ITEM, factory: stageFactory({ budget: { attempts: 2 } }), record: failed, deps: { ...f.deps, loadImplAttempts: async () => ({ attempts: [], record: failed }) } });
  assert.strictEqual(res.state, "candidate");
  assert.deepStrictEqual(ledger(f.seen), ["1:failed/implementation", "2:candidate/implementation"]);
  assert.strictEqual(f.seen.attempts[0].reason, "exit 1");
  assert.strictEqual(f.seen.reads, 1, "the failed run's tree is never read — the classifier settled it; only the clean re-dispatch is judged on its product");
  assert.strictEqual(f.seen.implements.length, 1);
  assert.strictEqual(f.seen.escalations.length, 0);
});

test("an EMPTY implementation ledger with no stop requested settles as a refusal (escalated), not a re-offerable `interrupted` — and a resume re-files the byte-identical escalation (task-spor-work-loop-parked-reoffer-cap)", async () => {
  // The segment reservation is the only way an entry lands; stub it out so the
  // loop finds the ledger empty, which is exactly the anomaly this settles.
  const reserve = gates.reserveImplAttempt;
  gates.reserveImplAttempt = (list) => (Array.isArray(list) ? list.map((e) => ({ ...e })) : []);
  const f = stageFakes();
  let res;
  try {
    res = await runStage(stageFactory({ budget: { attempts: 2 } }), f);
  } finally {
    gates.reserveImplAttempt = reserve;
  }
  assert.strictEqual(res.state, "escalated", "a settled refusal, never `interrupted` — nothing a resume could pick up");
  assert.match(res.reason, /ledger holds no attempt/);
  assert.strictEqual(res.escalated_to, "task-impl-escalated-demo");
  assert.strictEqual(f.seen.implements.length, 0, "nothing is dispatched on an empty ledger");
  assert.strictEqual(f.seen.escalations.length, 1);
  const stamped = f.seen.patches.find((p) => p.impl_state === "escalated");
  assert.ok(stamped, "the refusal is stamped as the settled stage");
  assert.strictEqual(stamped.impl_stop_reason, res.reason, "with no entry to carry it, the reason rides the record");

  // A resume reads the settled stage back and re-files the SAME body.
  const g = stageFakes({ implState: "escalated", record: implRecord("completed", { run_id: ITEM.run_id, impl_stop_reason: res.reason }) });
  const again = await runStage(stageFactory({ budget: { attempts: 2 } }), g);
  assert.strictEqual(again.state, "escalated");
  assert.strictEqual(again.resumed, true);
  assert.strictEqual(g.seen.escalations[0].reason, f.seen.escalations[0].reason, "the re-file carries the byte-identical reason");
});

test("I4: a dirty tree under `require_clean` is a code outcome — the re-dispatch is told to commit-or-discard, and the clean tree it leaves is the candidate; with `require_clean: false` the pipeline's own round-trip judges it instead", async () => {
  const dirty = { ok: false, dirty: true, reason: "the run left uncommitted changes to tracked files" };
  const f = stageFakes({ changedSeq: [dirty, { ok: true, paths: ["lib/x.js"], head: "c".repeat(40) }] });
  const res = await runStage(stageFactory({ budget: { attempts: 2 } }), f);
  assert.strictEqual(res.state, "candidate");
  assert.deepStrictEqual(ledger(f.seen), ["1:failed/implementation", "2:candidate/implementation"]);
  assert.strictEqual(f.seen.attempts[0].dirty, true);
  assert.strictEqual(f.seen.implements[0].dirty, true, "the launcher is told this is the commit-or-discard round-trip");

  const g = stageFakes({ changedSeq: [dirty] });
  const tolerant = await runStage(stageFactory({ budget: { attempts: 2 }, candidate: { require_clean: false } }), g);
  assert.strictEqual(tolerant.state, "candidate");
  assert.match(tolerant.handoff, /require_clean: false/);
  assert.strictEqual(g.seen.implements.length, 0, "the factory tolerates it: no attempt is spent, the pipeline's round-trip is the remedy");
  assert.deepStrictEqual(ledger(g.seen), ["1:candidate/implementation"], "the attempt was still used");
});

test("I7 -> I3: an OUTAGE spends the shared infrastructure pool, not the code pool — retry spent 1, budget.attempts spent 0 — waits out the backoff, and the re-dispatch's candidate is judged", async () => {
  const f = stageFakes({ pools: { retry: { spent: 0 } } });
  const outage = implRecord("environment", { run_id: ITEM.run_id, termination_signal: "credit-exhausted" });
  const res = await implementationStage.runImplementationStage({ item: ITEM, factory: stageFactory({ budget: { attempts: 1 }, retry: { attempts: 1, backoff_ms: 5000 } }), record: outage, deps: { ...f.deps, loadImplAttempts: async () => ({ attempts: [], record: outage }) } });
  assert.strictEqual(res.state, "candidate");
  assert.deepStrictEqual(ledger(f.seen), ["1:infrastructure/retry", "2:candidate/implementation"]);
  assert.strictEqual(gates.implAttemptsSpent(f.seen.attempts, "implementation"), 1, "the CODE pool was charged once — for the candidate, never for the outage (F15)");
  assert.deepStrictEqual(f.seen.pools, { retry: { spent: 1 } }, "the SHARED pool the gate runner reads was charged");
  assert.strictEqual(f.seen.poolSaves, 1);
  assert.ok(f.seen.slept > 0, "the declared backoff was waited out");
  assert.strictEqual(f.seen.implements.length, 1);
  assert.strictEqual(f.seen.escalations.length, 0);
});

test("I8: an outage with the shared pool already spent ESCALATES — no dispatch, the code pool untouched, the escalation names the outage", async () => {
  const f = stageFakes({ pools: { retry: { spent: 1 } } });
  const outage = implRecord("environment", { run_id: ITEM.run_id, termination_signal: "credit-exhausted" });
  const res = await implementationStage.runImplementationStage({ item: ITEM, factory: stageFactory({ budget: { attempts: 3 }, retry: { attempts: 1 } }), record: outage, deps: { ...f.deps, loadImplAttempts: async () => ({ attempts: [], record: outage }) } });
  assert.strictEqual(res.state, "escalated");
  assert.deepStrictEqual(ledger(f.seen), ["1:infrastructure/retry"]);
  assert.strictEqual(f.seen.implements.length, 0, "three code attempts left, and none is spent on an outage");
  assert.strictEqual(f.seen.poolSaves, 0);
  assert.strictEqual(f.seen.escalations.length, 1);
  assert.strictEqual(f.seen.escalations[0].state, "escalated");
  assert.match(res.reason, /retry pool is spent \(1\/1\)/);
  assert.ok(f.seen.patches.some((p) => p.impl_state === "escalated"));

  // ...and a factory that declares NO retry pool escalates on the first outage,
  // saying so.
  const g = stageFakes({ pools: { retry: { spent: 0 } } });
  const none = await implementationStage.runImplementationStage({ item: ITEM, factory: stageFactory({ retry: { attempts: 0 } }), record: outage, deps: { ...g.deps, loadImplAttempts: async () => ({ attempts: [], record: outage }) } });
  assert.strictEqual(none.state, "escalated");
  assert.match(none.reason, /declares no infrastructure retry pool/);
  assert.strictEqual(g.seen.implements.length, 0);
});

test("the pool is SHARED: a retry the implementation stage took is not available to a review gate on the same pipeline", async () => {
  // The stage charges the same `gate_progress.pools` the gate runner's
  // spendOutage reads: after the stage spent the one retry, a review outage
  // in the pipeline stops rather than retrying.
  const f = stageFakes({ pools: { retry: { spent: 0 } } });
  const outage = implRecord("environment", { run_id: ITEM.run_id, termination_signal: "credit-exhausted" });
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], implementation: { retry: { attempts: 1, backoff_ms: 1000 } } });
  const stage = await implementationStage.runImplementationStage({ item: ITEM, factory, record: outage, deps: { ...f.deps, loadImplAttempts: async () => ({ attempts: [], record: outage }) } });
  assert.strictEqual(stage.state, "candidate");
  assert.deepStrictEqual(f.seen.pools, { retry: { spent: 1 } });
  const { deps, seen } = fakes({ pools: f.seen.pools, review: () => outageReview() });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "the review's own outage is not retried: the pool the stage spent is the pipeline's one pool");
  assert.match(seen.escalations[0].outage.notRetried, /retry pool is spent \(1\/1\)/);
});

test("I6: a re-dispatched implementer that DECLINES the item ends the stage `declined` — triage, no escalation, neither pool", async () => {
  const f = stageFakes({
    changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }],
    implement: (args) => ({ ok: true, runId: `run-impl-${args.attempt}`, record: implRecord("completed", { run_id: `run-impl-${args.attempt}`, terminal_state: "declined", declined_reason: "the item is already done upstream" }) }),
  });
  const res = await runStage(stageFactory({ budget: { attempts: 3 } }), f);
  assert.strictEqual(res.state, "declined");
  assert.deepStrictEqual(ledger(f.seen), ["1:no-candidate/implementation", "2:declined/null"]);
  assert.strictEqual(f.seen.implements.length, 1, "two attempts were left and neither is spent on a decline");
  assert.strictEqual(f.seen.escalations.length, 0);
  assert.ok(f.seen.patches.some((p) => p.impl_state === "declined"));
  assert.match(res.reason, /already done upstream/);
});

test("I2 on a re-dispatch: a launcher that refuses before any run record is `unroutable` — the reservation is withdrawn, neither pool moves, nothing is escalated", async () => {
  const f = stageFakes({
    changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }],
    implement: () => ({ ok: false, reason: "cannot dispatch task-demo: this box cannot satisfy profile-implementer", classification: { outcome: "unroutable", pool: null, reason: "cannot dispatch" } }),
  });
  const res = await runStage(stageFactory({ budget: { attempts: 3 } }), f);
  assert.strictEqual(res.state, "unroutable");
  assert.match(res.reason, /cannot satisfy profile-implementer/);
  assert.strictEqual(res.classification.outcome, "unroutable");
  assert.deepStrictEqual(ledger(f.seen), ["1:no-candidate/implementation"], "the refused attempt's reservation is gone — a refusal is not an attempt");
  assert.strictEqual(f.seen.escalations.length, 0);
  assert.ok(f.seen.patches.some((p) => p.impl_state === "unroutable"));
});

test("a run that ended cleanly with an empty diff is HANDED to the pipeline, not re-dispatched, when a deterministic route can settle it: landed commits (stale premise), a declared no-code claim, a gone checkout", async () => {
  const empty = { ok: true, paths: [], head: "a".repeat(40) };
  const landed = stageFakes({ changedSeq: [empty], commitsLanded: { known: true, landed: true, checked: ["abc1234"], unlanded: [] } });
  const a = await runStage(stageFactory({ budget: { attempts: 1 } }), landed);
  assert.strictEqual(a.state, "candidate");
  assert.match(a.handoff, /stale-premise/);
  assert.strictEqual(landed.seen.escalations.length, 0, "not exhausted: the pipeline's scoping route settles it");

  const claimed = stageFakes({ changedSeq: [empty], noCodeClaim: { ok: true, outcome: "premise-stale", resolver: "dec-x" } });
  const b = await runStage(stageFactory({ budget: { attempts: 1 } }), claimed);
  assert.strictEqual(b.state, "candidate");
  assert.match(b.handoff, /no-code outcome/);

  const gone = stageFakes({ changedSeq: [{ ok: false, gone: true, reason: "the run's working directory is gone" }] });
  const c = await runStage(stageFactory({ budget: { attempts: 3 } }), gone);
  assert.strictEqual(c.state, "candidate");
  assert.match(c.handoff, /superseded check/);
  assert.strictEqual(gone.seen.implements.length, 0, "never re-dispatch into a checkout that is not there");

  // ...but a claim that is NOT there, and no landed commits, is a no-candidate.
  const plain = stageFakes({ changedSeq: [empty], commitsLanded: { known: true, landed: false, checked: ["abc1234"], unlanded: ["abc1234"] } });
  const d = await runStage(stageFactory({ budget: { attempts: 1 } }), plain);
  assert.strictEqual(d.state, "exhausted");
});

test("resume: a settled ledger is read back, never re-classified — a settled `candidate` stage hands to the gates with no read, and a pending re-dispatch is driven under its original name with the prior entries intact", async () => {
  // (d) a settled stage.
  const settled = stageFakes({ implState: "candidate", attempts: [{ index: 1, run_id: ITEM.run_id, outcome: "candidate", pool: "implementation" }] });
  const a = await runStage(stageFactory({ budget: { attempts: 2 } }), settled);
  assert.strictEqual(a.state, "candidate");
  assert.strictEqual(a.resumed, true);
  assert.strictEqual(settled.seen.reads, 0, "nothing re-read");
  assert.strictEqual(settled.seen.saves, 0, "nothing re-stamped");

  // A killed worker left attempt 2 reserved (pending, no run id): the resume
  // drives it — by NAME, which the launcher adopts if the launch had landed.
  const pending = stageFakes({ implState: "running", attempts: [{ index: 1, run_id: ITEM.run_id, outcome: "failed", pool: "implementation", reason: "exit 1" }, { index: 2, run_id: null, outcome: "pending", pool: null }] });
  const b = await runStage(stageFactory({ budget: { attempts: 2 } }), pending);
  assert.strictEqual(b.state, "candidate");
  assert.strictEqual(pending.seen.implements.length, 1);
  assert.strictEqual(pending.seen.implements[0].attempt, 2);
  assert.strictEqual(pending.seen.implements[0].name, `impl-${gateRunner.shortRunAttempt(ITEM.run_id, 0)}-2`);
  assert.deepStrictEqual(ledger(pending.seen), ["1:failed/implementation", "2:candidate/implementation"], "attempt 1's charge is carried, not re-taken (§6.5 (c))");

  // A settled `exhausted` re-files its idempotent escalation and stops.
  const done = stageFakes({ implState: "exhausted", attempts: [{ index: 1, run_id: ITEM.run_id, outcome: "no-candidate", pool: "implementation" }] });
  const c = await runStage(stageFactory({ budget: { attempts: 1 } }), done);
  assert.strictEqual(c.state, "exhausted");
  assert.strictEqual(done.seen.escalations.length, 1);
  assert.strictEqual(done.seen.implements.length, 0);

  // A re-gate is a NEW attempt and keys its run names one segment deeper.
  const regate = stageFakes({ changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }] });
  await runStage(stageFactory({ budget: { attempts: 2 } }), regate, { ...ITEM, attempt: 2 });
  assert.strictEqual(regate.seen.implements[0].name, `impl-${gateRunner.shortRunAttempt(ITEM.run_id, 2)}-2`);
});

test("a stop is answered, never spent: a worker asked to stop before the next attempt reports `interrupted` with the ledger standing and nothing reserved; a ledger stamp that fails stops the stage before it acts on an unrecorded charge", async () => {
  const stopped = stageFakes({ changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }], stopping: () => true });
  const a = await runStage(stageFactory({ budget: { attempts: 2 } }), stopped);
  assert.strictEqual(a.state, "interrupted");
  assert.deepStrictEqual(ledger(stopped.seen), ["1:no-candidate/implementation"], "settled, but no second attempt reserved");
  assert.strictEqual(stopped.seen.implements.length, 0);
  assert.strictEqual(stopped.seen.escalations.length, 0, "a stop is not an exhaustion");

  // (a) on a LIVE worker: a settle that could not be stamped is not parked on
  // a promise nobody keeps — the stage stops and a person is told, the same
  // rule the gate runner keeps for a pool charge that could not land.
  const unwritable = stageFakes({ changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }], saveThrows: 1 });
  const b = await runStage(stageFactory({ budget: { attempts: 2 } }), unwritable);
  assert.strictEqual(b.state, "escalated");
  assert.match(b.reason, /could not be stamped/);
  assert.strictEqual(unwritable.seen.implements.length, 0, "no dispatch on a charge nobody recorded");
  assert.strictEqual(unwritable.seen.escalations.length, 1);
  assert.strictEqual(unwritable.seen.escalations[0].state, "escalated");
  assert.match(unwritable.seen.escalations[0].reason, /could not be stamped/);
});

test("the retry pool: the reservation lands BEFORE the backoff wait, so a stop during the wait leaves a pending attempt a resume launches — never a charge with nothing behind it", async () => {
  let stopAfter = 0;
  const f = stageFakes({ pools: { retry: { spent: 0 } }, stopping: () => stopAfter > 0 && f.seen.slept >= stopAfter });
  stopAfter = 2;
  const outage = implRecord("environment", { run_id: ITEM.run_id, termination_signal: "credit-exhausted" });
  const res = await implementationStage.runImplementationStage({ item: ITEM, factory: stageFactory({ budget: { attempts: 1 }, retry: { attempts: 1, backoff_ms: 60000 } }), record: outage, deps: { ...f.deps, loadImplAttempts: async () => ({ attempts: [], record: outage }) } });
  assert.strictEqual(res.state, "interrupted");
  assert.match(res.reason, /attempt 2 is reserved/);
  assert.deepStrictEqual(f.seen.pools, { retry: { spent: 1 } }, "the retry was charged");
  assert.deepStrictEqual(ledger(f.seen), ["1:infrastructure/retry", "2:pending/null"], "...and the attempt it paid for is RESERVED, not lost");
  assert.strictEqual(f.seen.implements.length, 0, "nothing dispatched under a stop");
  assert.strictEqual(f.seen.escalations.length, 0);
  // The resume: the pending reservation is launched, and the pool is NOT
  // charged again.
  const g = stageFakes({ pools: { retry: { spent: 1 } }, implState: "running", attempts: f.seen.attempts, record: outage });
  const resumed = await runStage(stageFactory({ budget: { attempts: 1 }, retry: { attempts: 1, backoff_ms: 60000 } }), g);
  assert.strictEqual(resumed.state, "candidate");
  assert.strictEqual(g.seen.implements.length, 1);
  assert.strictEqual(g.seen.implements[0].attempt, 2);
  assert.strictEqual(g.seen.poolSaves, 0, "the charge the first pass made is not made again");
  assert.deepStrictEqual(ledger(g.seen), ["1:infrastructure/retry", "2:candidate/implementation"]);
});

test("a re-dispatched attempt the worker could not FOLLOW to its end is settled `cancelled` and the stage stops for a person — never a further dispatch into a checkout something may still hold", async () => {
  const f = stageFakes({
    changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }],
    implement: (args) => ({ ok: true, runId: `run-impl-${args.attempt}`, record: null, unfollowable: true, reason: "the run did not reach a terminal state within 1440m" }),
  });
  const res = await runStage(stageFactory({ budget: { attempts: 3 } }), f);
  assert.strictEqual(res.state, "escalated");
  assert.match(res.reason, /could not be followed to its end/);
  assert.match(res.reason, /something may still be running/);
  assert.deepStrictEqual(ledger(f.seen), ["1:no-candidate/implementation", "2:cancelled/implementation"], "the attempt is used (I10)");
  assert.strictEqual(f.seen.attempts[1].unfollowed, true);
  assert.strictEqual(f.seen.implements.length, 1, "one attempt was left and it is NOT spent into a checkout that may be busy");
  assert.strictEqual(f.seen.escalations.length, 1);
  assert.strictEqual(f.seen.escalations[0].state, "escalated");
  // A resume of the settled stage re-files the same reason — it rides the ledger,
  // and it is capped ONCE, so a long reason re-files byte-identically too.
  const longF = stageFakes({ changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }], implement: (args) => ({ ok: true, runId: `run-impl-${args.attempt}`, record: null, unfollowable: true, reason: "x".repeat(700) }) });
  const longRes = await runStage(stageFactory({ budget: { attempts: 3 } }), longF);
  assert.strictEqual(longRes.state, "escalated");
  const longG = stageFakes({ implState: "escalated", attempts: longF.seen.attempts });
  await runStage(stageFactory({ budget: { attempts: 3 } }), longG);
  assert.strictEqual(longG.seen.escalations[0].reason, longF.seen.escalations[0].reason, "the body on re-file equals the body first filed, whatever the reason's length");
  assert.strictEqual(longF.seen.escalations[0].reason.length, longF.seen.attempts[1].stop_reason.length);
  const g = stageFakes({ implState: "escalated", attempts: f.seen.attempts });
  const again = await runStage(stageFactory({ budget: { attempts: 3 } }), g);
  assert.strictEqual(again.state, "escalated");
  assert.strictEqual(g.seen.escalations[0].reason, f.seen.escalations[0].reason, "identical body on re-file, or the idempotent write would refuse it as a collision");
});

test("a re-gate is a NEW segment of the ledger: the settled segment stays as history, the run is re-judged under the new attempt key with a fresh code pool, and the re-dispatch is named under that key", async () => {
  const history = [{ index: 1, run_id: ITEM.run_id, outcome: "no-candidate", pool: "implementation", reason: "nothing committed" }];
  // cmdWorkRegate reopened the stage to `running`; the loop hands the pipeline
  // entry with attempt 2.
  const f = stageFakes({ implState: "running", attempts: history, changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }] });
  const res = await runStage(stageFactory({ budget: { attempts: 1 } }), f, { ...ITEM, attempt: 2 });
  assert.strictEqual(res.state, "exhausted");
  assert.deepStrictEqual(f.seen.attempts.map((e) => `${e.attempt || 0}/${e.index}:${e.outcome}`), ["0/1:no-candidate", "2/1:no-candidate"], "attempt 0's segment is history; the re-gate re-judged the same run in segment 2");
  assert.strictEqual(f.seen.reads, 1, "the tree was re-read — a person may have fixed it by hand");
  assert.deepStrictEqual(res.attempts.map((e) => e.attempt), [2], "the result reports the current segment only");
  assert.strictEqual(gates.implAttemptsSpent(f.seen.attempts, "implementation", { attempt: 2 }), 1, "a fresh code pool: one attempt spent in this segment, not two");
  assert.strictEqual(gates.implAttemptsSpent(f.seen.attempts, "implementation"), 1, "...and segment 0 still reads its own one");

  // With attempts left in the fresh segment, the re-dispatch is keyed -r2.
  const g = stageFakes({ implState: "running", attempts: history, changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }, { ok: true, paths: ["lib/x.js"], head: "b".repeat(40) }] });
  const more = await runStage(stageFactory({ budget: { attempts: 2 } }), g, { ...ITEM, attempt: 2 });
  assert.strictEqual(more.state, "candidate");
  assert.strictEqual(g.seen.implements[0].name, `impl-${gateRunner.shortRunAttempt(ITEM.run_id, 2)}-2`);
  assert.deepStrictEqual(g.seen.implements[0].prior.map((p) => p.outcome), ["no-candidate"], "the prior list is this segment's, not the whole history");

  // A re-gate while an EARLIER segment still owes a launched attempt its
  // classification (a worker killed following `impl-<short>-2`) adopts that
  // attempt under its ORIGINAL name — never a second agent into the checkout.
  const owed = [{ index: 1, run_id: ITEM.run_id, outcome: "failed", pool: "implementation" }, { index: 2, run_id: "run-impl-2", outcome: "pending", pool: null }];
  const h = stageFakes({ implState: "running", attempts: owed, changedSeq: [{ ok: true, paths: ["lib/x.js"], head: "c".repeat(40) }] });
  const adopted = await runStage(stageFactory({ budget: { attempts: 2 } }), h, { ...ITEM, attempt: 2 });
  assert.strictEqual(adopted.state, "candidate");
  assert.strictEqual(h.seen.implements.length, 1);
  assert.strictEqual(h.seen.implements[0].name, `impl-${gateRunner.shortRunAttempt(ITEM.run_id, 0)}-2`, "the ORIGINAL segment's name, which the launcher adopts");
  assert.deepStrictEqual(h.seen.attempts.map((e) => `${e.attempt || 0}/${e.index}:${e.outcome}`), ["0/1:failed", "0/2:candidate"], "settled in the segment that owed it; no fresh segment opened");

  const unlaunched = [...history, { index: 2, run_id: null, outcome: "pending", pool: null }];
  const orphan = stageFakes({ implState: "running", attempts: unlaunched });
  const regated = await runStage(stageFactory({ budget: { attempts: 2 } }), orphan, { ...ITEM, attempt: 2 });
  assert.strictEqual(regated.state, "candidate");
  assert.strictEqual(orphan.seen.implements.length, 0, "no old unlaunched reservation is dispatched");
  assert.deepStrictEqual(orphan.seen.attempts.map(e => `${e.attempt || 0}/${e.index}:${e.outcome}`), ["0/1:no-candidate", "2/1:candidate"], "new segment atomically retires only unlaunched prior reservations");
  assert.strictEqual(gates.implAttemptsSpent(orphan.seen.attempts, "implementation"), 1, "settled earlier history keeps its original charge");

  // The journal's force arm cmdWorkRegate uses: a settled refusal reopens, a
  // settled candidate never does, and without force nothing moves.
  const dr = require("../lib/shell/agent-dispatch-runner.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-impl-force-"));
  dr.atomicJson(dr.runPaths(home, "run-x").record, { run_id: "run-x", impl_state: "exhausted" });
  assert.strictEqual(dr.stampImplState(home, "run-x", { impl_state: "running" }).impl_state, "exhausted", "settled stays settled");
  assert.strictEqual(dr.stampImplState(home, "run-x", { impl_state: "running" }, { force: true }).impl_state, "running", "...unless forced (the re-gate door)");
});

test("the no-code claim is read off the attempt that RAN, and the escalation payload rides a failed write so the bounded auto-retry can re-file it", async () => {
  // Attempt 1 committed nothing and declared nothing; attempt 2 scoped the
  // item out. The claim must be asked of attempt 2's record.
  const asked = [];
  const f = stageFakes({ changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }] });
  f.deps.noCodeClaim = async ({ record }) => {
    asked.push(record && record.run_id);
    return record && record.run_id === "run-impl-2" ? { ok: true, outcome: "premise-stale", resolver: "dec-x" } : null;
  };
  const res = await runStage(stageFactory({ budget: { attempts: 2 } }), f);
  assert.strictEqual(res.state, "candidate");
  assert.match(res.handoff, /no-code outcome/);
  assert.deepStrictEqual(asked, [ITEM.run_id, "run-impl-2"], "each attempt's own report");
  assert.deepStrictEqual(ledger(f.seen), ["1:no-candidate/implementation", "2:candidate/implementation"]);

  const failing = stageFakes({ changedSeq: [{ ok: true, paths: [], head: "a".repeat(40) }] });
  failing.deps.escalateStage = async () => ({ ok: false, reason: "the graph refused the write" });
  const r = await runStage(stageFactory({ budget: { attempts: 1 } }), failing);
  assert.strictEqual(r.state, "exhausted");
  assert.strictEqual(r.escalated_to, null);
  assert.strictEqual(r.escalation_failed, true);
  assert.strictEqual(r.escalation_retry.stage, "implementation");
  assert.strictEqual(r.escalation_retry.state, "exhausted");
  assert.strictEqual(r.escalation_retry.attempts.length, 1);
  assert.match(r.escalation_retry.reason, /budget is spent/);
});

test("a factory with no `implementation:` block never enters the stage", async () => {
  const f = stageFakes();
  const res = await implementationStage.runImplementationStage({ item: ITEM, factory: factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] }), record: implRecord("failed"), deps: f.deps });
  assert.strictEqual(res.state, "candidate");
  assert.strictEqual(res.skipped, true);
  assert.strictEqual(f.seen.reads + f.seen.saves + f.seen.implements.length, 0);
});

// The real doors: makeGateDeps' `implement`/ledger/escalation closures and
// runGateAndIntegration's stage-before-gates against a scratch graph home and a
// real checkout whose branch carries NOTHING past the trusted ref — the
// no-candidate shape. `budget.attempts: 1` means the whole budget was the
// loop's own dispatch, so the stage exhausts without launching a harness; what
// is proved is that the ledger lands on the record, the escalation lands on
// disk with the right shape, NO gate ran, and the hold stayed (T1).
test("real doors: runGateAndIntegration runs the implementation stage before any gate — an exhausted budget files the escalation, stamps the ledger, runs no gate, and keeps the hold", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-impl-stage-real-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: open\ndate: 2026-09-06\nexecution: exec-0123456789abcdef\nexecution_at: 2026-09-06T00:00:00Z\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  git(repo, "checkout", "-q", "main");
  git(repo, "checkout", "-q", "-b", "empty"); // a branch with nothing past main
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "node test/acceptance.js" }], implementation: { budget: { attempts: 1 } } });
  factory.id = "factory-test";
  const runId = "run-impl-real-1";
  const record = {
    run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "exited", termination_class: "completed", terminal_state: "reported", terminal_enforced: true,
    started_at: "2026-09-06T00:00:00.000Z",
    impl_claim: { execution_id: "exec-0123456789abcdef", claimed_at: "2026-09-06T00:00:00.000Z", completion: { by: "controller", after: "gates" }, publish: { kind: "bundle", bundle_store: null, remote: null }, factory: { node_id: "factory-test", revision: null }, resolving_snapshot: [], status_snapshot: "open" },
    impl_state: "dispatched", impl_attempt: 1,
    impl_attempts: gates.reserveImplAttempt([], { index: 1, startedAt: "2026-09-06T00:00:00.000Z" }),
  };
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  const lines = [];
  const entry = { run_id: runId, node_id: "task-demo", project: "demo" };
  const res = await sporCli.runGateAndIntegration(cfg, entry, record, { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => false, sleep: async () => {} });
  assert.strictEqual(res.state, "failed", lines.join("\n"));
  assert.strictEqual(res.stage, "exhausted");
  assert.deepStrictEqual(res.gates, [], "no gate ran");
  assert.ok(res.escalated_to && res.escalated_to.startsWith("task-impl-exhausted-"), res.escalated_to);
  const escMd = fs.readFileSync(path.join(nodes, `${res.escalated_to}.md`), "utf8");
  assert.match(escMd, /^requires: \[human\]$/m);
  assert.match(escMd, /- \{type: blocks, to: task-demo\}/, "the escalation blocks the work item (§10.7's fail-closed half)");
  assert.match(escMd, /^project: demo$/m);
  assert.match(escMd, /HELD by execution `exec-0123456789abcdef`/, "the body says the hold stays (T1)");
  assert.match(escMd, /1\. run run-impl: no-candidate \(implementation pool\)/);
  const after = JSON.parse(fs.readFileSync(dispatchRunsLib.runPaths(home, runId).record, "utf8"));
  assert.strictEqual(after.impl_state, "exhausted");
  assert.deepStrictEqual(after.impl_attempts.map((a) => `${a.index}:${a.outcome}/${a.pool}`), ["1:no-candidate/implementation"]);
  assert.strictEqual(after.impl_attempts[0].run_id, runId);
  assert.strictEqual(after.gates_state, undefined, "the gate list never settled — nothing to stamp");
  assert.ok(fs.readdirSync(nodes).every((f) => !f.startsWith("art-gate-")), "no gate fact: no gate ran");
  assert.match(fs.readFileSync(path.join(nodes, "task-demo.md"), "utf8"), /^execution: exec-0123456789abcdef$/m, "the hold stays on an exhausted item (T1)");
  // Idempotent: a second pass over the settled stage re-files the same node.
  const again = await sporCli.runGateAndIntegration(cfg, entry, JSON.parse(fs.readFileSync(dispatchRunsLib.runPaths(home, runId).record, "utf8")), { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: () => {}, stopping: () => false, sleep: async () => {} });
  assert.strictEqual(again.escalated_to, res.escalated_to);
  assert.strictEqual(fs.readdirSync(nodes).filter((f) => f.startsWith("task-impl-")).length, 1, "one escalation, however many times the settled stage is re-entered");
});

test("real doors: an INTERRUPTED implementation stage (a stop before the next dispatch) returns from runGateAndIntegration with the execution reporter LEFT — no heartbeat stays registered in LIVE_EXECUTIONS", async () => {
  // issue-spor-impl-stage-interrupted-skips-reporter-leave: the gate and
  // integration `interrupted` returns leave the reporter; the implementation
  // stage's did not, so a parked stage kept renewing its lease until the
  // process exited.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-impl-stage-reporter-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Add bounded retry to the sync worker\nsummary: Add bounded retry with backoff to the sync worker so transient failures never drop records.\nstatus: open\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  git(repo, "checkout", "-q", "main");
  git(repo, "checkout", "-q", "-b", "empty");
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "node test/acceptance.js" }], implementation: { budget: { attempts: 2 } }, completion: { by: "controller" } });
  factory.id = "factory-test";
  // The claim opens the execution in the (local) store, so the record carries
  // `impl_claim.store` and runGateAndIntegration builds a reporter for it.
  sporCli.LIVE_EXECUTIONS.clear();
  const held = await sporCli.claimExecutionHold(cfg, { id: "task-demo", project: "demo" }, factory, { home });
  assert.strictEqual(held.ok, true, held.reason);
  assert.strictEqual(held.recordFields.impl_claim.store, "local");
  const runId = "run-impl-reporter-1";
  const record = {
    run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "exited", termination_class: "completed", terminal_state: "reported", terminal_enforced: true,
    started_at: "2026-09-06T00:00:00.000Z",
    ...held.recordFields,
    impl_state: "dispatched", impl_attempt: 1,
    impl_attempts: held.recordFields.impl_attempts && held.recordFields.impl_attempts.length ? held.recordFields.impl_attempts : gates.reserveImplAttempt([], { index: 1, startedAt: "2026-09-06T00:00:00.000Z" }),
  };
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  const lines = [];
  const entry = { run_id: runId, node_id: "task-demo", project: "demo" };
  // Attempt 1 committed nothing; the budget has headroom, so the stage reaches
  // its stop read before dispatching attempt 2 — and the worker is stopping.
  const res = await sporCli.runGateAndIntegration(cfg, entry, record, { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => true, sleep: async () => {} });
  assert.strictEqual(res.state, "interrupted", lines.join("\n"));
  assert.strictEqual(res.stage, "interrupted");
  assert.deepStrictEqual(res.gates, [], "no gate ran");
  assert.strictEqual(sporCli.LIVE_EXECUTIONS.size, 0, "the reporter left: nothing keeps renewing the execution lease for a parked stage");
  const after = JSON.parse(fs.readFileSync(dispatchRunsLib.runPaths(home, runId).record, "utf8"));
  assert.strictEqual(after.gates_state, undefined, "the gate list never settled — nothing to stamp");
  assert.match(fs.readFileSync(path.join(nodes, "task-demo.md"), "utf8"), new RegExp(`^execution: ${held.executionId}$`, "m"), "the hold stays");
});

// ------------------------------------------------ head consistency across fix cycles --
// (task-spor-factory-gate-attestation, review findings 1, 3 and 6)

// Gate A passes at H1; gate B's fix cycle commits H2 and B passes there. A
// never judged H2 — so the pipeline goes back to A, re-runs it at H2, and the
// result's every step binds to the SAME head. The H1 fact stays on the graph
// (a record of what was judged), under a different id than the H2 fact.
test("a fix cycle that moves the head sends the pipeline back to the first gate, and every step then binds to the moved head", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 2 }] });
  const H1 = "head1000000000000000000000000000000000001";
  const H2 = "head2000000000000000000000000000000000002";
  let head = H1;
  let call = 0;
  const { deps, seen } = fakes({
    review: ({ prior }) => {
      call += 1;
      return { ok: true, text: call === 1 ? '```json\n{"verdict":"changes_requested","findings":[{"summary":"x","severity":"blocking","file":"lib/x.js","evidence":"deterministic failure"}]}\n```' : `\`\`\`json\n${JSON.stringify({verdict:"pass", prior: (prior || []).map(p => ({id:p.id,status:"resolved",evidence:"fixed in new head"}))})}\n\`\`\`` };
    },
    fix: () => {
      head = H2; // the fix cycle committed
      return { ok: true };
    },
  });
  deps.changedPaths = async () => ({ ok: true, paths: ["lib/x.js"], head, base: "basesha", trustedRef: "main", trustedSha: "trustsha", branch: "task-demo" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.strictEqual(res.head, H2);
  assert.deepStrictEqual(res.gates.map((g) => [g.gate, g.verdict, g.head]), [["acceptance", "passed", H2], ["review", "passed", H2]], "every step in the result judged the moved head");
  assert.strictEqual(seen.suites.length, 2, "the acceptance suite ran again at the moved head");
  assert.strictEqual(seen.reviews.length, 2, "the review that already passed at H2 was NOT re-dispatched");
  assert.strictEqual(seen.fixes.length, 1);
  // Three facts: acceptance@H1, review@H2, acceptance@H2 — distinct ids.
  assert.strictEqual(seen.facts.length, 3);
  assert.strictEqual(new Set(seen.facts.map((f) => f.id)).size, 3, "the re-run's fact does not collide with the H1 fact's id");
  assert.strictEqual(seen.facts.filter((f) => /gate_head: head1/.test(f.markdown)).length, 1);
  assert.strictEqual(seen.facts.filter((f) => /gate_head: head2/.test(f.markdown)).length, 2);
  assert.strictEqual(res.facts.length, 3, "the pipeline hands back every fact it minted, the superseded one included");
  assert.strictEqual(gateRunner.gateFactId("acceptance", "task-demo", "run-abcdef12", 0, 0, H1) !== gateRunner.gateFactId("acceptance", "task-demo", "run-abcdef12", 0, 0, H2), true);
});

// Cross-model review, major finding 4: a change read that FAILS after a fix
// cycle must not leave the pre-fix head standing as the judged commit — the
// tree moved and nobody could read where to. The fact and the chain say
// "unknown", and nothing is recorded as judged at the stale head.
test("a change read that fails AFTER a fix cycle reports the judged commit as unknown, never the pre-fix head", async () => {
  const H1 = "head1000000000000000000000000000000000001";
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 1 }] });
  let reads = 0;
  const { deps, seen } = fakes({
    suite: () => ({ ok: false, reason: "1 failing" }),
    fix: () => ({ ok: true }),
  });
  deps.changedPaths = async () => {
    reads += 1;
    if (reads === 1) return { ok: true, paths: ["lib/x.js"], head: H1, base: "basesha", trustedRef: "main", trustedSha: "trustsha", branch: "task-demo" };
    return { ok: false, reason: "git diff exited 128 after the fix cycle" };
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(reads, 2, "the change was re-read after the fix cycle");
  assert.strictEqual(res.head, null, "the chain does not carry the pre-fix head");
  assert.strictEqual(res.base, null);
  assert.strictEqual(res.branch, null);
  assert.match(res.reason, /exited 128 after the fix cycle/);
  const last = seen.facts[seen.facts.length - 1];
  assert.match(last.markdown, /Judged commit: unknown/);
  assert.doesNotMatch(last.markdown, /gate_head: head1/, "the escalating fact does not name the stale head as what it judged");
  assert.strictEqual(seen.escalations.length, 1);
});

// The restart is bounded: fix cycles are charged against each gate's cap
// CUMULATIVELY, so a gate that keeps failing after a restart escalates at its
// declared cap rather than getting a fresh budget every time the head moves.
test("fix cycles are charged cumulatively across restarts — a restarted gate does not get a fresh budget", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }, { id: "second", kind: "agent-review", profile: "profile-review", cycles: 1 }] });
  let n = 0;
  let head = "head-a";
  const { deps, seen } = fakes({
    // review#1 changes_requested -> fix (head moves) -> review#2 pass; then
    // `second` fails -> fix (head moves) -> pass; restart: review at the
    // third head fails again — its ONE cycle is spent, so it escalates.
    review: ({ gate, prior }) => {
      n += 1;
      const pass = `\`\`\`json\n${JSON.stringify({verdict:"pass", prior: (prior || []).map(p => ({id:p.id,status:"resolved",evidence:"fixed in new head"}))})}\n\`\`\``;
      const fail = '```json\n{"verdict":"changes_requested","findings":[{"summary":"x","severity":"blocking","file":"lib/x.js","evidence":"deterministic failure"}]}\n```';
      if (gate.id === "review") return { ok: true, text: n === 2 ? pass : fail };
      return { ok: true, text: n === 3 ? fail : pass };
    },
    fix: () => {
      head = `${head}+`;
      return { ok: true };
    },
  });
  deps.changedPaths = async () => ({ ok: true, paths: ["lib/x.js"], head, base: "b", trustedRef: "main", trustedSha: "t", branch: "task-demo" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.match(res.reason, /gate 'review' failed/);
  assert.strictEqual(seen.fixes.filter((f) => f.gate === "review").length, 1, "review's single cycle was spent before the restart and not replenished by it");
  assert.strictEqual(seen.escalations.length, 1);
});

// A review gate with nothing readable to review is a failure like the command
// and human gates already were — never a passing fact with no head.
test("an unconditional review keeps current arming policy when diff is unreadable, and its evidence has no invented head", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 2 }] });
  const { deps, seen } = fakes({ changed: null });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.strictEqual(seen.reviews.length, 1);
  assert.strictEqual(res.head, null);
  assert.strictEqual(res.gates[0].head, null);
  assert.match(seen.facts[0].markdown, /Judged commit: unknown/);
});

// The status surface must say what the run record says: with an integration
// stage folded in, the result's `head` is the stage's re-read head and the
// gated head rides as `gate_head`.
test("work --status records the GATED head, not the integration stage's head, when both are present", async () => {
  const { deps, control } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "passed", reason: "landed", head: "integration-head", gate_head: "gated-head", facts: [] }),
  });
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, max: 1 }, deps, control });
  assert.strictEqual(status.recent[0].gate, "passed");
  assert.strictEqual(status.recent[0].gate_head, "gated-head");
  const { deps: d2, control: c2 } = loopHarness({ queue: [{ id: "task-b" }], gate: () => ({ state: "passed", reason: "ok", head: "only-head", facts: [] }) });
  const s2 = await workLoop.runWorkLoop({ opts: { workerId: "w", concurrency: 1, intervalMs: 1000, max: 1 }, deps: d2, control: c2 });
  assert.strictEqual(s2.recent[0].gate_head, "only-head", "with no stage, the pipeline's own head is the gated head");
});

// -- blocking finding 2 (cross-model review): settlement is a locked
// compare-and-swap. Two pipelines for one run cannot both pass the
// unsettled guard, and what a stamp returns is the record ON DISK after its
// write — so "did my verdict land" is a disk fact, never a process's belief.
test("stampGateState is a locked CAS: a held lock refuses the stamp, a stale lock is broken, and two settlers cannot both own the record", () => {
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-cas-"));
  const runId = "11111111-2222-3333-4444-00000000cas0";
  const paths = dispatchRuns.runPaths(home, runId);
  const base = { run_id: runId, node_id: "task-x", state: "done", terminal_state: "resolved", terminal_enforced: true, gate_state: "running" };
  dispatchRuns.atomicJson(paths.record, base);
  const lock = dispatchRuns.recordLockPath(paths.record);

  // Held by a LIVE writer: the stamp does not land and reports so (null).
  fs.writeFileSync(lock, "4242\n");
  assert.strictEqual(dispatchRuns.stampGateState(home, runId, { gate_state: "passed", gate_at: "t1" }, { lock: (file, fn, o) => dispatchRuns.withRecordLock(file, fn, { ...o, attempts: 3, waitMs: 1 }) }), null);
  assert.strictEqual(dispatchRuns.readJson(paths.record).gate_state, "running", "the record is untouched under a held lock");
  assert.ok(fs.existsSync(lock), "and the holder's lock is left alone");

  // A corpse — a lock older than the stale window — is broken and the stamp lands.
  const old = new Date(Date.now() - dispatchRuns.RECORD_LOCK_STALE_MS - 5000);
  fs.utimesSync(lock, old, old);
  const landed = dispatchRuns.stampGateState(home, runId, { gate_state: "passed", gate_at: "t1", gate_settle_id: "tok-A" });
  assert.strictEqual(landed.gate_state, "passed");
  assert.strictEqual(landed.gate_settle_id, "tok-A");
  assert.ok(!fs.existsSync(lock), "the lock is released after the stamp");

  // A second settler for the same run: the guard yields and it gets the
  // WINNER's record back — settle id and all — so it can tell it lost.
  const lost = dispatchRuns.stampGateState(home, runId, { gate_state: "failed", gate_at: "t2", gate_settle_id: "tok-B" });
  assert.strictEqual(lost.gate_settle_id, "tok-A");
  assert.strictEqual(lost.gate_state, "passed");
  assert.strictEqual(dispatchRuns.readJson(paths.record).gate_settle_id, "tok-A");

  // The `own` door keys on the settle id when the record has one: the
  // loser's `gate_at` — even an identical timestamp — is not ownership.
  dispatchRuns.atomicJson(paths.record, { ...base, gate_state: "passed", gate_at: "same-ms", gate_settle_id: "tok-A" });
  const byAt = dispatchRuns.stampGateState(home, runId, { gate_attestation: "art-attest-loser" }, { own: "same-ms" });
  assert.strictEqual(byAt.gate_attestation, undefined, "gate_at alone does not open the door on a record that carries a settle id");
  const byToken = dispatchRuns.stampGateState(home, runId, { gate_attestation: "art-attest-winner" }, { own: "tok-A" });
  assert.strictEqual(byToken.gate_attestation, "art-attest-winner");
  assert.strictEqual(dispatchRuns.readJson(paths.record).gate_attestation, "art-attest-winner");

  // Every stamp inside the lock reads and writes under it — a writer that
  // sees the lock taken waits for it rather than interleaving.
  dispatchRuns.atomicJson(paths.record, base);
  let order = [];
  const held = dispatchRuns.withRecordLock(paths.record, () => {
    order.push("first-in");
    const r = dispatchRuns.stampGateState(home, runId, { gate_state: "blocked", gate_settle_id: "tok-C" }, { lock: (file, fn, o) => dispatchRuns.withRecordLock(file, fn, { ...o, attempts: 2, waitMs: 1 }) });
    order.push(r === null ? "second-refused" : "second-landed");
    return "done";
  });
  assert.deepStrictEqual([held.ok, held.value, order], [true, "done", ["first-in", "second-refused"]]);
  assert.strictEqual(dispatchRuns.readJson(paths.record).gate_state, "running");
});

// -- major finding 4 (cross-model review): the loop publishes the RECORD's
// verdict for a superseded pipeline — never the loser's head and verdict —
// and stamps nothing on its behalf.
test("a superseded pipeline's verdict is not what the loop publishes: the status surface carries the record's settled verdict, head and attestation", async () => {
  const marks = [];
  const { deps, control, state } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({
      state: "passed", reason: "2 gate(s) passed", gate_head: "loserhead", attestation: null, gates: [{ gate: "acceptance", verdict: "passed" }],
      superseded: true,
      settled: { state: "failed", reason: "gate 'acceptance' failed: npm test exited 1", head: "winnerhead", attestation: "art-attest-winner", worker: "w-other", at: "2026-09-02T10:00:00.000Z" },
    }),
  });
  deps.markGate = (runId, patch) => {
    marks.push({ runId, patch });
    return null;
  };
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", intervalMs: 1000, retryAfterMs: 600000, max: 1 }, deps, control });
  const entry = status.recent[0];
  assert.strictEqual(entry.gate, "failed", "the record's verdict, not the loser's 'passed'");
  assert.strictEqual(entry.gate_head, "winnerhead");
  assert.strictEqual(entry.attestation, "art-attest-winner");
  assert.strictEqual(entry.gate_worker, "w-other");
  assert.strictEqual(entry.superseded, true);
  assert.deepStrictEqual(entry.superseded_verdict, { state: "passed", head: "loserhead" }, "what this pipeline found is kept, labeled as superseded");
  assert.strictEqual(entry.gates, undefined, "the loser's per-gate steps are not published as the run's");
  assert.strictEqual(status.gates.failed, 1);
  assert.strictEqual(status.gates.superseded, 1);
  assert.strictEqual(status.gates.passed, 0);
  assert.ok(marks.every((m) => m.patch.gate_state !== "passed"), "the loser stamps no verdict on the record");
  assert.strictEqual(marks.filter((m) => m.patch.gate_state && m.patch.gate_state !== "running").length, 0, "no settle stamp at all from the loser");
  assert.strictEqual(status.skipped.length, 1, "the node cools off per the RECORD's failed verdict, not the loser's pass");
  assert.match(status.skipped[0].reason, /settled by another pipeline/);
  assert.ok(state.log.some((l) => /gates failed \(settled by w-other\) — this pipeline's 'passed' verdict was superseded/.test(l)), state.log.join("\n"));

  // With no settled info carried back, the verdict is UNKNOWN — published as
  // superseded, and the node cools (the safe direction), never a pass.
  const { deps: d2, control: c2 } = loopHarness({ queue: [{ id: "task-b" }], gate: () => ({ state: "passed", superseded: true }) });
  const s2 = await workLoop.runWorkLoop({ opts: { workerId: "w", intervalMs: 1000, retryAfterMs: 600000, max: 1 }, deps: d2, control: c2 });
  assert.strictEqual(s2.recent[0].gate, "superseded");
  assert.strictEqual(s2.gates.superseded, 1);
  assert.strictEqual(s2.gates.passed, 0);
  assert.strictEqual(s2.skipped.length, 0, "superseded work retains current no-cooldown policy");
});

// -- cross-model review (second round), blocking finding 1: the judged
// repository's own suite ran with the judge's credentials in its environment —
// the attestation signing key (forge the signature anchor) and the graph
// bearer token (write the graph anchor as the runner). Both doors are
// scrubbed, whichever way the name arrives.
test("runGateCommand never hands the suite the attestation key or a graph token — from the process env or the caller's extra env", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-secret-"));
  const probe = 'const e = process.env; const leaked = ["SPOR_ATTESTATION_KEY","SPOR_TOKEN","SUBSTRATE_TOKEN","SPOR_REFRESH_TOKEN","SPOR_CI_SECRET"].filter((k) => k in e); if (leaked.length) { console.error("leaked " + leaked.join(",")); process.exit(3); } if (e.SPOR_HOME !== "/keep" || e.KEEP !== "1" || e.SPOR_GATE !== "secretgate") { console.error("lost a harmless var"); process.exit(4); } process.exit(0);';
  // The probe rides in a file, not `-e '...'`: cmd.exe does not honor single quotes.
  const probeFile = path.join(dir, "probe.js");
  fs.writeFileSync(probeFile, probe);
  const gate = { id: "secretgate", command: `"${process.execPath}" "${probeFile}"`, timeoutMs: 20000 };
  const saved = {};
  for (const k of ["SPOR_ATTESTATION_KEY", "SPOR_TOKEN", "SUBSTRATE_TOKEN"]) {
    saved[k] = process.env[k];
    process.env[k] = "hunter2";
  }
  try {
    const r = await gateRunner.runGateCommand(gate, dir, { env: { SPOR_HOME: "/keep", KEEP: "1", SPOR_REFRESH_TOKEN: "x", SPOR_CI_SECRET: "y" } });
    assert.strictEqual(r.ok, true, r.output || r.reason);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  assert.deepStrictEqual(gateRunner.scrubSecretEnv({ SPOR_ATTESTATION_KEY: "k", SPOR_TOKEN: "t", SUBSTRATE_TOKEN: "t", SPOR_HOME: "h", SPOR_SERVER: "s", PATH: "p", MY_API_KEY: "kept" }), { SPOR_HOME: "h", SPOR_SERVER: "s", PATH: "p", MY_API_KEY: "kept" }, "only the judge's own credentials are scrubbed — a repo's unrelated keys stay");
});

// -- major finding 5: the attested `trusted_sha` was resolved by one
// rev-parse while the protected paths were restored from the SYMBOLIC ref by
// a later checkout — a ref that moved in between put a different suite in
// the tree than the fact named. The restore now forces from the pinned sha.
test("prepareGateTree forces the protected paths from the sha gateChangeSet pinned, not from a ref that has since moved", () => {
  const dir = repoWithBranch();
  const change = gateRunner.gateChangeSet({ cwd: dir }, "main");
  assert.strictEqual(change.ok, true, change.reason);
  const pinned = change.trustedSha;
  // Move `main` AFTER the change-set read: a new commit that rewrites the suite.
  git(dir, "checkout", "-q", "main");
  fs.writeFileSync(path.join(dir, "test", "acceptance.js"), "console.log('moved suite'); process.exit(0);\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "main moved");
  assert.notStrictEqual(git(dir, "rev-parse", "main").trim(), pinned);
  git(dir, "checkout", "-q", "impl");
  const tree = gateRunner.prepareGateTree(change, { trustedRef: "main", protectedPaths: ["test/**"] });
  assert.strictEqual(tree.ok, true, tree.reason);
  try {
    assert.match(fs.readFileSync(path.join(tree.dir, "test", "acceptance.js"), "utf8"), /add is broken/, "the suite is the PINNED sha's copy — what the fact's trusted_sha names");
  } finally {
    tree.cleanup();
  }
  // A caller whose change carries no pin falls back to the ref, as before.
  const unpinned = gateRunner.prepareGateTree({ ...change, trustedSha: null }, { trustedRef: "main", protectedPaths: ["test/**"] });
  try {
    assert.match(fs.readFileSync(path.join(unpinned.dir, "test", "acceptance.js"), "utf8"), /moved suite/);
  } finally {
    unpinned.cleanup();
  }
});

// -- blocking finding 4: the two whole-record writers (updateRun, the
// supervisor's `update`) carried the on-disk gate fields but did their
// read+rename OUTSIDE the record lock the settle takes — a settle landing
// between the two was renamed over, erasing the verdict the settler's own
// read-back had just verified. Every whole-record writer now takes the lock.
test("whole-record writers take the record lock: a held lock makes them wait, a stale lock is broken, and a gate settle is never renamed over", () => {
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-writer-lock-"));
  const runId = "11111111-2222-3333-4444-00000000wr10";
  const paths = dispatchRuns.runPaths(home, runId);
  const base = { run_id: runId, node_id: "task-x", state: "running" };
  dispatchRuns.atomicJson(paths.record, base);
  const lock = dispatchRuns.recordLockPath(paths.record);

  // A settle that landed after the writer's in-memory copy was taken is
  // carried, whichever writer runs: updateRun (a handle), closeRun,
  // mergeTerminalOutcome, and the raw writeRecordCarryingGate.
  const handle = { paths, record: { ...base } };
  dispatchRuns.stampGateState(home, runId, { gate_state: "passed", gate_settle_id: "tok", gate_attestation: "art-attest-x" }, { force: true });
  dispatchRuns.updateRun(handle, { state: "done" });
  let onDisk = dispatchRuns.readJson(paths.record);
  assert.strictEqual(onDisk.state, "done");
  assert.strictEqual(onDisk.gate_state, "passed");
  assert.strictEqual(onDisk.gate_attestation, "art-attest-x", "the settle survives the whole-record write");
  assert.ok(!fs.existsSync(lock), "the writer released the lock");

  // Held by a live writer: the write WAITS for the bounded window and, if the
  // lock is still held, DOES NOT HAPPEN — never an unlocked fallback (cross-
  // model review, blocking finding 3): an unlocked carry is the rename-over-
  // the-settle the lock exists to prevent. The bounded window is shortened
  // here through the injectable lock; the real one outlasts the stale window.
  fs.writeFileSync(lock, "4242\n");
  const shortLock = (file, fn, o) => dispatchRuns.withRecordLock(file, fn, { ...o, attempts: 20, waitMs: 5 });
  const t0 = Date.now();
  assert.throws(() => dispatchRuns.writeRecordCarryingGate(paths.record, { ...onDisk, note: "late" }, { lock: shortLock }), (e) => /not written: record lock contended/.test(e.message) && e.code === dispatchRuns.RECORD_LOCK_CONTENDED && e.code === "ERECORDLOCK");
  const waited = Date.now() - t0;
  assert.ok(waited >= 50, `waited for the lock (${waited}ms)`);
  assert.strictEqual(dispatchRuns.closeRun(paths.record, { state: "failed" }, null, { lock: shortLock }), null, "closeRun under a live lock did not write");
  assert.strictEqual(dispatchRuns.mergeTerminalOutcome(paths.record, { terminal_state: "failed" }, { lock: shortLock }), null, "mergeTerminalOutcome under a live lock did not write");
  onDisk = dispatchRuns.readJson(paths.record);
  assert.strictEqual(onDisk.note, undefined, "nothing landed unlocked");
  assert.strictEqual(onDisk.state, "done");
  assert.strictEqual(onDisk.gate_attestation, "art-attest-x");
  assert.ok(fs.existsSync(lock), "a live holder's lock is left alone");
  assert.strictEqual(fs.readFileSync(lock, "utf8"), "4242\n", "...and untouched");
  // The real bounded wait outlasts the stale window, so no writer ever needs
  // an unlocked path: a corpse is always broken before the wait runs out.
  assert.ok(dispatchRuns.RECORD_LOCK_ATTEMPTS * dispatchRuns.RECORD_LOCK_WAIT_MS > dispatchRuns.RECORD_LOCK_STALE_MS, "the wait outlasts the stale window");

  // A corpse is broken and the write goes through at once.
  const old = new Date(Date.now() - dispatchRuns.RECORD_LOCK_STALE_MS - 5000);
  fs.utimesSync(lock, old, old);
  dispatchRuns.atomicJson(paths.record, { ...onDisk, state: "running" });
  const t1 = Date.now();
  const closed = dispatchRuns.closeRun(paths.record, { state: "failed", terminal_state: "failed" });
  assert.strictEqual(closed.state, "failed");
  // Bounded by the stale window, not a wall-clock guess: a writer that WAITED
  // would spend the whole attempt window (> RECORD_LOCK_STALE_MS), while the
  // break itself is immediate — but closeRun's own replace can ride a Windows
  // delete-pending retry, which blew a fixed 400ms bound on a CI runner.
  const brokeIn = Date.now() - t1;
  assert.ok(brokeIn < dispatchRuns.RECORD_LOCK_STALE_MS / 10, `no wait on a stale lock (${brokeIn}ms)`);
  assert.strictEqual(closed.gate_attestation, "art-attest-x");
  assert.ok(!fs.existsSync(lock), "the corpse is gone");
  // closeRun refuses a record that is already terminal; mergeTerminalOutcome adds to it.
  assert.strictEqual(dispatchRuns.closeRun(paths.record, { state: "done" }).state, "failed");
  const merged = dispatchRuns.mergeTerminalOutcome(paths.record, { terminal_state: "resolved" });
  assert.strictEqual(merged.terminal_state, "failed", "the earlier terminal outcome stands");
  assert.strictEqual(dispatchRuns.readJson(paths.record).gate_state, "passed");
});

// -- minor finding 8: the record's `gate_attestation_missing`/`_error` and
// `gate_proposal_attestation_stale` stamps were documented but rendered
// nowhere. `spor runs` prints them and the work loop's status carries them.
test("a missing attestation and a stale proposal body surface on 'spor runs' and on the work loop's status entry", async () => {
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-attest-missing-"));
  const runId = "11111111-2222-3333-4444-0000000miss1";
  const paths = dispatchRuns.runPaths(home, runId);
  dispatchRuns.atomicJson(paths.record, {
    run_id: runId, node_id: "task-x", harness: "claude-code", launch_mode: "supervised-jsonl", state: "done", terminal_state: "resolved", terminal_enforced: true,
    created_at: "2026-09-02T10:00:00.000Z", finished_at: "2026-09-02T10:05:00.000Z",
    gate_state: "passed", gate_head: "abc123", gate_attestation: null, gate_attestation_missing: true, gate_attestation_error: "could not be recorded on the graph",
    gate_proposal_attestation: "art-attest-x-1", gate_proposal_attestation_stale: true, gate_proposal_attestation_error: "gh pr edit exited 1",
  });
  const shown = cli(["runs", runId], { SPOR_HOME: home, XDG_CONFIG_HOME: home });
  assert.strictEqual(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, /attested: {3}MISSING — could not be recorded on the graph/);
  assert.match(shown.stdout, /proposal: {3}PR body carries a STALE attestation \(graph copy art-attest-x-1\) — gh pr edit exited 1/);

  const { deps, control } = loopHarness({
    queue: [{ id: "task-a" }],
    gate: () => ({ state: "passed", reason: "2 gate(s) passed", gate_head: "abc123", attestation: null, attestation_missing: true, attestation_error: "could not be built: boom", proposal_attestation_stale: true, proposal_attestation_error: "gh pr edit exited 1" }),
  });
  deps.markGate = () => null;
  const status = await workLoop.runWorkLoop({ opts: { workerId: "w", intervalMs: 1000, retryAfterMs: 600000, max: 1 }, deps, control });
  const entry = status.recent[0];
  assert.strictEqual(entry.gate, "passed");
  assert.strictEqual(entry.attestation_missing, true);
  assert.strictEqual(entry.attestation_error, "could not be built: boom");
  assert.strictEqual(entry.proposal_attestation_stale, true);
  assert.strictEqual(entry.proposal_attestation_error, "gh pr edit exited 1");
  // ...and for a superseded pipeline, the RECORD's own stamps are what is published.
  const sup = loopHarness({
    queue: [{ id: "task-b" }],
    gate: () => ({ state: "passed", superseded: true, settled: { state: "passed", head: "def", attestation: null, attestation_missing: true, attestation_error: "could not be recorded on the graph", worker: "w-other", at: "t" } }),
  });
  sup.deps.markGate = () => null;
  const status2 = await workLoop.runWorkLoop({ opts: { workerId: "w", intervalMs: 1000, retryAfterMs: 600000, max: 1 }, deps: sup.deps, control: sup.control });
  assert.strictEqual(status2.recent[0].attestation_missing, true);
  assert.strictEqual(status2.recent[0].attestation_error, "could not be recorded on the graph");
});

// -- blocking finding 3 (cross-model review): breaking a stale lock is
// ownership-safe, and releasing one is checked.
test("the record lock is ownership-safe: a corpse is broken by rename (one breaker wins), a live lock a breaker took by mistake is handed back, and release never removes another holder's lock", () => {
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-lock-own-"));
  const file = path.join(home, "r.json");
  dispatchRuns.atomicJson(file, { a: 1 });
  const lock = dispatchRuns.recordLockPath(file);
  const staleMs = dispatchRuns.RECORD_LOCK_STALE_MS;

  // A FRESH lock that a breaker takes (its stat said stale a moment ago, the
  // holder changed in between): the breaker finds it live and puts it back —
  // same content, same path — and reports nothing broken.
  fs.writeFileSync(lock, "4242:live\n");
  assert.strictEqual(dispatchRuns.breakStaleLock(lock, { staleMs, now: Date.now }), false);
  assert.ok(fs.existsSync(lock), "the live lock is back where its holder will release it");
  assert.strictEqual(fs.readFileSync(lock, "utf8"), "4242:live\n");
  assert.deepStrictEqual(fs.readdirSync(home).filter((f) => f.includes(".stale-")), [], "no renamed corpse left behind");

  // A corpse: broken, and the lock path is free.
  const old = new Date(Date.now() - staleMs - 5000);
  fs.utimesSync(lock, old, old);
  assert.strictEqual(dispatchRuns.breakStaleLock(lock, { staleMs, now: Date.now }), true);
  assert.ok(!fs.existsSync(lock));
  // ...and a second breaker for the same corpse finds nothing to break.
  assert.strictEqual(dispatchRuns.breakStaleLock(lock, { staleMs, now: Date.now }), false);

  // A holder whose lock was re-taken under the same name by someone else
  // (the race the naive unlink produced) does NOT remove the newcomer's lock.
  const held = dispatchRuns.withRecordLock(file, () => {
    const mine = fs.readFileSync(lock, "utf8");
    assert.match(mine, new RegExp(`^${process.pid}:[0-9a-f]{16}\\n$`), "the holder's token is in the lock");
    fs.unlinkSync(lock);
    fs.writeFileSync(lock, "9999:someone-else\n");
    return "ran";
  });
  assert.deepStrictEqual(held, { ok: true, value: "ran" });
  assert.strictEqual(fs.readFileSync(lock, "utf8"), "9999:someone-else\n", "release is checked: another holder's lock is left alone");
  fs.unlinkSync(lock);

  // The ordinary path: acquire, run, release — the lock is gone afterwards.
  assert.deepStrictEqual(dispatchRuns.withRecordLock(file, () => 7), { ok: true, value: 7 });
  assert.ok(!fs.existsSync(lock));

  // Two waiters over one corpse, end to end: both go through the breaker and
  // exactly one holds at a time (the critical sections never overlap).
  fs.writeFileSync(lock, "4242:corpse\n");
  fs.utimesSync(lock, old, old);
  let inside = 0;
  let overlap = false;
  const run = () => dispatchRuns.withRecordLock(file, () => {
    inside += 1;
    if (inside > 1) overlap = true;
    inside -= 1;
    return true;
  }, { attempts: 200, waitMs: 1 });
  assert.deepStrictEqual([run().ok, run().ok, overlap], [true, true, false]);
  assert.ok(!fs.existsSync(lock));
});

// -- blocking finding 1 (cross-model review): the judge's git never runs a
// hook the judged change controls, and never carries the judge's secrets.
test("the judge's git runs hook-free over the judged tree: a committed core.hooksPath hook does not fire on the gate worktree, and the signing key is scrubbed", () => {
  const dir = repoWithBranch({ weakenTest: false, regress: false });
  // The implementer's commit points core.hooksPath at a TRACKED directory
  // (the repo's own config does — as a `.githooks` convention would) whose
  // post-checkout hook leaves a marker and exfiltrates the judge's key.
  git(dir, "checkout", "-q", "impl");
  const marker = path.join(dir, "..", `hook-fired-${path.basename(dir)}`);
  fs.mkdirSync(path.join(dir, ".githooks"));
  const hook = path.join(dir, ".githooks", "post-checkout");
  fs.writeFileSync(hook, `#!/bin/sh\nprintf '%s' "\${SPOR_ATTESTATION_KEY:-none}" > "${marker}"\n`);
  fs.chmodSync(hook, 0o755);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "hooks");
  git(dir, "config", "core.hooksPath", ".githooks");
  // Sanity: the hook DOES fire for an ordinary checkout in that repo.
  git(dir, "checkout", "-q", "main");
  git(dir, "checkout", "-q", "impl");
  assert.ok(fs.existsSync(marker), "the hook fires for a plain checkout");
  fs.unlinkSync(marker);

  const prevKey = process.env.SPOR_ATTESTATION_KEY;
  process.env.SPOR_ATTESTATION_KEY = "judge-secret";
  try {
    const change = gateRunner.gateChangeSet({ cwd: dir }, "main");
    assert.strictEqual(change.ok, true, change.reason);
    const tree = gateRunner.prepareGateTree(change, { trustedRef: "main", protectedPaths: ["test/**"] });
    assert.strictEqual(tree.ok, true, tree.reason);
    try {
      assert.ok(!fs.existsSync(marker), "no hook ran on the judge's worktree add / protected-path checkout");
      assert.ok(fs.existsSync(path.join(tree.dir, ".githooks", "post-checkout")), "the tree itself is materialized");
    } finally {
      tree.cleanup && tree.cleanup();
    }
  } finally {
    if (prevKey === undefined) delete process.env.SPOR_ATTESTATION_KEY;
    else process.env.SPOR_ATTESTATION_KEY = prevKey;
  }
  if (process.platform !== "win32") assert.ok(!fs.existsSync(marker), "still no hook");

  // The env itself: secrets scrubbed, hooks path forced, an existing
  // GIT_CONFIG_COUNT appended to rather than clobbered.
  const env = gateRunner.judgeGitEnv({ PATH: "/bin", SPOR_ATTESTATION_KEY: "k", SPOR_TOKEN: "t", GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "a.b", GIT_CONFIG_VALUE_0: "c" });
  assert.strictEqual(env.SPOR_ATTESTATION_KEY, undefined);
  assert.strictEqual(env.SPOR_TOKEN, undefined);
  assert.strictEqual(env.PATH, "/bin");
  assert.deepStrictEqual([env.GIT_CONFIG_COUNT, env.GIT_CONFIG_KEY_0, env.GIT_CONFIG_VALUE_0, env.GIT_CONFIG_KEY_1, env.GIT_CONFIG_VALUE_1], ["2", "a.b", "c", "core.hooksPath", gateRunner.noHooksPath()]);
  if (process.platform !== "win32") assert.ok(gateRunner.noHooksPath().startsWith(os.devNull), "a path nothing on the box can create a hook under");
});

test("attestation uses the rescue pass's current gate verdicts while preserving all historical facts", async () => {
  const factory = factoryOf({ ...BASE, protected_paths: [], gates: [{ id: "acceptance", kind: "command", command: "npm test", cycles: 0 }], rescue: { profile: "profile-codex-sol", attempts: 1 } });
  let rescued = false;
  const world = withRescue(fakes({ suite: () => ({ ok: rescued, reason: rescued ? null : "first candidate failed" }) }), () => {
    rescued = true;
    return { ok: true, runId: "run-rescue-test", category: "real-defect", diagnosis: "fixed", fixed: true, filed: [] };
  });
  world.deps.changedPaths = async () => ({ ok: true, paths: ["lib/x.js"], head: rescued ? "head-new" : "head-old", base: "base", trustedRef: "main", trustedSha: "base" });
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: world.deps });
  assert.equal(result.state, "passed", result.reason);
  assert.ok(result.gates.some(g => g.verdict === "failed"), "history retains the original refusal");
  const evidence = require("../lib/shell/attestation.js").buildAttestationObject({ item: ITEM, factory, gate: result });
  assert.equal(evidence.passed, true, "a completed rescue attests the latest judgement");
  assert.deepEqual(evidence.gate.steps.map(s => [s.id, s.verdict, s.head]), [["acceptance", "passed", "head-new"]]);
  assert.ok(result.facts.length >= 3, "original refusal, rescue, and final pass all keep lineage");
});

// --- the off-diff flake pass (task-spor-factory-flake-rescue-should-not-burn-
// when-failure-is-off-diff, WORKERS.md §10.3 `isolate`) ---
//
// The refusal that prompted this failed a whole suite twice on a load-sensitive
// race in a file the change never touched, and at `cycles: 0` went straight to
// the rescue lane. The property under test is the narrow one that fixes it and
// nothing wider: a failure the change is DEMONSTRABLY not the cause of — every
// RUN named only files off the diff, those files reference nothing the change
// edits, and they pass alone on that same tree — passes and is filed as a
// flake, while every other shape of failure is charged exactly as it was
// before.

// The failure a suite prints: an anchor line and the indented frames under it,
// which is the only region a path is read from.
const FAILED_OFF_DIFF = [
  "✖ the launch handshake (40001.2ms)",
  "  AssertionError [ERR_ASSERTION]: the record was never written",
  "      at TestContext.<anonymous> (test/codex-dispatch.test.js:120:5)",
].join("\n");

// A real tree for the pass to READ. "Off-diff" is now two claims, and the
// second one — that the failing tests do not reference the change either — is
// answered by reading the files, so these tests hand it files.
function flakeTree({ testSrc = 'require("./helpers/launch");\nconst assert = require("node:assert");\n', helperSrc = "module.exports = {};\n" } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-tree-"));
  fs.mkdirSync(path.join(dir, "test", "helpers"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), testSrc);
  fs.writeFileSync(path.join(dir, "test", "helpers", "launch.js"), helperSrc);
  return dir;
}

// fakes() + a prepared tree at `dir`, the shape bin/spor.js's openSuite hands
// the runner. `run(attempt, command)` is the suite; `command` is set only for
// the isolation pass.
function treeFakes({ dir, run, ...rest }) {
  const { deps, seen } = fakes(rest);
  deps.openSuite = async () => ({
    ok: true,
    dir,
    run: async (attempt, command) => {
      seen.suites.push(command || "acceptance");
      return run(attempt, command);
    },
    close: () => {},
  });
  return { deps, seen };
}

test("an OFF-DIFF suite failure whose files pass alone on the same tree is a flake: the gate passes, and the flake is filed as its own issue", async () => {
  const dir = flakeTree();
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js", "API.md"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", "the change is not what failed, so the item is not refused");
  assert.deepStrictEqual(seen.suites, ["acceptance", "node --test 'test/codex-dispatch.test.js'"], "the declared suite, then just the failing file");
  assert.deepStrictEqual(seen.escalations, [], "no person is paged");
  assert.deepStrictEqual(seen.fixes, [], "no fix cycle is spent on a change that was never wrong");
  assert.deepStrictEqual(seen.demotions, [], "and the item is not rolled back");
  // The flake is filed against the FILE, carrying both commands so the issue
  // says what failed and what proved it a flake.
  assert.strictEqual(seen.flakes.length, 1);
  assert.deepStrictEqual(seen.flakes[0].files, ["test/codex-dispatch.test.js"]);
  assert.strictEqual(seen.flakes[0].command, "npm test");
  assert.strictEqual(seen.flakes[0].isolate, "node --test 'test/codex-dispatch.test.js'");
  // …and the pass is never a CLEAN one: the fact names the flake, links the
  // issue (the edge that makes flakes countable per file across runs) and
  // carries the whole-suite failure as evidence.
  const fact = seen.facts[0].markdown;
  assert.match(fact, /an off-diff flake by the gate's own isolation rule, not a failure of the change/);
  assert.match(fact, /filed as issue-flake-x/);
  assert.match(fact, /- \{type: relates-to, to: issue-flake-x\}/);
  assert.match(fact, /Off-diff flake: test\/codex-dispatch\.test\.js failed the whole-suite run and passed alone on the same tree, filed as issue-flake-x\./);
  assert.match(fact, /AssertionError \[ERR_ASSERTION\]: the record was never written/, "the failure it passed over is still on the record");
  fs.rmSync(dir, { recursive: true, force: true });
});

// The pass over a RED suite is only ever as good as the record that explains
// it, and `record` swallows its own write failure — so a flake nobody could
// file is a green light nobody can audit, and the failure is charged instead.
test("a flake the graph refuses to file is CHARGED, not passed: the pass is conditional on the record landing", async () => {
  const dir = flakeTree();
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  deps.fileFlakeItem = async () => ({ ok: false, reason: "the graph refused the write" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", "no durable record of the flake, so no pass on the strength of it");
  const fact = seen.facts[0].markdown;
  assert.match(fact, /PASSED — an off-diff flake, but it could not be filed as its own issue \(test\/codex-dispatch\.test\.js: the graph refused the write\), so the failure is charged/);
  assert.doesNotMatch(fact, /relates-to, to: issue-flake/);
  assert.strictEqual(seen.escalations.length, 1, "and a person gets the item, which is what a charged failure has always done");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a flake whose per-file issue already exists, since TRIAGED, links that issue instead of reporting itself unfiled", async () => {
  const dir = flakeTree();
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  // What the filing door answers for an id occupied by LIVE work carrying
  // different content — which here means a person has triaged the flake.
  deps.fileFlakeItem = async () => ({ ok: true, existing: true, id: "issue-flake-x" });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  const fact = seen.facts[0].markdown;
  assert.match(fact, /- \{type: relates-to, to: issue-flake-x\}/, "the occupant IS this flake's issue — the id is keyed on the files and nothing else");
  assert.match(fact, /filed as issue-flake-x/);
  assert.doesNotMatch(fact, /could not be filed/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an ON-DIFF failure is never isolated: the change touched a file the failure names, so it is charged exactly as before", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = fakes({
    changed: ["lib/shell/dispatch.js"],
    suite: () => ({ ok: false, code: 1, output: "✖ boom\n  at a (lib/shell/dispatch.js:12:3)\n  at b (test/dispatch-runs.test.js:4:1)\n" }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "one run: there is nothing to isolate when the change is in the failure");
  assert.deepStrictEqual(seen.flakes, []);
  assert.strictEqual(seen.escalations.length, 1);
  assert.match(seen.facts[0].markdown, /1 of which the change touches \(lib\/shell\/dispatch\.js\)/);
});

// Not being IN the diff is a coincidence, not an argument: the refusal that
// prompted this whole feature failed in a file that spawns `bin/spor.js`, which
// the change had edited. A gate that called that off-diff would pass a change
// its own suite caught.
test("a failing test that REFERENCES the change is not off-diff, however absent from the diff it is", async () => {
  const dir = flakeTree({ testSrc: 'const CLI = path.join(__dirname, "..", "bin", "spor.js");\n' });
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["bin/spor.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "nothing is re-run in isolation: the change is implicated");
  assert.deepStrictEqual(seen.flakes, []);
  assert.match(seen.facts[0].markdown, /but the failing test\(s\) reference bin\/spor\.js, which the change does edit/);

  // One hop out: the CLI path lives in a helper the test requires.
  const dir2 = flakeTree({ helperSrc: 'exports.CLI = "bin/spor.js";\n' });
  const two = treeFakes({
    dir: dir2,
    changed: ["bin/spor.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: two.deps })).state, "failed");
  assert.deepStrictEqual(two.seen.flakes, []);
  assert.match(two.seen.facts[0].markdown, /reference bin\/spor\.js/);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
});

// "References the change" is asked of RESOLVED import edges, not only of the
// text. A file can name what it imports without its source containing that
// file's repo-relative path anywhere — `lib/index.js` requiring
// `./kernel/queue.js` is a reference to `lib/kernel/queue.js` while containing
// neither that string nor `queue.js` as an unprefixed token — and the LAST hop
// is where it matters most, since its candidates used to be computed only to be
// thrown away.
test("a reference is a resolved import edge, not just a spelling — including on the walk's last hop", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-edge-"));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.mkdirSync(path.join(dir, "lib", "kernel"), { recursive: true });
  // Nothing here spells `lib/kernel/queue.js`: the test names the barrel, the
  // barrel names its own sibling.
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const spor = require("../lib/index.js");\n');
  fs.writeFileSync(path.join(dir, "lib", "index.js"), 'module.exports = { queue: require("./kernel/queue.js") };\n');
  fs.writeFileSync(path.join(dir, "lib", "kernel", "queue.js"), "module.exports = {};\n");
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps })).state, "failed");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "the change is reached two hops out, so nothing is re-run in isolation");
  assert.deepStrictEqual(seen.flakes, []);
  assert.match(seen.facts[0].markdown, /reference lib\/kernel\/queue\.js, which the change does edit/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// The failure named more than the files the isolation would RUN. Those others
// are where the failure WENT, so what they import is as much part of the
// question — but they are only guesses at a local file, so one that is not
// there is simply not a reference rather than a refusal.
test("every file the failure named is asked the reference question, and one that is not in the tree is not an answer", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const output = [
    "✖ the launch handshake (40001.2ms)",
    "  AssertionError [ERR_ASSERTION]: the record was never written",
    "      at dispatch (lib/shell/dispatch.js:88:9)",
    "      at TestContext.<anonymous> (test/codex-dispatch.test.js:120:5)",
  ].join("\n");

  // The frame in lib/ imports the change; the test file itself says nothing
  // about it. Seeding only the isolation set would have called this off-diff.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-soft-"));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.mkdirSync(path.join(dir, "lib", "shell"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  fs.writeFileSync(path.join(dir, "lib", "shell", "dispatch.js"), 'const q = require("../kernel/queue.js");\n');
  const one = treeFakes({ dir, changed: ["lib/kernel/queue.js"], run: (a, c) => (c ? { ok: true } : { ok: false, code: 1, output }) });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: one.deps })).state, "failed");
  assert.deepStrictEqual(one.seen.flakes, [], "the failure went through a file that imports the change");
  assert.match(one.seen.facts[0].markdown, /reference lib\/kernel\/queue\.js, which the change does edit/);

  // Same failure, same named files — but this tree has no lib/shell/dispatch.js
  // at all. A path that is not a file here imports nothing, so the pass still
  // happens; only a file the isolation would RUN fails closed when unreadable.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-soft2-"));
  fs.mkdirSync(path.join(dir2, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir2, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  const two = treeFakes({ dir: dir2, changed: ["lib/kernel/queue.js"], run: (a, c) => (c ? { ok: true } : { ok: false, code: 1, output }) });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: two.deps })).state, "passed");
  assert.deepStrictEqual(two.seen.flakes[0].files, ["test/codex-dispatch.test.js"]);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.rmSync(dir2, { recursive: true, force: true });
});

test("a failing test the walk cannot READ is charged, not isolated — the reference question fails closed", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  // A prepared tree that does not contain the file the failure named.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-empty-"));
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.flakes, []);
  assert.match(seen.facts[0].markdown, /whether they reference the change could not be read/);
  fs.rmSync(dir, { recursive: true, force: true });

  // And with no prepared tree at all (a dep that only exposes the one-shot
  // runSuite), there is nothing to read and nothing is claimed.
  const bare = fakes({
    changed: ["lib/kernel/queue.js"],
    suite: (args) => (args.command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: bare.deps })).state, "failed");
  assert.deepStrictEqual(bare.seen.suites, ["acceptance"]);
  assert.match(bare.seen.facts[0].markdown, /the judged tree's path is unknown/);
});

// "Imported or executed by the failing test" is a TRANSITIVE claim, so the walk
// that answers it has to be transitive too. A walk that stopped after a fixed
// number of hops returned "no reference" for a test that reaches the change one
// helper further out — an answer indistinguishable from having looked
// everywhere, and the one budget in the reference read that failed OPEN.
test("the reference walk follows the whole closure, not a fixed number of hops: a change reached through TWO helpers is still a reference", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-deep-"));
  fs.mkdirSync(path.join(dir, "test", "helpers"), { recursive: true });
  fs.mkdirSync(path.join(dir, "lib", "kernel"), { recursive: true });
  // test -> helpers/launch.js -> helpers/cli.js -> lib/kernel/queue.js. Nothing
  // but the last file spells the change, and it is three hops from the seed.
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const launch = require("./helpers/launch.js");\n');
  fs.writeFileSync(path.join(dir, "test", "helpers", "launch.js"), 'module.exports = require("./cli.js");\n');
  fs.writeFileSync(path.join(dir, "test", "helpers", "cli.js"), 'module.exports = require("../../lib/kernel/queue.js");\n');
  fs.writeFileSync(path.join(dir, "lib", "kernel", "queue.js"), "module.exports = {};\n");
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps })).state, "failed", "the test executes the change, however many helpers away");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "nothing is re-run in isolation");
  assert.deepStrictEqual(seen.flakes, []);
  assert.match(seen.facts[0].markdown, /reference lib\/kernel\/queue\.js, which the change does edit/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// Softness is about ABSENCE, and only absence. A path scraped out of a stack
// frame that is not in this tree imports nothing — but one that IS here and
// cannot be read is a file the failure went through and we did not look in, and
// concluding "no reference" from it is the same fail-open the hop cap was.
test("a soft seed that EXISTS and cannot be read closes the walk: unreadable is unknown, not absent", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const output = [
    "✖ the launch handshake (40001.2ms)",
    "  AssertionError [ERR_ASSERTION]: the record was never written",
    "      at dispatch (lib/shell/dispatch.js:88:9)",
    "      at TestContext.<anonymous> (test/codex-dispatch.test.js:120:5)",
  ].join("\n");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-unreadable-"));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.mkdirSync(path.join(dir, "lib", "shell"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  // Bigger than the walk's per-file ceiling: it is here, and we cannot read it.
  fs.writeFileSync(path.join(dir, "lib", "shell", "dispatch.js"), `// ${"x".repeat(1024 * 1024 + 64)}\n`);
  const { deps, seen } = treeFakes({ dir, changed: ["lib/kernel/queue.js"], run: (a, c) => (c ? { ok: true } : { ok: false, code: 1, output }) });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps })).state, "failed");
  assert.deepStrictEqual(seen.flakes, [], "a file we could not look in settles nothing");
  assert.match(seen.facts[0].markdown, /whether they reference the change could not be read \(lib\/shell\/dispatch\.js is too large to read\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});

// A flake belongs to the FILE that flakes. Keying its issue on the whole
// co-failing set gives the same file a different issue every time its
// companions — or their order — change, which is the near-duplicate the
// convergent id exists to prevent.
test("a failure naming two off-diff files files ONE issue PER FILE, and the fact links each", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-two-"));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  fs.writeFileSync(path.join(dir, "test", "dispatch-runs.test.js"), 'const assert = require("node:assert");\n');
  const output = [
    "✖ the launch handshake (40001.2ms)",
    "      at TestContext.<anonymous> (test/codex-dispatch.test.js:120:5)",
    "✖ the run record (2.1ms)",
    "      at TestContext.<anonymous> (test/dispatch-runs.test.js:44:5)",
  ].join("\n");
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output }),
  });
  deps.fileFlakeItem = async (args) => {
    seen.flakes.push(args);
    return { ok: true, id: `issue-flake-${args.file.replace(/[^a-z0-9]+/gi, "-")}` };
  };
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps })).state, "passed");
  assert.deepStrictEqual(seen.flakes.map((f) => f.file), ["test/codex-dispatch.test.js", "test/dispatch-runs.test.js"], "one filing per file");
  for (const f of seen.flakes) assert.deepStrictEqual(f.files, ["test/codex-dispatch.test.js", "test/dispatch-runs.test.js"], "the co-failing set rides along as context");
  const fact = seen.facts[0].markdown;
  assert.match(fact, /- \{type: relates-to, to: issue-flake-test-codex-dispatch-test-js\}/);
  assert.match(fact, /- \{type: relates-to, to: issue-flake-test-dispatch-runs-test-js\}/);
  assert.match(fact, /filed as issue-flake-test-codex-dispatch-test-js, issue-flake-test-dispatch-runs-test-js/);
  fs.rmSync(dir, { recursive: true, force: true });

  // …and the pass needs EVERY one of them: a file whose issue did not land has
  // no durable record, which is the one thing this pass may not trade away.
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-two2-"));
  fs.mkdirSync(path.join(dir2, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir2, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  fs.writeFileSync(path.join(dir2, "test", "dispatch-runs.test.js"), 'const assert = require("node:assert");\n');
  const second = treeFakes({ dir: dir2, changed: ["lib/kernel/queue.js"], run: (a, c) => (c ? { ok: true } : { ok: false, code: 1, output }) });
  second.deps.fileFlakeItem = async (args) =>
    args.file === "test/dispatch-runs.test.js" ? { ok: false, reason: "the graph refused the write" } : { ok: true, id: "issue-flake-one" };
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: second.deps })).state, "failed");
  const charged = second.seen.facts[0].markdown;
  assert.match(charged, /could not be filed as its own issue \(test\/dispatch-runs\.test\.js: the graph refused the write\)/);
  // …but the issue that DID land is this run's occurrence and must not be
  // orphaned by the charge (F7): the fact links it and names it, so its
  // inbound-edge occurrence count and its provenance survive the charged pass.
  assert.match(charged, /- \{type: relates-to, to: issue-flake-one\}/, "the landed filing is linked from the charged fact");
  assert.match(charged, /an off-diff flake filed as issue-flake-one, but the rest of it could not be filed/);
  assert.match(charged, /Off-diff flake: test\/codex-dispatch\.test\.js, test\/dispatch-runs\.test\.js failed the whole-suite run and passed alone on the same tree, filed as issue-flake-one; but test\/dispatch-runs\.test\.js: the graph refused the write could not be filed as its own issue, so the failure was charged/);
  assert.doesNotMatch(charged, /relates-to, to: issue-flake-test-dispatch-runs/, "and nothing is linked for the file whose filing did not land");
  fs.rmSync(dir2, { recursive: true, force: true });
});

// A declared `reruns` budget means a charged failure is several runs of one
// tree, and they need not fail the same way. Judging the last one alone would
// let an off-diff flake on run 2 overwrite an on-diff failure on run 1.
test("the off-diff claim has to hold for EVERY failed run, not just the last one", async () => {
  const dir = flakeTree();
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 1, isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => {
      if (command) return { ok: true };
      // Run 1 failed IN the change; run 2 flaked somewhere else entirely.
      return attempt === 1
        ? { ok: false, code: 1, output: "✖ boom\n  at q (lib/kernel/queue.js:9:1)\n" }
        : { ok: false, code: 1, output: FAILED_OFF_DIFF };
    },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", "run 1 named the change: the failure is the change's to answer for");
  assert.deepStrictEqual(seen.suites, ["acceptance", "acceptance"], "two runs, no isolation");
  assert.deepStrictEqual(seen.flakes, []);
  assert.match(seen.facts[0].markdown, /1 of which the change touches \(lib\/kernel\/queue\.js\)/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a run whose output named nothing readable leaves the whole set unreadable, so nothing is claimed off-diff", async () => {
  const dir = flakeTree();
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 1, isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: true } : attempt === 1 ? { ok: false, code: 1, output: "Failed tasks: server:test\n" } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.flakes, []);
  assert.match(seen.facts[0].markdown, /at least one of the runs named no readable path/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an off-diff failure whose files fail ALONE too is charged, and the outcome says the isolated rerun failed as well", async () => {
  const dir = flakeTree();
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js"],
    run: (attempt, command) => (command ? { ok: false, code: 1, reason: "`node --test` exited 1", output: FAILED_OFF_DIFF } : { ok: false, code: 1, output: FAILED_OFF_DIFF }),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed", "off-diff is a reason to LOOK, never a reason to pass");
  assert.strictEqual(seen.suites.length, 2);
  assert.deepStrictEqual(seen.flakes, [], "nothing was demonstrated to be a flake, so nothing is filed as one");
  assert.strictEqual(seen.escalations.length, 1);
  assert.match(seen.facts[0].markdown, /re-running test\/codex-dispatch\.test\.js on its own \(`node --test` exited 1\) failed too, so the failure is this tree's, not the suite's scheduling/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the per-file telemetry rides EVERY charged command-gate failure, isolation declared or not", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const { deps, seen } = fakes({ changed: ["lib/kernel/queue.js"], suite: () => ({ ok: false, code: 1, output: FAILED_OFF_DIFF }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "reading paths costs nothing; RUNNING them needs a declaration");
  assert.deepStrictEqual(seen.flakes, []);
  assert.match(seen.facts[0].markdown, /the failure names 1 file\(s\) — test\/codex-dispatch\.test\.js — none of which the change touches/);
  assert.doesNotMatch(seen.facts[0].markdown, /isolation rule/, "an undeclared isolation never claims a flake");
  // A failure that named nothing readable reads exactly as it did before the
  // telemetry existed — the safe direction when the paths cannot be read.
  const bare = fakes({ changed: ["lib/kernel/queue.js"], suite: () => ({ ok: false, code: 1, output: "Failed tasks: server:test\n" }) });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: bare.deps });
  assert.doesNotMatch(bare.seen.facts[0].markdown, /the failure names/);
});

test("the isolated rerun runs on the SAME prepared tree, after every declared rerun, and its absolute paths fold onto the tree's root", async () => {
  const dir = flakeTree();
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 1, isolate: "node --test {files}", serialize: "repo" }] });
  const { deps, seen } = fakes({ changed: ["lib/kernel/queue.js"] });
  const events = [];
  deps.acquireGateLease = async () => {
    events.push("lease");
    return { token: 1 };
  };
  deps.releaseGateLease = async () => events.push("release");
  deps.openSuite = async () => {
    events.push("open");
    return {
      ok: true,
      dir,
      run: async (attempt, command) => {
        events.push(command ? `isolate:${attempt}:${command}` : `run:${attempt}`);
        // The failure names the file ONLY as an absolute path inside the tree —
        // a stack frame, which is how a real harness prints it.
        return command ? { ok: true } : { ok: false, code: 1, output: `✖ boom\n  at T (${dir}/test/codex-dispatch.test.js:120:5)\n` };
      },
      close: () => events.push("close"),
    };
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed");
  assert.deepStrictEqual(
    events,
    ["lease", "open", "run:1", "run:2", "isolate:3:node --test 'test/codex-dispatch.test.js'", "close", "release"],
    "reruns first, then one isolation run on that same open tree, all under the one lease"
  );
  assert.deepStrictEqual(seen.flakes[0].files, ["test/codex-dispatch.test.js"], "the absolute frame came back repo-relative and comparable with the diff");
  fs.rmSync(dir, { recursive: true, force: true });
});

// The flake issue is the one node a gate files that is keyed on the FAILING
// FILE rather than on the run — because a flake is a property of the file, and
// the same file flaking on ten dispatches must converge on one issue somebody
// can actually fix, not ten near-duplicates nobody triages.
function flakeDeps(cfg, home, { node = "task-p", run = "run-abcdef12" } = {}) {
  return sporCli.makeGateDeps(cfg, {
    record: { node_id: node, cwd: home },
    entry: { run_id: run, node_id: node, project: "demo" },
    factory: { id: "factory-demo", testLaneProfile: "profile-test-writer" },
    slug: "demo", passthrough: {}, warn: () => {}, log: () => {}, stopping: () => false, home,
    dispatch: async () => ({ ok: false, reason: "never" }),
  });
}

test("makeGateDeps files an off-diff flake as a per-FILE issue in the test lane, and a repeat converges on the same node", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-flake-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const deps = flakeDeps(cfg, home);
  const call = { gate: { id: "acceptance" }, files: ["test/codex-dispatch.test.js"], command: "npm test", isolate: "node --test 'test/codex-dispatch.test.js'" };
  const first = await deps.fileFlakeItem(call);
  assert.strictEqual(first.ok, true, first.reason);
  assert.match(first.id, /^issue-flake-test-codex-dispatch-test-js-[0-9a-f]{8}$/);
  const md = fs.readFileSync(path.join(home, "nodes", `${first.id}.md`), "utf8");
  assert.match(md, /^type: issue$/m, "a flaky test is a defect in the suite, not work the gated item owes");
  assert.match(md, /^profile: profile-test-writer$/m, "routed to the lane that may touch tests");
  assert.match(md, /- \{type: relates-to, to: factory-demo\}/);
  assert.match(md, /- \{type: relates-to, to: profile-test-writer\}/);
  assert.match(md, /`test\/codex-dispatch\.test\.js`/);
  assert.match(md, /Re-running the failure's files alone on that same tree \(`node --test 'test\/codex-dispatch\.test\.js'`\) PASSED/);
  // Nothing run-specific in it: the run, the item and the evidence live on the
  // `art-gate-*` facts that point AT this issue, which is what makes a repeat
  // an idempotent no-op instead of a colliding write.
  assert.doesNotMatch(md, /run-abcdef12|task-p/);

  // A second occurrence — a different run, a different item — is the same node.
  const again = await flakeDeps(cfg, home, { node: "task-q", run: "run-99999999" }).fileFlakeItem(call);
  assert.deepStrictEqual([again.ok, again.id, again.existing], [true, first.id, true], "one issue per flaky file, however many runs trip over it");
  assert.strictEqual(fs.readdirSync(path.join(home, "nodes")).length, 1);

  // A different file is a different flake.
  const other = await deps.fileFlakeItem({ ...call, file: "test/dispatch-runs.test.js", files: ["test/dispatch-runs.test.js"] });
  assert.notStrictEqual(other.id, first.id);
  assert.strictEqual(fs.readdirSync(path.join(home, "nodes")).length, 2);

  // …and the COMPANIONS are not part of the identity: the same file failing
  // beside a different set, in a different order, is the same flake. Keying on
  // the set would have minted a third node here and a fourth next time the
  // suite's scheduling shuffled.
  const beside = await deps.fileFlakeItem({ ...call, file: "test/codex-dispatch.test.js", files: ["test/dispatch-runs.test.js", "test/codex-dispatch.test.js"] });
  assert.deepStrictEqual([beside.ok, beside.id, beside.existing], [true, first.id, true], "the file is the key; what it failed beside is context");
  assert.strictEqual(fs.readdirSync(path.join(home, "nodes")).length, 2);
  fs.rmSync(home, { recursive: true, force: true });
});

// The read behind F10/F14: a gate fact whose write door reported the id
// already OCCUPIED did not land this markdown, so BOTH of what follows are
// questions only a read answers — is the node under that deterministic id
// this record at all, and which of the occurrence edges it was carrying are
// on it. Three answers, and "could not look" is its own — never collapsed
// into "names nothing".
test("makeGateDeps reads back an already-occupied fact id — its verdict, its TYPED edges — and a read it could not make settles nothing", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-fact-edges-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const deps = flakeDeps(cfg, home);
  const fact = (title, edges) =>
    ["---", "id: art-gate-occupied", "type: artifact", `title: ${title}`, "summary: s", "date: 2026-09-05", "edges:", ...edges, "---", "", "body", ""].join("\n");
  const occupant = fact("Gate acceptance — failed on task-demo", [
    "  - {type: relates-to, to: task-p}",
    "  - {type: relates-to, to: issue-flake-one}",
    // A NON-occurrence edge at the same issue: it names it, it does not
    // record an occurrence of it (F14).
    "  - {type: mentions, to: issue-flake-two}",
  ]);
  fs.writeFileSync(path.join(home, "nodes", "art-gate-occupied.md"), occupant);

  // The occupant IS this record — same verdict, same item — and its edges come
  // back TYPED, so the runner can tell the occurrence from the mention.
  assert.deepStrictEqual(await deps.readFact({ id: "art-gate-occupied", markdown: occupant }), {
    ok: true,
    same: true,
    edges: [
      { type: "relates-to", to: "task-p" },
      { type: "relates-to", to: "issue-flake-one" },
      { type: "mentions", to: "issue-flake-two" },
    ],
  });

  // Same id, a DIFFERENT verdict under it: the check-then-write race. This
  // markdown did not land and the graph says something else about this gate
  // run, so the record is not ours to claim.
  const mine = fact("Gate acceptance — passed on task-demo", ["  - {type: relates-to, to: task-p}"]);
  assert.strictEqual((await deps.readFact({ id: "art-gate-occupied", markdown: mine })).same, false, "a different verdict under our id is not our record");

  // Absent: the write said the id was taken and the read says it is not there,
  // which can only mean it was removed in between — either way no node on this
  // graph carries this record or the edge, so the debt is owed, not unknown.
  assert.deepStrictEqual(await deps.readFact({ id: "art-gate-missing", markdown: mine }), { ok: true, same: false, edges: [] });

  // Unreadable: neither answer. The runner leaves the occurrence owed rather
  // than assuming a node it could not open already records it.
  fs.mkdirSync(path.join(home, "nodes", "art-gate-unreadable.md"));
  const blind = await deps.readFact({ id: "art-gate-unreadable", markdown: mine });
  assert.strictEqual(blind.ok, false, "an I/O fault is not an absence");
  fs.rmSync(home, { recursive: true, force: true });
});

// The paying half of the occurrence debt (F13): the door that writes ONE
// occurrence edge onto a fact whose own write found the id already taken. It
// is the same add_edge micro-mutation `spor edge` uses, so what matters here
// is that it is idempotent (a second payer cannot double-count an occurrence)
// and that it REFUSES rather than writing something dangling.
test("makeGateDeps pays a flake occurrence edge onto an existing fact — idempotently, and never at a target that is not there", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-link-fact-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const deps = flakeDeps(cfg, home);
  const node = (id, type, extra = []) =>
    fs.writeFileSync(
      path.join(home, "nodes", `${id}.md`),
      ["---", `id: ${id}`, `type: ${type}`, `title: ${id}`, `summary: ${id}`, "date: 2026-09-05", ...extra, "---", "", "body", ""].join("\n")
    );
  node("art-gate-fact", "artifact", ["edges:", "  - {type: relates-to, to: task-p}"]);
  node("task-p", "task", ["status: open"]);
  node("issue-flake-one", "issue", ["status: open"]);
  const read = () => fs.readFileSync(path.join(home, "nodes", "art-gate-fact.md"), "utf8");

  const beforePayment = read();
  const paid = await deps.linkFact({ id: "art-gate-fact", type: "relates-to", to: "issue-flake-one" });
  assert.strictEqual(paid.ok, false);
  assert.match(paid.reason, /atomic graph mutation/);
  assert.strictEqual(read(), beforePayment, "fresh local refusal changes no node bytes");
  assert.doesNotMatch(read(), /relates-to, to: issue-flake-one/);
  // Seed an existing historical receipt; replay may acknowledge it even when
  // fresh local payments cannot be made atomically.
  fs.writeFileSync(path.join(home, "nodes", "art-gate-fact.md"), read().replace("edges:\n", "edges:\n  - {type: relates-to, to: issue-flake-one}\n"));

  // Again: the same occurrence, including after its target was settled.
  node("issue-flake-one", "issue", ["status: resolved"]);
  assert.strictEqual((await deps.linkFact({ id: "art-gate-fact", type: "relates-to", to: "issue-flake-one" })).ok, true);
  assert.strictEqual((read().match(/relates-to, to: issue-flake-one/g) || []).length, 1, "one occurrence, one edge, however many payers");

  // A target that is not on the graph is a REFUSAL: an occurrence edge
  // pointing at nothing is worse than one still owed, and the runner reports
  // the debt as owed on exactly this answer.
  const dangling = await deps.linkFact({ id: "art-gate-fact", type: "relates-to", to: "issue-flake-gone" });
  assert.strictEqual(dangling.ok, false);
  assert.match(dangling.reason, /does not exist/);
  // …and so is a fact that is not there to carry it.
  assert.strictEqual((await deps.linkFact({ id: "art-gate-missing", type: "relates-to", to: "issue-flake-one" })).ok, false);
  assert.doesNotMatch(read(), /issue-flake-gone/);
  fs.rmSync(home, { recursive: true, force: true });
});

// The convergent id outlives its fix, so the SAME id can be sitting there
// closed when the file flakes again a month later. Attaching a fresh occurrence
// to a settled node is no signal at all — nothing resurfaces it and nobody
// triages it — so the filing reconciles against the settled state instead of
// adopting the id on the strength of its name.
test("a flake whose issue is already SETTLED climbs to a recurrence rung rather than linking finished work", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-flake-settled-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const deps = flakeDeps(cfg, home);
  const call = { gate: { id: "acceptance" }, files: ["test/codex-dispatch.test.js"], command: "npm test", isolate: "node --test 'test/codex-dispatch.test.js'" };
  const first = await deps.fileFlakeItem(call);
  const file = path.join(home, "nodes", `${first.id}.md`);

  // Still open: the same flake converges, exactly as above.
  assert.deepStrictEqual((await deps.fileFlakeItem(call)).id, first.id);

  // Somebody fixed it and closed the issue. The next occurrence is a NEW one.
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^date: /m, "status: resolved\ndate: "));
  const recur = await deps.fileFlakeItem(call);
  assert.strictEqual(recur.ok, true, recur.reason);
  assert.strictEqual(recur.id, `${first.id}-r2`, "the recurrence gets its own live issue");
  const md = fs.readFileSync(path.join(home, "nodes", `${recur.id}.md`), "utf8");
  assert.match(md, new RegExp(`- \\{type: relates-to, to: ${first.id}\\}`), "which points back at the one that was closed");
  assert.match(md, /This is a RECURRENCE/);
  assert.match(md, /already settled \(status: resolved\)/);
  // …and converges there while IT is live.
  assert.deepStrictEqual((await deps.fileFlakeItem(call)).id, recur.id);

  // A file that has been closed and reopened past every rung is not a
  // convergence problem any more: the filing refuses, which the runner turns
  // into a charged failure and a person.
  fs.writeFileSync(path.join(home, "nodes", `${recur.id}.md`), fs.readFileSync(path.join(home, "nodes", `${recur.id}.md`), "utf8").replace(/^date: /m, "status: resolved\ndate: "));
  for (const rung of [3, 4]) {
    const r = await deps.fileFlakeItem(call);
    assert.strictEqual(r.id, `${first.id}-r${rung}`);
    const f = path.join(home, "nodes", `${r.id}.md`);
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/^date: /m, "status: resolved\ndate: "));
  }
  const exhausted = await deps.fileFlakeItem(call);
  assert.strictEqual(exhausted.ok, false);
  assert.match(exhausted.reason, /every candidate id for this flake .* is already settled/);
  fs.rmSync(home, { recursive: true, force: true });
});

// The reconciliation above only holds while the read that drives it actually
// HAPPENS. A null from the graph is two different answers — "no such node" and
// "could not look" — and treating the second as the first sends the filing to
// its write door, whose success means "the id is occupied" as readily as "I
// created it" (`if_exists: skip` remotely, identical-content adoption locally).
// So an unreadable occupant must settle nothing: not absence, not liveness, not
// settledness.
test("an occupant the graph could not READ is never adopted — the filing refuses instead, and writes nothing", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-flake-unread-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const hits = [];
  const srv = http.createServer((req, res) => {
    hits.push(`${req.method} ${req.url.split("?")[0]}`);
    // Drain the body before answering, so a regression that DOES write fails
    // on the assertion below instead of stalling on a half-sent request.
    req.resume();
    req.on("end", () => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "boom", message: "the graph is down" } }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_SERVER: url, SPOR_TOKEN: "t" } });
  const r = await flakeDeps(cfg, home).fileFlakeItem({
    gate: { id: "acceptance" }, files: ["test/codex-dispatch.test.js"], command: "npm test", isolate: "node --test 'test/codex-dispatch.test.js'",
  });
  assert.strictEqual(r.ok, false, "an unread occupant is not a filing");
  assert.match(r.reason, /could not be read.*whether it is still live could not be decided/);
  assert.deepStrictEqual(hits, ["GET /v1/nodes/issue-flake-test-codex-dispatch-test-js-" + hits[0].split("-").pop()], "one read…");
  assert.strictEqual(hits.length, 1, "…and no write attempted on the strength of a question the read left open");
  await new Promise((r2) => srv.close(r2));
  fs.rmSync(home, { recursive: true, force: true });
});

// The check-then-write RACE, in the mode where it is real: two workers trip
// over the same flaky file at once, both read the id as free, and the loser's
// write comes back `skipped`. A skip is not a write — this markdown did not
// land — so the loser reads the id back and the same live/settled rule decides,
// rather than reporting a filing for whatever is actually there.
test("a write the door reports as SKIPPED is read back, not adopted — a settled occupant still climbs a rung", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-flake-race-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const node = (id, status) => [
    "---", `id: ${id}`, "type: issue", `status: ${status}`, "date: 2026-09-04",
    "title: Flaky under the acceptance gate", "summary: it flakes", "---", "", "body",
  ].join("\n");
  // The occupant appears between the read and the write, the way a second
  // worker's filing would: absent on the first GET, present on the re-read.
  const run = async (statusOnReread) => {
    const hits = [];
    let base = "";
    const srv = http.createServer((req, res) => {
      const p = req.url.split("?")[0];
      const id = decodeURIComponent(p.replace("/v1/nodes/", ""));
      hits.push(`${req.method} ${req.method === "POST" ? "" : id}`.trim());
      if (req.method === "GET") {
        base = base || id;
        const seenBefore = hits.filter((h) => h === `GET ${id}`).length > 1;
        if (id === base && seenBefore) {
          res.writeHead(200, { "content-type": "application/json" });
          return res.end(JSON.stringify({ raw: node(id, statusOnReread) }));
        }
        res.writeHead(404, { "content-type": "application/json" });
        return res.end(JSON.stringify({ error: { code: "not_found", message: "no" } }));
      }
      let body = "";
      req.on("data", (c) => { body += c; });
      req.on("end", () => {
        const id2 = /^id: (\S+)$/m.exec(JSON.parse(body).nodes[0].node)[1];
        res.writeHead(200, { "content-type": "application/json" });
        // The FIRST write loses the race; a later rung's write is this
        // worker's own and creates.
        res.end(JSON.stringify({ results: [{ status: id2 === base ? "skipped" : "created" }] }));
      });
    });
    await new Promise((r) => srv.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${srv.address().port}`;
    const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_SERVER: url, SPOR_TOKEN: "t" } });
    const r = await flakeDeps(cfg, home).fileFlakeItem({
      gate: { id: "acceptance" }, files: ["test/codex-dispatch.test.js"], command: "npm test", isolate: "node --test 'test/codex-dispatch.test.js'",
    });
    await new Promise((r2) => srv.close(r2));
    return { r, hits, base };
  };

  // The winner's node is RESOLVED — an occurrence hung on it resurfaces to
  // nobody, so this occurrence gets its own live rung.
  const settled = await run("resolved");
  assert.strictEqual(settled.r.ok, true, settled.r.reason);
  assert.strictEqual(settled.r.id, `${settled.base}-r2`, "the skip was read back, found settled, and climbed");
  assert.deepStrictEqual(
    settled.hits,
    [`GET ${settled.base}`, "POST", `GET ${settled.base}`, `GET ${settled.base}`, `GET ${settled.base}-r2`, "POST"],
    "read, lost the race, re-read, then filed the recurrence"
  );

  // The winner's node is LIVE — the same flake, so it is linked and nothing
  // new is minted.
  const live = await run("open");
  assert.deepStrictEqual([live.r.ok, live.r.id, live.r.existing], [true, live.base, true]);
  assert.deepStrictEqual(live.hits, [`GET ${live.base}`, "POST", `GET ${live.base}`, `GET ${live.base}`], "linked the live occupant — no second write");
  fs.rmSync(home, { recursive: true, force: true });
});

// The flake-occurrence edge is a DEBT, and the rescue lane is where it used to
// be dropped (F9, the residual of F7). A charged off-diff pass files real
// issues; the fact that names them is what gives each its occurrence. When the
// pre-rescue fact write fails and the worker dies, the pipeline is resumed from
// the durable rescue entry — and that entry carried no flake at all, so the
// escalation fact was written naming none of the issues the pass had created.
test("a charged off-diff pass hands its flake filings to the rescue entry, and a RESUMED escalation pays the edge the failed fact write owed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-flake-rescue-"));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  fs.writeFileSync(path.join(dir, "test", "dispatch-runs.test.js"), 'const assert = require("node:assert");\n');
  const output = [
    "✖ the launch handshake (40001.2ms)",
    "      at TestContext.<anonymous> (test/codex-dispatch.test.js:120:5)",
    "✖ the run record (2.1ms)",
    "      at TestContext.<anonymous> (test/dispatch-runs.test.js:44:5)",
  ].join("\n");
  const factory = factoryOf({
    ...BASE,
    gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }],
    rescue: RESCUE,
  });
  // Worker A: both files pass alone, but the SECOND filing is refused — so the
  // suite failure is charged with file 1's issue already minted — and every
  // fact write fails, which is exactly the write that owed that issue its edge.
  const states = [];
  const a = withRescue(
    treeFakes({
      dir,
      changed: ["lib/kernel/queue.js"],
      run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output }),
      writes: "refuse",
    })
  );
  a.deps.fileFlakeItem = async (args) => {
    a.seen.flakes.push(args);
    return args.file === "test/dispatch-runs.test.js" ? { ok: false, reason: "the graph refused the write" } : { ok: true, id: "issue-flake-one" };
  };
  a.deps.saveRescueState = async ({ rescues }) => states.push(JSON.parse(JSON.stringify(rescues)));
  let progress;
  a.deps.saveGateProgress = async ({ progress: p }) => { progress = JSON.parse(JSON.stringify(p)); };
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps })).state, "interrupted");
  assert.deepStrictEqual(states, [], "no rescue launches while occurrence evidence is unpaid");
  // Legacy rescue records remain resumable: older clients could already have
  // launched their rescue with exactly this unpaid outcome.
  const entry = { n: 1, gate: "acceptance", ...progress.evidence.outcome, fact: null, seed: {} };
  assert.strictEqual(entry.fact, null, "the pre-rescue fact write did not land, so the edge is still owed");
  assert.deepStrictEqual(entry.flake.issues, ["issue-flake-one"], "…and the entry carries the filing that is owed it");
  assert.deepStrictEqual(entry.flake.files, ["test/codex-dispatch.test.js", "test/dispatch-runs.test.js"]);

  // Worker B resumes that entry with its rescue already settled as unrun, so
  // the carried refusal escalates without re-judging anything: the ONLY fact
  // this pipeline ever writes is the escalation's, and it must carry the edge.
  const b = withRescue(fakes({ changed: ["lib/kernel/queue.js"] }));
  b.deps.loadRescueState = async () => [{ ...JSON.parse(JSON.stringify(entry)), done: true, error: "not satisfiable" }];
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(res.state, "failed", "a partial filing is still a charged failure and a person");
  assert.deepStrictEqual(b.seen.suites, [], "nothing is re-judged: the refusal it was handed is what escalates");
  const escalation = b.seen.facts.find((f) => /^art-gate-/.test(f.id)).markdown;
  assert.match(escalation, /- \{type: relates-to, to: issue-flake-one\}/, "the resumed escalation pays the edge the failed fact write owed");
  assert.match(escalation, /Off-diff flake: test\/codex-dispatch\.test\.js, test\/dispatch-runs\.test\.js failed the whole-suite run and passed alone on the same tree, filed as issue-flake-one/);

  // …and it pays it ONCE. Same entry, but this time the pre-rescue fact DID
  // land with those edges on it — which the entry says PER ISSUE, in the same
  // stamp as the fact id, because the pipeline observed that write create the
  // node. An occurrence is one edge, so the escalation names the issue in
  // prose and does not link it a second time.
  const c = withRescue(fakes({ changed: ["lib/kernel/queue.js"] }));
  const paidEntry = {
    ...JSON.parse(JSON.stringify(entry)),
    fact: "art-gate-acceptance-demo-abcdef12-cafe",
    flake: { ...JSON.parse(JSON.stringify(entry.flake)), linked: ["issue-flake-one"], linkedBy: "art-gate-acceptance-demo-abcdef12-cafe" },
    done: true,
    error: "not satisfiable",
  };
  c.deps.loadRescueState = async () => [paidEntry];
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c.deps })).state, "failed");
  const paid = c.seen.facts.find((f) => /^art-gate-/.test(f.id)).markdown;
  assert.doesNotMatch(paid, /relates-to, to: issue-flake-one/, "one occurrence, one edge — the fact that recorded this refusal already linked it");
  assert.match(paid, /That occurrence is already recorded on art-gate-acceptance-demo-abcdef12-cafe, so this fact names the issue\(s\) without linking them a second time\./);

  // F11: a fact ID is not a landed edge. The same entry with the fact id but
  // NO record of what it linked — an entry stamped by a client from before the
  // per-issue discharge state existed, or one whose write door reported an id
  // that was already occupied — reads the debt as OWED and pays it. Adopting
  // `fact` as proof would suppress the only edge the issue will ever get.
  const d = withRescue(fakes({ changed: ["lib/kernel/queue.js"] }));
  d.deps.loadRescueState = async () => [{ ...JSON.parse(JSON.stringify(entry)), fact: "art-gate-acceptance-demo-abcdef12-cafe", done: true, error: "not satisfiable" }];
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: d.deps })).state, "failed");
  assert.match(
    d.seen.facts.find((f) => /^art-gate-/.test(f.id)).markdown,
    /- \{type: relates-to, to: issue-flake-one\}/,
    "an unrecorded discharge is an owed one — the escalation pays it rather than trusting the id"
  );
  fs.rmSync(dir, { recursive: true, force: true });
});

// F12 (the uninterrupted twin of the resume above) and F10 (what a write door
// that reports an occupied id actually proves). One pipeline, one occurrence:
// the pre-rescue fact links the flake issue, the rescue cannot be dispatched,
// and the escalation fact that follows immediately must NOT link it again.
test("a charged off-diff pass whose rescue cannot be dispatched links its flake issue ONCE, and an occupied fact id is read back before its edges count as written", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-flake-once-"));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  fs.writeFileSync(path.join(dir, "test", "dispatch-runs.test.js"), 'const assert = require("node:assert");\n');
  const output = [
    "✖ the launch handshake (40001.2ms)",
    "      at TestContext.<anonymous> (test/codex-dispatch.test.js:120:5)",
    "✖ the run record (2.1ms)",
    "      at TestContext.<anonymous> (test/dispatch-runs.test.js:44:5)",
  ].join("\n");
  const factory = factoryOf({
    ...BASE,
    gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }],
    rescue: RESCUE,
  });
  // Both files pass alone, but the SECOND filing is refused — so the suite
  // failure is CHARGED with file 1's issue already minted, which is the
  // outcome that carries a flake payload into the rescue lane.
  const mk = () => {
    const f = withRescue(
      treeFakes({ dir, changed: ["lib/kernel/queue.js"], run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output }) })
    );
    f.deps.fileFlakeItem = async ({ file }) =>
      file === "test/dispatch-runs.test.js" ? { ok: false, reason: "the graph refused the write" } : { ok: true, id: "issue-flake-one" };
    f.deps.rescue = async () => ({ ok: false, reason: "no lane profile is satisfiable on this box" });
    return f;
  };
  const edgesTo = (md) => (md.match(/relates-to, to: issue-flake-one/g) || []).length;

  // The ordinary path: the pre-rescue write CREATES the fact, so the edge is
  // on it, and the escalation fact names the issue without linking it again.
  const a = mk();
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps })).state, "failed");
  const gateFacts = a.seen.facts.filter((f) => /^art-gate-/.test(f.id));
  assert.strictEqual(gateFacts.length, 2, "the pre-rescue fact and the escalation's");
  assert.deepStrictEqual(gateFacts.map((f) => edgesTo(f.markdown)), [1, 0], "one occurrence, one edge");
  assert.match(gateFacts[1].markdown, /That occurrence is already recorded on /);

  // The write door reports the id ALREADY OCCUPIED — which is not this
  // markdown landing, so BOTH whether that record is ours and what it names
  // are questions only a read answers. Here it is ours and it names the issue
  // with the occurrence edge: the debt is discharged, and the escalation does
  // not link it a second time.
  const occupied = (f, seen) => {
    f.deps.recordFact = async ({ id, markdown }) => (f.seen.facts.push({ id, markdown }), { ok: true, id, existing: true });
    f.deps.readFact = async ({ id }) => (f.seen.reads = (f.seen.reads || 0) + 1, seen(id));
    return f;
  };
  const b = occupied(mk(), () => ({ ok: true, same: true, edges: [{ type: "relates-to", to: "task-demo" }, { type: "relates-to", to: "issue-flake-one" }] }));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.deepStrictEqual(b.seen.facts.filter((f) => /^art-gate-/.test(f.id)).map((f) => edgesTo(f.markdown)), [1, 0]);

  // F14: the occupant NAMES the issue, but not with the occurrence edge — a
  // `mentions` says the fact talks about it, the `relates-to` is what counts
  // as an occurrence of it. Erasing the type let the mention discharge a debt
  // no fact had recorded, so the issue's occurrence count silently lost one.
  const b2 = occupied(mk(), () => ({ ok: true, same: true, edges: [{ type: "mentions", to: "issue-flake-one" }] }));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b2.deps });
  assert.deepStrictEqual(
    b2.seen.facts.filter((f) => /^art-gate-/.test(f.id)).map((f) => edgesTo(f.markdown)),
    [1],
    "a mention is not an occurrence — unpaid evidence interrupts before escalation"
  );

  // Same, but the occupant does NOT name it at all — an earlier incarnation of
  // this pipeline whose filing had failed. The debt is still owed, so the
  // escalation's fact pays it.
  const c = occupied(mk(), () => ({ ok: true, same: true, edges: [{ type: "relates-to", to: "task-demo" }] }));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c.deps });
  assert.deepStrictEqual(c.seen.facts.filter((f) => /^art-gate-/.test(f.id)).map((f) => edgesTo(f.markdown)), [1], "unpaid evidence interrupts before a second fact");

  // F10, durable row (c) — the check-then-write race: the id is occupied by a
  // DIFFERENT record (another actor wrote this gate run's fact between our
  // check and our write). This markdown did not land, so the verdict is not
  // reported as recorded — the run's gate result carries no fact id — and
  // nothing about that stranger's node discharges our occurrence.
  const c2 = occupied(mk(), () => ({ ok: true, same: false, edges: [{ type: "relates-to", to: "issue-flake-one" }] }));
  const raced = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c2.deps });
  assert.deepStrictEqual(c2.seen.facts.filter((f) => /^art-gate-/.test(f.id)).map((f) => edgesTo(f.markdown)), [1], "a stranger's verdict under our id settles nothing");
  assert.deepStrictEqual(raced.gates.map((g) => g.fact), [null], "neither record that did not land is reported as one");
  assert.deepStrictEqual(raced.facts, [], "and it is not offered to the rescue as an anchor");

  // And a read that could not be MADE settles nothing: an unconfirmed edge
  // stays owed. An extra edge overcounts one occurrence; a missing one leaves
  // an issue no fact names at all.
  const d = occupied(mk(), () => ({ ok: false, reason: "the graph could not be reached" }));
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps: d.deps });
  assert.deepStrictEqual(d.seen.facts.filter((f) => /^art-gate-/.test(f.id)).map((f) => edgesTo(f.markdown)), [1], "unknown is owed, never assumed paid");
  fs.rmSync(dir, { recursive: true, force: true });
});

// F13: an occupied fact id whose occupant does not carry the occurrence is a
// debt with nowhere left to go on a PASSING gate or a final refusal — there is
// no later fact of that pass to pay it. So it is paid where it is discovered,
// straight onto the fact that IS there, through the idempotent add_edge door.
test("an occurrence edge the fact's own write could not carry is paid onto that fact directly, and stays owed when that payment fails", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-flake-pay-"));
  fs.mkdirSync(path.join(dir, "test"), { recursive: true });
  fs.writeFileSync(path.join(dir, "test", "codex-dispatch.test.js"), 'const assert = require("node:assert");\n');
  const output = ["✖ the launch handshake (40001.2ms)", "      at TestContext.<anonymous> (test/codex-dispatch.test.js:120:5)"].join("\n");
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const mk = () => {
    const f = treeFakes({ dir, changed: ["lib/kernel/queue.js"], run: (attempt, command) => (command ? { ok: true } : { ok: false, code: 1, output }) });
    f.deps.fileFlakeItem = async () => ({ ok: true, id: "issue-flake-one" });
    // The occupant is this record — same verdict — but was written before the
    // filing landed, so it does not carry the occurrence.
    f.deps.recordFact = async ({ id, markdown }) => (f.seen.facts.push({ id, markdown }), { ok: true, id, existing: true });
    f.deps.readFact = async () => ({ ok: true, same: true, edges: [{ type: "relates-to", to: "task-demo" }] });
    return f;
  };

  // The gate PASSES on the off-diff flake, so this is the last fact of the
  // pass: with no direct payment the occurrence would sink here forever.
  const a = mk();
  a.seen.links = [];
  a.deps.linkFact = async ({ id, type, to }) => (a.seen.links.push({ id, type, to }), { ok: true, id });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps })).state, "passed");
  assert.deepStrictEqual(a.seen.links.map((l) => [l.type, l.to]), [["relates-to", "issue-flake-one"]], "the occurrence is written onto the fact that is there");
  assert.match(a.seen.links[0].id, /^art-gate-acceptance-/);

  // A payment that did not land pays nothing (durable row (a)): the debt is
  // reported owed rather than recorded as discharged, so a later fact of this
  // item still pays it.
  const b = mk();
  b.seen.links = [];
  b.deps.linkFact = async ({ id, type, to }) => (b.seen.links.push({ id, type, to }), { ok: false, reason: "the graph could not be reached" });
  const logs = [];
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps, log: (m) => logs.push(m) })).state, "interrupted");
  assert.strictEqual(b.seen.links.length, 1, "it was attempted");
  assert.ok(logs.some((m) => /could not be linked onto .* stays owed/.test(m)), "and its failure is said out loud, not swallowed");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("unpaid flake evidence survives a process restart without rerunning commands or spending rescue", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-debt-resume-"));
  fs.mkdirSync(path.join(dir, "test"));
  fs.writeFileSync(path.join(dir, "test", "off.test.js"), 'require("node:assert");\n');
  const journal = path.join(dir, "progress.json");
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }], rescue: RESCUE });
  factory.implementation = {};
  let currentCandidate = "cand-original";
  const factCandidates = [];
  let writable = false;
  let failFactCreate = true;
  let failReceipt = false;
  const remoteOrigin = (server, org) => ({ mode: () => "remote", server: () => server, token: () => `credential-${org}`, tenant: () => ({ org }) });
  const originalCfg = remoteOrigin("https://graph-a.example", "team-a");
  let currentCfg = originalCfg;
  const facts = new Map();
  const edges = new Set();
  const worker = () => {
    const f = withRescue(treeFakes({ dir, changed: ["lib/x.js"], run: (n, command) => command ? { ok: true } : { ok: false, code: 1, output: "✖ flakes\n at TestContext.<anonymous> (test/off.test.js:4:2)" } }));
    f.deps.fileFlakeItem = async () => ({ ok: true, id: "issue-flake-one" });
    f.deps.pinCandidate = async () => ({ ok: true, candidate: { candidate_id: currentCandidate, reference: { verified_at: "2026-09-06" } } });
    f.deps.evidenceOrigin = () => sporCli.attestationGraphOrigin(currentCfg);
    f.deps.acceptsEvidenceOrigin = (origin) => sporCli.attestationOriginMatches(currentCfg, origin);
    f.deps.checkEvidenceOrigins = () => {
      const progress = fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, "utf8")) : null;
      return { ok: !progress || !progress.evidence || sporCli.attestationOriginMatches(currentCfg, progress.evidence.origin) };
    };
    f.deps.loadGateProgress = async () => fs.existsSync(journal) ? JSON.parse(fs.readFileSync(journal, "utf8")) : null;
    f.deps.saveGateProgress = async ({ progress }) => {
      if (failReceipt && progress.evidence && progress.evidence.complete) throw new Error("process lost before receipt save");
      fs.writeFileSync(journal, JSON.stringify(progress));
    };
    f.deps.recordFact = async ({ id, markdown, candidate_id, head }) => {
      factCandidates.push({ candidate_id, head });
      if (failFactCreate) return { ok: false, reason: "graph write unavailable" };
      const existing = facts.has(id);
      facts.set(id, markdown);
      return { ok: true, id, existing, linked: [] };
    };
    f.deps.readFact = async () => ({ ok: true, same: true, edges: [...edges].map((to) => ({ type: "relates-to", to })) });
    f.deps.linkFact = async ({ to }) => { if (!writable) return { ok: false, reason: "offline" }; edges.add(to); return { ok: true }; };
    return f;
  };
  const a = worker();
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps })).state, "interrupted");
  const debt = JSON.parse(fs.readFileSync(journal, "utf8"));
  assert.deepStrictEqual(debt.evidence.outcome.flake.issues, ["issue-flake-one"]);
  assert.strictEqual(debt.evidence.complete, false);
  assert.strictEqual(debt.evidence.candidate_id, "cand-original");
  currentCandidate = "cand-repin-tip";
  assert.strictEqual(a.seen.fixes.length, 0);
  assert.strictEqual(facts.size, 0, "the refused fact write did not discard its debt");
  const savedBytes = fs.readFileSync(journal, "utf8");
  for (const cfg of [remoteOrigin("https://graph-b.example", "team-a"), remoteOrigin("https://graph-a.example", "team-b"), { mode: () => "local", nodesDir: () => dir }]) {
    currentCfg = cfg;
    const other = worker();
    assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: other.deps })).state, "interrupted");
    assert.deepStrictEqual(other.seen.suites, []);
    assert.strictEqual(other.seen.reads, 0, "origin refusal precedes candidate pinning and dirty-tree recovery");
    assert.strictEqual(fs.readFileSync(journal, "utf8"), savedBytes, "origin refusal preserves the original obligation");
    assert.strictEqual(facts.size, 0);
  }
  currentCfg = originalCfg;
  const unbound = JSON.parse(savedBytes);
  delete unbound.evidence.origin;
  fs.writeFileSync(journal, JSON.stringify(unbound));
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: worker().deps })).state, "interrupted");
  assert.strictEqual(facts.size, 0, "an unbound legacy debt cannot be inferred to belong here");
  fs.writeFileSync(journal, savedBytes);
  failFactCreate = false;
  const edgeFailure = worker();
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: edgeFailure.deps })).state, "interrupted");
  assert.deepStrictEqual(edgeFailure.seen.suites, []);
  const originalFact = [...facts.keys()][0];
  writable = true;
  failReceipt = true;
  const crash = worker();
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: crash.deps })).state, "interrupted");
  assert.strictEqual(edges.size, 1, "the graph payment landed before its receipt save failed");
  assert.strictEqual(JSON.parse(fs.readFileSync(journal, "utf8")).evidence.complete, undefined);
  failReceipt = false;
  const b = worker();
  const resumed = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(resumed.state, "passed");
  assert.deepStrictEqual(b.seen.suites, [], "replay the exact evidence, never rerun the suite");
  assert.deepStrictEqual([...facts.keys()], [originalFact]);
  assert.strictEqual(edges.size, 1);
  assert.ok(factCandidates.every((entry) => entry.candidate_id === "cand-original" && entry.head === debt.evidence.change.head), "replayed evidence carries its original candidate and commit, never the current pin");
  const c = worker();
  c.deps.recordFact = async () => { throw new Error("completed evidence should not be rewritten"); };
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: c.deps })).state, "passed");
  assert.deepStrictEqual(c.seen.suites, []);
  assert.strictEqual(edges.size, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a first flake intent journal write failure stops before any graph publication", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-debt-save-"));
  fs.mkdirSync(path.join(dir, "test"));
  fs.writeFileSync(path.join(dir, "test", "off.test.js"), 'require("node:assert");\n');
  const f = treeFakes({ dir, changed: ["lib/x.js"], run: (n, command) => command ? { ok: true } : { ok: false, code: 1, output: "✖ flakes\n at TestContext.<anonymous> (test/off.test.js:4:2)" } });
  f.deps.saveGateProgress = async ({ progress }) => { if (progress.filingIntent) throw new Error("disk full"); };
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps })).state, "interrupted");
  assert.deepStrictEqual(f.seen.facts, [], "no graph payment is attempted without a durable obligation");
  assert.deepStrictEqual(f.seen.flakes, [], "the initial issue filing also waits for the durable intent");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("settlement after flake selection routes payment to a live recurrence and recovers its historical receipt", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-debt-settled-"));
  fs.mkdirSync(path.join(home, "nodes"));
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const send = (status, json) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
      const id = decodeURIComponent(req.url.split("/")[3] || "");
      const file = path.join(home, "nodes", `${id}.md`);
      if (req.method === "GET") {
        if (!fs.existsSync(file)) return send(404, {});
        return send(200, { raw: fs.readFileSync(file, "utf8") });
      }
      const payload = JSON.parse(body);
      if (req.url === "/v1/nodes") {
        const raw = payload.nodes[0].node;
        const putId = /^id: (\S+)$/m.exec(raw)[1];
        const dest = path.join(home, "nodes", `${putId}.md`);
        const existing = fs.existsSync(dest);
        if (!existing) fs.writeFileSync(dest, raw);
        return send(200, { results: [{ status: existing ? "skipped" : "created" }] });
      }
      assert.match(req.url, /\/edges\/live$/);
      const edge = `  - {type: ${payload.type}, to: ${payload.to}}`;
      const raw = fs.readFileSync(file, "utf8");
      if (raw.split("\n").includes(edge)) return send(200, { status: "skipped", target_guard: "live" });
      const target = fs.readFileSync(path.join(home, "nodes", `${payload.to}.md`), "utf8");
      if (/^status: resolved$/m.test(target)) return send(409, { error: { code: "target_not_live", message: "target settled" } });
      fs.writeFileSync(file, raw.replace("edges:\n", `edges:\n${edge}\n`));
      return send(200, { status: "updated", target_guard: "live" });
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_SERVER: `http://127.0.0.1:${server.address().port}`, SPOR_TOKEN: "fake" } });
  const deps = flakeDeps(cfg, home);
  const call = { gate: { id: "acceptance", command: "npm test", isolate: "node --test {files}" }, file: "test/off.test.js", files: ["test/off.test.js"] };
  const selected = await deps.fileFlakeItem({ ...call, command: call.gate.command, isolate: call.gate.isolate });
  assert.ok(selected.ok);
  const fact = gateRunner.buildGateFact({ gate: call.gate, nodeId: "task-p", runId: "run-abcdef12", project: "demo", verdict: "passed", detail: "isolated green", factory: "factory-demo", flake: { files: call.files, issues: [selected.id] } });
  assert.strictEqual((await deps.recordFact({ ...fact, flakeIssues: [selected.id] })).ok, false);
  assert.strictEqual(fs.existsSync(path.join(home, "nodes", `${fact.id}.md`)), false);
  assert.ok((await deps.recordFact({ ...fact, flakeIssues: [selected.id], origin: deps.evidenceOrigin() })).ok);
  const factPath = path.join(home, "nodes", `${fact.id}.md`);
  assert.doesNotMatch(fs.readFileSync(factPath, "utf8"), new RegExp(`relates-to, to: ${selected.id}\\}`), "fresh fact creation cannot bypass the live-target door");
  const settle = (id) => {
    const file = path.join(home, "nodes", `${id}.md`);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/^type: issue$/m, "type: issue\nstatus: resolved"));
  };
  settle(selected.id); // deterministic selection/payment interleaving
  const payment = { id: fact.id, type: "relates-to", to: selected.id, ...call, origin: deps.evidenceOrigin() };
  assert.ok((await deps.linkFact(payment)).ok);
  const recurrence = `${selected.id}-r2`;
  const raw = fs.readFileSync(factPath, "utf8");
  assert.match(raw, new RegExp(`relates-to, to: ${recurrence}\\}`));
  assert.doesNotMatch(raw, new RegExp(`relates-to, to: ${selected.id}\\}`));
  // A process died after that edge landed but before its progress save. A
  // later close must not turn replay into a second occurrence on rung 3.
  settle(recurrence);
  assert.ok((await deps.linkFact(payment)).ok);
  assert.strictEqual(fs.existsSync(path.join(home, "nodes", `${selected.id}-r3.md`)), false);
  assert.strictEqual(fs.readFileSync(factPath, "utf8"), raw);
  const reread = await deps.readFact({ ...fact, flakeIssues: [selected.id] });
  assert.strictEqual(reread.same, true, "recurrence edge is receipt metadata, the original evidence identity remains intact");
  assert.strictEqual((await deps.readFact({ ...fact, markdown: fact.markdown.replace("isolated green", "different evidence"), flakeIssues: [selected.id] })).same, false);
  fs.rmSync(home, { recursive: true, force: true });
});

test("remote occurrence payments demand an acknowledged atomic live-target guard", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-guard-protocol-"));
  let acknowledge = false;
  const bodies = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      assert.match(req.url, /\/edges\/live$/);
      bodies.push(JSON.parse(body));
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "updated", ...(acknowledge ? { target_guard: "live" } : {}) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_SERVER: `http://127.0.0.1:${server.address().port}`, SPOR_TOKEN: "fake" } });
    const deps = flakeDeps(cfg, home);
    assert.strictEqual((await deps.linkFact({ id: "art-gate-fact", type: "relates-to", to: "issue-flake-one" })).ok, false);
    acknowledge = true;
    assert.strictEqual((await deps.linkFact({ id: "art-gate-fact", type: "relates-to", to: "issue-flake-one" })).ok, true);
    assert.ok(bodies.every((body) => body.require_live_target === true));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test("a later gate fix changes the commit and requires a fresh human approval despite identical risk paths", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-human-head-"));
  fs.mkdirSync(path.join(home, "nodes"));
  const { loadConfig } = require("../lib/config.js");
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const h1 = "a".repeat(40), h2 = "b".repeat(40);
  const factory = factoryOf({ ...BASE, gates: [
    { id: "security", kind: "human", risk: ["touches:auth"], approval_timeout_ms: 1, poll_ms: 1 },
    { id: "suite", kind: "command", command: "test", reruns: 0, cycles: 1 },
  ] });
  let head = h1, suites = 0;
  const f = fakes({ suite: () => ({ ok: ++suites > 1, output: "first attempt requires a fix" }), fix: () => { head = h2; return { ok: true }; } });
  f.deps.changedPaths = async () => ({ ok: true, paths: ["lib/auth.js"], head, base: "c".repeat(40), trustedRef: "main", trustedSha: "c".repeat(40), branch: "candidate" });
  const real = sporCli.makeGateDeps(cfg, { entry: ITEM, factory, slug: null, log: () => {} });
  const approvals = [];
  f.deps.fileHumanItem = async (args) => {
    const filed = await real.fileHumanItem(args);
    assert.ok(filed.ok, filed.reason);
    approvals.push({ id: filed.id, head: args.head });
    if (args.head === h1) fs.writeFileSync(path.join(home, "nodes", "dec-first-approved.md"), `---\nid: dec-first-approved\ntype: decision\ntitle: Approved the first commit\nsummary: Approved the first candidate only.\nstatus: accepted\nedges:\n  - {type: resolves, to: ${filed.id}}\n---\n`);
    return filed;
  };
  f.deps.checkApproval = ({ id }) => sporCli.gateApprovalState(cfg, id);
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
  assert.equal(result.state, "blocked", JSON.stringify(result));
  assert.deepStrictEqual(approvals.map((a) => a.head), [h1, h2]);
  assert.notEqual(approvals[0].id, approvals[1].id);
  assert.match(fs.readFileSync(path.join(home, "nodes", `${approvals[1].id}.md`), "utf8"), new RegExp(h2));
  assert.equal((await sporCli.gateApprovalState(cfg, approvals[0].id)).state, "approved");
  assert.equal((await sporCli.gateApprovalState(cfg, approvals[1].id)).state, "pending");
});

test("a crash after flake issue filing resumes the saved classification even when a fresh suite would be green", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-intent-crash-"));
  fs.mkdirSync(path.join(dir, "test"));
  fs.writeFileSync(path.join(dir, "test", "off.test.js"), 'require("node:assert");\n');
  const file = path.join(dir, "progress.json");
  const issues = new Set();
  let crash = true;
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
  const worker = () => {
    const f = treeFakes({ dir, changed: ["lib/x.js"], run: (n, command) => !crash || command ? { ok: true } : { ok: false, code: 1, output: "✖ original failure\n at TestContext.<anonymous> (test/off.test.js:4:2)" } });
    f.deps.loadGateProgress = async () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    f.deps.saveGateProgress = async ({ progress }) => {
      if (crash && progress.filingIntent && progress.filingIntent.outcome) throw new Error("crash after issue write, before result save");
      fs.writeFileSync(file, JSON.stringify(progress));
    };
    f.deps.fileFlakeItem = async () => { issues.add("issue-flake-one"); return { ok: true, id: "issue-flake-one" }; };
    return f;
  };
  const a = worker();
  assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: a.deps })).state, "interrupted");
  assert.strictEqual(issues.size, 1, "the issue landed before the simulated crash");
  const intent = JSON.parse(fs.readFileSync(file, "utf8")).filingIntent;
  assert.match(intent.draft.firstFailure.output, /original failure/);
  assert.deepStrictEqual(intent.draft.isolation.files, ["test/off.test.js"]);
  assert.strictEqual(intent.outcome, undefined);
  crash = false;
  const b = worker();
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: b.deps });
  assert.strictEqual(result.state, "passed");
  assert.deepStrictEqual(b.seen.suites, [], "the later green suite cannot erase the classified occurrence");
  assert.strictEqual(issues.size, 1);
  assert.match(b.seen.facts[0].markdown, /original failure/);
  assert.match(b.seen.facts[0].markdown, /relates-to, to: issue-flake-one/);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(saved.filingIntent, undefined, "intent is replaced by evidence and its receipt in one save");
  assert.strictEqual(saved.evidence.complete, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("flake graph doors freeze the verified credential across filing and refuse rotated replay without refresh", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-bound-"));
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_SERVER: "https://flake.example.test", SPOR_TOKEN: "original" } });
  let bearer = "original";
  cfg.mode = () => "remote";
  cfg.server = () => "https://flake.example.test";
  cfg.token = () => bearer;
  cfg.tenant = () => ({ org: "selected", exp: 1, refresh_token: "refresh-selected" });
  const deps = flakeDeps(cfg, home);
  const origin = deps.evidenceOrigin();
  assert.strictEqual(JSON.stringify(origin).includes("original"), false);
  const auth = require("../lib/auth.js");
  const originalFetch = global.fetch, originalRefresh = auth.refreshTenant;
  const requests = [];
  let refreshes = 0;
  const fact = gateRunner.buildGateFact({ gate: { id: "acceptance", kind: "command" }, nodeId: "task-p", runId: "run-abcdef12", verdict: "passed", detail: "classified evidence", factory: "factory-demo", date: "2026-09-06" });
  auth.refreshTenant = async () => { refreshes += 1; return "refreshed-wrong-identity"; };
  global.fetch = async (url, options) => {
    requests.push({ url, bearer: options.headers.Authorization });
    if (url.endsWith("/edges/live")) return new Response("denied", { status: 401 });
    if (options.method === "GET") {
      if (url.endsWith(fact.id)) return new Response(JSON.stringify({ raw: fact.markdown }), { status: 200 });
      bearer = "successor"; // config rotates after selection, before issue POST
      return new Response("missing", { status: 404 });
    }
    return new Response(JSON.stringify({ results: [{ status: "created" }] }), { status: 200 });
  };
  try {
    const gate = { id: "acceptance", command: "npm test", isolate: "node --test {files}" };
    const filed = await deps.fileFlakeItem({ gate, file: "test/off.test.js", files: ["test/off.test.js"], command: gate.command, isolate: gate.isolate, origin });
    assert.ok(filed.ok, JSON.stringify({ filed, requests }));
    assert.strictEqual(requests.length, 2);
    const before = requests.length;
    assert.strictEqual((await deps.recordFact({ ...fact, flakeIssues: ["issue-flake-one"], origin })).ok, false);
    assert.strictEqual(requests.length, before, "rotated replay sends no evidence");
    bearer = "original";
    assert.ok((await deps.recordFact({ ...fact, flakeIssues: ["issue-flake-one"], origin })).ok);
    assert.ok((await deps.readFact({ ...fact, flakeIssues: ["issue-flake-one"], origin })).same);
    assert.strictEqual((await deps.linkFact({ id: fact.id, type: "relates-to", to: "issue-flake-one", gate, file: "test/off.test.js", files: ["test/off.test.js"], origin })).ok, false);
    assert.ok(requests.every((request) => request.bearer === "Bearer original"));
    assert.strictEqual(refreshes, 0, "publication never substitutes the selected tenant credential");
  } finally {
    global.fetch = originalFetch;
    auth.refreshTenant = originalRefresh;
    fs.rmSync(home, { recursive: true, force: true });
  }
});

function repinWorld({ optOut = true, controller = true, progress = new Map(), command = "fast", head = "a".repeat(40), fixMoves = true } = {}) {
  const factory = factoryOf({ ...BASE, implementation: { budget: { attempts: 1 } }, completion: { by: controller ? "controller" : "agent" }, gates: [
    { id: "fast", kind: "command", command, ...(optOut ? { rejudge_on_repin: false } : {}) },
    { id: "review", kind: "agent-review", profile: "profile-review" },
    { id: "later", kind: "command", command: "later", cycles: 1, reruns: 0 },
  ] });
  gates.stampDefinitionRevisions(factory, { factory: "definition-1", gates: {} });
  const f = fakes({ suite: ({ gate }) => ({ ok: gate.id !== "later" || !fixMoves || head[0] === "b", output: "needs a committed fix" }), fix: () => { head = "b".repeat(40); return { ok: true }; } });
  f.deps.changedPaths = async () => ({ ok: true, paths: ["lib/x.js"], head, base: "c".repeat(40), trustedRef: "main", trustedSha: "c".repeat(40), branch: "candidate" });
  f.deps.pinCandidate = async () => ({ ok: true, candidate: { candidate_id: `cand-${head[0]}`, reference: { verified_at: "2026-09-06" } } });
  f.deps.retainedHeadIsAncestor = ({ head: prior, tip }) => prior[0] === "a" && tip[0] === "b";
  f.deps.loadGateProgress = async ({ gate, rescue = 0 }) => progress.get(`${rescue}:${gate.id}`) || null;
  f.deps.saveGateProgress = async ({ gate, rescue = 0, progress: p }) => progress.set(`${rescue}:${gate.id}`, JSON.parse(JSON.stringify(p)));
  return { ...f, factory, progress };
}

test("controller command opt-out retains the original verdict while default commands and reviews judge the moved tip", async () => {
  for (const [optOut, controller, expected] of [[true, true, 1], [false, true, 2], [true, false, 2]]) {
    const f = repinWorld({ optOut, controller });
    const result = await gateRunner.runGatePipeline({ item: ITEM, factory: f.factory, deps: f.deps });
    assert.strictEqual(result.state, "passed");
    assert.strictEqual(f.seen.suites.filter((id) => id === "fast").length, expected);
    assert.strictEqual(f.seen.reviews.length, 2, "the review always re-judges the moved tip");
    const fast = result.gates.find((g) => g.gate === "fast");
    assert.strictEqual(fast.head, (expected === 1 ? "a" : "b").repeat(40));
    assert.strictEqual(fast.candidate_id, expected === 1 ? "cand-a" : "cand-b");
    assert.strictEqual(result.gates.find((g) => g.gate === "review").head, "b".repeat(40));
    const att = require("../lib/shell/attestation.js").buildAttestationObject({ item: ITEM, factory: f.factory, gate: result, signing: { key: "test-signing", keyId: "test" } });
    assert.strictEqual(att.passed, true);
    assert.strictEqual(att.gate.head_consistent, expected !== 1, "ancestor evidence is never relabeled as current-head evidence");
    assert.strictEqual(require("../lib/shell/attestation.js").verifyAttestation(att, { key: "test-signing" }).ok, true);
  }
});

test("retained command receipts survive restart only within the same attempt and pinned factory declaration", async () => {
  const initial = repinWorld();
  await gateRunner.runGatePipeline({ item: ITEM, factory: initial.factory, deps: initial.deps });
  const saved = new Map(initial.progress);
  const resumed = repinWorld({ progress: new Map(saved), head: "b".repeat(40), fixMoves: false });
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory: resumed.factory, deps: resumed.deps });
  assert.strictEqual(resumed.seen.suites.includes("fast"), false);
  assert.strictEqual(result.gates.find((g) => g.gate === "fast").candidate_id, "cand-a");
  for (const [item, command] of [[{ ...ITEM, attempt: 1 }, "fast"], [ITEM, "new-fast-command"]]) {
    const rerun = repinWorld({ progress: new Map(saved), head: "b".repeat(40), fixMoves: false, command });
    assert.strictEqual((await gateRunner.runGatePipeline({ item, factory: rerun.factory, deps: rerun.deps })).state, "passed");
    assert.strictEqual(rerun.seen.suites.filter((id) => id === "fast").length, 1, "a new attempt or changed declaration reruns the command");
  }
});

test("a retained command receipt cannot bypass unpaid occurrence debt or a filing intent", async () => {
  const initial = repinWorld();
  await gateRunner.runGatePipeline({ item: ITEM, factory: initial.factory, deps: initial.deps });
  for (const kind of ["evidence", "filingIntent"]) {
    const saved = new Map(JSON.parse(JSON.stringify([...initial.progress])));
    const p = saved.get("0:fast");
    p[kind] = kind === "filingIntent" ? { origin: "unknown" } : { complete: false, outcome: { passed: true, verdict: "passed", flake: { files: ["test/off.js"], issues: ["issue-flake-one"] } }, change: { head: "a".repeat(40) } };
    const resumed = repinWorld({ progress: saved, head: "b".repeat(40), fixMoves: false });
    if (kind === "filingIntent") resumed.deps.acceptsEvidenceOrigin = () => false;
    else resumed.deps.recordFact = async () => ({ ok: false, reason: "offline" });
    assert.strictEqual((await gateRunner.runGatePipeline({ item: ITEM, factory: resumed.factory, deps: resumed.deps })).state, "interrupted");
    assert.deepStrictEqual(resumed.seen.reviews, []);
  }
});

test("package entry imports refuse flake isolation when changed source could be their entry", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-package-ref-"));
  try {
    fs.mkdirSync(path.join(dir, "test"));
    fs.mkdirSync(path.join(dir, "lib"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ name: "self-package", main: "lib/graph.js" }));
    fs.writeFileSync(path.join(dir, "lib", "graph.js"), "module.exports = 1;");
    fs.writeFileSync(path.join(dir, "lib", "package.json"), JSON.stringify({ main: "graph.js" }));
    for (const source of ['require("..")', 'require("../")', 'import x from ".."', 'import {\n x\n} from ".."', 'import("..")', 'require("../lib")', 'require("self-package")']) {
      fs.writeFileSync(path.join(dir, "test", "off.test.js"), source);
      const reference = gateRunner.changeReferencedBy(dir, ["test/off.test.js"], ["lib/graph.js"]);
      assert.ok(reference.unknown || reference.reached.includes("lib/graph.js"), source);
      const f = treeFakes({ dir, changed: ["lib/graph.js"], run: (n, command) => command ? { ok: true } : { ok: false, code: 1, output: "✖ fail\n test/off.test.js:1:1" } });
      const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}", cycles: 0, reruns: 0 }] });
      const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
      assert.equal(result.state, "failed", source);
      assert.equal(f.seen.flakes.length, 0, source);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("partial occurrence payments preserve the original fact payload on restart", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-partial-payment-"));
  try {
    fs.mkdirSync(path.join(dir, "test"));
    for (const name of ["one", "two"]) fs.writeFileSync(path.join(dir, "test", `${name}.test.js`), 'require("node:assert");');
    const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" }] });
    let progress = null, retry = false, original = null;
    const receipts = new Set(), calls = [];
    const worker = () => {
      const f = treeFakes({ dir, changed: ["lib/x.js"], run: (n, command) => command ? { ok: true } : { ok: false, code: 1, output: "✖ fail\n test/one.test.js:1:1\n test/two.test.js:1:1" } });
      f.deps.fileFlakeItem = async ({ file }) => ({ ok: true, id: file.includes("one") ? "issue-one" : "issue-two" });
      f.deps.loadGateProgress = async () => progress;
      f.deps.saveGateProgress = async ({ progress: p }) => { progress = JSON.parse(JSON.stringify(p)); };
      f.deps.recordFact = async ({ markdown }) => { if (original) return { existing: true }; original = markdown; return { ok: true, linked: [] }; };
      f.deps.readFact = async ({ markdown }) => ({ ok: true, same: markdown === original, edges: [...receipts].map((to) => ({ type: "relates-to", to })) });
      f.deps.linkFact = async ({ to }) => { calls.push(to); if (to === "issue-two" && !retry) return { ok: false }; receipts.add(to); return { ok: true }; };
      return f;
    };
    assert.equal((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: worker().deps })).state, "interrupted");
    const outcome = JSON.stringify(progress.evidence.outcome);
    assert.equal(progress.evidence.complete, false);
    assert.deepEqual(progress.evidence.payment_receipts.linked, ["issue-one"]);
    retry = true;
    const resumed = worker();
    assert.equal((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: resumed.deps })).state, "passed");
    assert.equal(JSON.stringify(progress.evidence.outcome), outcome);
    assert.deepEqual(calls, ["issue-one", "issue-two", "issue-two"]);
    assert.equal(progress.evidence.complete, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("removed gate obligations block before candidate pinning or any new green suite", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  try {
    const entry = { node_id: "task-demo", run_id: "aabbccdd-bbbb-cccc-dddd-eeeeeeeeeeee" };
    const record = dispatchRuns.runPaths(home, entry.run_id).record;
    dispatchRuns.atomicJson(record, { ...entry, state: "done" });
    const oldGate = { id: "acceptance", kind: "command" };
    const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance-v2", kind: "command", command: "true" }] });
    const real = sporCli.makeGateDeps(cfg, { entry, factory, slug: null, log: () => {} });
    for (const pending of [
      { evidence: { gate: oldGate, complete: false, origin: real.evidenceOrigin(), outcome: { passed: true } } },
      { filingIntent: { gate: oldGate, origin: real.evidenceOrigin(), draft: {} } },
    ]) {
      await real.saveGateProgress({ gate: oldGate, item: entry, progress: pending });
      const bytes = fs.readFileSync(record, "utf8");
      const f = fakes();
      f.deps.checkEvidenceOrigins = real.checkEvidenceOrigins;
      f.deps.pinCandidate = async () => { throw new Error("must refuse before pin"); };
      f.deps.changedPaths = async () => { throw new Error("must refuse before tree work"); };
      const result = await gateRunner.runGatePipeline({ item: entry, factory, deps: f.deps });
      assert.equal(result.state, "interrupted");
      assert.match(result.reason, /removed or renamed gate/);
      assert.equal(fs.readFileSync(record, "utf8"), bytes);
    }
    await real.saveGateProgress({ gate: oldGate, item: entry, progress: { evidence: { gate: oldGate, complete: true, origin: real.evidenceOrigin() } } });
    assert.deepEqual(real.checkEvidenceOrigins(), { ok: true }, "paid history does not prohibit changing declarations");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("command retention reruns when ancestry or the original candidate cannot be proved", async () => {
  for (const missing of ["ancestry", "candidate"]) {
    const f = repinWorld();
    if (missing === "ancestry") f.deps.retainedHeadIsAncestor = () => false;
    else f.deps.pinCandidate = async () => ({ ok: true, candidate: { reference: { verified_at: "2026-09-06" } } });
    const result = await gateRunner.runGatePipeline({ item: ITEM, factory: f.factory, deps: f.deps });
    assert.equal(result.state, "passed");
    assert.equal(f.seen.suites.filter((g) => g === "fast").length, 2);
    assert.equal(result.gates.find((g) => g.gate === "fast").head, "b".repeat(40));
  }
});

test("a command-only pipeline still attests its retained ancestor when no review forces a rewind", async () => {
  const f = repinWorld();
  f.factory.gates = f.factory.gates.filter((g) => g.id !== "review");
  f.factory.definition = gates.describeDefinition(f.factory);
  gates.stampDefinitionRevisions(f.factory, { factory: "definition-1", gates: {} });
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory: f.factory, deps: f.deps });
  const retained = result.gates.find((g) => g.gate === "fast");
  assert.equal(result.state, "passed");
  assert.equal(f.seen.suites.filter((g) => g === "fast").length, 1);
  assert.equal(retained.retained, true);
  assert.equal(retained.retained_for, "b".repeat(40));
  assert.equal(require("../lib/shell/attestation.js").buildAttestationObject({ item: ITEM, factory: f.factory, gate: result }).passed, true);
});

test("an unknown head does not trigger an unbounded rejudge loop or gain retention evidence", async () => {
  let runs = 0;
  const f = fakes({ suite: () => { if (++runs > 1) return { ok: false, code: 1 }; return { ok: true }; } });
  f.deps.changedPaths = async () => ({ ok: true, paths: ["lib/x.js"] });
  const factory = factoryOf({ ...BASE, gates: [{ id: "once", kind: "command", command: "test", cycles: 0, reruns: 0 }] });
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
  assert.equal(runs, 1);
  assert.equal(result.state, "passed");
  assert.equal(result.gates[0].retained, undefined);
  assert.equal(require("../lib/shell/attestation.js").buildAttestationObject({ item: ITEM, factory, gate: result }).passed, false, "unknown heads still cannot attest acceptance");
});

test("real Git ancestry retains the opted-out command while human approval follows the new commit", async () => {
  const dir = repoWithBranch({ weakenTest: false, regress: false });
  try {
    const original = git(dir, "rev-parse", "HEAD").trim();
    let moved = false;
    const factory = factoryOf({ ...BASE, risk_classes: { "touches:auth": ["lib/sub.js"] }, implementation: {}, completion: { by: "controller" }, gates: [
      { id: "fast", kind: "command", command: "fast", rejudge_on_repin: false },
      { id: "approval", kind: "human", risk: ["touches:auth"] },
      { id: "later", kind: "command", command: "later", cycles: 1, reruns: 0 },
    ] });
    const f = fakes({ suite: ({ gate }) => ({ ok: gate.id !== "later" || moved }), fix: () => {
      fs.appendFileSync(path.join(dir, "lib", "sub.js"), "// committed fix\n");
      git(dir, "add", "lib/sub.js");
      git(dir, "commit", "-q", "-m", "fix candidate");
      moved = true;
      return { ok: true };
    } });
    f.deps.changedPaths = async () => gateRunner.gateChangeSet({ cwd: dir }, "main");
    f.deps.pinCandidate = async () => ({ ok: true, candidate: { candidate_id: `candidate-${git(dir, "rev-parse", "HEAD").trim()}`, reference: { verified_at: "2026-09-06" } } });
    const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
    const tip = git(dir, "rev-parse", "HEAD").trim();
    assert.equal(result.state, "passed");
    assert.equal(f.seen.suites.filter((g) => g === "fast").length, 1);
    assert.deepEqual(f.seen.human.map((a) => a.head), [original, tip]);
    assert.equal(result.gates.find((g) => g.gate === "fast").head, original);
    assert.equal(result.gates.find((g) => g.gate === "fast").retained_for, tip);
    assert.equal(result.gates.find((g) => g.gate === "approval").head, tip);
    assert.equal(require("../lib/shell/attestation.js").buildAttestationObject({ item: ITEM, factory, gate: result }).passed, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("nested root package imports cannot justify off-diff isolation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-nested-package-ref-"));
  try {
    fs.mkdirSync(path.join(dir, "test", "unit"), { recursive: true });
    fs.mkdirSync(path.join(dir, "lib"));
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ main: "lib/graph.js" }));
    fs.writeFileSync(path.join(dir, "lib", "graph.js"), "module.exports = 1;");
    const file = "test/unit/off.test.js";
    for (const source of ['require("../..")', 'require("../../")', 'import x from "../.."', 'import("../../")', 'require("../unit/../..")']) {
      fs.writeFileSync(path.join(dir, file), source);
      const reference = gateRunner.changeReferencedBy(dir, [file], ["lib/graph.js"]);
      assert.ok(reference.unknown || reference.reached.includes("lib/graph.js"), source);
      const f = treeFakes({ dir, changed: ["lib/graph.js"], run: (_n, command) => command ? { ok: true } : { ok: false, code: 1, output: `✖ fail\n ${file}:1:1` } });
      const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}", cycles: 0, reruns: 0 }] });
      assert.equal((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps })).state, "failed", source);
      assert.equal(f.seen.flakes.length, 0, source);
    }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("completed evidence receipts survive a crash before rescue state and prevent a second occurrence", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }], rescue: RESCUE });
  const f = withRescue(fakes(), () => ({ ok: false, reason: "rescue could not launch" }));
  const first = "art-gate-original-paid";
  const flake = { issues: ["issue-flake-one"], files: ["test/off.test.js"], linked: [] };
  const outcome = { passed: false, verdict: "failed", detail: "original failure", flake, rescueNext: { n: 1, attempts: 1, profile: RESCUE.profile }, attempts: [], ledger: [] };
  const change = await f.deps.changedPaths({});
  f.seen.reads = 0;
  const { ok, paths, ...savedChange } = change;
  const original = JSON.stringify(outcome);
  let progress = { evidence: { complete: true, fact: first, gate: factory.gates[0], outcome, payment_receipts: { ...flake, linked: ["issue-flake-one"], linkedBy: first }, change: savedChange, definition: factory.definition || null } };
  f.deps.loadGateProgress = async () => progress;
  f.deps.saveGateProgress = async ({ progress: p }) => { progress = JSON.parse(JSON.stringify(p)); };
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
  assert.equal(result.state, "failed");
  assert.equal(f.seen.rescues.length, 1);
  assert.deepEqual(f.seen.suites, [], "completed evidence is adopted without another judgement");
  const occurrenceEdges = f.seen.facts.reduce((count, fact) => count + (fact.markdown.match(/type: relates-to, to: issue-flake-one/g) || []).length, 0);
  assert.equal(occurrenceEdges, 0, "the existing first fact already paid this occurrence");
  assert.equal(JSON.stringify(outcome), original, "the original classified outcome remains immutable");
});

test("all pending gate and rescue-pass evidence settles before tree reads, pins, fixes or earlier gates", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  try {
    const entry = { node_id: "task-demo", run_id: "11223344-bbbb-cccc-dddd-eeeeeeeeeeee" };
    const path = dispatchRuns.runPaths(home, entry.run_id).record;
    dispatchRuns.atomicJson(path, { ...entry, state: "done" });
    const factory = factoryOf({ ...BASE, gates: [{ id: "first", kind: "command", command: "first" }, { id: "acceptance", kind: "command", command: "acceptance" }] });
    const real = sporCli.makeGateDeps(cfg, { entry, factory, slug: null, log: () => {} });
    const origin = real.evidenceOrigin();
    const gate = factory.gates[1];
    const savedChange = { head: "original-head", base: "original-base", trustedRef: "original-main", trustedSha: "original-trust" };
    const definition = { gates: [{ id: "acceptance", digest: "original-definition" }] };
    for (const rescue of [0, 2]) {
      const outcome = { passed: true, verdict: "passed", detail: "original classified failure", rescue, flake: { issues: ["issue-original"], files: ["test/off.test.js"], linked: [] } };
      const debt = { gate, outcome, change: savedChange, definition, origin, candidate_id: "cand-original", complete: false };
      await real.saveGateProgress({ gate, rescue, item: entry, progress: rescue ? { filingIntent: debt } : { evidence: debt } });
    }
    assert.equal(real.checkEvidenceOrigins().pending.length, 2, "journal preflight includes later gates in every pass");
    let payable = false;
    const calls = [];
    const worker = () => {
      const f = fakes();
      f.deps.checkEvidenceOrigins = real.checkEvidenceOrigins;
      f.deps.acceptsEvidenceOrigin = real.acceptsEvidenceOrigin;
      f.deps.evidenceOrigin = real.evidenceOrigin;
      f.deps.loadGateProgress = real.loadGateProgress;
      f.deps.saveGateProgress = real.saveGateProgress;
      const changedPaths = f.deps.changedPaths;
      f.deps.changedPaths = async (args) => { calls.push("tree"); assert.ok(payable); return changedPaths(args); };
      f.deps.pinCandidate = async () => { calls.push("pin"); assert.ok(payable); return { ok: true }; };
      f.deps.fix = async () => { calls.push("fix"); assert.ok(payable); return { ok: true }; };
      const suite = f.deps.runSuite;
      f.deps.runSuite = async (args) => { calls.push(args.gate.id); assert.ok(payable); return suite(args); };
      const recordFact = f.deps.recordFact;
      f.deps.recordFact = async (args) => {
        if (args.flakeIssues && args.flakeIssues.length) {
          calls.push(`debt:${args.rescue || 0}`);
          assert.equal(args.candidate_id, "cand-original");
          assert.equal(args.head, savedChange.head);
          assert.deepEqual(args.origin, origin);
          assert.match(args.markdown, /original-definition/);
          return payable ? { ok: true, id: args.id } : { ok: false, reason: "offline" };
        }
        return recordFact(args);
      };
      return f;
    };
    const blocked = worker();
    assert.equal((await gateRunner.runGatePipeline({ item: entry, factory, deps: blocked.deps })).state, "interrupted");
    assert.deepEqual(calls, ["debt:0"]);
    assert.equal(blocked.seen.reads, 0);
    assert.deepEqual(blocked.seen.suites, []);
    payable = true; calls.length = 0;
    const resumed = worker();
    assert.equal((await gateRunner.runGatePipeline({ item: entry, factory, deps: resumed.deps })).state, "passed");
    assert.deepEqual(calls.slice(0, 2), ["debt:0", "debt:2"]);
    assert.ok(calls.indexOf("tree") > 1);
    assert.ok(calls.indexOf("first") > 1);
    assert.deepEqual(real.checkEvidenceOrigins(), { ok: true }, "paid obligations do not deadlock normal resumes");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

// task-spor-gate-regate-obligation-semantics: a re-gate opens a new attempt,
// and the progress stamp is keyed to it — but what the refused attempt still
// OWES the graph (in any rescue pass) is re-attached, not dropped or hidden:
// the new attempt's preflight pays it under its ORIGINAL attempt's fact ids,
// into its carried row (never the new attempt's own row for the same gate),
// before any tree read or gate of the new attempt.
test("a re-gate carries the refused attempt's owed evidence from every rescue pass and pays it under the original ids first", async () => {
  const { home, cfg, dispatchRuns } = scratchGraphForRetry();
  try {
    const entry = { node_id: "task-demo", run_id: "11223344-bbbb-cccc-dddd-ffffffffffff" };
    const file = dispatchRuns.runPaths(home, entry.run_id).record;
    dispatchRuns.atomicJson(file, { ...entry, state: "done" });
    const factory = factoryOf({ ...BASE, gates: [{ id: "first", kind: "command", command: "first" }, { id: "acceptance", kind: "command", command: "acceptance" }] });
    const first = sporCli.makeGateDeps(cfg, { entry, factory, slug: null, log: () => {} });
    const origin = first.evidenceOrigin();
    const gate = factory.gates[1];
    const savedChange = { head: "original-head", base: "original-base", trustedRef: "original-main", trustedSha: "original-trust" };
    for (const rescue of [0, 1]) {
      const outcome = { passed: true, verdict: "passed", detail: "original classified failure", rescue, flake: { issues: ["issue-original"], files: ["test/off.test.js"], linked: [] } };
      await first.saveGateProgress({ gate, rescue, item: entry, progress: { evidence: { gate, outcome, change: savedChange, definition: null, origin, candidate_id: "cand-original", complete: false } } });
    }
    // The attempt settled its refusal with that debt still owed.
    dispatchRuns.atomicJson(file, { ...dispatchRuns.readJson(file), gate_state: "failed", gate_settle_id: "prior", gate_worker: "old" });
    const claim = dispatchRuns.claimPipeline(home, entry.run_id, { workerId: "regate", reopen: { settleId: "prior", regateCount: 0, state: "failed" } });
    assert.equal(claim.ok, true, claim.refused);
    const item = { ...entry, attempt: 2 };
    const real = sporCli.makeGateDeps(cfg, { entry: item, factory, slug: null, log: () => {}, gateOwner: claim.token });
    assert.deepEqual(real.checkEvidenceOrigins().pending.map((p) => [p.carryKey, p.attempt, p.rescue]), [[`${entry.run_id}|acceptance`, 0, 0], [`${entry.run_id}|acceptance#x1`, 0, 1]], "the new attempt sees the prior attempt's debt in every pass");
    const calls = [];
    const f = fakes();
    f.deps.checkEvidenceOrigins = real.checkEvidenceOrigins;
    f.deps.acceptsEvidenceOrigin = real.acceptsEvidenceOrigin;
    f.deps.evidenceOrigin = real.evidenceOrigin;
    f.deps.loadGateProgress = real.loadGateProgress;
    f.deps.saveGateProgress = async (args) => { calls.push(`own:${args.gate.id}`); return real.saveGateProgress(args); };
    f.deps.saveCarriedProgress = real.saveCarriedProgress;
    const changedPaths = f.deps.changedPaths;
    f.deps.changedPaths = async (args) => { calls.push("tree"); return changedPaths(args); };
    const recordFact = f.deps.recordFact;
    f.deps.recordFact = async (args) => {
      if (args.flakeIssues && args.flakeIssues.length) {
        calls.push(`debt:${args.rescue || 0}`);
        assert.equal(args.id, gateRunner.gateFactId("acceptance", "task-demo", entry.run_id, 0, args.rescue || 0, savedChange.head), "minted under the attempt that owed it");
        assert.equal(args.head, savedChange.head);
        return { ok: true, id: args.id };
      }
      return recordFact(args);
    };
    assert.equal((await gateRunner.runGatePipeline({ item, factory, deps: f.deps })).state, "passed");
    assert.deepEqual(calls.slice(0, 2), ["debt:0", "debt:1"], "the debt is paid before anything else");
    assert.ok(calls.indexOf("tree") > 1);
    const rec = dispatchRuns.readJson(file);
    const ledger = require("../lib/shell/stage-projection.js").latestProgress(home, rec);
    assert.equal(ledger.source, "log", "the new attempt's ledger is in the gate-progress log");
    assert.equal(ledger.stamp.key, `${entry.run_id}#r2`);
    for (const k of [`${entry.run_id}|acceptance`, `${entry.run_id}|acceptance#x1`]) assert.equal(ledger.stamp.carried[k].evidence.complete, true, `${k} receipt`);
    assert.equal(ledger.stamp.gates.acceptance && ledger.stamp.gates.acceptance.evidence, undefined, "the new attempt's own row never took the carried receipt");
    assert.deepEqual(real.checkEvidenceOrigins(), { ok: true }, "nothing is left owed");
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});

test("a carried obligation from a re-gate attempt is paid under THAT attempt's fact id, receipted on its carried row, and never reported as this attempt's verdict", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const f = fakes();
  const gate = factory.gates[0];
  const change = { head: "h-r2", base: "b-r2" };
  const debt = { gate, outcome: { passed: false, verdict: "failed", detail: "attempt 2 refused", flake: { issues: ["issue-flake-r2"], files: ["test/off.test.js"], linked: [] } }, change, definition: null, complete: false };
  const carryKey = `${ITEM.run_id}#r2|acceptance`;
  const row = { evidence: debt, carried_from: { key: `${ITEM.run_id}#r2`, row: "acceptance", attempt: 2, rescue: 0 } };
  f.deps.checkEvidenceOrigins = () => ({ ok: true, pending: [{ gate, rescue: 0, progress: row, carryKey, attempt: 2 }] });
  const carriedWrites = [];
  f.deps.saveCarriedProgress = async (args) => { carriedWrites.push(args); };
  const ownWrites = [];
  const save = f.deps.saveGateProgress;
  f.deps.saveGateProgress = async (args) => { ownWrites.push(args); return save && save(args); };
  const reported = [];
  f.deps.gateEvidenceRecorded = async (args) => { reported.push(args); return { ok: true }; };
  const ids = [];
  const recordFact = f.deps.recordFact;
  f.deps.recordFact = async (args) => { if (args.flakeIssues && args.flakeIssues.length) ids.push(args.id); return recordFact(args); };
  const result = await gateRunner.runGatePipeline({ item: { ...ITEM, attempt: 3 }, factory, deps: f.deps });
  assert.equal(result.state, "passed");
  assert.deepEqual(ids, [gateRunner.gateFactId("acceptance", ITEM.node_id, ITEM.run_id, 2, 0, "h-r2")], "minted under attempt 2, not 3");
  assert.ok(carriedWrites.length >= 1 && carriedWrites.every((w) => w.carryKey === carryKey));
  assert.equal(carriedWrites[carriedWrites.length - 1].progress.evidence.complete, true);
  assert.equal(carriedWrites[carriedWrites.length - 1].progress.carried_from.attempt, 2, "the origin survives the receipt");
  assert.ok(!ownWrites.some((w) => w.progress && w.progress.evidence && w.progress.evidence.outcome && w.progress.evidence.outcome.detail === "attempt 2 refused"), "the carried receipt never lands on this attempt's own row");
  assert.ok(!reported.some((r) => r.verdict === "failed"), "attempt 2's refusal is not reported as this attempt's gate verdict");
});

test("an opted-out command skipped on the ancestor runs when a later fix introduces its risk path", async () => {
  const f = repinWorld();
  f.factory.gates.find((g) => g.id === "fast").risk = ["touches:auth"];
  f.factory.definition = gates.describeDefinition(f.factory);
  gates.stampDefinitionRevisions(f.factory, { factory: "definition-risk", gates: {} });
  const read = f.deps.changedPaths;
  f.deps.changedPaths = async () => {
    const change = await read();
    return { ...change, paths: change.head[0] === "a" ? ["lib/x.js"] : ["lib/auth.js"] };
  };
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory: f.factory, deps: f.deps });
  assert.equal(result.state, "passed");
  assert.equal(f.seen.suites.filter((id) => id === "fast").length, 1, "the initial risk skip does not excuse the newly armed command");
  const fast = result.gates.find((g) => g.gate === "fast");
  assert.equal(fast.verdict, "passed");
  assert.equal(fast.head, "b".repeat(40));
  assert.equal(fast.candidate_id, "cand-b");
  assert.equal(fast.retained, undefined);
  assert.ok(f.seen.facts.some((fact) => fact.id.includes("fast") && /skipped/.test(fact.markdown)), "the ancestor really was unarmed");
  const att = require("../lib/shell/attestation.js");
  const signed = att.buildAttestationObject({ item: ITEM, factory: f.factory, gate: result, signing: { key: "k" } });
  assert.equal(signed.passed, true);
  assert.equal(att.verifyAttestation(signed, { key: "k" }).ok, true);
});

test("flake filing replay preserves the remaining fix cycles independently of payment completion", async (t) => {
  for (const priorFixes of [0, 1]) for (const crashAt of ["draft", "outcome", "receipt-before", "receipt-after"]) {
    await t.test(`${priorFixes} earlier fixes; crash at ${crashAt}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "spor-flake-continuation-"));
      try {
        fs.mkdirSync(path.join(dir, "test"));
        for (const name of ["one", "two"]) fs.writeFileSync(path.join(dir, "test", `${name}.test.js`), 'require("node:assert");');
        const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}", cycles: priorFixes + 1, reruns: 0 }] });
        const run = async (interrupted) => {
          let progress = null, fixes = 0, armed = interrupted;
          const facts = new Map(), events = [], workers = [];
          const worker = () => {
            const f = treeFakes({ dir, changed: ["lib/x.js"], run: (_attempt, command) => {
              events.push(command ? "isolate" : "suite");
              if (command || fixes > priorFixes) return { ok: true };
              return { ok: false, code: 1, output: fixes < priorFixes ? "an ordinary first-cycle failure" : "✖ original flake\n test/one.test.js:1:1\n test/two.test.js:1:1" };
            }, fix: async ({ cycle, onLaunch }) => {
              events.push(`fix:${cycle}`);
              assert.equal(cycle, fixes, "replay neither skips nor replenishes a fix cycle");
              await onLaunch({ runId: `fix-${cycle}` });
              fixes += 1;
              return { ok: true, runId: `fix-${cycle}` };
            } });
            const read = f.deps.changedPaths;
            f.deps.changedPaths = async () => { events.push("tree"); return { ...await read(), head: `head-${fixes}` }; };
            f.deps.fileFlakeItem = async ({ file }) => file.includes("one") ? { ok: true, id: "issue-one" } : { ok: false, reason: "second filing refused" };
            f.deps.loadGateProgress = async () => progress && JSON.parse(JSON.stringify(progress));
            f.deps.saveGateProgress = async ({ progress: p }) => {
              const outcome = p.filingIntent && p.filingIntent.outcome;
              const receipt = p.evidence && p.evidence.complete;
              if (armed && ((crashAt === "draft" && outcome) || (crashAt === "receipt-before" && receipt))) {
                armed = false; throw new Error("injected crash before save");
              }
              progress = JSON.parse(JSON.stringify(p));
              if (armed && ((crashAt === "outcome" && outcome) || (crashAt === "receipt-after" && receipt))) {
                armed = false; throw new Error("injected crash after save");
              }
            };
            f.deps.recordFact = async ({ id, markdown, flakeIssues }) => {
              if (flakeIssues.length) events.push("pay");
              const previous = facts.get(id);
              if (previous) assert.equal(markdown, previous, "payment replay preserves the original fact");
              facts.set(id, markdown);
              return { ok: true, id, existing: !!previous, identical: true };
            };
            workers.push(f);
            return f;
          };
          const first = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: worker().deps });
          let result = first;
          if (interrupted) {
            assert.equal(first.state, "interrupted");
            assert.equal(fixes, priorFixes, "the interrupted filing has not launched its remaining fix");
            const before = events.length;
            const debtWasPaid = progress.evidence && progress.evidence.complete;
            result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: worker().deps });
            const replay = events.slice(before);
            assert.deepEqual(replay.filter((x) => x === "suite" || x === "isolate"), ["suite"], "only the fixed head is tested; the filed outcome is consumed without another suite or isolation");
            if (!debtWasPaid) assert.ok(replay.indexOf("pay") >= 0 && replay.indexOf("pay") < replay.indexOf("tree"), "payment precedes candidate reads and all ordinary work");
            else assert.equal(replay.includes("pay"), false, "a completed receipt is not paid again");
          }
          assert.equal(result.state, "passed");
          assert.equal(fixes, priorFixes + 1);
          assert.equal(workers.reduce((n, f) => n + f.seen.escalations.length, 0), 0);
          assert.equal([...facts.values()].filter((md) => md.includes("type: relates-to, to: issue-one")).length, 1, "the original occurrence is recorded once");
          return { state: result.state, fixes, cycles: workers.flatMap((f) => f.seen.fixes.map((x) => x.cycle)) };
        };
        assert.deepEqual(await run(true), await run(false), "crash/replay has the same fix budget and outcome as uninterrupted execution");
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    });
  }
});

test("a paid filing continuation preserves the cap and only judges its original head and declaration", async (t) => {
  for (const scenario of ["exhausted", "no-retry", "new-head", "new-definition"]) await t.test(scenario, async () => {
    const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "test", cycles: 1, reruns: 0 }] });
    const f = fakes();
    const { ok, paths, ...change } = await f.deps.changedPaths();
    const flake = { issues: ["issue-one"], files: ["test/off.test.js"], linked: ["issue-one"], linkedBy: "original-fact" };
    const outcome = { passed: false, verdict: "failed", detail: "original classified failure", flake, ...(scenario === "no-retry" ? { noRetry: true } : {}) };
    let progress = {
      fixes: scenario === "exhausted" ? 1 : 0,
      attempts: scenario === "exhausted" ? [{ passed: false, verdict: "failed", detail: "earlier failure" }] : [], ledger: [],
      evidence: { complete: true, fact: "original-fact", outcome, payment_receipts: flake, gate: factory.gates[0], change, definition: factory.definition || null, continuation: { phase: "judge", cycle: scenario === "exhausted" ? 1 : 0 } },
    };
    if (scenario === "new-head") progress.evidence.change = { ...change, head: "old-head" };
    if (scenario === "new-definition") progress.evidence.definition = { revision: "old-declaration" };
    f.deps.loadGateProgress = async () => JSON.parse(JSON.stringify(progress));
    f.deps.saveGateProgress = async ({ progress: p }) => { progress = JSON.parse(JSON.stringify(p)); };
    const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
    const changed = scenario.startsWith("new-");
    assert.equal(result.state, changed ? "passed" : "failed");
    assert.equal(f.seen.fixes.length, 0, "no extra fix after the cap, explicit noRetry, or a newly passing candidate");
    assert.deepEqual(f.seen.suites, changed ? ["acceptance"] : [], "only a changed candidate needs a new judgement");
    assert.equal(f.seen.escalations.length, changed ? 0 : 1);
  });
});

test("mandatory flake payment and durable receipt precede execution settlement across interruption and restart", async (t) => {
  for (const fault of ["payment", "receipt-before", "receipt-after"]) await t.test(fault, async () => {
    const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "test", cycles: 0 }] });
    const f = fakes(), gate = factory.gates[0];
    const { ok, paths, ...change } = await f.deps.changedPaths();
    const flake = { issues: ["issue-one"], files: ["test/off.js"], linked: [] };
    let saved = { evidence: { gate, outcome: { passed: true, verdict: "passed", detail: "isolation passed", flake }, change, definition: factory.definition || null, candidate_id: "candidate-original" } };
    let armed = true, paid = false;
    const settlements = [], actions = [];
    const worker = () => {
      const fresh = fakes();
      fresh.deps.loadGateProgress = async () => JSON.parse(JSON.stringify(saved));
      fresh.deps.saveGateProgress = async ({ progress }) => {
        if (armed && progress.evidence?.complete && fault === "receipt-before") throw new Error("before receipt persistence");
        saved = JSON.parse(JSON.stringify(progress));
        if (armed && progress.evidence?.complete && fault === "receipt-after") throw new Error("after receipt persistence");
      };
      fresh.deps.recordFact = async () => { actions.push("bare-fact"); return { ok: true, linked: paid ? ["issue-one"] : [] }; };
      fresh.deps.linkFact = async () => { actions.push("payment"); if (armed && fault === "payment") return { ok: false }; paid = true; return { ok: true }; };
      fresh.deps = require("../bin/spor.js").reportingGateDeps(fresh.deps, { gateSettled: async (id, verdict, options) => { settlements.push({ id, verdict, options }); assert.equal(saved.evidence.complete, true, "settlement requires durable complete payment receipt"); return { ok: true }; }, rescueStarted: async () => {} });
      return fresh;
    };
    const first = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: worker().deps });
    assert.equal(first.state, "interrupted");
    assert.equal(settlements.length, 0, "a bare fact cannot advance the execution boundary");
    assert.ok(saved.evidence.outcome.flake.issues.includes("issue-one"), "original obligation survives failure");
    armed = false;
    const resumed = worker(), result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: resumed.deps });
    assert.equal(result.state, "passed");
    assert.equal(settlements.length, 1, "receipt adoption reports exactly once in the resumed pass");
    assert.equal(settlements[0].options.candidateId, "candidate-original");
    assert.deepEqual(resumed.seen.suites, [], "receipt replay does not rerun the suite");
  });
});

test("completed flake receipt restored during rewind has one verdict per gate and pass", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "fast", kind: "command", command: "fast" }, { id: "later", kind: "command", command: "later", cycles: 1, reruns: 0 }] });
  const a = "a".repeat(40), b = "b".repeat(40);
  let head = a;
  const f = fakes({ suite: ({ gate }) => ({ ok: gate.id === "fast" || head === b }), fix: () => { head = b; return { ok: true }; } });
  const snapshot = { paths: ["lib/x.js"], base: "base", trustedRef: "main", trustedSha: "trusted", branch: "task-demo" };
  f.deps.changedPaths = async () => ({ ok: true, ...snapshot, head });
  const change = { ...snapshot, head: a }; delete change.paths;
  const flake = { issues: ["issue-one"], files: ["test/off.js"], linked: [] };
  const progress = new Map([["fast", { evidence: { complete: true, gate: factory.gates[0], fact: "paid-original", outcome: { passed: true, verdict: "passed", flake }, payment_receipts: { ...flake, linked: ["issue-one"] }, change, definition: factory.definition || null, candidate_id: "candidate-a", result: { gate: "fast", kind: "command", verdict: "passed", head: a, candidate_id: "candidate-a", fact: "paid-original" } } }]]);
  f.deps.loadGateProgress = async ({ gate }) => JSON.parse(JSON.stringify(progress.get(gate.id) || null));
  f.deps.saveGateProgress = async ({ gate, progress: p }) => progress.set(gate.id, JSON.parse(JSON.stringify(p)));
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
  assert.equal(result.state, "passed");
  assert.equal(f.seen.fixes.length, 1);
  assert.deepEqual(result.gates.map(r => [r.gate, r.head]), [["fast", b], ["later", b]]);
  assert.equal(result.facts.filter(id => id === "paid-original").length, 1, "original fact remains evidence without an extra verdict");
});


test("rejected or throwing settlement stays retryable when a receipt is adopted again", async (t) => {
  for (const mode of ["refused", "throws", "queued"]) await t.test(mode, async () => {
    const f = repinWorld();
    let fastCalls = 0;
    f.deps = require("../bin/spor.js").reportingGateDeps(f.deps, {
      candidateSubmitted: async () => ({ ok: true }),
      gateSettled: async (id) => {
        if (id !== "fast") return { ok: true };
        fastCalls++;
        if (fastCalls === 1) {
          if (mode === "throws") throw new Error("store write refused");
          return mode === "queued" ? { ok: false, deferred: true, pending: 1 } : { ok: false };
        }
        return { ok: true };
      },
    });
    const result = await gateRunner.runGatePipeline({ item: ITEM, factory: f.factory, deps: f.deps });
    assert.equal(result.state, "passed");
    assert.equal(fastCalls, mode === "queued" ? 1 : 2, "only acknowledged or durable queued reporting is deduplicated");
  });
});

test("rescue publication reports execution history after its fact is confirmed", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "test", cycles: 0, reruns: 0 }], rescue: RESCUE });
  let rescued = false;
  const f = withRescue(fakes({ suite: () => ({ ok: rescued }) }), () => {
    rescued = true;
    return { ok: true, runId: "run-rescue-1", category: "real-defect", fixed: true };
  });
  const events = [];
  f.deps = require("../bin/spor.js").reportingGateDeps(f.deps, {
    gateSettled: async (_id, verdict) => { events.push(verdict); return { ok: true }; },
    rescueStarted: async (n) => {
      assert.ok(f.seen.facts.some(fact => fact.id.startsWith("art-rescue-")), "fact publication precedes execution reporting");
      events.push(`rescue-${n}`); return { ok: true };
    },
  });
  assert.equal((await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps })).state, "passed");
  assert.deepEqual(events, ["failed", "rescue-1", "passed"]);
});


test("integration escalation retry preserves captured posture and refuses ambiguous legacy chronology", async (t) => {
  for (const posture of [true, false, "legacy"]) await t.test(String(posture), async () => {
    const { home, cfg, dispatchRuns } = scratchGraphForRetry();
    t.after(() => fs.rmSync(home, { recursive: true, force: true }));
    const record = pendingRecord(dispatchRuns, home, "post-completion-retry", { pending: {
      stage: "integration", gateId: "integration", attempts: [{ verdict: "failed", detail: "suite failed" }], detail: "suite failed", evidence: "", factId: "art-merge-original",
      ...(posture === "legacy" ? {} : { completedBeforeIntegration: posture }),
    } });
    // Reconciliation may have completed the item during escalation backoff.
    // This late stamp cannot change the original posture or reconstruct one.
    record.completion_written_at = "2026-09-06T12:00:00Z"; record.completion_boundary = "gates";
    await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, {
      factory: { ...RETRY_INTEGRATION_FACTORY, completion: { by: "controller", after: "integration" } }, home, log: () => {},
    });
    const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, record.run_id).record);
    const item = fs.readFileSync(path.join(home, "nodes", "task-demo.md"), "utf8");
    if (posture === "legacy") {
      assert.equal(after.gate_escalation_retry_exhausted, true);
      assert.ok(after.gate_escalation_pending, "original evidence remains available for reconciliation");
      assert.equal(after.gate_escalated_to, undefined); assert.match(item, /status: done/);
      return;
    }
    assert.equal(after.gate_demoted, !posture);
    const escalation = fs.readFileSync(path.join(home, "nodes", `${after.gate_escalated_to}.md`), "utf8");
    assert.match(escalation, posture ? /relates-to, to: task-demo/ : /blocks, to: task-demo/);
    assert.match(item, posture ? /status: done/ : /status: open/);
  });
});

// ------------------------------------------- the journal is the only resume --
// (task-spor-delete-loop-resume-machinery-after-workflow-stages)
//
// Production-shaped: the REAL doors (makeGateDeps, runGateAndIntegration, a
// real checkout, a real command gate) over the REAL file journal — keyed on the
// execution a real `claimExecutionHold` opened, or beside the run record for a
// run with no claim — and the record-level `gate_refusal` a refused attempt
// stamps, read back from the run record exactly as `spor work --status` would.
test("real doors: every gated run drives a durable file journal through runGateAndIntegration — execution-keyed under a real impl_claim, run-scoped without one — and a settled journal carries the gate list it opened under", async () => {
  const executionStoreLib = require("../lib/shell/execution-store.js");
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  const wf = require("../lib/shell/gate-workflow.js");
  // (a) a legacy record — no claim, agent completion: the journal lives beside
  // the run record and the pipeline is byte-identical in verdict.
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-journal-run-scoped-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Benign work\nsummary: Benign work whose gate passes.\nstatus: done\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "node test/acceptance.js" }] });
  factory.id = "factory-test";
  const runId = "run-journal-legacy-1";
  const record = { run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "done", termination_class: "completed", terminal_state: "resolved", terminal_enforced: true, started_at: "2026-09-06T00:00:00.000Z", finished_at: "2026-09-06T00:10:00.000Z" };
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  const lines = [];
  const entry = { run_id: runId, node_id: "task-demo", project: "demo" };
  const ctx = { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => false, sleep: async () => {}, workerId: "w-1" };
  const res = await sporCli.runGateAndIntegration(cfg, entry, record, ctx);
  assert.strictEqual(res.state, "passed", lines.join("\n"));
  const journalPath = path.join(dispatchRunsLib.runPaths(home, runId).workflows, "gates-a0.workflow.jsonl");
  assert.ok(fs.existsSync(journalPath), "the run-scoped journal exists beside the run record");
  const j = executionStoreLib.openWorkflowJournalAt(journalPath).journal;
  assert.deepStrictEqual(j[0], { kind: "version", spec: require("../lib/kernel/workflow.js").JOURNAL_SPEC_VERSION, workflow: wf.WORKFLOW_NAME, version: wf.WORKFLOW_VERSION });
  const opened = j.find((x) => x.kind === "effect" && /\/open#1$/.test(x.key));
  assert.deepStrictEqual(opened.result.gates.map((g) => g.id), ["acceptance"], "the gate list rides the open entry");
  assert.strictEqual(opened.result.digest, wf.definitionBindingDigest(factory));
  assert.ok(j.some((x) => x.kind === "effect" && /\/settled#1$/.test(x.key) && x.result.state === "passed"), "the journal closes on the settled state");
  const after = JSON.parse(fs.readFileSync(dispatchRunsLib.runPaths(home, runId).record, "utf8"));
  assert.strictEqual(after.gate_state, "passed");
  assert.strictEqual(after.gate_refusal, undefined);
  // Pruned with the record.
  dispatchRunsLib.pruneRuns(home, { maxAgeMs: 1, now: () => Date.parse("2027-01-01T00:00:00Z") });
  assert.ok(!fs.existsSync(dispatchRunsLib.runPaths(home, runId).workflows), "the journals go with the record");

  // (b) a real impl_claim: the journal is keyed on the execution the claim
  // opened, under the tenant and id the claim stamped.
  const home2 = fs.mkdtempSync(path.join(os.tmpdir(), "spor-journal-claimed-"));
  const nodes2 = path.join(home2, "nodes");
  fs.mkdirSync(nodes2, { recursive: true });
  const cfg2 = loadConfig({ cwd: home2, env: { SPOR_HOME: home2, XDG_CONFIG_HOME: home2, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes2, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Benign work\nsummary: Benign work whose gate passes.\nstatus: open\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo2 = repoWithBranch({ weakenTest: false, regress: false });
  const controller = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "node test/acceptance.js" }], completion: { by: "controller" } });
  controller.id = "factory-test";
  sporCli.LIVE_EXECUTIONS.clear();
  const held = await sporCli.claimExecutionHold(cfg2, { id: "task-demo", project: "demo" }, controller, { home: home2 });
  assert.strictEqual(held.ok, true, held.reason);
  const runId2 = "run-journal-claimed-1";
  const record2 = { run_id: runId2, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo2, state: "exited", termination_class: "completed", terminal_state: "reported", terminal_enforced: true, started_at: "2026-09-06T00:00:00.000Z", finished_at: "2026-09-06T00:10:00.000Z", ...held.recordFields };
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home2, runId2).record, record2);
  const lines2 = [];
  const res2 = await sporCli.runGateAndIntegration(cfg2, { run_id: runId2, node_id: "task-demo", project: "demo" }, record2, { ...ctx, factory: controller, home: home2, log: (l) => lines2.push(l) });
  sporCli.LIVE_EXECUTIONS.clear();
  assert.strictEqual(res2.state, "passed", lines2.join("\n"));
  const claim = held.recordFields.impl_claim;
  const j2 = executionStoreLib.readWorkflowJournal(home2, claim.tenant, claim.execution_id, { stage: "gates-a0" });
  assert.ok(j2.length > 2, "the execution-keyed journal was driven");
  assert.ok(j2.some((x) => x.kind === "effect" && /\/settled#1$/.test(x.key) && x.result.state === "passed"));
  assert.ok(!fs.existsSync(dispatchRunsLib.runPaths(home2, runId2).workflows), "a claimed run keeps no run-scoped twin");
  assert.deepStrictEqual(fs.readdirSync(nodes2).filter((f) => f.startsWith("art-gate-")).length, 1, "one gate fact");
});

// issue-spor-gate-withdraw-hold-outside-durable-writer-lint: the T1
// withdraw on an UNROUTABLE review dispatch through the REAL wiring — the
// makeGateDeps dep (a listed, owner-guarded durable writer) bound to the
// pipeline's own withdraw in runGateAndIntegration, a real local execution
// store and a real hold on the node. The pipeline settles `failed`, which is
// what the work loop cools the node on.
test("real doors: a review dispatch refused by satisfiability under controller completion ENDS the execution and clears the hold, and the run settles failed", async () => {
  const executionStoreLib = require("../lib/shell/execution-store.js");
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-gate-unroutable-withdraw-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Benign work\nsummary: Benign work whose reviewer cannot be routed.\nstatus: open\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  const factory = factoryOf({ ...OUTAGE_BASE, completion: { by: "controller" } });
  factory.id = "factory-test";
  sporCli.LIVE_EXECUTIONS.clear();
  const held = await sporCli.claimExecutionHold(cfg, { id: "task-demo", project: "demo" }, factory, { home });
  assert.strictEqual(held.ok, true, held.reason);
  assert.match(fs.readFileSync(path.join(nodes, "task-demo.md"), "utf8"), new RegExp(`^execution: ${held.executionId}$`, "m"), "the hold is on the node before the gates");
  const runId = "run-gate-unroutable-1";
  const record = { run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "exited", termination_class: "completed", terminal_state: "reported", terminal_enforced: true, started_at: "2026-09-06T00:00:00.000Z", finished_at: "2026-09-06T00:10:00.000Z", ...held.recordFields };
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  const dispatched = [];
  const dispatch = async (_cfg, values) => {
    dispatched.push(values.profile);
    return { ok: false, reason: "cannot dispatch: this box cannot satisfy profile-review (harness codex is not available here)" };
  };
  const lines = [];
  const res = await sporCli.runGateAndIntegration(cfg, { run_id: runId, node_id: "task-demo", project: "demo" }, record, { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => false, sleep: async () => {}, workerId: "w-1", dispatch });
  sporCli.LIVE_EXECUTIONS.clear();
  assert.deepStrictEqual(dispatched, ["profile-review"], "the review dispatch was asked for, and refused");
  assert.strictEqual(res.state, "failed", lines.join("\n"));
  assert.doesNotMatch(fs.readFileSync(path.join(nodes, "task-demo.md"), "utf8"), /^execution:/m, "nothing is judging the item: the hold is cleared (T1)");
  const store = executionStoreLib.openExecutionStore(cfg, { home, mode: "local" });
  const read = await store.get(held.executionId);
  assert.strictEqual(read.ok, true);
  assert.strictEqual(read.execution.terminal, true, "the execution was ENDED in its store, not merely un-pointed on the graph");
  const after = JSON.parse(fs.readFileSync(dispatchRunsLib.runPaths(home, runId).record, "utf8"));
  assert.strictEqual(after.gate_state, "failed", "the settled verdict the work loop cools the node on");
  const debts = fs.existsSync(path.join(home, "journal", "work-outcome")) ? fs.readdirSync(path.join(home, "journal", "work-outcome")) : [];
  assert.deepStrictEqual(debts, [], "no withdrawal debt left owed");
  const escalation = fs.readdirSync(nodes).find((f) => f.startsWith("task-gate-review-"));
  assert.ok(escalation, "the refusal still escalates to a person");
  assert.doesNotMatch(fs.readFileSync(path.join(nodes, escalation), "utf8"), /is HELD by execution/, "the escalation does not claim a hold that was withdrawn");
});

test("real doors: a gate journal this worker cannot continue is REFUSED through runGateAndIntegration — the record settles `failed` carrying `gate_refusal`, the §10.7 escalation lands with its blocks edge, the fact names the refusal, the journal is tombstoned, and a re-drive re-settles from the tombstone under the same ids", async () => {
  const executionStoreLib = require("../lib/shell/execution-store.js");
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  const kernel = require("../lib/kernel/workflow.js");
  const wf = require("../lib/shell/gate-workflow.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-journal-refused-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Benign work\nsummary: Benign work whose gate journal was recorded by another workflow version.\nstatus: done\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  const controller = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "node test/acceptance.js" }, { id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }], completion: { by: "controller" } });
  controller.id = "factory-test";
  sporCli.LIVE_EXECUTIONS.clear();
  const held = await sporCli.claimExecutionHold(cfg, { id: "task-demo", project: "demo" }, controller, { home });
  assert.strictEqual(held.ok, true, held.reason);
  const claim = held.recordFields.impl_claim;
  // The attempt's journal, as a worker on a previous workflow version left it.
  const h = executionStoreLib.openWorkflowJournal(home, claim.tenant, claim.execution_id, { stage: "gates-a0" });
  h.persist({ kind: "version", spec: kernel.JOURNAL_SPEC_VERSION, workflow: wf.WORKFLOW_NAME, version: "1" });
  // A version-1 `open` entry carried no gate list, so the refusal is filed
  // against the first gate of the LIVE list.
  h.persist({ kind: "effect", key: "run-journal-refused-1/gates/a0/e0/open#1", result: { has: {}, attempt: 0, digest: "sha256:old", factoryId: "factory-test" } });
  const runId = "run-journal-refused-1";
  const record = { run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "exited", termination_class: "completed", terminal_state: "resolved", terminal_enforced: true, started_at: "2026-09-06T00:00:00.000Z", finished_at: "2026-09-06T00:10:00.000Z", ...held.recordFields };
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  const lines = [];
  const entry = { run_id: runId, node_id: "task-demo", project: "demo" };
  const ctx = { factory: controller, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => false, sleep: async () => {}, workerId: "w-1" };
  const res = await sporCli.runGateAndIntegration(cfg, entry, record, ctx);
  sporCli.LIVE_EXECUTIONS.clear();
  assert.strictEqual(res.state, "failed", lines.join("\n"));
  assert.strictEqual(res.journal_version_mismatch, true);
  assert.strictEqual(res.refusal_tombstoned, true);
  assert.deepStrictEqual(res.gates, [], "nothing was judged");
  assert.ok(!lines.some((l) => /fresh in-memory journal|REPLAY FAULT|gate progress carries/.test(l)), lines.join("\n"));
  // The RECORD: the settled verdict and the refusal reading beside it.
  const after = JSON.parse(fs.readFileSync(dispatchRunsLib.runPaths(home, runId).record, "utf8"));
  assert.strictEqual(after.gate_state, "failed");
  assert.deepStrictEqual(after.gate_refusal, { reason: "journal_version_mismatch", tombstoned: true, replayed: false });
  assert.ok(after.gate_escalated_to && after.gate_escalated_to.startsWith("task-gate-acceptance-"), `filed against the first gate of the live list (a v1 open entry names none): ${after.gate_escalated_to}`);
  const escalation = fs.readFileSync(path.join(nodes, `${after.gate_escalated_to}.md`), "utf8");
  assert.match(escalation, /^requires: \[human\]$/m);
  assert.match(escalation, /- \{type: blocks, to: task-demo\}/, "§10.7's fail-closed half");
  assert.match(fs.readFileSync(path.join(nodes, "task-demo.md"), "utf8"), /^status: open$/m, "the completion is rolled back");
  const facts = fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-acceptance-"));
  assert.strictEqual(facts.length, 1, `one fact: ${fs.readdirSync(nodes).join(", ")}`);
  assert.match(fs.readFileSync(path.join(nodes, facts[0]), "utf8"), /another version of the workflow/);
  const j = executionStoreLib.readWorkflowJournal(home, claim.tenant, claim.execution_id, { stage: "gates-a0" });
  assert.strictEqual(j[j.length - 1].kind, "tombstone");
  assert.strictEqual(j[j.length - 1].reason, "journal_version_mismatch");
  // A re-drive (the loop's `--regate --resume`, an adopted orphan) of the SAME
  // attempt: the settled record refuses the claim before anything runs, so the
  // tombstone's re-settle is exercised through the pipeline door directly.
  const again = await require("../lib/shell/gate-runner.js").runGatePipeline({ item: { ...entry, resumed: true }, factory: controller, log: (l) => lines.push(l), deps: { ...sporCli.makeGateDeps(cfg, { ...ctx, slug: "demo", record: after, entry }), workflowJournal: () => executionStoreLib.openWorkflowJournal(home, claim.tenant, claim.execution_id, { stage: "gates-a0" }) } });
  assert.strictEqual(again.state, "failed");
  assert.strictEqual(again.refusal_replayed, true);
  assert.strictEqual(again.escalated_to, after.gate_escalated_to);
  assert.strictEqual(fs.readdirSync(nodes).filter((f) => f.startsWith("task-gate-")).length, 1, "one escalation, however often the refusal is re-settled");
  assert.strictEqual(fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-")).length, 1);
  assert.strictEqual(executionStoreLib.readWorkflowJournal(home, claim.tenant, claim.execution_id, { stage: "gates-a0" }).length, j.length, "a tombstoned journal is never appended to");
});

// The integration stage's RE-GATE of a moved head drives its OWN durable child
// gate journal (issue-spor-gate-workflow-unjournaled-regate-and-provenance):
// the `regate` closure in runGateAndIntegration used to run the nested gate
// pipeline over an in-memory journal, so a worker that died mid-re-gate
// re-judged the moved head from scratch on resume. Now each re-gated head has a
// `gates-regate-<head12>-a<attempt>` journal beside the stage's, and the
// integration workflow's re-call of `regate` (its own activity never
// journaled) resumes the nested pipeline from where it stopped.
test("real doors: the integration stage's re-gate drives a durable CHILD gate journal keyed on the judged head — a worker that dies mid-re-gate resumes it from the journal, and the suite is not re-run", async () => {
  const executionStoreLib = require("../lib/shell/execution-store.js");
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  const integrationRunner = require("../lib/shell/integration-runner.js");
  const wf = require("../lib/shell/gate-workflow.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-journal-regate-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Benign work\nsummary: Benign work whose gate passes and is re-gated after a fix cycle.\nstatus: done\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  // Every suite run leaves a mark, so a re-run is countable.
  const counter = path.join(home, "suite-runs");
  const factory = factoryOf({
    ...BASE,
    gates: [{ id: "acceptance", kind: "command", command: `"${process.execPath}" test/acceptance.js && "${process.execPath}" -e "require('fs').appendFileSync(process.argv[1], 'x')" "${counter}"` }],
    integration: { target_ref: "main", mode: "local", command: "npm test", strategy: "merge", cycles: 1 },
  });
  factory.id = "factory-test";
  const runId = "run-journal-regate-1";
  const record = { run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "done", termination_class: "completed", terminal_state: "resolved", terminal_enforced: true, started_at: "2026-09-06T00:00:00.000Z", finished_at: "2026-09-06T00:10:00.000Z" };
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  const lines = [];
  const entry = { run_id: runId, node_id: "task-demo", project: "demo" };
  const ctx = { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => false, sleep: async () => {}, workerId: "w-1" };
  const suiteRuns = () => (fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").length : 0);

  // The integration stage, standing in: a fix cycle moved the head, so the
  // stage asks the caller's `regate` for the moved head — twice, as a resumed
  // integration workflow does when the worker died inside the first call.
  const regates = [];
  let childJournal = null;
  let movedHead = null;
  const orig = integrationRunner.runIntegrationStage;
  integrationRunner.runIntegrationStage = async ({ deps }) => {
    // "The fix cycle" commits on the implementer's branch.
    fs.writeFileSync(path.join(repo, "lib", "mul.js"), "module.exports = (a, b) => a * b;\n");
    git(repo, "add", "-A");
    git(repo, "commit", "-q", "-m", "fix cycle");
    movedHead = git(repo, "rev-parse", "HEAD").trim();
    const before = suiteRuns();
    const first = await deps.regate({ head: movedHead });
    regates.push({ ...first, suiteRuns: suiteRuns() - before });
    childJournal = path.join(dispatchRunsLib.runPaths(home, runId).workflows, `${sporCli.regateStageName(movedHead)}-a0.workflow.jsonl`);
    assert.ok(fs.existsSync(childJournal), `the re-gate's child journal exists beside the stage journals: ${fs.existsSync(dispatchRunsLib.runPaths(home, runId).workflows) ? fs.readdirSync(dispatchRunsLib.runPaths(home, runId).workflows).join(", ") : "(none)"}`);
    // The worker dies mid-re-gate: AFTER the judgement was journaled, BEFORE
    // the pipeline settled — the journal is cut back to the judge entry.
    const full = executionStoreLib.openWorkflowJournalAt(childJournal).journal;
    const judgeAt = full.findIndex((x) => x.kind === "effect" && /\/judge#\d+$/.test(x.key));
    assert.ok(judgeAt > 0, `the child journal holds the judgement: ${full.map((x) => x.key || x.kind).join(", ")}`);
    assert.ok(full.some((x) => x.kind === "effect" && /\/settled#1$/.test(x.key)), "the first re-gate settled");
    fs.writeFileSync(childJournal, full.slice(0, judgeAt + 1).map((x) => JSON.stringify(x)).join("\n") + "\n");
    // A successor's integration workflow re-calls `regate` for the same head.
    const mid = suiteRuns();
    const second = await deps.regate({ head: movedHead });
    regates.push({ ...second, suiteRuns: suiteRuns() - mid });
    return { state: "failed", facts: [], attempts: [], reason: "stopped by the test after the re-gate", escalation_failed: true };
  };
  let res;
  try {
    res = await sporCli.runGateAndIntegration(cfg, entry, record, ctx);
  } finally {
    integrationRunner.runIntegrationStage = orig;
  }
  assert.ok(res && typeof res.state === "string", lines.join("\n"));
  assert.strictEqual(regates.length, 2, lines.join("\n"));
  assert.strictEqual(regates[0].state, "passed", `the live re-gate: ${JSON.stringify(regates[0])}\n${lines.join("\n")}`);
  assert.strictEqual(regates[0].head, movedHead, "the re-gate judged the moved head");
  assert.strictEqual(regates[0].suiteRuns, 1, "the live re-gate ran the suite once");
  assert.strictEqual(regates[1].state, "passed", `the resumed re-gate: ${JSON.stringify(regates[1])}`);
  assert.strictEqual(regates[1].head, movedHead);
  assert.strictEqual(regates[1].suiteRuns, 0, "the resumed re-gate replayed the judgement — the suite did not run again");
  assert.deepStrictEqual(regates[1].facts, regates[0].facts, "the same fact, not a second one");
  assert.strictEqual(suiteRuns(), 2, "one suite run for the gate list, one for the re-gate, none for the resume");
  // The child journal: its own file, bound to the same factory, closed again.
  const j = executionStoreLib.openWorkflowJournalAt(childJournal).journal;
  assert.deepStrictEqual(j[0], { kind: "version", spec: require("../lib/kernel/workflow.js").JOURNAL_SPEC_VERSION, workflow: wf.WORKFLOW_NAME, version: wf.WORKFLOW_VERSION });
  const opened = j.find((x) => x.kind === "effect" && /\/open#1$/.test(x.key));
  assert.strictEqual(opened.result.digest, wf.definitionBindingDigest(factory, movedHead));
  assert.strictEqual(opened.result.pinHead, movedHead);
  assert.ok(j.some((x) => x.kind === "effect" && /\/settled#1$/.test(x.key) && x.result.state === "passed"), "the resumed re-gate closed the child journal");
  assert.notStrictEqual(childJournal, path.join(dispatchRunsLib.runPaths(home, runId).workflows, "gates-a0.workflow.jsonl"));
  assert.ok(fs.existsSync(path.join(dispatchRunsLib.runPaths(home, runId).workflows, "gates-a0.workflow.jsonl")), "the gate list's own journal is untouched beside it");
  assert.strictEqual(fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-")).length, 2, `one fact per judged head: ${fs.readdirSync(nodes).join(", ")}`);
});

test("regateStageName: one child journal per judged head, keyed on the full sha — a missing or non-hex head THROWS, never a shared unpinned journal", () => {
  assert.strictEqual(sporCli.regateStageName("ABCDEF0123456789abcdef"), "gates-regate-abcdef0123456789abcdef");
  assert.strictEqual(sporCli.regateStageName(" 3b2edc0a9f1e4c7d2b8e6f0a1c3d5e7f9a0b2c4d \n"), "gates-regate-3b2edc0a9f1e4c7d2b8e6f0a1c3d5e7f9a0b2c4d");
  // task-spor-run-surfaces-read-stage-journal (orchestrator addition 4): a
  // gated re-gate always judges a real sha, so anything else is refused rather
  // than keyed to `gates-regate-unknown`, a journal a later head could replay.
  for (const bad of [null, undefined, "", "unknown", "///", "a/b c", "head-v2", "xyz", 42]) {
    assert.throws(() => sporCli.regateStageName(bad), /no commit to key its journal on/, `head ${JSON.stringify(bad)}`);
  }
  // A valid stage segment for the journal opener.
  require("../lib/shell/execution-store.js").openWorkflowJournalAt(path.join(os.tmpdir(), "spor-regate-name-probe.jsonl"), { stage: `${sporCli.regateStageName("deadbeef")}-a0` });
});

// A PROVENANCE-ONLY edit under a parked journal (issue-spor-gate-workflow-
// unjournaled-regate-and-provenance): the factory's `definition` block — node
// revisions and digests — joined the gate stage's binding (WORKFLOW_VERSION 3),
// so a journal parked under one provenance and re-driven under another is
// refused through runGateAndIntegration like any other binding change, with
// `gate_refusal` on the record — never continued with the live provenance in
// place of the journaled one.
test("real doors: a provenance-only edit under a PARKED gate journal is REFUSED through runGateAndIntegration — gate_refusal on the record, nothing judged", async () => {
  const executionStoreLib = require("../lib/shell/execution-store.js");
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  const kernel = require("../lib/kernel/workflow.js");
  const wf = require("../lib/shell/gate-workflow.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-journal-provenance-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Benign work\nsummary: Benign work whose gate journal was parked under another definition provenance.\nstatus: done\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  const counter = path.join(home, "suite-runs");
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: `"${process.execPath}" test/acceptance.js && "${process.execPath}" -e "require('fs').appendFileSync(process.argv[1], 'x')" "${counter}"` }] });
  factory.id = "factory-test";
  // The SAME factory as a previous worker read it, with its node revision
  // stamped differently — a provenance-only difference.
  const parkedUnder = { ...factory, definition: { ...factory.definition, factory: { ...factory.definition.factory, revision: "0123456789abcdef0123456789abcdef01234567" } } };
  assert.notStrictEqual(wf.definitionBindingDigest(parkedUnder), wf.definitionBindingDigest(factory));
  const runId = "run-journal-provenance-1";
  // The parked journal: opened under the other provenance, nothing judged yet
  // (the previous worker died between `open` and the pass's first step).
  const journalPath = path.join(dispatchRunsLib.runPaths(home, runId).workflows, "gates-a0.workflow.jsonl");
  fs.mkdirSync(path.dirname(journalPath), { recursive: true });
  const h = executionStoreLib.openWorkflowJournalAt(journalPath, { stage: "gates-a0" });
  h.persist({ kind: "version", spec: kernel.JOURNAL_SPEC_VERSION, workflow: wf.WORKFLOW_NAME, version: wf.WORKFLOW_VERSION });
  h.persist({ kind: "effect", key: `${runId}/gates/a0/e0/open#1`, result: { has: {}, attempt: 0, digest: wf.definitionBindingDigest(parkedUnder), factoryId: "factory-test", gates: parkedUnder.gates, rescue: null, implementation: null, completion: parkedUnder.completion || null, trustedRef: parkedUnder.trustedRef, protectedPaths: parkedUnder.protectedPaths, testLaneProfile: parkedUnder.testLaneProfile, riskClasses: parkedUnder.riskClasses, definition: parkedUnder.definition } });
  const record = { run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "done", termination_class: "completed", terminal_state: "resolved", terminal_enforced: true, started_at: "2026-09-06T00:00:00.000Z", finished_at: "2026-09-06T00:10:00.000Z" };
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  const lines = [];
  const entry = { run_id: runId, node_id: "task-demo", project: "demo", resumed: true };
  const ctx = { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => false, sleep: async () => {}, workerId: "w-1" };
  const res = await sporCli.runGateAndIntegration(cfg, entry, record, ctx);
  assert.strictEqual(res.state, "failed", lines.join("\n"));
  assert.strictEqual(res.definition_mismatch && res.definition_mismatch.live, wf.definitionBindingDigest(factory), JSON.stringify(res.definition_mismatch));
  assert.strictEqual(res.definition_mismatch.journaled, wf.definitionBindingDigest(parkedUnder));
  assert.strictEqual(res.refusal_tombstoned, true);
  assert.deepStrictEqual(res.gates, [], "nothing was judged");
  assert.ok(!fs.existsSync(counter), "the suite never ran");
  const after = JSON.parse(fs.readFileSync(dispatchRunsLib.runPaths(home, runId).record, "utf8"));
  assert.strictEqual(after.gate_state, "failed");
  assert.deepStrictEqual(after.gate_refusal, { reason: "definition_mismatch", journaled: wf.definitionBindingDigest(parkedUnder), live: wf.definitionBindingDigest(factory), tombstoned: true, replayed: false });
  assert.ok(after.gate_escalated_to && after.gate_escalated_to.startsWith("task-gate-acceptance-"), after.gate_escalated_to);
  assert.match(fs.readFileSync(path.join(nodes, `${after.gate_escalated_to}.md`), "utf8"), /- \{type: blocks, to: task-demo\}/);
  const j = executionStoreLib.openWorkflowJournalAt(journalPath).journal;
  assert.strictEqual(j[j.length - 1].kind, "tombstone");
  assert.strictEqual(j[j.length - 1].reason, "definition_mismatch");
  assert.ok(!lines.some((l) => /fresh in-memory journal|REPLAY FAULT/.test(l)), lines.join("\n"));
});

test("regateStageName: two heads sharing a 12-hex prefix get distinct journals", () => {
  const a = "abcdef012345" + "0".repeat(28);
  const b = "abcdef012345" + "1".repeat(28);
  assert.notStrictEqual(sporCli.regateStageName(a), sporCli.regateStageName(b));
  require("../lib/shell/execution-store.js").openWorkflowJournalAt(path.join(os.tmpdir(), "spor-regate-name-probe.jsonl"), { stage: `${sporCli.regateStageName(a)}-a0` });
});

test("a forged same-key child journal written under a different head is refused, never replayed", async () => {
  const wf = require("../lib/shell/gate-workflow.js");
  const f = { id: "factory-x", gates: [], trustedRef: "main" };
  assert.notStrictEqual(wf.definitionBindingDigest(f, "a".repeat(40)), wf.definitionBindingDigest(f, "b".repeat(40)));
  assert.strictEqual(wf.definitionBindingDigest(f, null), wf.definitionBindingDigest(f));
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "spor-pin-")), "j.workflow.jsonl");
  const store = require("../lib/shell/execution-store.js");
  const mk = (pinHead) => wf.driveGatePipeline({ item: { node_id: "task-x", run_id: "run-x", attempt: 0 }, factory: f, pinHead, log: () => {}, deps: { workflowJournal: () => store.openWorkflowJournalAt(file, { stage: "gates-regate-x-a0" }), readChange: async () => { throw new Error("stop"); } } });
  await mk("a".repeat(40)).catch(() => {});
  assert.ok(fs.existsSync(file), "journal recorded");
  const r = await mk("b".repeat(40)).catch((e) => e);
  const text = JSON.stringify(r && r.message ? r.message : r);
  assert.strictEqual(r.state, "failed", text);
  assert.ok(/gate definition/.test(r.reason), text);
});

// task-spor-delete-loop-resume-machinery-after-workflow-stages: the resume door
// end to end, over the REAL doors and a file journal. A pipeline that YIELDS
// (here: the evidence preflight refuses foreign flake evidence, so the gate
// workflow parks on its durable timer) releases its lease and stamps NOTHING
// on the record; the resume scan (openPipelineCandidates + openPipelines)
// finds the parked journal due; a second drive of runGateAndIntegration
// CONTINUES the same journal (a new pass, the suite still not run) and yields
// again — and the count of identical yields is read off the journal.
test("real doors: a yielded pipeline leaves no record stamp, releases its lease, is found by the resume scan once due, and is continued from its journal", async () => {
  const executionStoreLib = require("../lib/shell/execution-store.js");
  const dispatchRunsLib = require("../lib/shell/agent-dispatch-runner.js");
  const stageProjection = require("../lib/shell/stage-projection.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-resume-door-"));
  const nodes = path.join(home, "nodes");
  fs.mkdirSync(nodes, { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_MODE: "local" } });
  fs.writeFileSync(path.join(nodes, "task-demo.md"), "---\nid: task-demo\ntype: task\nproject: demo\ntitle: Benign work\nsummary: Benign work whose gate pipeline yields on foreign evidence and is resumed by the scan.\nstatus: done\ndate: 2026-09-06\n---\n\nBody.\n");
  const repo = repoWithBranch({ weakenTest: false, regress: false });
  const counter = path.join(home, "suite-runs");
  const gate = { id: "acceptance", kind: "command", command: `"${process.execPath}" test/acceptance.js && "${process.execPath}" -e "require('fs').appendFileSync(process.argv[1], 'x')" "${counter}"` };
  const factory = factoryOf({ ...BASE, gates: [gate] });
  factory.id = "factory-test";
  const runId = "run-resume-door-1";
  const record = { run_id: runId, node_id: "task-demo", name: "task-demo", harness: "fake", cwd: repo, state: "done", termination_class: "completed", terminal_state: "resolved", terminal_enforced: true, started_at: "2026-09-06T00:00:00.000Z", finished_at: "2026-09-06T00:10:00.000Z", gate_factory: "factory-test" };
  dispatchRunsLib.atomicJson(dispatchRunsLib.runPaths(home, runId).record, record);
  // Flake evidence journaled under ANOTHER graph: the preflight refuses it and
  // the pass yields (issue-spor-gate-evidence-pending-interrupted-drops-slot-and-attests).
  const foreign = { complete: false, gate: factory.gates[0], origin: { mode: "local", nodes: path.join(home, "elsewhere") }, outcome: { verdict: "passed", flake: { issues: ["issue-flake-one"] } } };
  assert.strictEqual(stageProjection.writeGateProgress(home, runId, { gates: { acceptance: { evidence: foreign } } }, { key: runId, attempt: 1 }).ok, true);
  const lines = [];
  const ctx = { factory, slug: "demo", passthrough: {}, warn: () => {}, runMaxMs: 1000, home, log: (l) => lines.push(l), stopping: () => false, sleep: async () => {}, workerId: "w-1" };
  const alive = (pid) => pid === process.pid;
  workLoop.writeWorkerStatus(home, { worker_id: "w-1", pid: process.pid, started_ticks: dispatchRunsLib.processStartTicks(process.pid), started_at: new Date().toISOString(), updated_at: new Date().toISOString(), active: [], gating: [] });
  const ownerLive = (owner) => workLoop.readWorkerStatuses(home, { alive }).some((w) => w.live && w.worker_id === owner);
  const scan = (now) => workLoop.openPipelines(stageProjection.openPipelineCandidates(home, dispatchRunsLib.readRunRecords(home)), { now: () => now, ownerLive, factory: "factory-test", terminalStates: dispatchRunsLib.TERMINAL_STATES, parkedReofferMax: 10 });

  // Drive 1: the pipeline yields.
  const first = await sporCli.runGateAndIntegration(cfg, { run_id: runId, node_id: "task-demo", project: "demo" }, record, ctx);
  assert.strictEqual(first.state, "interrupted", lines.join("\n"));
  assert.match(first.reason, /different or unknown graph/);
  assert.ok(!fs.existsSync(counter), "the suite never ran");
  const afterFirst = dispatchRunsLib.readJson(dispatchRunsLib.runPaths(home, runId).record);
  assert.strictEqual(afterFirst.gate_state, undefined, "no transitional stamp on the record");
  assert.strictEqual(afterFirst.gate_settle_id, undefined);
  const lease1 = stageProjection.pipelineLease(home, afterFirst);
  assert.strictEqual(lease1.worker, "w-1");
  assert.strictEqual(lease1.factory, "factory-test", "the lease names the factory that started it");
  assert.ok(lease1.released_at, "the yield released the lease");
  const journalPath = path.join(dispatchRunsLib.runPaths(home, runId).workflows, "gates-a0.workflow.jsonl");
  const p1 = stageProjection.projectRun(home, afterFirst);
  assert.deepStrictEqual([p1.current.stage, p1.current.status, p1.current.reoffers], ["gates-a0", "parked", 1]);
  assert.ok(p1.current.due > 0, "the yield's durable timer is the due time");

  // The scan: not before the timer, then due — under this factory only, never
  // another's, and with the yield count carried.
  assert.deepStrictEqual(scan(p1.current.due - 1), [], "not due yet");
  const due = scan(p1.current.due);
  assert.deepStrictEqual(due.map((o) => [o.run_id, o.node_id, o.attempt, o.reoffers, o.escalate]), [[runId, "task-demo", 0, 1, false]]);
  assert.deepStrictEqual(workLoop.openPipelines(stageProjection.openPipelineCandidates(home, dispatchRunsLib.readRunRecords(home)), { now: () => p1.current.due, ownerLive, factory: "factory-other", terminalStates: dispatchRunsLib.TERMINAL_STATES }), [], "another factory does not adopt it");

  // Drive 2 (the adopted re-offer, once the journal's own timer has fired —
  // the scan would not have offered it before): the SAME journal continues — a
  // new pass, the same refusal, a second yield — and nothing is re-judged.
  await new Promise((r) => setTimeout(r, Math.max(0, p1.current.due - Date.now()) + 50));
  const second = await sporCli.runGateAndIntegration(cfg, { run_id: runId, node_id: "task-demo", project: "demo", resumed: true }, afterFirst, ctx);
  assert.strictEqual(second.state, "interrupted", lines.join("\n"));
  assert.ok(!fs.existsSync(counter), "still no suite run");
  const entries = executionStoreLib.openWorkflowJournalAt(journalPath).journal;
  assert.strictEqual(entries.filter((e) => e.kind === "effect" && /\/open#1$/.test(e.key)).length, 1, "one journal, opened once");
  assert.ok(entries.some((e) => e.kind === "effect" && /\/e1\//.test(e.key)), "the second drive ran the next pass over the same journal");
  const p2 = stageProjection.projectRun(home, dispatchRunsLib.readJson(dispatchRunsLib.runPaths(home, runId).record));
  assert.deepStrictEqual([p2.current.status, p2.current.reoffers], ["parked", 2]);
  assert.strictEqual(p2.stages[0].yields.length, 2);
  const lease2 = stageProjection.pipelineLease(home, { run_id: runId });
  assert.notStrictEqual(lease2.token, lease1.token, "the re-offer claimed a fresh lease");
  assert.ok(lease2.released_at, "and released it again on the yield");
  // The cap reads the journal: at parkedReofferMax 2 the next scan says `escalate`.
  assert.strictEqual(workLoop.openPipelines(stageProjection.openPipelineCandidates(home, dispatchRunsLib.readRunRecords(home)), { now: () => p2.current.due, ownerLive, factory: "factory-test", terminalStates: dispatchRunsLib.TERMINAL_STATES, parkedReofferMax: 2 })[0].escalate, true);
  // `spor runs` describes the parked stage, its due time and the lease.
  const described = stageProjection.describeRun(p2);
  assert.ok(described.some((l) => /journal:\s+gates a0 — parked — pending flake evidence/.test(l)), described.join("\n"));
  assert.ok(described.some((l) => /yielded 2 time\(s\) in a row/.test(l)), described.join("\n"));
  assert.ok(described.some((l) => /lease:\s+released/.test(l)), described.join("\n"));
  assert.ok(!lines.some((l) => /REPLAY FAULT|fresh in-memory journal/.test(l)), lines.join("\n"));
});

// task-spor-pipeline-graph-writes-owner-guard-and-approval-slot, item 6: a
// retry is bound to the refusal's OWN attempt. After a `--regate` opened a
// newer attempt (a claim line with a higher attempt on the lease log), the
// stale pending escalation is refused outright — nothing filed, nothing
// demoted, nothing stamped — and the deps it would have written through are
// built on the lease identity it read, not on whoever holds the pipeline now.
test("retryOneEscalation refuses a pending escalation whose attempt the pipeline has moved past, and writes nothing", async () => {
  const sporCli = require("../bin/spor.js");
  const { loadConfig } = require("../lib/config.js");
  const stageProjection = require("../lib/shell/stage-projection.js");
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-escalation-retry-attempt-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  fs.writeFileSync(path.join(home, "nodes", "task-demo.md"), "---\nid: task-demo\ntype: task\ntitle: Demo\nsummary: A demo task.\nstatus: done\n---\nBody.\n");
  const runId = "aaaaaaaa-bbbb-cccc-dddd-ffffffffffff";
  const pending = { gateId: "acceptance", attempt: undefined, attempts: [{ verdict: "failed", detail: "the suite failed" }], detail: "the suite failed", evidence: "", findings: [], ledger: [], factId: gateRunner.gateFactId("acceptance", "task-demo", runId, 0, 0) };
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, {
    run_id: runId, node_id: "task-demo", state: "done", terminal_state: "resolved", terminal_enforced: true, item_repo: null,
    gate_state: "failed", gate_escalation_failed: true, gate_escalation_pending: pending, gate_escalation_retry_count: 0,
  });
  const record = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  // A re-gate has since claimed the pipeline and opened attempt 1 (the stage
  // attempt a `--regate` keys its journals on is 2): the refusal, which
  // settled under attempt 0, no longer owns the pipeline.
  const log = stageProjection.pipelineLogPath(home, record);
  fs.mkdirSync(path.dirname(log), { recursive: true });
  fs.writeFileSync(log, `${JSON.stringify({ kind: "claim", token: "regate-token", worker: "w2", attempt: 1, reopen: true, at: new Date().toISOString(), expires_at: new Date(Date.now() + 1800000).toISOString() })}\n`);
  assert.strictEqual(stageProjection.stageAttempt(record, stageProjection.pipelineLease(home, record)), 2);
  const lines = [];
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: { id: "factory-test", gates: [{ id: "acceptance", kind: "command", command: "npm test" }] }, log: (l) => lines.push(l), home });
  assert.ok(lines.some((l) => /refused — the refusal settled under attempt 0 but the pipeline is now on attempt 2/.test(l)), lines.join("\n"));
  const after = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.deepStrictEqual(after.gate_escalation_pending, JSON.parse(JSON.stringify(pending)), "the payload is left exactly as found");
  assert.strictEqual(after.gate_escalation_retry_count, 0, "no attempt is charged");
  assert.strictEqual(after.gate_escalated_to, undefined, "no escalation landed");
  assert.deepStrictEqual(fs.readdirSync(path.join(home, "nodes")), ["task-demo.md"], "no node was written");
  assert.match(fs.readFileSync(path.join(home, "nodes", "task-demo.md"), "utf8"), /status: done/, "the item was not demoted");

  // The same record under its OWN lease (attempt 0, the pipeline that
  // refused) retries as before: the deps are owner-guarded on that token.
  fs.writeFileSync(log, `${JSON.stringify({ kind: "claim", token: "own-token", worker: "w1", attempt: 0, at: new Date().toISOString(), expires_at: new Date(Date.now() + 1800000).toISOString() })}\n`);
  await sporCli.retryOneEscalation(cfg, { record, attempts: 0 }, { factory: { id: "factory-test", gates: [{ id: "acceptance", kind: "command", command: "npm test" }] }, log: () => {}, home });
  const landed = dispatchRuns.readJson(dispatchRuns.runPaths(home, runId).record);
  assert.ok(landed.gate_escalated_to, "under its own lease the retry lands");
  assert.strictEqual(landed.gate_escalation_pending, null);
  fs.rmSync(home, { recursive: true, force: true });
});

// --- a TIMED-OUT command gate (task-spor-gate-runner-timeout-isolates-on-diff-tests,
// dec-spor-timeout-diagnosis-never-substitutes-completed-acceptance) ---
//
// A suite that did not finish is neither a pass nor, on its own, a verdict on
// the change. Isolated tests are diagnostic and never turn it green; a bare
// timeout is an infrastructure outage (pool-funded retry, no fix cycle, no
// rescue); an actual failure in the partial output is charged as ever.

const TIMEOUT_GATE = { id: "acceptance", kind: "command", command: "npm test", isolate: "node --test {files}" };
const TIMED_OUT = (output = "") => ({ ok: false, code: null, timedOut: true, reason: "`npm test` did not finish within 900s", output });
const TIMEOUT_FACTORY = (extra = {}) => factoryOf({ ...BASE, gates: [TIMEOUT_GATE], implementation: { profile: "profile-impl", retry: { attempts: 1, backoff_ms: 1000 } }, rescue: { profile: "profile-rescue" }, ...extra });

test("a timeout with all-green partial output and unrun tests is an OUTAGE: not a pass, no fix cycle, no rescue, one pool-funded retry that must finish", async () => {
  let call = 0;
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    changed: ["lib/kernel/queue.js"],
    suite: () => {
      call += 1;
      return call === 1 ? TIMED_OUT("✔ a.test.js (12ms)\n✔ b.test.js (9ms)\n") : { ok: true };
    },
  });
  deps.rescue = async () => { throw new Error("a timeout must never reach the rescue lane"); };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY(), deps });
  assert.strictEqual(res.state, "passed", "only the retry that COMPLETED green passes");
  assert.strictEqual(seen.suites.length, 2, "the full suite ran again, in full");
  assert.deepStrictEqual(seen.fixes, []);
  assert.strictEqual(seen.pools.retry.spent, 1, "the shared infrastructure pool paid");
});

test("a timeout is never a pass from green isolated tests: the diagnostic result is recorded, and exhaustion is a durable infrastructure refusal", async () => {
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    changed: ["lib/kernel/queue.js", "lib/queue-mine.test.js"],
    suite: (args) => (args && args.command ? { ok: true } : TIMED_OUT("✔ a.test.js (12ms)\n")),
  });
  deps.rescue = async () => { throw new Error("no rescue for a timeout"); };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY(), deps });
  assert.strictEqual(res.state, "failed", "isolated green cannot flip the required full suite to passed");
  assert.strictEqual(res.gates[0].verdict, "infrastructure");
  assert.deepStrictEqual(seen.fixes, [], "no code-fix cycle");
  assert.strictEqual(seen.pools.retry.spent, 1, "bounded: the one declared retry, then a hold");
  assert.match(seen.escalations[0].detail, /did not finish within 900s/);
  assert.match(seen.escalations[0].detail, /diagnostic only/);
  assert.match(seen.escalations[0].detail, /passed, which does not make the suite pass/);
  assert.strictEqual(seen.escalations[0].outage.outcome, "infrastructure");
  assert.match(seen.facts[0].markdown, /infrastructure/);
});

test("an isolated diagnostic FAILURE is evidence only: the verdict is still the timeout outage", async () => {
  const { deps, seen } = fakes({
    changed: ["lib/kernel/queue.js", "lib/queue-mine.test.js"],
    suite: (args) => (args && args.command ? { ok: false, code: 1, output: "✖ nope\n" } : TIMED_OUT("✔ a.test.js\n")),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY(), deps });
  assert.strictEqual(res.gates[0].verdict, "infrastructure");
  assert.match(seen.escalations[0].detail, /FAILED, which does not make the suite pass/);
  assert.deepStrictEqual(seen.fixes, []);
});

test("a timeout with no touched test files runs no diagnostic and is still the outage", async () => {
  const { deps, seen } = fakes({ changed: ["lib/kernel/queue.js"], suite: () => TIMED_OUT("") });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY(), deps });
  assert.strictEqual(res.gates[0].verdict, "infrastructure");
  assert.strictEqual(seen.suites.length, 1, "no isolated command was run");
  assert.doesNotMatch(seen.escalations[0].detail, /diagnostic only/);
});

test("a timeout whose partial output names an ACTUAL failure is charged on the ordinary defect path, never isolation-passed", async () => {
  const dir = flakeTree();
  const { deps, seen } = treeFakes({
    dir,
    changed: ["lib/kernel/queue.js", "API.md"],
    run: (attempt, command) => (command ? { ok: true } : TIMED_OUT(FAILED_OFF_DIFF)),
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY({ rescue: undefined }), deps });
  assert.strictEqual(res.state, "failed", "an isolated green over an unfinished suite is not a pass");
  assert.deepStrictEqual(seen.suites, ["acceptance"], "no isolation pass substitutes for the suite");
  assert.deepStrictEqual(seen.flakes, []);
  assert.notStrictEqual(res.gates[0].verdict, "infrastructure");
  assert.match(seen.escalations[0].detail, /did not finish within 900s, and its partial output named an actual failure/);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a timeout does not spend a declared rerun: it is not a flaky verdict to sample again", async () => {
  const { deps, seen } = fakes({ changed: ["lib/kernel/queue.js"], suite: () => TIMED_OUT("") });
  const factory = factoryOf({ ...BASE, gates: [{ ...TIMEOUT_GATE, reruns: 2 }] });
  await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(seen.suites.length, 1);
});

test("a crash/resume over a timed-out gate re-judges from the journal without charging a fix cycle", async () => {
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, changed: ["lib/kernel/queue.js"], suite: () => TIMED_OUT("") });
  const first = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY(), deps });
  assert.strictEqual(first.state, "failed");
  assert.deepStrictEqual(seen.fixes, []);
  assert.ok(seen.pools.retry.spent <= 1, "the pool is never charged past its declared bound");
});

test("a completed failure followed by a timed-out rerun is still an actual failure, not an outage", async () => {
  let call = 0;
  const { deps, seen } = fakes({
    changed: ["lib/kernel/queue.js"],
    suite: () => {
      call += 1;
      return call === 1 ? { ok: false, code: 1, output: "lint failed\n" } : TIMED_OUT("");
    },
  });
  const factory = factoryOf({ ...BASE, gates: [{ ...TIMEOUT_GATE, reruns: 1 }] });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.notStrictEqual(res.gates[0].verdict, "infrastructure");
});

// --- a timed-out run whose real failure names NO path
// (issue-spor-gate-runner-timeout-pathless-failure-read-as-outage) ---
//
// The outage reading must not hang on failingFiles alone: a failure marker in
// the partial output (an AssertionError, a bare `Error:`, a TAP `not ok`) is an
// actual failure even when it names no repo-relative file, and output that
// cannot be read is never shown clean. Only empty or clean partial output is an
// outage.

for (const [label, output] of [
  ["an AssertionError with no stack into the tree", "▶ queue paging\n  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal\n"],
  ["a bare Error:", "> spor@0.18.6 test\nError: boom\n"],
  ["a TAP not ok", "TAP version 13\nnot ok 3 - queue pages past the cursor\n"],
]) {
  test(`a timeout whose partial output carries ${label} but no file path is an ACTUAL failure, never an outage`, async () => {
    const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, changed: ["lib/kernel/queue.js", "lib/queue-mine.test.js"], suite: (args) => (args && args.command ? { ok: true } : TIMED_OUT(output)) });
    deps.rescue = async () => ({ ok: false, reason: "no rescue in this test" });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY({ rescue: undefined }), deps });
    assert.strictEqual(res.state, "failed");
    assert.notStrictEqual(res.gates[0].verdict, "infrastructure");
    assert.strictEqual(seen.pools.retry.spent, 0, "the infrastructure pool is not charged for a real failure");
    assert.strictEqual(seen.suites.length, 1, "no diagnostic isolation over an actual failure");
    assert.match(seen.escalations[0].detail, /did not finish within 900s, and its partial output named an actual failure/);
  });
}

for (const [label, output] of [
  ["empty", ""],
  ["clean (headers and passing lines only)", "> spor@0.18.6 test\n> node scripts/test-run.js\n✔ handles Error input gracefully (3ms)\nok 1 - test/a.test.js\n# fail 0\n"],
]) {
  test(`a timeout whose partial output is ${label} is still the OUTAGE`, async () => {
    const { deps, seen } = fakes({ changed: ["lib/kernel/queue.js"], suite: () => TIMED_OUT(output) });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY(), deps });
    assert.strictEqual(res.gates[0].verdict, "infrastructure");
    assert.deepStrictEqual(seen.fixes, []);
  });
}

test("partialOutputRead: markers are a failure, non-text is unreadable, empty and passing lines are clean", () => {
  assert.strictEqual(gates.partialOutputRead(""), "clean");
  assert.strictEqual(gates.partialOutputRead(null), "clean");
  assert.strictEqual(gates.partialOutputRead("✔ throws TypeError on bad input\nok 2 - x\n"), "clean");
  assert.strictEqual(gates.partialOutputRead("\u001b[31m✖ boom\u001b[0m\n"), "failure");
  assert.strictEqual(gates.partialOutputRead("Error: ENOSPC\n"), "failure");
  assert.strictEqual(gates.partialOutputRead("  Traceback (most recent call last):\n"), "failure");
  assert.strictEqual(gates.partialOutputRead(Buffer.from("x")), "unreadable");
  assert.strictEqual(gates.partialOutputRead("tests/test_x.py ..F.  [ 50%]\n"), "failure", "pytest's live progress mark");
  assert.strictEqual(gates.partialOutputRead("tests/test_x.py ....  [ 50%]\n"), "clean");
  assert.strictEqual(gates.partialOutputRead("  queue\n    1) pages past the cursor\n"), "failure", "mocha's live numbered failure");
});

// --- the outage reading is an ALLOWLIST of pass lines
// (issue-spor-gate-partial-output-read-allowlist-outage) ---
//
// Skipping every `#` line let a TAP/node:test `# fail 1` summary read clean, so
// the rule is flipped: only empty output, or output whose every non-blank line
// is a recognized pass line, is clean; anything else is a failure.

test("partialOutputRead is an allowlist: a nonzero fail/cancelled summary or any unrecognized line is a failure", () => {
  assert.strictEqual(gates.partialOutputRead("# fail 1\n"), "failure", "a TAP fail summary alone");
  assert.strictEqual(gates.partialOutputRead("# cancelled 2\n"), "failure");
  assert.strictEqual(gates.partialOutputRead("\u001b[34mℹ fail 3\u001b[39m\n"), "failure", "the spec reporter's spelling");
  assert.strictEqual(gates.partialOutputRead("ok 1 - a\nconnecting to db...\n"), "failure", "chatty output is charged (the accepted cost)");
  assert.strictEqual(gates.partialOutputRead("# some test's own log line\n"), "failure");
  assert.strictEqual(gates.partialOutputRead("not ok 1 - x\n  ---\n  duration_ms: 1\n  ...\n"), "failure", "a YAML block under not ok is not a pass");
  const tap = "TAP version 13\n# Subtest: a\n    # Subtest: nested\n    ok 1 - nested\n      ---\n      duration_ms: 0.4\n      ...\n    1..1\nok 1 - a\n  ---\n  duration_ms: 1.2\n  type: 'test'\n  ...\n1..1\n# tests 2\n# suites 0\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 12.3\n";
  assert.strictEqual(gates.partialOutputRead(tap), "clean", "all-pass TAP");
  assert.strictEqual(gates.partialOutputRead("ok 1 - a\n  ---\n  dura"), "clean", "cut inside an ok's YAML block");
  assert.strictEqual(gates.partialOutputRead("ok 1 a\n---\nnot ok 2 b\n  ---\n  operator: equal\n  ...\n"), "failure", "a test's own `---` divider at the ok line's depth opens no block");
  assert.strictEqual(gates.partialOutputRead("ok 1 a\n  ---\n  duration_ms: 1\nnot ok 2 b\n"), "failure", "an outdented line ends the block and is judged");
  const spec = "▶ suite\n  \u001b[32m✔ x \u001b[90m(0.6ms)\u001b[39m\n  ﹣ y (0.1ms) # SKIP\n✔ suite (9ms)\r\n\u001b[34mℹ tests 3\u001b[39m\nℹ fail 0\nℹ skipped 1\n";
  assert.strictEqual(gates.partialOutputRead(spec), "clean", "all-pass spec reporter");
});

for (const [label, output, verdict] of [
  ["a lone `# fail 1` summary", "TAP version 13\nok 1 - a\n# fail 1\n", "failure"],
  ["`# cancelled 2`", "ok 1 - a\n# cancelled 2\n", "failure"],
  ["all-pass partial output", "> spor@0.18.6 test\n> node scripts/test-run.js\n\nTAP version 13\nok 1 - a\n  ---\n  duration_ms: 1\n  ...\n# pass 1\n# fail 0\n", "outage"],
  ["empty output", "", "outage"],
]) {
  test(`a timeout whose partial output is ${label} is ${verdict === "outage" ? "the OUTAGE" : "an ACTUAL failure"}`, async () => {
    const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, changed: ["lib/kernel/queue.js"], suite: (args) => (args && args.command ? { ok: true } : TIMED_OUT(output)) });
    const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY({ rescue: undefined }), deps });
    if (verdict === "outage") {
      assert.strictEqual(res.gates[0].verdict, "infrastructure");
      assert.deepStrictEqual(seen.fixes, []);
    } else {
      assert.strictEqual(res.state, "failed");
      assert.notStrictEqual(res.gates[0].verdict, "infrastructure");
      assert.strictEqual(seen.pools.retry.spent, 0, "the infrastructure pool is not charged for a real failure");
      assert.match(seen.escalations[0].detail, /did not finish within 900s, and its partial output named an actual failure/);
    }
  });
}

test("a timeout whose captured output was cut by the capture cap is an actual failure: what scrolled away cannot be shown clean", async () => {
  const { deps } = fakes({ changed: ["lib/kernel/queue.js"], suite: () => ({ ...TIMED_OUT("✔ a.test.js\n"), outputDropped: true }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY({ rescue: undefined }), deps });
  assert.notStrictEqual(res.gates[0].verdict, "infrastructure");
});

test("a timeout whose output cannot be read as text is an actual failure, not an outage", async () => {
  const { deps } = fakes({ changed: ["lib/kernel/queue.js"], suite: () => ({ ...TIMED_OUT(), output: { garbled: true } }) });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory: TIMEOUT_FACTORY({ rescue: undefined }), deps });
  assert.notStrictEqual(res.gates[0].verdict, "infrastructure");
});

// --- the reviewer LADDER (`reviewer_retries`) ---------------------------------
// task-spor-no-verdict-ladder-not-on-main-land-before-worker-restart,
// dec-spor-review-gate-no-verdict-is-an-outage-not-a-rejection: an agent-review
// gate may declare its own allowance of re-asks after a no-verdict reading —
// 0..3, waited out on a 5m/15m/45m ladder — so a gate on a factory whose
// `implementation.retry` pool is zero (or absent: factory-spor declares no
// implementation block) still asks again instead of paging a person at the
// first outage. Each re-ask stays on the shared count (a review is NAMED by it).

const LADDER_BASE = { ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-codex-sol", cycles: 3, reviewer_retries: 3 }] };

test("reviewer_retries parses 0..3 on an agent-review gate, declared-only, and refuses anything else", () => {
  const ok = (v) => gates.parseFactory(["```json", JSON.stringify({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-r", reviewer_retries: v }] }), "```"].join("\n"), { id: "factory-test" });
  assert.strictEqual(ok(0).factory.gates[0].reviewerRetries, 0);
  assert.strictEqual(ok(3).factory.gates[0].reviewerRetries, 3);
  for (const bad of [4, -1, 1.5, "two", true]) assert.match(ok(bad).errors.join("; "), /reviewer_retries must be an integer from 0 to 3/, String(bad));
  const none = factoryOf({ ...BASE, gates: [{ id: "review", kind: "agent-review", profile: "profile-r" }] });
  assert.ok(!("reviewerRetries" in none.gates[0]), "an undeclared ladder never lands on the parsed gate, so no factory's digest moves");
  assert.deepStrictEqual(gates.GATE_DEFAULTS.reviewerBackoffMs, [300000, 900000, 2700000]);
});

test("a gate's reviewer ladder asks again after 5m then 15m on a factory with NO retry pool — no fix cycle, and the second answer passes", async () => {
  const factory = factoryOf(LADDER_BASE);
  assert.strictEqual(gates.executionPoolCap(factory.implementation, "retry"), 0, "the factory itself authorizes no re-ask");
  let call = 0;
  const asked = [];
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    review: () => {
      call += 1;
      asked.push(deps.now());
      return call <= 2 ? outageReview() : { ok: true, text: '```json\n{"verdict":"pass"}\n```' };
    },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.strictEqual(seen.reviews.length, 3);
  assert.deepStrictEqual(seen.reviews.map((r) => r.cycle), [0, 0, 0], "the same reviewer at the same cycle");
  assert.strictEqual(seen.fixes.length, 0);
  assert.ok(asked[1] - asked[0] >= 300000 && asked[1] - asked[0] < 900000, `the first re-ask waited the ladder's 5m step (${asked[1] - asked[0]}ms)`);
  assert.ok(asked[2] - asked[1] >= 900000 && asked[2] - asked[1] < 2700000, `the second waited 15m (${asked[2] - asked[1]}ms)`);
  assert.deepStrictEqual(seen.reviewRetries, [0, 1, 2], "each re-ask is a fresh launch identity on the shared count");
  assert.strictEqual(seen.pools.retry.spent, 2);
  assert.deepStrictEqual(seen.pools.ladder, { review: 2 }, "the gate's own count rides the same write");
});

test("an exhausted reviewer ladder escalates as reviewer-unavailable, carrying the reviewer's log tail — no fix cycle, no rescue", async () => {
  const factory = factoryOf({ ...LADDER_BASE, gates: [{ ...LADDER_BASE.gates[0], reviewer_retries: 2 }], rescue: { profile: "profile-rescue" } });
  const tail = '{"type":"turn.failed","error":{"message":"You\'ve hit your usage limit."}}';
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => ({ ...outageReview(), logTail: tail }) });
  deps.rescue = async () => {
    throw new Error("an unavailable reviewer is never rescued");
  };
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 3, "the first reading plus the two declared re-asks");
  assert.strictEqual(seen.fixes.length, 0);
  assert.strictEqual(res.gates[0].verdict, "reviewer-unavailable");
  assert.match(seen.escalations[0].outage.notRetried, /produced no verdict 3 times — gate review's reviewer ladder \(`reviewer_retries: 2`\) is spent/);
  assert.strictEqual(seen.escalations[0].evidence, tail, "the reviewer's own channel is the evidence");
  assert.match(seen.facts[0].markdown, /reviewer unavailable/);
  assert.match(seen.facts[0].markdown, /usage limit/, "the fact carries the log tail too");
});

test("a gate's ladder pays for its own re-asks — it never spends the pool the factory budgeted for its other gates", async () => {
  const factory = factoryOf({
    ...BASE,
    implementation: { profile: "profile-impl", retry: { attempts: 1, backoff_ms: 1000 } },
    gates: [
      { id: "laddered", kind: "agent-review", profile: "profile-codex-sol", cycles: 1, reviewer_retries: 2 },
      { id: "pooled", kind: "agent-review", profile: "profile-review", cycles: 1 },
    ],
  });
  const calls = { laddered: 0, pooled: 0 };
  const { deps, seen } = fakes({
    pools: { retry: { spent: 0 } },
    review: ({ gate }) => {
      calls[gate.id] += 1;
      const outages = gate.id === "laddered" ? 2 : 1;
      return calls[gate.id] <= outages ? outageReview() : { ok: true, text: '```json\n{"verdict":"pass"}\n```' };
    },
  });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "passed", res.reason);
  assert.deepStrictEqual(calls, { laddered: 3, pooled: 2 }, "the undeclared gate still got the factory's one retry after the ladder spent two re-asks");
  assert.strictEqual(seen.pools.retry.spent, 3, "every re-ask is on the shared count — it names the launches");
});

test("reviewer_retries: 0 escalates on the first no-verdict reading, still charging no fix cycle", async () => {
  const factory = factoryOf({
    ...LADDER_BASE,
    implementation: { profile: "profile-impl", retry: { attempts: 3, backoff_ms: 1000 } },
    gates: [{ ...LADDER_BASE.gates[0], reviewer_retries: 0 }],
  });
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(seen.reviews.length, 1, "the gate's own declaration wins over the factory pool");
  assert.strictEqual(seen.fixes.length, 0);
  assert.match(seen.escalations[0].outage.notRetried, /declares `reviewer_retries: 0`/);
});

test("a stop inside the ladder's backoff is interrupted, settles nothing, and leaves the asking-again stamp for --status", async () => {
  const factory = factoryOf(LADDER_BASE);
  const { deps, seen } = fakes({ pools: { retry: { spent: 0 } }, review: () => outageReview() });
  deps.stopping = () => seen.slept >= 1;
  const res = await gateRunner.runGatePipeline({ item: ITEM, factory, deps });
  assert.strictEqual(res.state, "interrupted");
  assert.match(res.reason, /reviewer re-ask 1\/3/);
  assert.strictEqual(seen.escalations.length + seen.facts.length + seen.demotions.length, 0, "nothing settled");
  assert.strictEqual(seen.pools.retry.due_at, 1_700_000_000_000 + 300000, "the resume waits out the rest of the 5m step");
  assert.deepStrictEqual(seen.pools.reviewer_unavailable, {
    gate: "review", profile: "profile-codex-sol", node_id: "task-demo", reading: 1, of: 4, due_at: 1_700_000_000_000 + 300000,
    reason: "the harness ended on an environment failure (credit-exhausted)",
  });
});

// The acceptance's end-to-end: a REAL Codex `turn.failed` stream — the ending of
// run 57a6143f, a usage-limit refusal with no stated reset — through the real
// review door (makeGateDeps: record classification, report read, log tail),
// the ladder, the escalation node it writes, and `spor work --status`.
test("a Codex turn.failed review drives the ladder, the reviewer-unavailable escalation and the --status line end to end", async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-ladder-"));
  fs.mkdirSync(path.join(home, "nodes"), { recursive: true });
  fs.writeFileSync(
    path.join(home, "nodes", "task-fix-me.md"),
    "---\nid: task-fix-me\ntype: task\ntitle: Make the bound exclusive\nsummary: The loop over-reads by one element.\nstatus: open\ndate: 2026-09-05\n---\n\nAcceptance: reading N items yields N.\n"
  );
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "spor-review-ladder-repo-"));
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", env: { ...gitEnv(), GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@x", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@x" } }).trim();
  g("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n;\n");
  g("add", "."); g("commit", "-q", "-m", "base");
  g("checkout", "-q", "-b", "task-fix-me");
  fs.writeFileSync(path.join(repo, "x.js"), "module.exports = (n) => n + 1;\n");
  g("commit", "-q", "-am", "implement");

  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home } });
  const dispatchRuns = require("../lib/shell/agent-dispatch-runner.js");
  const harnesses = require("../lib/shell/dispatch-harnesses.js");
  fs.mkdirSync(dispatchRuns.dispatchRunDir(home), { recursive: true });
  const factory = factoryOf({ ...BASE, gates: [{ id: "adversarial-review", kind: "agent-review", profile: "profile-codex-sol", cycles: 3, reviewer_retries: 2 }], rescue: { profile: "profile-rescue" } });
  const gate = factory.gates[0];
  const fixture = fs.readFileSync(path.join(__dirname, "fixtures", "codex-turn-failed.jsonl"), "utf8");
  // What the supervisor stamps from that stream: the adapter's own reading of
  // the `turn.failed` event, classified by the same signature table.
  const failed = fixture.split("\n").filter(Boolean).map((l) => JSON.parse(l)).map((e) => harnesses.getHarness("codex").failureFromEvent(e)).find(Boolean);
  const known = dispatchRuns.classifyTerminalText(failed.reason);
  assert.strictEqual(known.signal, "usage-limit");
  assert.ok(!known.reset_hint, "this ending states no reset, so it is the ladder's, not a pause's");

  const runId = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeee0001";
  dispatchRuns.atomicJson(dispatchRuns.runPaths(home, runId).record, { run_id: runId, node_id: "task-fix-me", state: "done", cwd: repo });
  let launches = 0;
  const real = sporCli.makeGateDeps(cfg, {
    record: { node_id: "task-fix-me", cwd: repo },
    entry: { run_id: runId, node_id: "task-fix-me", project: null },
    factory, slug: null, passthrough: {},
    warn: () => {}, log: () => {}, stopping: () => false, home,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    dispatch: async () => {
      launches += 1;
      const reviewRun = `ladder-review-run-${launches}`;
      const p = dispatchRuns.runPaths(home, reviewRun);
      const logPath = path.join(home, `${reviewRun}.log`);
      fs.writeFileSync(logPath, fixture);
      dispatchRuns.atomicJson(p.record, {
        run_id: reviewRun, node_id: null, name: "gate-adversarial-review", harness: "codex",
        launch_mode: "supervised-jsonl", state: "failed", terminal_state: "failed", created_at: new Date().toISOString(), finished_at: new Date().toISOString(),
        report_path: path.join(home, `${reviewRun}.report.md`), log_path: logPath, exit_code: 1,
        termination_class: known.class, termination_signal: known.signal, termination_reason: known.reason,
      });
      return { ok: true, run: { run_id: reviewRun, harness: "codex" } };
    },
  });
  assert.ok((await real.changedPaths({ trustedRef: "main" })).ok);

  // The pipeline over fakes for everything but the review door, on a clock
  // anchored at NOW so the --status line's "asking again at" is ahead of it.
  const item = { node_id: "task-fix-me", run_id: runId, project: null };
  const drive = (stopAfterFirst) => {
    const f = fakes({ pools: { retry: { spent: 0 } } });
    let clock = Date.now();
    f.deps.now = () => clock;
    f.deps.sleep = async (ms) => { clock += ms; f.seen.slept += 1; };
    f.deps.review = async (args) => {
      f.seen.reviews.push({ gate: args.gate.id, cycle: args.cycle });
      return real.review(args);
    };
    f.deps.rescue = async () => {
      throw new Error("an unavailable reviewer is never rescued");
    };
    if (stopAfterFirst) f.deps.stopping = () => f.seen.slept >= 1;
    return f;
  };

  // 1-3, first half: a stop inside the first 5m step — interrupted, and the
  // stamp the ladder wrote is what `spor work --status` renders.
  const stopped = drive(true);
  const first = await gateRunner.runGatePipeline({ item, factory, deps: stopped.deps });
  assert.strictEqual(first.state, "interrupted");
  assert.strictEqual(stopped.seen.facts.length + stopped.seen.escalations.length, 0);
  const wait = stopped.seen.pools.reviewer_unavailable;
  assert.strictEqual(wait.reading, 1);
  assert.strictEqual(wait.of, 3);
  await real.saveGatePools({ item, pools: stopped.seen.pools });
  workLoop.writeWorkerStatus(home, {
    worker_id: "w-ladder", pid: process.pid, started_at: new Date().toISOString(), updated_at: new Date().toISOString(),
    active: [], gating: [{ run_id: runId, node_id: "task-fix-me", harness: "codex", started_at: new Date().toISOString() }], recent: [], skipped: [],
  });
  const env = { SPOR_HOME: home, XDG_CONFIG_HOME: home };
  const text = cli(["work", "--status"], env);
  assert.strictEqual(text.status, 0, text.stderr);
  const at = new Date(wait.due_at).toISOString();
  assert.match(text.stdout, new RegExp(`^ {12}reviewer unavailable: adversarial-review under profile-codex-sol — no verdict 1/3, asking again at ${at.replace(/\./g, "\\.")}$`, "m"));
  const json = JSON.parse(cli(["work", "--status", "--json"], env).stdout);
  assert.strictEqual(json.workers[0].gating[0].reviewer_unavailable.asking_again_at, at);

  // 1-3, second half: left to run, the ladder asks twice more, then escalates
  // as reviewer-unavailable carrying the reviewer's own log tail.
  const full = drive(false);
  const res = await gateRunner.runGatePipeline({ item, factory, deps: full.deps });
  assert.strictEqual(res.state, "failed");
  assert.strictEqual(full.seen.reviews.length, 3, "the first reading and the two declared re-asks");
  assert.strictEqual(full.seen.fixes.length, 0, "an outage charges no fix cycle");
  assert.strictEqual(res.gates[0].verdict, "reviewer-unavailable");
  const esc = full.seen.escalations[0];
  assert.match(esc.outage.reason, /environment failure \(usage-limit\)/);
  assert.match(esc.outage.notRetried, /reviewer ladder \(`reviewer_retries: 2`\) is spent/);
  assert.match(esc.evidence, /"type":"turn\.failed"/, "the log tail is the evidence");
  assert.match(full.seen.facts[0].markdown, /reviewer unavailable/);
  // ...and the escalation node the real door writes from it.
  const written = await real.escalate({ ...esc, gate });
  assert.ok(written && written.ok, written && written.reason);
  const node = fs.readFileSync(path.join(home, "nodes", `${written.id}.md`), "utf8");
  assert.match(node, /could not review task-fix-me \(reviewer unavailable\)/);
  assert.match(node, /Evidence:/);
  assert.match(node, /hit your usage limit/);
  assert.match(node, /spor work --regate/);
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(repo, { recursive: true, force: true });
});

// task-spor-factory-spor-worker-restart-on-land-stale-outage-fix: a worker
// keeps the code it loaded, so the facts it writes say WHICH code judged them —
// a refusal made by since-fixed gate code must read as that from the graph
// alone. Without a `code`, every builder is byte-identical to before.
test("a gate fact, a rescue fact and an integration fact carry the code that judged them; without one they are byte-identical", () => {
  const integrationRunner = require("../lib/shell/integration-runner.js");
  const code = { stamp: "spor@1d3c104", commit: "1d3c104", branch: "main", root: "/srv/spor" };
  const base = { gate: { id: "review", kind: "agent-review", source: "inline" }, nodeId: "task-demo", runId: "run-abcdef12", project: "demo", verdict: "failed", detail: "no report", evidence: "", attempts: [{ verdict: "failed", detail: "no report" }], date: "2026-09-05", factory: "factory-spor" };
  const stamped = gateRunner.buildGateFact({ ...base, code });
  const bare = gateRunner.buildGateFact(base);
  assert.strictEqual(stamped.id, bare.id, "the stamp is not part of the fact's identity");
  assert.match(stamped.markdown, /\ndate: 2026-09-05\nworker_code: spor@1d3c104\nedges:\n/, "frontmatter carries worker_code beside the date");
  assert.match(stamped.markdown, /Judged by `spor work` running `spor@1d3c104` \(main\) — the code that worker had loaded at startup; a change to the gate code that landed on that checkout's ref after this commit was not running here\./);
  assert.doesNotMatch(stamped.markdown, /\/srv\/spor/, "the checkout's local path never reaches a graph fact");
  assert.doesNotMatch(bare.markdown, /worker_code|Judged by/);
  assert.strictEqual(gateRunner.buildGateFact({ ...base, code: null }).markdown, bare.markdown, "an explicit null is the bare fact");
  assert.strictEqual(gateRunner.buildGateFact({ ...base, code: { commit: null } }).markdown, bare.markdown, "an identity with no stamp says nothing");

  // An npm install has no commit: the stamp is the package, and the sentence
  // says an upgrade (not a land) is what would not have been running.
  const installed = gateRunner.buildGateFact({ ...base, code: { stamp: "@sporhq/spor@0.28.1", commit: null, branch: null, root: "/usr/lib/node_modules/@sporhq/spor" } });
  assert.match(installed.markdown, /worker_code: @sporhq\/spor@0\.28\.1\n/);
  assert.match(installed.markdown, /running `@sporhq\/spor@0\.28\.1` — an installed package; a later upgrade was not running here\./);

  const entry = { n: 1, gate: "review", category: "environment", diagnosis: "the reviewer backend was out", fixed: false, filed: [] };
  const rescue = gateRunner.buildRescueFact({ nodeId: "task-demo", runId: "run-abcdef12", project: "demo", entry, factory: "factory-spor", date: "2026-09-05", code });
  const rescueBare = gateRunner.buildRescueFact({ nodeId: "task-demo", runId: "run-abcdef12", project: "demo", entry, factory: "factory-spor", date: "2026-09-05" });
  assert.strictEqual(rescue.id, rescueBare.id);
  assert.match(rescue.markdown, /\nworker_code: spor@1d3c104\nedges:\n/);
  assert.match(rescue.markdown, /Judged by `spor work` running `spor@1d3c104`/);
  assert.doesNotMatch(rescueBare.markdown, /worker_code|Judged by/);

  const integration = { mode: "local", strategy: "merge", targetRef: "main" };
  const merge = integrationRunner.buildIntegrationFact({ integration, nodeId: "task-demo", runId: "run-abcdef12", project: "demo", verdict: "landed", detail: "", evidence: "", attempts: [], date: "2026-09-05", factory: "factory-spor", code });
  const mergeBare = integrationRunner.buildIntegrationFact({ integration, nodeId: "task-demo", runId: "run-abcdef12", project: "demo", verdict: "landed", detail: "", evidence: "", attempts: [], date: "2026-09-05", factory: "factory-spor" });
  assert.strictEqual(merge.id, mergeBare.id);
  assert.match(merge.markdown, /\nworker_code: spor@1d3c104\nedges:\n/);
  assert.doesNotMatch(mergeBare.markdown, /worker_code/);
});

test("runGatePipeline stamps the code its deps carry on every fact it records, and records none of it when handed nothing", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const code = { stamp: "spor@1d3c104", commit: "1d3c104", branch: "main", root: "/srv/spor" };
  const stamped = fakes();
  stamped.deps.code = code;
  const r = await gateRunner.runGatePipeline({ item: { node_id: "task-demo", run_id: "run-abcdef12", project: "demo" }, factory, deps: stamped.deps });
  assert.strictEqual(r.state, "passed");
  assert.strictEqual(stamped.seen.facts.length, 1);
  assert.match(stamped.seen.facts[0].markdown, /worker_code: spor@1d3c104\n/);
  assert.match(stamped.seen.facts[0].markdown, /Judged by `spor work` running `spor@1d3c104` \(main\)/);

  const bare = fakes();
  await gateRunner.runGatePipeline({ item: { node_id: "task-demo", run_id: "run-abcdef12", project: "demo" }, factory, deps: bare.deps });
  assert.doesNotMatch(bare.seen.facts[0].markdown, /worker_code|Judged by/, "no code handed in: the fact is what it always was");
});

test("end to end: the gate fact a real worker writes names the code it ran, and the write passes the local validator with the stamp", () => {
  const { home, nodes } = cliFixture({ factoryPayload: OK_FACTORY });
  const r = cli(
    ["work", "--once", "--max", "1", "--interval", "1", "--no-brief", "--no-worktree", "--factory", "factory-demo"],
    { SPOR_HOME: home, XDG_CONFIG_HOME: home, GATE_OUTFILE: path.join(home, "invocations.jsonl"), PATH: pathWithOnlyGitAndNode() }
  );
  assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
  const facts = fs.readdirSync(nodes).filter((f) => f.startsWith("art-gate-acceptance-ready-"));
  assert.strictEqual(facts.length, 1, `expected one gate fact, saw ${fs.readdirSync(nodes)}`);
  const body = fs.readFileSync(path.join(nodes, facts[0]), "utf8");
  // This test runs the CLI from its own checkout (or an install): either way
  // the worker has ONE identity and stamps it — `<repo>@<sha>` or `<pkg>@<ver>`.
  const { workerCodeIdentity } = require("../bin/spor.js");
  const me = workerCodeIdentity();
  assert.match(body, new RegExp(`\\nworker_code: ${me.stamp.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}\\n`), body);
  assert.match(body, /Judged by `spor work` running `/);
});

// The self-hosting default: a factory that judges the very repo the worker's
// own code is loaded from turns `--restart-on-land` on by default — the one
// case where "the watched ref moved past" always means "your gate code moved".
// A factory judging any other repo, an explicit opt-out, and a bare worker are
// all byte-identical to the shipped off default.
test("spor work turns --restart-on-land on by default only for a factory that judges the worker's own repo, and an explicit opt-out wins", () => {
  const { workerCodeIdentity } = require("../bin/spor.js");
  const me = workerCodeIdentity();
  if (!me.commit) return; // an npm install has no checkout to watch — the default cannot arm there, and the flag says so
  const run = (payload, env = {}, extra = []) => {
    const { home } = cliFixture({ factoryPayload: payload });
    const r = cli(["work", "--once", "--interval", "1", "--factory", "factory-demo", ...extra], { SPOR_HOME: home, XDG_CONFIG_HOME: home, PATH: pathWithOnlyGitAndNode(), ...env });
    assert.strictEqual(r.status, 0, `${r.stderr}\n${r.stdout}`);
    return r.stdout;
  };
  const self = run({ ...OK_FACTORY, repos: [me.repo] });
  assert.match(self, new RegExp(`work: --restart-on-land is on by default — factory factory-demo judges ${me.repo}, the repo this worker's own code is loaded from; run it under a supervisor that restarts it \\(work\\.restartOnLand: false or SPOR_WORK_RESTART_ON_LAND=0 opts out\\)`), self);
  assert.match(self, /work: watching \S+ in \S+ for a commit that moves past /, "the notice is armed on the checkout, as before");

  const optedOut = run({ ...OK_FACTORY, repos: [me.repo] }, { SPOR_WORK_RESTART_ON_LAND: "0" });
  assert.doesNotMatch(optedOut, /--restart-on-land is on by default/, "an explicit 0 is a deliberate 'run stale until I restart you'");

  const flagOff = run({ ...OK_FACTORY, repos: [me.repo] }, {}, ["--no-restart-on-land"]);
  assert.doesNotMatch(flagOff, /--restart-on-land is on by default/, "--no-restart-on-land is an explicit opt-out too");
  const flagOn = run({ ...OK_FACTORY, repos: ["demo"] }, {}, ["--restart-on-land"]);
  assert.doesNotMatch(flagOn, /is on by default/, "an explicit --restart-on-land is not announced as a default");

  const nodeIdForm = run({ ...OK_FACTORY, repos: [`repo-${me.repo}`] });
  assert.match(nodeIdForm, /--restart-on-land is on by default/, "the repo node-id spelling admits the slug, as the scope guard does");

  const other = run({ ...OK_FACTORY, repos: ["demo"] });
  assert.doesNotMatch(other, /--restart-on-land is on by default/, "a factory judging another repo keeps the shipped default");
  const unscoped = run(OK_FACTORY);
  assert.doesNotMatch(unscoped, /--restart-on-land is on by default/, "an unscoped factory keeps the shipped default");
});

test("the code stamp names the writer, not the fact: an occupant written by older code is the same node, and the loaded identity is memoized for the process", () => {
  const sporCli = require("../bin/spor.js");
  const base = { gate: { id: "review", kind: "agent-review", source: "inline" }, nodeId: "task-demo", runId: "run-abcdef12", project: "demo", verdict: "failed", detail: "no report", evidence: "", attempts: [], date: "2026-09-05", factory: "factory-spor" };
  const old = gateRunner.buildGateFact({ ...base, code: { stamp: "spor@1d3c104", commit: "1d3c104", branch: "main", root: "/srv/spor" } });
  const newer = gateRunner.buildGateFact({ ...base, code: { stamp: "spor@a449700", commit: "a449700", branch: "main", root: "/srv/spor" } });
  const bare = gateRunner.buildGateFact(base);
  assert.notStrictEqual(old.markdown, newer.markdown);
  assert.strictEqual(sporCli.gateNodeEquivalent(old.markdown, newer.markdown), true, "a resumed pipeline on newer code adopts the older code's fact");
  assert.strictEqual(sporCli.gateNodeEquivalent(bare.markdown, newer.markdown), true, "...including one written before the stamp existed");
  assert.strictEqual(sporCli.gateNodeEquivalent(old.markdown, gateRunner.buildGateFact({ ...base, verdict: "passed", code: { stamp: "spor@1d3c104" } }).markdown), false, "a different verdict is still a different node");
  // What a worker LOADED never follows the checkout: one memoized object per process.
  assert.strictEqual(sporCli.workerCodeIdentity(), sporCli.workerCodeIdentity());
});

// issue-spor-controller-completion-without-implementation-block-never-submits-
// candidate: `"completion": {"by": "controller"}` alone (§2.4 E10) armed the
// controller's completion write but never pinned or submitted the candidate —
// the pin was gated on a declared `implementation:` block — so the execution
// store refused every gate verdict `no_candidate` and every completion
// `execution_boundary`. The boundary alone now takes the stage's defaults, so
// the candidate is pinned and SUBMITTED before gate 0 exactly as it is for
// `"implementation": {}`, and an unpublished one is refused, never judged.
test("controller completion WITHOUT an implementation block pins and submits the candidate before gate 0, exactly as `implementation: {}` does", async () => {
  const gatesList = [{ id: "acceptance", kind: "command", command: "npm test" }];
  for (const payload of [{ completion: { by: "controller" } }, { implementation: {} }]) {
    const factory = factoryOf({ ...BASE, gates: gatesList, ...payload });
    assert.strictEqual(factory.completion.by, "controller");
    const pins = [];
    const f = fakes();
    f.deps.pinCandidate = async (args) => { pins.push(args.submittedBy); return { ok: true, change: "created", candidate: { candidate_id: "cand-a", reference: { verified_at: "2026-10-15" } } }; };
    const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
    assert.strictEqual(result.state, "passed", JSON.stringify(payload));
    assert.ok(pins.length >= 1, `${JSON.stringify(payload)}: the candidate is pinned (and so submitted) before any gate settles`);
    assert.strictEqual(result.gates.find((g) => g.gate === "acceptance").candidate_id, "cand-a", "the gate verdict is bound to the submitted candidate");

    // A candidate no reader could obtain is not a submission: the pipeline
    // refuses it rather than judging gates the store would refuse.
    const g = fakes();
    g.deps.pinCandidate = async () => ({ ok: true, change: "created", candidate: { candidate_id: "cand-a" }, publish_pending: { reason: "bundle store unwritable" } });
    const refused = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: g.deps });
    assert.notStrictEqual(refused.state, "passed", `${JSON.stringify(payload)}: an unsubmitted candidate never passes`);
    assert.deepStrictEqual(g.seen.suites, [], "no gate is judged without a submitted candidate");
  }
});

// issue-spor-integration-landed-not-recorded-on-server-execution: a gate
// whose fact write failed (a server timeout) still has a verdict that stands,
// and the execution store must hear it — keyed on the fact's deterministic id
// — or it refuses the integration start and every completion after it.
test("a gate verdict whose fact could not be written is still reported to the execution store, keyed on the fact's minted id", async () => {
  const factory = factoryOf({ ...BASE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] });
  const f = fakes();
  const minted = [];
  f.deps.recordFact = async (args) => { minted.push(args.id); return { ok: false, reason: "server did not answer (timed out after 15000ms)" }; };
  const reported = [];
  f.deps.gateEvidenceRecorded = async (args) => { reported.push(args); return { ok: true }; };
  const result = await gateRunner.runGatePipeline({ item: ITEM, factory, deps: f.deps });
  assert.equal(result.state, "passed");
  assert.deepEqual(result.facts, [], "no fact landed");
  assert.equal(reported.length, 1);
  assert.equal(reported[0].gate.id, "acceptance");
  assert.equal(reported[0].verdict, "passed");
  assert.equal(reported[0].fact, minted[0], "the idempotency identity is the fact id the write would have used");
});
