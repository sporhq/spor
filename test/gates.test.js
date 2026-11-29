// The FACTORY DEFINITION vocabulary (lib/kernel/gates.js,
// task-spor-work-gate-pipeline) — the pure half of the gate pipeline: parsing a
// graph-resident factory, folding inline and referenced gates into one list,
// matching declared globs against a diff, and reading a review's structured
// verdict.
//
// The properties worth pinning here are the FAIL-CLOSED ones. A definition that
// does not validate must refuse (a worker that runs ungated on a typo is the
// failure mode enforcement-in-code exists to remove), and an unreadable review
// verdict must never read as a pass.
const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");

const gates = require("../lib/kernel/gates.js");
const sat = require("../lib/kernel/satisfiability.js");

function factoryBody(payload) {
  return ["Some prose about this factory.", "", "```json", JSON.stringify(payload, null, 2), "```", ""].join("\n");
}

const INLINE = {
  factory: "demo",
  trusted_ref: "main",
  protected_paths: ["test/**"],
  test_lane_profile: "profile-test-writer",
  risk_classes: { "touches:auth": ["lib/auth.js", "**/auth/**"] },
  gates: [
    { id: "acceptance", kind: "command", command: "npm test" },
    { id: "review", kind: "agent-review", profile: "profile-codex-review", cycles: 2 },
    { id: "security", kind: "human", risk: ["touches:auth"] },
  ],
};

test("a factory declares an ordered list of the three gate kinds", () => {
  const { factory, errors } = gates.parseFactory(factoryBody(INLINE), { id: "factory-demo" });
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(
    factory.gates.map((g) => [g.id, g.kind]),
    [["acceptance", "command"], ["review", "agent-review"], ["security", "human"]]
  );
  assert.strictEqual(factory.trustedRef, "main");
  assert.strictEqual(factory.testLaneProfile, "profile-test-writer");
  assert.strictEqual(factory.gates[1].cycles, 2);
  assert.strictEqual(factory.gates[0].timeoutMs, gates.GATE_DEFAULTS.commandTimeoutMs);
  assert.strictEqual(factory.gates[0].reruns, 0, "a command gate declares no reruns by default");
});

test("a command gate's `reruns` is a bounded same-tree rerun budget: default 0, declared as given, capped at 3, and read by rerunDecision", () => {
  const declared = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 1 }] }), { id: "factory-demo" });
  assert.deepStrictEqual(declared.errors, []);
  assert.strictEqual(declared.factory.gates[0].reruns, 1);
  const capped = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: 99 }] }), { id: "factory-demo" });
  assert.strictEqual(capped.factory.gates[0].reruns, gates.GATE_DEFAULTS.maxReruns);
  const junk = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "acceptance", kind: "command", command: "npm test", reruns: "lots" }] }), { id: "factory-demo" });
  assert.strictEqual(junk.factory.gates[0].reruns, 0, "an unreadable value falls back to the default, never to unbounded");
  // attempt is 1-based: `reruns: 1` is exactly two runs.
  assert.strictEqual(gates.rerunDecision({ reruns: 1 }, 1), "rerun");
  assert.strictEqual(gates.rerunDecision({ reruns: 1 }, 2), "charge");
  assert.strictEqual(gates.rerunDecision({}, 1), "charge", "a definition with no reruns key is byte-identical to before the knob");
  assert.strictEqual(gates.rerunDecision(null, 1), "charge");
  assert.strictEqual(gates.rerunCap({ reruns: 7 }), gates.GATE_DEFAULTS.maxReruns);
});

// issue-spor-parse-implementation-completion-error-nulls-implementation
// finding #5 / task-spor-gates-sweep-intor-fields-to-guarded-helpers: every
// declared count/ms field in a gate — not just the implementation-stage ones
// `countOr`/`msOrInherit` were introduced for — must fall back to its
// documented default on a blank/null/false/array value rather than clamping
// to the floor via bare `intOr` (`Number(null)`/`Number(false)`/`Number([])`
// are all a finite 0). `cycles` is shared by every gate kind; `reruns` and
// `timeout_ms` are command-gate-only.
test("a gate's cycles, and a command gate's reruns and timeout_ms, take the documented default on an unreadable declared value, never the floor", () => {
  const cmd = (extra) => gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "acceptance", kind: "command", command: "npm test", ...extra }] }), { id: "factory-demo" }).factory.gates[0];
  for (const junk of ["", null, false, []]) {
    const label = JSON.stringify(junk);
    assert.strictEqual(cmd({ cycles: junk }).cycles, gates.GATE_DEFAULTS.cycles, `cycles ${label} must take the documented default`);
    assert.strictEqual(cmd({ reruns: junk }).reruns, gates.GATE_DEFAULTS.reruns, `reruns ${label} must take the documented default, never the 0 floor`);
    assert.strictEqual(cmd({ timeout_ms: junk }).timeoutMs, gates.GATE_DEFAULTS.commandTimeoutMs, `timeout_ms ${label} must take the documented default, never the 1000ms floor`);
  }
  // A readable but out-of-range number still clamps (the convention every
  // count/ms field in this file keeps).
  assert.strictEqual(cmd({ cycles: 99 }).cycles, 10);
  assert.strictEqual(cmd({ timeout_ms: 1 }).timeoutMs, 1000);
});

test("an agent-review gate's await_ms takes the documented default on an unreadable declared value, never the 1000ms floor", () => {
  const review = (extra) => gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "review", kind: "agent-review", profile: "profile-codex-review", ...extra }] }), { id: "factory-demo" }).factory.gates[0];
  for (const junk of ["", null, false, []]) {
    assert.strictEqual(review({ await_ms: junk }).awaitMs, gates.GATE_DEFAULTS.reviewAwaitMs, `await_ms ${JSON.stringify(junk)} must take the documented default`);
  }
  assert.strictEqual(review({ await_ms: 1 }).awaitMs, 1000, "a readable out-of-range value still clamps to the floor");
});

// The marquee bug the sweep exists for: `approval_timeout_ms: null` read as
// `Number(null) === 0` — a ZERO timeout, not the documented one-day default.
test("a human gate's approval_timeout_ms and poll_ms take the documented default on an unreadable declared value — never a zero approval timeout", () => {
  const human = (extra) => gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "security", kind: "human", ...extra }] }), { id: "factory-demo" }).factory.gates[0];
  for (const junk of ["", null, false, []]) {
    const label = JSON.stringify(junk);
    assert.strictEqual(human({ approval_timeout_ms: junk }).approvalTimeoutMs, gates.GATE_DEFAULTS.approvalTimeoutMs, `approval_timeout_ms ${label} must take the documented default, never a zero timeout`);
    assert.strictEqual(human({ poll_ms: junk }).pollMs, gates.GATE_DEFAULTS.approvalPollMs, `poll_ms ${label} must take the documented default`);
  }
  // approval_timeout_ms floors at 0 — a genuinely declared 0 (an immediate,
  // already-expired timeout) must survive, distinct from an unreadable value.
  assert.strictEqual(human({ approval_timeout_ms: 0 }).approvalTimeoutMs, 0, "a declared zero is a real value, not the blank/null/false hazard");
  assert.strictEqual(human({ poll_ms: 1 }).pollMs, 1000, "a readable out-of-range value still clamps to the floor");
});

// The `integration:` block reads cycles/reruns/timeout_ms through the same
// guarded helper as a command gate's.
test("the integration block's cycles, reruns and timeout_ms take the documented default on an unreadable declared value", () => {
  const base = { gates: [{ id: "acceptance", kind: "command", command: "npm test" }] };
  const withIntegration = (extra) => gates.parseFactory(factoryBody({ ...base, integration: { mode: "local", command: "npm test", ...extra } })).factory.integration;
  for (const junk of ["", null, false, []]) {
    const label = JSON.stringify(junk);
    assert.strictEqual(withIntegration({ cycles: junk }).cycles, gates.GATE_DEFAULTS.cycles, `integration.cycles ${label} must take the documented default`);
    assert.strictEqual(withIntegration({ reruns: junk }).reruns, gates.GATE_DEFAULTS.reruns, `integration.reruns ${label} must take the documented default`);
    assert.strictEqual(withIntegration({ timeout_ms: junk }).timeoutMs, gates.GATE_DEFAULTS.commandTimeoutMs, `integration.timeout_ms ${label} must take the documented default`);
  }
});

test("an INLINE gate and a REFERENCED shareable gate node fold into the same object", () => {
  const shared = { id: "adversarial", kind: "agent-review", profile: "profile-codex-review", cycles: 2 };
  const inline = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ ...shared }] }), { id: "factory-demo" });
  const referenced = gates.parseFactory(
    factoryBody({ ...INLINE, gates: [{ ref: "gate-adversarial" }] }),
    { id: "factory-demo", gateNodes: new Map([["gate-adversarial", shared]]) }
  );
  assert.deepStrictEqual(inline.errors, []);
  assert.deepStrictEqual(referenced.errors, []);
  // Identical but for the provenance stamp — which is the only thing downstream
  // is allowed to be able to tell apart.
  const { source: a, ...inlineGate } = inline.factory.gates[0];
  const { source: b, ...refGate } = referenced.factory.gates[0];
  assert.deepStrictEqual(refGate, inlineGate);
  assert.strictEqual(a, "inline");
  assert.strictEqual(b, "gate-adversarial");
});

test("keys written beside a ref override the shared gate's own", () => {
  const shared = { id: "adversarial", kind: "agent-review", profile: "profile-codex-review", cycles: 5 };
  const { factory, errors } = gates.parseFactory(
    factoryBody({ ...INLINE, gates: [{ ref: "gate-adversarial", cycles: 1 }] }),
    { id: "f", gateNodes: new Map([["gate-adversarial", shared]]) }
  );
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(factory.gates[0].cycles, 1);
  assert.strictEqual(factory.gates[0].profile, "profile-codex-review");
});

test("a reference the graph could not supply is an ERROR, never a silently dropped gate", () => {
  const { factory, errors } = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ ref: "gate-missing" }] }), { id: "f" });
  assert.strictEqual(factory, null);
  assert.match(errors.join("\n"), /gate-missing/);
});

test("a definition that does not validate refuses — the worker never runs on a half-read factory", () => {
  const cases = [
    [{ ...INLINE, gates: [{ id: "x", kind: "command" }] }, /needs a 'command'/],
    [{ ...INLINE, gates: [{ id: "x", kind: "agent-review" }] }, /needs a 'profile'/],
    [{ ...INLINE, gates: [{ id: "x", kind: "smoke-test", command: "y" }] }, /must be one of/],
    [{ ...INLINE, gates: [] }, /declares no gates/],
    [{ ...INLINE, test_lane_profile: "", gates: INLINE.gates.slice(0, 1) }, /no separate lane to route to/],
    [{ ...INLINE, gates: [{ id: "a", kind: "human", risk: ["touches:nothing"] }] }, /not declared in 'risk_classes'/],
    [
      { ...INLINE, gates: [{ id: "dup", kind: "command", command: "a" }, { id: "dup", kind: "command", command: "b" }] },
      /duplicate gate id/,
    ],
  ];
  for (const [payload, re] of cases) {
    const { factory, errors } = gates.parseFactory(factoryBody(payload), { id: "f" });
    assert.strictEqual(factory, null, `expected a refusal for ${JSON.stringify(payload.gates)}`);
    assert.match(errors.join("\n"), re);
  }
});

test("a factory declares the repos it may judge, defaulting to its own project stamp", () => {
  // issue-spor-work-scope-union-factory-mismatch: the worker's --project token
  // unions a grouping, so what a factory may GATE has to be declared on the
  // factory rather than inferred from however the worker was scoped.
  const declared = gates.parseFactory(factoryBody({ ...INLINE, repos: ["spor-server", "Spor-Docs"] }), { id: "f", project: "spor" });
  assert.deepStrictEqual(declared.errors, []);
  assert.deepStrictEqual(declared.factory.repos, ["spor-server", "spor-docs"], "declared repos win over the node's own stamp, normalized");

  const inherited = gates.parseFactory(factoryBody(INLINE), { id: "f", project: "spor-server" });
  assert.deepStrictEqual(inherited.factory.repos, ["spor-server"], "undeclared falls back to the factory node's own project");

  const unscoped = gates.parseFactory(factoryBody(INLINE), { id: "f" });
  assert.deepStrictEqual(unscoped.factory.repos, [], "neither declared nor stamped: unscoped, exactly as before this field");

  // Fail closed on a typo: an empty `repos` reads like "judge everything",
  // which is the very bug — so it refuses instead.
  const empty = gates.parseFactory(factoryBody({ ...INLINE, repos: [] }), { id: "f", project: "spor" });
  assert.strictEqual(empty.factory, null);
  assert.match(empty.errors.join("\n"), /'repos' is declared but names no repo/);
});

test("repoScope tolerates the node-id spelling one way only, and an unstamped item is outside every scope", () => {
  const scope = gates.repoScope(["spor-server"]);
  assert.strictEqual(gates.inRepoScope("spor-server", scope), true);
  assert.strictEqual(gates.inRepoScope("SPOR-SERVER", scope), true, "case is not identity");
  assert.strictEqual(gates.inRepoScope("spor", scope), false, "a sibling repo in the same grouping is OUT");
  // Declaring the `repo-<slug>` node-id form also admits items stamped with the
  // bare slug, which is what an item actually carries.
  assert.strictEqual(gates.inRepoScope("spor-server", gates.repoScope(["repo-spor-server"])), true);
  // The inverse is deliberately NOT true: a repo genuinely named `repo-tools`
  // is a different repo from `tools`, and admitting it would be a fail-OPEN in
  // a guard whose whole job is to fail closed.
  assert.strictEqual(gates.inRepoScope("repo-tools", gates.repoScope(["tools"])), false);
  assert.strictEqual(gates.inRepoScope("repo-", gates.repoScope([""])), true, "an empty declaration is no scope at all, not a `repo-` wildcard");
  // Fail closed: no stamp, no idea which repo — do not gate it.
  assert.strictEqual(gates.inRepoScope(null, scope), false);
  assert.strictEqual(gates.inRepoScope("", scope), false);
  // An empty scope is "unscoped" and admits everything, including no stamp.
  for (const p of ["anything", null, ""]) assert.strictEqual(gates.inRepoScope(p, gates.repoScope([])), true);
});

test("a graph's projectAliases resolves a historical stamp against a current-slug scope, and vice versa (task-spor-factory-alias-resolution-local-mode)", () => {
  // Only `graph.projectAliases` is read — a minimal stand-in for a loaded
  // local-mode graph is enough, mirroring the real map's shape (slug/id ->
  // canonical repo-node id, see projectAliasMap in lib/kernel/graph.js).
  const graph = { projectAliases: { spor: "repo-spor", substrate: "repo-spor", "cc-context-substrate": "repo-spor" } };

  // Current-slug declaration, historical stamp on the item.
  const scope = gates.repoScope(["spor"], graph);
  assert.strictEqual(gates.inRepoScope("substrate", scope, graph), true, "a legacy stamp resolves to the same repo as the declared current slug");
  assert.strictEqual(gates.inRepoScope("substrate", scope), false, "without the graph the raw comparison still fails closed");

  // Historical declaration, current-slug stamp on the item — the alias
  // expansion works in whichever direction the declaration and stamp diverge.
  const legacyScope = gates.repoScope(["cc-context-substrate"], graph);
  assert.strictEqual(gates.inRepoScope("spor", legacyScope, graph), true);

  // A genuinely different repo's alias must not leak in.
  const otherGraph = { projectAliases: { spor: "repo-spor", "spor-server": "repo-spor-server" } };
  assert.strictEqual(gates.inRepoScope("spor-server", gates.repoScope(["spor"], otherGraph), otherGraph), false);

  // No graph, no alias map, or an unrecognized stamp: falls through to the raw
  // comparison exactly as before — never a fail-open.
  assert.strictEqual(gates.inRepoScope("substrate", gates.repoScope(["spor"], null), null), false);
  assert.strictEqual(gates.inRepoScope("unknown-repo", scope, graph), false);
});

test("a node with no fenced json payload is not a factory", () => {
  const { factory, errors } = gates.parseFactory("just prose", { id: "f" });
  assert.strictEqual(factory, null);
  assert.match(errors.join("\n"), /no fenced ```json payload/);
});

test("protectedHits names the protected test paths a change touched", () => {
  const changed = ["lib/graph.js", "test/graph.test.js", "docs/x.md", "conformance/goldens/a.txt"];
  assert.deepStrictEqual(gates.protectedHits(changed, ["test/**", "conformance/"]), [
    "test/graph.test.js",
    "conformance/goldens/a.txt",
  ]);
  assert.deepStrictEqual(gates.protectedHits(["lib/graph.js"], ["test/**"]), []);
  // No declared protected paths = nothing is protected (and the definition
  // parser already refuses paths without a lane).
  assert.deepStrictEqual(gates.protectedHits(changed, []), []);
});

test("a human gate arms only on the risk classes its change actually touched", () => {
  const riskClasses = { "touches:auth": ["lib/auth.js"], "touches:money": ["billing/**"] };
  const gate = { risk: ["touches:auth"] };
  assert.strictEqual(gates.humanGateArmed(gate, ["lib/auth.js"], riskClasses).armed, true);
  assert.strictEqual(gates.humanGateArmed(gate, ["billing/x.js"], riskClasses).armed, false);
  assert.strictEqual(gates.humanGateArmed(gate, [], riskClasses).armed, false);
  // A gate naming NO class is unconditional.
  assert.strictEqual(gates.humanGateArmed({ risk: [] }, ["README.md"], riskClasses).armed, true);
  const armed = gates.armedRiskClasses(["lib/auth.js", "billing/x.js"], riskClasses);
  assert.deepStrictEqual(armed.map((a) => a.class), ["touches:auth", "touches:money"]);
});

test("a review verdict is READ from its structured block — and anything unreadable fails closed", () => {
  const pass = gates.parseReviewVerdict('prose\n```json\n{"verdict": "pass", "findings": []}\n```\n');
  assert.deepStrictEqual([pass.ok, pass.passed], [true, true]);

  const changes = gates.parseReviewVerdict(
    '```json\n{"verdict": "changes_requested", "findings": [{"severity":"blocking","file":"a.js","summary":"off by one","evidence":"node -e ... prints 4, expected 3"}]}\n```'
  );
  assert.deepStrictEqual([changes.ok, changes.passed, changes.findings.length], [true, false, 1]);
  assert.match(gates.renderFindings(changes.findings), /\[blocking\] a\.js — off by one/);

  // findings with no verdict word: empty passes; a non-blocking one is a
  // pass with notes; a demonstrated blocking one is not.
  assert.strictEqual(gates.parseReviewVerdict('```json\n{"findings": []}\n```').passed, true);
  assert.strictEqual(gates.parseReviewVerdict('```json\n{"findings": [{"summary":"x"}]}\n```').passed, true);
  assert.strictEqual(gates.parseReviewVerdict('```json\n{"findings": [{"severity":"blocking","summary":"x","evidence":"npm test fails"}]}\n```').passed, false);

  // The LAST block wins — a reviewer that quotes the schema before answering.
  const quoted = gates.parseReviewVerdict(
    'I will answer as\n```json\n{"verdict": "pass"}\n```\nand my answer is\n```json\n{"verdict": "changes_requested", "findings": [{"severity":"blocking","summary":"x","evidence":"repro"}]}\n```'
  );
  assert.strictEqual(quoted.passed, false);

  // A "pass" that reports its own blocking findings contradicts itself, and the
  // findings win — taking the word over the evidence is the laundering this
  // parser exists to prevent.
  const contradictory = gates.parseReviewVerdict(
    '```json\n{"verdict":"pass","findings":[{"severity":"blocking","file":"a.js","summary":"drops records","evidence":"the sync test drops row 3"}]}\n```'
  );
  assert.strictEqual(contradictory.passed, false);
  assert.strictEqual(contradictory.findings.length, 1);
  assert.match(contradictory.error, /blocking/);
  // A pass WITH non-blocking notes is still a pass.
  assert.strictEqual(
    gates.parseReviewVerdict('```json\n{"verdict":"pass","findings":[{"severity":"minor","summary":"nit"}]}\n```').passed,
    true
  );

  for (const bad of ["", "looks good to me!", "```json\n{not json}\n```", '```json\n{"verdict": "maybe"}\n```']) {
    const v = gates.parseReviewVerdict(bad);
    assert.strictEqual(v.ok, false, `expected ${JSON.stringify(bad)} to be unreadable`);
    assert.strictEqual(v.passed, false, "an unreadable verdict must never read as a pass");
  }
});

// task-spor-review-gate-stateful-bounded: the severity floor. Only `blocking`
// blocks, and only when the reviewer demonstrated it — the first live run's
// reviewer re-opened the gate every cycle on `major` notes and undemonstrated
// readings of the code, and the fix cycles chased a moving target.
test("only a DEMONSTRATED `blocking` finding blocks — major/critical are advisory, and blocking-without-evidence is advisory too, never a failure", () => {
  const major = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"major","file":"a.js","summary":"stale checkpoint"},{"severity":"critical","summary":"was blocking under the old floor"}]}\n```');
  assert.deepStrictEqual([major.ok, major.passed], [true, true], "changes_requested with nothing blocking is a pass with notes");
  assert.strictEqual(major.verdict, "pass");
  assert.match(major.note, /rated nothing blocking/);
  assert.deepStrictEqual(major.findings.map((f) => f.blocking), [false, false]);

  // Rule 5: a blocking finding nobody demonstrated cannot be ENFORCED, so an
  // explicit changes_requested backed only by such findings does not fail the
  // gate — the contract is demonstrated-only. (The second cut read this case
  // as fail-closed, which charged fix cycles and, at the cap, a person to
  // findings nobody demonstrated — review finding 1 on the third cut.) It is a
  // pass that carries the downgraded findings as advisory, with a note saying
  // exactly what the reviewer claimed and could not back.
  const undemonstrated = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","summary":"I think this races"}]}\n```');
  assert.deepStrictEqual([undemonstrated.ok, undemonstrated.passed], [true, true], "changes_requested backed by nothing demonstrated does not block");
  assert.strictEqual(undemonstrated.verdict, "pass");
  assert.strictEqual(undemonstrated.undemonstrated, 1);
  assert.match(undemonstrated.note, /rated 1 finding blocking but demonstrated none of them .* recorded as advisory; only a demonstrated blocking finding fails the gate/);
  assert.strictEqual(undemonstrated.error, undefined);
  assert.strictEqual(undemonstrated.findings[0].blocking, false);
  assert.match(undemonstrated.findings[0].note, /without evidence/);
  assert.match(gates.renderFindings(undemonstrated.findings), /\[blocking, advisory\] a\.js — I think this races \(rated blocking without evidence/);
  // A demonstrated blocking finding beside an undemonstrated one is an
  // ordinary changes_requested (the demonstrated one blocks, readably).
  const mixed = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","summary":"argued"},{"severity":"blocking","summary":"shown","evidence":"npm test fails"}]}\n```');
  assert.deepStrictEqual([mixed.ok, mixed.passed, mixed.findings.map((f) => f.blocking)], [true, false, [false, true]]);
  // …and a "pass" that lists an undemonstrated blocking finding is what the
  // reviewer said it is: a pass with an advisory note (rule 5 is about a
  // request for changes the protocol cannot back, not about notes).
  const passNote = gates.parseReviewVerdict('```json\n{"verdict":"pass","findings":[{"severity":"blocking","summary":"maybe"}]}\n```');
  assert.deepStrictEqual([passNote.ok, passNote.passed], [true, true]);

  // Demonstrated: `evidence` (or its aliases) names what was run.
  for (const key of ["evidence", "reproduction", "repro"]) {
    const v = gates.parseReviewVerdict(`\`\`\`json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","summary":"x","${key}":"node test/a.test.js -> AssertionError"}]}\n\`\`\``);
    assert.strictEqual(v.passed, false, `${key} demonstrates the finding`);
    assert.strictEqual(v.findings[0].blocking, true);
  }
});

test("on a fix cycle a NEW blocking finding must be one the fix introduced — otherwise it is advisory, never a moved goalpost", () => {
  const text = (introduced) =>
    `\`\`\`json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"b.js","summary":"pre-existing race","evidence":"repro script"${introduced === undefined ? "" : `,"introduced_by_fix":${introduced}`}}]}\n\`\`\``;
  // Cycle 0: no fix yet, so the attribution is not asked for.
  assert.strictEqual(gates.parseReviewVerdict(text(undefined), { cycle: 0 }).passed, false);
  // Cycle 1: not attributed to the fix -> advisory.
  const later = gates.parseReviewVerdict(text(undefined), { cycle: 1 });
  assert.strictEqual(later.passed, true);
  assert.match(later.findings[0].note, /not introduced by the fix/);
  assert.strictEqual(gates.parseReviewVerdict(text(false), { cycle: 1 }).passed, true);
  // Attributed AND demonstrated -> blocks.
  assert.strictEqual(gates.parseReviewVerdict(text(true), { cycle: 1 }).passed, false);
});

test("a verdict must answer every prior finding — one it ignores is unreadable and counts as changes_requested for the prior set only", () => {
  const prior = [
    { id: "F1", severity: "blocking", file: "a.js", summary: "cascade runs before the CAS" },
    { id: "F2", severity: "blocking", file: "a.js", summary: "auth reads a different snapshot" },
  ];
  // Memoryless: no `prior` at all, and a brand-new blocking finding.
  const memoryless = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"c.js","summary":"the lock can expire","evidence":"repro","introduced_by_fix":true}]}\n```',
    { prior, cycle: 1 }
  );
  assert.strictEqual(memoryless.ok, false, "ignoring the prior set is unreadable");
  assert.strictEqual(memoryless.passed, false);
  assert.deepStrictEqual(memoryless.unanswered, ["F1", "F2"]);
  assert.deepStrictEqual(memoryless.findings.map((f) => f.id), ["F1", "F2"], "the fix cycle gets the PRIOR set, not the new finding");
  assert.match(memoryless.error, /ignored prior findings F1, F2/);

  // Half-answered: F1 cleared, F2 ignored -> still unreadable, and F2 alone stands.
  const half = gates.parseReviewVerdict('```json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved","note":"CAS now precedes the cascade"}],"findings":[]}\n```', { prior, cycle: 1 });
  assert.strictEqual(half.ok, false);
  assert.deepStrictEqual(half.unanswered, ["F2"]);
  assert.deepStrictEqual(half.findings.map((f) => f.id), ["F2"]);
  assert.strictEqual(half.prior.find((p) => p.id === "F1").status, "resolved", "the answered one is still recorded as cleared");

  // Fully answered: F1 cleared, F2 confirmed open -> readable, F2 blocks, and a
  // demonstrated fix-introduced finding joins it.
  const answered = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"resolved"},{"id":"F2","status":"open","note":"still two reads"}],"findings":[{"severity":"blocking","file":"c.js","summary":"the fix leaks the lock","evidence":"node repro.js hangs","introduced_by_fix":true},{"severity":"minor","summary":"nit"}]}\n```',
    { prior, cycle: 1 }
  );
  assert.strictEqual(answered.ok, true);
  assert.strictEqual(answered.passed, false);
  assert.deepStrictEqual(answered.findings.filter((f) => f.blocking).map((f) => f.id || f.summary), ["F2", "the fix leaks the lock"]);
  assert.strictEqual(answered.findings.find((f) => f.id === "F2").note, "still two reads");

  // An object-shaped `prior` map is the same answer.
  const mapped = gates.parseReviewVerdict('```json\n{"verdict":"pass","prior":{"F1":"resolved","F2":"fixed"},"findings":[]}\n```', { prior, cycle: 1 });
  assert.deepStrictEqual([mapped.ok, mapped.passed], [true, true]);

  // A "pass" that CONFIRMS a prior finding open contradicts itself; the finding wins.
  const confirmedPass = gates.parseReviewVerdict('```json\n{"verdict":"pass","prior":[{"id":"F1","status":"open"},{"id":"F2","status":"resolved"}]}\n```', { prior, cycle: 1 });
  assert.deepStrictEqual([confirmedPass.ok, confirmedPass.passed], [true, false]);
  assert.match(confirmedPass.error, /said 'pass' while a blocking finding stands/);
});

test("the finding ledger assigns stable ids, folds each verdict, and yields the next review's prior set", () => {
  let ledger = [];
  const c0 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","summary":"one","evidence":"e1"},{"severity":"major","summary":"note"},{"severity":"blocking","file":"b.js","summary":"two","evidence":"e2"}]}\n```',
    { prior: gates.openPriorFindings(ledger), cycle: 0 }
  );
  ledger = gates.applyReviewToLedger(ledger, c0, 0);
  assert.deepStrictEqual(ledger.map((e) => [e.id, e.status]), [["F1", "open"], ["F2", "advisory"], ["F3", "open"]]);
  assert.deepStrictEqual(gates.openPriorFindings(ledger).map((p) => p.id), ["F1", "F3"], "only open BLOCKING entries are carried as prior");

  const c1 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"resolved"},{"id":"F3","status":"open"}],"findings":[{"severity":"blocking","summary":"regression","evidence":"e4","introduced_by_fix":true}]}\n```',
    { prior: gates.openPriorFindings(ledger), cycle: 1 }
  );
  ledger = gates.applyReviewToLedger(ledger, c1, 1);
  assert.deepStrictEqual(ledger.map((e) => [e.id, e.status, e.closed]), [["F1", "resolved", 1], ["F2", "advisory", null], ["F3", "open", null], ["F4", "open", null]]);
  assert.deepStrictEqual(gates.openPriorFindings(ledger).map((p) => p.id), ["F3", "F4"]);
  // Ids are never reused: a resolved F1 stays F1 on the record.
  assert.match(gates.renderLedger(ledger), /^F1 \[blocking\] resolved at cycle 1 — a\.js — one/m);
  assert.match(gates.renderLedger(ledger), /^F3 \[blocking\] OPEN since cycle 0/m);
  assert.match(gates.renderLedger(ledger), /^F2 \[major\] advisory \(cycle 0\)/m);

  // A memoryless verdict folds only its (empty) answers: nothing new is admitted.
  const c2 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","summary":"fresh goalpost","evidence":"x","introduced_by_fix":true}]}\n```', { prior: gates.openPriorFindings(ledger), cycle: 2 });
  assert.strictEqual(c2.ok, false);
  ledger = gates.applyReviewToLedger(ledger, c2, 2);
  assert.strictEqual(ledger.length, 4, "the ignored-prior verdict's new finding is not on the ledger");
});

test("cycleDecision retries up to the declared cap, then escalates — `cycles: N` is exactly N fix cycles, and the history reads that way", () => {
  assert.strictEqual(gates.cycleDecision({ cycles: 2 }, 0), "retry");
  assert.strictEqual(gates.cycleDecision({ cycles: 2 }, 1), "retry");
  assert.strictEqual(gates.cycleDecision({ cycles: 2 }, 2), "escalate");
  // The default is no fix cycle at all: one failure escalates.
  assert.strictEqual(gates.cycleDecision({ cycles: 0 }, 0), "escalate");
  assert.strictEqual(gates.cycleDecision({}, 0), "escalate");
  assert.strictEqual(gates.cycleCap({ cycles: "3" }), 3);
  // Four attempts under cap 3 is not an overrun: it is the initial review plus
  // three fix cycles, and the escalation says so instead of "4 attempts, cap 3".
  const spent = gates.describeCycles({ cycles: 3 }, [{}, {}, {}, {}]);
  assert.deepStrictEqual([spent.reviews, spent.fixes, spent.cap], [4, 3, 3]);
  assert.strictEqual(spent.text, "4 attempts: the initial one plus 3 fix cycles, cap 3");
  assert.strictEqual(gates.describeCycles({ cycles: 0 }, [{}]).text, "1 attempt: the initial one plus 0 fix cycles, cap 0");
});

// Review finding 2 on the first cut of the stateful gate: an explicit
// `changes_requested` whose findings could not be read was filtered down to
// "nothing blocking" and PASSED. A request for changes that says nothing —
// no list, an empty list with no prior finding standing, or an entry the
// parser cannot read — is unreadable, and unreadable fails closed.
test("malformed or missing findings on an explicit changes_requested fail closed — never a pass laundered out of a filter", () => {
  const cases = [
    ['```json\n{"verdict":"changes_requested"}\n```', /carried no findings list/],
    ['```json\n{"verdict":"changes_requested","findings":[]}\n```', /empty findings list and no prior finding confirmed open/],
    ['```json\n{"verdict":"changes_requested","findings":["the lock is stolen"]}\n```', /1 of 1 findings is malformed/],
    ['```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","evidence":"npm test fails"}]}\n```', /malformed \(not an object with a summary\)/],
    ['```json\n{"verdict":"changes_requested","findings":[{"severity":"minor","summary":"nit"},42]}\n```', /1 of 2 findings is malformed/],
    // The word does not launder a malformed entry either way: a "pass" whose
    // findings cannot be read might be hiding the blocking one.
    ['```json\n{"verdict":"pass","findings":[null]}\n```', /malformed/],
  ];
  for (const [text, re] of cases) {
    const v = gates.parseReviewVerdict(text);
    assert.strictEqual(v.ok, false, `${text} must be unreadable`);
    assert.strictEqual(v.passed, false, `${text} must not pass`);
    assert.match(v.error, re);
    assert.match(v.error, /fails closed/);
  }
  // Well-formed advisory findings are still a pass with notes (rule 1).
  assert.strictEqual(gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"minor","summary":"nit"}]}\n```').passed, true);

  // On a fix cycle the prior answers survive an unreadable findings list: the
  // fixer is sent back at what is still OPEN, not at a finding the reviewer
  // just cleared, and an empty list beside a CONFIRMED prior finding is a
  // readable "F1 still stands".
  const prior = [{ id: "F1", severity: "blocking", summary: "off by one", evidence: "x" }, { id: "F2", severity: "blocking", summary: "drops rows", evidence: "y" }];
  const partial = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"resolved"},{"id":"F2","status":"open"}],"findings":["junk"]}\n```', { prior, cycle: 1 });
  assert.strictEqual(partial.ok, false);
  assert.deepStrictEqual(partial.findings.map((f) => f.id), ["F2"], "the cleared prior finding stays cleared; the open one is what the fix gets");
  assert.deepStrictEqual(partial.prior.map((p) => [p.id, p.status]), [["F1", "resolved"], ["F2", "open"]]);
  const confirmed = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open"},{"id":"F2","status":"resolved"}],"findings":[]}\n```', { prior, cycle: 1 });
  assert.deepStrictEqual([confirmed.ok, confirmed.passed], [true, false]);
  assert.deepStrictEqual(confirmed.findings.map((f) => f.id), ["F1"]);
  // ...but clearing everything and still requesting changes says nothing.
  const contradictory = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"resolved"},{"id":"F2","status":"resolved"}],"findings":[]}\n```', { prior, cycle: 1 });
  assert.strictEqual(contradictory.ok, false);
  assert.match(contradictory.error, /no prior finding confirmed open/);
});

// Review finding 3 on the second cut: `withLedgerIds` keyed the minted entries
// by `opened === cycle`, so a review RE-RUN at a cycle whose earlier attempt had
// already minted entries handed the new finding an old id. The minted set is
// now "what the fold appended past the pre-fold ledger", and the redo path
// rolls the earlier attempt's fold back first.
test("ledger ids are minted from the fold, not from the cycle stamp — a same-cycle redo cannot alias an earlier attempt's entry", () => {
  const before = [
    { id: "F1", severity: "blocking", summary: "first attempt finding", blocking: true, status: "open", opened: 1, closed: null },
  ];
  const v = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","summary":"the redo finding","evidence":"e","introduced_by_fix":true}]}\n```', { cycle: 1 });
  const next = gates.applyReviewToLedger(before, v, 1);
  const named = gates.withLedgerIds(v.findings, next, before);
  assert.strictEqual(named[0].id, "F2", "the redo finding gets the id the fold minted for it, not F1");
  assert.deepStrictEqual(next.map((e) => [e.id, e.summary]), [["F1", "first attempt finding"], ["F2", "the redo finding"]]);
  // The legacy call shape (a cycle number) still reads by stamp.
  assert.strictEqual(gates.withLedgerIds(v.findings, next, 1)[0].id, "F1");
  // A reviewer-invented id that names nothing on the ledger is replaced by
  // the minted one, so the fixer and the next review use one name.
  const invented = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"id":"BUG-7","severity":"blocking","summary":"x","evidence":"e"}]}\n```');
  const folded = gates.applyReviewToLedger([], invented, 0);
  assert.strictEqual(gates.withLedgerIds(invented.findings, folded, [])[0].id, "F1");

  // rollbackCycle: the entries a cycle minted are dropped, the prior findings
  // it answered reopen — the ledger the first attempt at that cycle saw.
  const ledger = [
    { id: "F1", severity: "blocking", summary: "a", blocking: true, status: "resolved", opened: 0, closed: 2, answered: 2, note: "fixed" },
    { id: "F2", severity: "blocking", summary: "b", blocking: true, status: "open", opened: 1, closed: null, answered: 2 },
    { id: "F3", severity: "blocking", summary: "c", blocking: true, status: "open", opened: 2, closed: null },
  ];
  const rolled = gates.rollbackCycle(ledger, 2);
  assert.deepStrictEqual(rolled.map((e) => [e.id, e.status, e.closed, e.answered]), [["F1", "open", null, null], ["F2", "open", null, null]]);
  assert.deepStrictEqual(gates.openPriorFindings(rolled).map((p) => p.id), ["F1", "F2"]);
});

// The `raised` set: a finding rated blocking but undemonstrated on an earlier
// cycle rides the ledger as advisory. A later review that demonstrates it BY
// ID is upgrading a finding it did raise — not moving the goalposts — so the
// introduced-by-fix floor does not apply, and the ledger upgrades the entry in
// place rather than minting a second one.
test("a later review may demonstrate an earlier undemonstrated blocking finding by id — an upgrade, not a goalpost", () => {
  const c0 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","summary":"I think this races"}]}\n```', { cycle: 0 });
  assert.deepStrictEqual([c0.ok, c0.passed], [true, true], "rule 5: an undemonstrated request for changes is a pass with an advisory note");
  let ledger = gates.applyReviewToLedger([], c0, 0);
  assert.deepStrictEqual(ledger.map((e) => [e.id, e.status]), [["F1", "advisory"]]);
  const raised = gates.raisedUndemonstrated(ledger);
  assert.deepStrictEqual(raised.map((r) => r.id), ["F1"]);
  assert.deepStrictEqual(gates.openPriorFindings(ledger), [], "an advisory entry is not in the prior set");

  // Without the id (or without evidence) it is still a goalpost on a fix cycle.
  const goalpost = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","summary":"it races","evidence":"node race.js hangs"}]}\n```', { cycle: 1, raised });
  assert.strictEqual(goalpost.findings[0].blocking, false);
  assert.match(goalpost.findings[0].note, /not introduced by the fix/);

  // Named by id and demonstrated: blocks, and F1 is upgraded in place.
  const upgrade = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"a.js","summary":"it races","evidence":"node race.js hangs"}]}\n```', { cycle: 1, raised });
  assert.deepStrictEqual([upgrade.ok, upgrade.passed, upgrade.findings[0].blocking], [true, false, true]);
  assert.match(upgrade.findings[0].note, /raised undemonstrated on an earlier cycle, now demonstrated/);
  // The upgrade's identity is the LEDGER's: F1's file and summary stay, the
  // reviewer's new wording rides beside them as a restatement.
  assert.deepStrictEqual([upgrade.findings[0].file, upgrade.findings[0].summary, upgrade.findings[0].restated], ["a.js", "I think this races", "it races"]);
  ledger = gates.applyReviewToLedger(ledger, upgrade, 1);
  assert.deepStrictEqual(ledger.map((e) => [e.id, e.status, e.evidence, e.demonstrated]), [["F1", "open", "node race.js hangs", 1]]);
  assert.deepStrictEqual(gates.withLedgerIds(upgrade.findings, ledger, [ledger[0]]).map((f) => f.id), ["F1"]);
  assert.deepStrictEqual(gates.openPriorFindings(ledger).map((p) => p.id), ["F1"], "…and now it is a prior finding the next review must answer");
  // Rolling the upgrade cycle back returns it to advisory.
  assert.deepStrictEqual(gates.rollbackCycle(ledger, 1).map((e) => [e.id, e.status, e.blocking]), [["F1", "advisory", false]]);
});

// Review finding 2 on the third cut: a verdict that cannot be read at all —
// an unrecognized verdict word, or no structured verdict anywhere — used to
// come back with an EMPTY findings list, so on a fix cycle the fixer was sent
// off with nothing to fix and the prior blocking set silently dropped out of
// the cycle. Unreadable answers nothing: the whole prior set is carried, open.
test("an unrecognized or absent fix-cycle verdict carries the prior blocking set to the fixer instead of discarding it", () => {
  const prior = [
    { id: "F1", severity: "blocking", file: "a.js", summary: "races", evidence: "node race.js", opened: 0 },
    { id: "F2", severity: "blocking", file: "b.js", summary: "loses data", evidence: "npm test", opened: 0 },
  ];
  const odd = gates.parseReviewVerdict('```json\n{"verdict":"needs_work","findings":[]}\n```', { prior, cycle: 1 });
  assert.strictEqual(odd.ok, false);
  assert.match(odd.error, /unrecognized verdict 'needs_work' — fails closed for the prior set/);
  assert.deepStrictEqual(odd.findings.map((f) => [f.id, f.origin, f.blocking, f.status]), [["F1", "prior", true, "open"], ["F2", "prior", true, "open"]]);
  assert.deepStrictEqual(odd.prior.map((p) => p.id), ["F1", "F2"]);
  assert.match(odd.findings[0].note, /not answered by this review/);

  const prose = gates.parseReviewVerdict("Looks fine to me, ship it.", { prior, cycle: 1 });
  assert.strictEqual(prose.ok, false);
  assert.match(prose.error, /no structured verdict found in the review report — fails closed for the prior set/);
  assert.deepStrictEqual(prose.findings.map((f) => f.id), ["F1", "F2"]);
  assert.ok(prose.findings.every((f) => f.blocking && f.status === "open"));
  // Folded, the ledger still carries both open — the next review is asked again.
  const ledger = [
    { id: "F1", severity: "blocking", file: "a.js", summary: "races", evidence: "node race.js", blocking: true, status: "open", opened: 0, closed: null },
    { id: "F2", severity: "blocking", file: "b.js", summary: "loses data", evidence: "npm test", blocking: true, status: "open", opened: 0, closed: null },
  ];
  const next = gates.applyReviewToLedger(ledger, prose, 1);
  assert.deepStrictEqual(gates.openPriorFindings(next).map((p) => p.id), ["F1", "F2"]);
  assert.strictEqual(gates.renderFindings(prose.findings).split("\n").length, 2, "the fixer's evidence block names both");
  // With no prior set there is nothing to carry — same failure, empty list.
  const first = gates.parseReviewVerdict("no json here", { cycle: 0 });
  assert.deepStrictEqual([first.ok, first.findings, first.prior], [false, [], []]);
  assert.strictEqual(first.error, "no structured verdict found in the review report");
});

// An UNAVAILABLE reviewer — one that wrote no report at all — is the case the
// three interrupted program runs hit 16 times in a row while Codex was
// credit-dead (task-spor-program-review-report-recovery-20260906). The gate
// reads a report that is not there as the empty text it read, and the whole
// recovery rests on what THAT parses to: it must never be a pass, and it must
// never be a READABLE `changes_requested` carrying an empty findings list —
// which is a verdict a fix cycle would act on, dispatching an implementer at
// nothing. The prose case above pins a report that exists and says nothing;
// this pins the report that does not exist, in every spelling the reader can
// hand it, and states the property rather than just the return value.
test("an absent reviewer report is unreadable — never a pass, never an actionable changes_requested with no findings", () => {
  for (const absent of [undefined, null, "", "   \n\t "]) {
    const r = gates.parseReviewVerdict(absent, { cycle: 0 });
    const label = JSON.stringify(absent);
    assert.strictEqual(r.ok, false, `${label} must not read as a verdict`);
    assert.strictEqual(r.passed, false, `${label} must never pass the gate`);
    assert.strictEqual(r.error, "no structured verdict found in the review report");
    // The property the recovery turns on: `ok: false` is what keeps an empty
    // findings list from being an answer. A reader that took `verdict`/
    // `findings` alone would see exactly "changes_requested, nothing to fix".
    assert.deepStrictEqual([r.findings, r.prior], [[], []], `${label} carries nothing to fix`);
    assert.ok(!(r.ok && !r.passed && r.findings.length === 0), `${label} is not a readable empty changes_requested`);
  }
  // …and with a prior finding still open the same absent report answers
  // nothing, so the whole open set is carried to the fixer — the arm that DOES
  // have work to hand on. (The two arms are why the runner charges a fix cycle
  // for one and refuses for the other: gate-runner.js's report-less branch.)
  const prior = [{ id: "F1", severity: "blocking", file: "a.js", summary: "races", evidence: "node race.js", opened: 0 }];
  const carried = gates.parseReviewVerdict("", { prior, cycle: 1 });
  assert.strictEqual(carried.ok, false);
  assert.strictEqual(carried.passed, false);
  assert.deepStrictEqual(carried.findings.map((f) => [f.id, f.origin, f.blocking, f.status]), [["F1", "prior", true, "open"]]);
});

// Review finding 3 on the third cut: rolling back the cycle that UPGRADED an
// advisory entry (demonstrated it by id) reset its status but left the
// upgrade's evidence on it, so the rolled-back entry no longer read as
// undemonstrated and the redo's reviewer could not demonstrate it by id.
test("rolling back an upgrade cycle restores the entry exactly — evidence included — so it is demonstrable again on the redo", () => {
  const c0 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","summary":"I think this races"}]}\n```', { cycle: 0 });
  let ledger = gates.applyReviewToLedger([], c0, 0);
  const raised = gates.raisedUndemonstrated(ledger);
  assert.deepStrictEqual(raised.map((r) => r.id), ["F1"]);
  const upgrade = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"a.js","summary":"it races","evidence":"node race.js hangs"}]}\n```', { cycle: 1, raised });
  const upgraded = gates.applyReviewToLedger(ledger, upgrade, 1);
  assert.deepStrictEqual(upgraded.map((e) => [e.id, e.status, e.evidence]), [["F1", "open", "node race.js hangs"]]);
  assert.strictEqual(upgraded[0].prev.cycle, 1, "the fold snapshots the entry before it touches it");
  const rolled = gates.rollbackCycle(upgraded, 1);
  assert.deepStrictEqual(rolled.map((e) => [e.id, e.status, e.blocking, e.evidence, e.demonstrated]), [["F1", "advisory", false, "", null]]);
  assert.strictEqual(rolled[0].prev, undefined, "the snapshot is consumed by the rollback");
  assert.deepStrictEqual(gates.raisedUndemonstrated(rolled).map((r) => r.id), ["F1"], "the redo's reviewer may demonstrate F1 by id again");
  // The note the upgrade wrote is gone with it too.
  assert.strictEqual(rolled[0].note, ledger[0].note);
  // A ledger folded before snapshots existed rolls back field by field, and
  // an upgrade's evidence goes with the upgrade there as well.
  const legacy = [{ id: "F1", severity: "blocking", file: "a.js", summary: "it races", evidence: "node race.js hangs", blocking: true, status: "open", opened: 0, closed: null, demonstrated: 1 }];
  assert.deepStrictEqual(gates.rollbackCycle(legacy, 1).map((e) => [e.status, e.evidence]), [["advisory", ""]]);
  assert.deepStrictEqual(gates.raisedUndemonstrated(gates.rollbackCycle(legacy, 1)).map((r) => r.id), ["F1"]);
  // A prior answer is snapshotted the same way: resolving F1 at cycle 2 and
  // rolling cycle 2 back returns its note along with its status.
  const answered = gates.applyReviewToLedger(upgraded, gates.parseReviewVerdict('```json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved","note":"fixed in 2"}]}\n```', { prior: gates.openPriorFindings(upgraded), cycle: 2 }), 2);
  assert.deepStrictEqual([answered[0].status, answered[0].note], ["resolved", "fixed in 2"]);
  const back = gates.rollbackCycle(answered, 2);
  assert.deepStrictEqual([back[0].status, back[0].closed, back[0].note, back[0].evidence], ["open", null, upgraded[0].note, "node race.js hangs"]);
  assert.strictEqual(back[0].prev.cycle, 1, "the earlier cycle's snapshot survives, so a further rollback still has it");
});

// Review finding 4 on the third cut: a fresh, demonstrated blocking finding
// that REUSED the id of a resolved ledger entry was dropped by the fold (the
// id matched an existing entry that was not advisory), so it never reached the
// ledger, the fixer, or the next review's prior set.
test("a fresh blocking finding that reuses a resolved ledger id is minted as a new entry, not silently dropped", () => {
  const before = [
    { id: "F1", severity: "blocking", file: "a.js", summary: "first bug", evidence: "npm test", blocking: true, status: "resolved", opened: 0, closed: 1, answered: 1 },
  ];
  const v = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"b.js","summary":"the fix broke b","evidence":"node b.test.js fails","introduced_by_fix":true}]}\n```', { prior: [], cycle: 2 });
  assert.deepStrictEqual([v.ok, v.passed, v.findings.length, v.findings[0].blocking], [true, false, 1, true]);
  const next = gates.applyReviewToLedger(before, v, 2);
  assert.deepStrictEqual(next.map((e) => [e.id, e.status, e.summary]), [["F1", "resolved", "first bug"], ["F2", "open", "the fix broke b"]]);
  assert.match(next[1].note, /already-used ledger id F1; recorded as F2/);
  const named = gates.withLedgerIds(v.findings, next, before);
  assert.strictEqual(named[0].id, "F2", "the fixer is told the minted name, not the reused one");
  assert.deepStrictEqual(gates.openPriorFindings(next).map((p) => p.id), ["F2"], "…and the next review must answer it");
  // Reusing an OPEN prior id under `findings` is still an answer, not a new
  // finding (the prior answer carries it) — unchanged.
  const open = [{ id: "F1", severity: "blocking", file: "a.js", summary: "still open", evidence: "npm test", blocking: true, status: "open", opened: 0, closed: null }];
  const again = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open"}],"findings":[{"id":"F1","severity":"blocking","summary":"still open","evidence":"npm test"}]}\n```', { prior: gates.openPriorFindings(open), cycle: 1 });
  assert.deepStrictEqual(gates.applyReviewToLedger(open, again, 1).map((e) => e.id), ["F1"]);
});

// Review finding 2 on the third cut: `evidence: true` (or a number, an object,
// a bare "yes") was stringified and passed the evidence check, so any truthy
// value was a one-token key to the blocking floor. Evidence is a non-empty
// string naming what was run, and nothing else.
test("evidence must be a real string — a boolean, number, object or bare affirmation is not a demonstration", () => {
  for (const bad of [true, 1, {}, ["npm test"], "yes", " TRUE ", "n/a", "-", ""]) {
    const v = gates.parseReviewVerdict(`\`\`\`json\n${JSON.stringify({ verdict: "changes_requested", findings: [{ severity: "blocking", file: "a.js", summary: "races", evidence: bad }] })}\n\`\`\``);
    assert.strictEqual(v.findings[0].blocking, false, `evidence ${JSON.stringify(bad)} does not demonstrate`);
    assert.strictEqual(v.findings[0].evidence, "", `evidence ${JSON.stringify(bad)} is recorded as none`);
    assert.strictEqual(v.passed, true, "…so the request for changes is advisory");
  }
  // The aliases are read the same way, and a real string still counts.
  const good = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","summary":"races","evidence":true,"reproduction":"node race.js hangs after 3 runs"}]}\n```');
  assert.deepStrictEqual([good.findings[0].blocking, good.findings[0].evidence, good.passed], [true, "node race.js hangs after 3 runs", false]);
});

// Review finding 3 on the third cut: a later reviewer could put a DIFFERENT
// defect under an earlier advisory finding's id — the id alone unlocked the
// upgrade path, skipping the introduced-by-fix floor and rewriting what the
// fixer was told F1 was. An upgrade must describe the same file, and its
// identity comes from the ledger.
test("an upgrade by id must be the same finding — a different file under a borrowed id is a new finding, subject to the fix-cycle floor", () => {
  const c0 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"a.js","summary":"I think a races"}]}\n```', { cycle: 0 });
  const ledger = gates.applyReviewToLedger([], c0, 0);
  const raised = gates.raisedUndemonstrated(ledger);
  assert.deepStrictEqual(raised.map((r) => [r.id, r.file]), [["F1", "a.js"]]);
  // Borrowed id, different file, no introduced_by_fix: a goalpost, advisory.
  const borrowed = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"b.js","summary":"b loses data","evidence":"node b.test.js fails"}]}\n```', { cycle: 1, raised });
  assert.strictEqual(borrowed.passed, true);
  assert.strictEqual(borrowed.findings[0].id, null, "the borrowed id is stripped");
  assert.match(borrowed.findings[0].note, /named F1 but describes b\.js, not a\.js — not an upgrade/);
  assert.match(borrowed.findings[0].note, /not introduced by the fix/);
  const folded = gates.applyReviewToLedger(ledger, borrowed, 1);
  assert.deepStrictEqual(folded.map((e) => [e.id, e.file, e.summary, e.status]), [["F1", "a.js", "I think a races", "advisory"], ["F2", "b.js", "b loses data", "advisory"]], "F1 keeps its identity; the new defect is its own entry");
  // Same borrowed id, different file, but introduced by the fix: blocks as
  // the new finding it is, still never as F1.
  const introduced = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"b.js","summary":"b loses data","evidence":"node b.test.js fails","introduced_by_fix":true}]}\n```', { cycle: 1, raised });
  assert.deepStrictEqual([introduced.passed, introduced.findings[0].blocking, introduced.findings[0].id], [false, true, null]);
  const next = gates.applyReviewToLedger(ledger, introduced, 1);
  assert.deepStrictEqual(next.map((e) => [e.id, e.file, e.status]), [["F1", "a.js", "advisory"], ["F2", "b.js", "open"]]);
  assert.strictEqual(gates.withLedgerIds(introduced.findings, next, ledger)[0].id, "F2");
  // A ledger entry with NO file cannot be checked and admits the upgrade —
  // with the entry's own summary as its identity.
  const nofile = [{ id: "F1", severity: "blocking", file: "", summary: "something races", blocking: false, status: "advisory", evidence: "", opened: 0, closed: null }];
  const up = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"a.js","summary":"a races","evidence":"node race.js"}]}\n```', { cycle: 1, raised: gates.raisedUndemonstrated(nofile) });
  assert.deepStrictEqual([up.findings[0].blocking, up.findings[0].id, up.findings[0].summary, up.findings[0].restated, up.findings[0].file], [true, "F1", "something races", "a races", "a.js"]);
  const upFolded = gates.applyReviewToLedger(nofile, up, 1);
  assert.deepStrictEqual([upFolded[0].status, upFolded[0].summary, upFolded[0].restated, upFolded[0].file], ["open", "something races", "a races", ""]);
});

// --- the rescue lane (task-spor-factory-rescue-lane) -----------------------

test("a factory's `rescue:` block parses — profile required, attempts bounded 1..3, absent means no lane", () => {
  const body = (payload) => ["```json", JSON.stringify(payload), "```"].join("\n");
  const base = { gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }] };
  const none = gates.parseFactory(body(base));
  assert.deepStrictEqual(none.errors, []);
  assert.strictEqual(none.factory.rescue, null, "no block, no lane — byte-identical to before");
  const lane = gates.parseFactory(body({ ...base, rescue: { profile: "profile-claude-fable" } }));
  assert.deepStrictEqual(lane.errors, []);
  assert.deepStrictEqual(lane.factory.rescue, { profile: "profile-claude-fable", attempts: 1, awaitMs: 3600000, instructions: "" }, "one attempt by default, followed as long as a review");
  const tuned = gates.parseFactory(body({ ...base, rescue: { profile: "profile-claude-fable", attempts: 9, await_ms: 5000, instructions: "  prefer the smallest fix  " } }));
  assert.deepStrictEqual(tuned.factory.rescue, { profile: "profile-claude-fable", attempts: 3, awaitMs: 5000, instructions: "prefer the smallest fix" }, "attempts capped at 3");
  assert.strictEqual(gates.parseFactory(body({ ...base, rescue: { profile: "p", attempts: 0 } })).factory.rescue.attempts, 1, "…and floored at 1");
  const noProfile = gates.parseFactory(body({ ...base, rescue: { attempts: 1 } }));
  assert.strictEqual(noProfile.factory, null, "a lane with no profile refuses the factory");
  assert.match(noProfile.errors.join("; "), /rescue\.profile is required/);
  const notObject = gates.parseFactory(body({ ...base, rescue: "profile-claude-fable" }));
  assert.strictEqual(notObject.factory, null);
  assert.match(notObject.errors.join("; "), /rescue: must be a JSON object/);
});

test("rescue's attempts and await_ms take the documented default on an unreadable declared value, never the floor", () => {
  const body = (payload) => ["```json", JSON.stringify(payload), "```"].join("\n");
  const base = { gates: [{ id: "review", kind: "agent-review", profile: "profile-review", cycles: 1 }] };
  const rescueOf = (extra) => gates.parseFactory(body({ ...base, rescue: { profile: "profile-claude-fable", ...extra } })).factory.rescue;
  for (const junk of ["", null, false, []]) {
    const label = JSON.stringify(junk);
    assert.strictEqual(rescueOf({ attempts: junk }).attempts, gates.GATE_DEFAULTS.rescueAttempts, `rescue.attempts ${label} must take the documented default, never the 1-attempt floor collapsing coincidentally`);
    assert.strictEqual(rescueOf({ await_ms: junk }).awaitMs, gates.GATE_DEFAULTS.rescueAwaitMs, `rescue.await_ms ${label} must take the documented default, never the 1000ms floor`);
  }
  assert.strictEqual(rescueOf({ await_ms: 1 }).awaitMs, 1000, "a readable out-of-range value still clamps to the floor");
});

// --- the implementation stage + the completion boundary ----------------------
// (task-spor-factory-implementation-stage-parser, FACTORY-IMPLEMENTATION-STAGE.md
// §2). The parser is the enforcement point for a stage the runner has not been
// taught yet, so what these pin is the REFUSAL half: a mistyped stage must never
// produce a worker that dispatches unbudgeted, a launch field declared in the
// graph must be named rather than dropped, and an unreachable completion
// boundary must be fatal — an item that can never complete is indistinguishable
// from a worker that silently stopped completing anything.

const STAGE_BODY = (payload) => ["```json", JSON.stringify(payload), "```"].join("\n");
// One command gate and one review gate: `author_checks` resolves against ids,
// and only a COMMAND gate is a thing an author could run.
const STAGE_BASE = {
  gates: [
    { id: "typecheck", kind: "command", command: "npm run typecheck" },
    { id: "adversarial-review", kind: "agent-review", profile: "profile-codex-review" },
  ],
};
const stageFactory = (payload) => gates.parseFactory(STAGE_BODY({ ...STAGE_BASE, ...payload }));

test("a factory with no implementation stage and no completion block is byte-identical to before either existed", () => {
  const { factory, errors } = stageFactory({});
  assert.deepStrictEqual(errors, []);
  assert.strictEqual(factory.implementation, null, "no block, no stage — every path below it is inert");
  // The boundary is always RESOLVED rather than null, so no consumer has to
  // re-derive the default table. `agent` is exactly today's behavior: the
  // implementer writes the resolving edge and flips the status itself.
  assert.deepStrictEqual(factory.completion, { by: "agent", after: "gates" });
});

test("an implementation stage takes every §2.1 default, and declaring the block moves completion onto the controller", () => {
  const { factory, errors } = stageFactory({ implementation: {} });
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(factory.implementation, {
    profile: "",
    instructions: "",
    authorChecks: [],
    // null = inherit the worker's own ceiling: a factory that says nothing
    // must not silently shorten a worker's watchdog.
    budget: { runMaxMs: null, runIdleMs: null, attempts: 1 },
    retry: { attempts: 1, backoffMs: 60000 },
    // No expensive suite is prescribed twice, so author_checks defaults to
    // none; the gate re-runs from the trusted ref regardless. A candidate
    // always carries a portable reference, and `bundle` is the one form that
    // needs no credential and no network; "" on the store is the per-mode
    // default the worker resolves at startup (a parse cannot know the mode).
    candidate: { requireClean: true, publish: "bundle", remote: "", bundleStore: "" },
  });
  assert.deepStrictEqual(factory.completion, { by: "controller", after: "gates" }, "the block is the opt-in: a factory that adopted the stage asked for its semantics");
  // …and the boundary follows the LAST stage the factory actually declares.
  const landed = stageFactory({ implementation: {}, integration: { command: "npm test", target_ref: "main" } });
  assert.deepStrictEqual(landed.errors, []);
  assert.deepStrictEqual(landed.factory.completion, { by: "controller", after: "integration" });
});

test("a declared implementation stage is read as written — profile, instructions, author checks, budget, retry and candidate", () => {
  const { factory, errors } = stageFactory({
    implementation: {
      profile: "  profile-implementer  ",
      instructions: "  Prefer the smallest change.  ",
      author_checks: ["typecheck"],
      budget: { run_max_ms: 5400000, run_idle_ms: 2700000, attempts: 2 },
      retry: { attempts: 0, backoff_ms: 120000 },
      candidate: { require_clean: false, publish: "both", remote: "origin", bundle_store: "https://spor.example/v1/executions/exec-1/candidates/" },
    },
    completion: { by: "controller", after: "gates" },
  });
  assert.deepStrictEqual(errors, []);
  assert.deepStrictEqual(factory.implementation, {
    profile: "profile-implementer",
    instructions: "Prefer the smallest change.",
    authorChecks: ["typecheck"],
    budget: { runMaxMs: 5400000, runIdleMs: 2700000, attempts: 2 },
    retry: { attempts: 0, backoffMs: 120000 },
    // The store is a URI PREFIX the locator is composed under (`<store>/<key>`,
    // §3.4), so its trailing slash is normalized away.
    candidate: { requireClean: false, publish: "both", remote: "origin", bundleStore: "https://spor.example/v1/executions/exec-1/candidates" },
  });
});

test("an implementation budget INHERITS whenever it is not READABLE as a ceiling — a typo must never remove a watchdog", () => {
  const budget = (b) => {
    const r = stageFactory({ implementation: { budget: b } });
    assert.deepStrictEqual(r.errors, []);
    return r.factory.implementation.budget;
  };
  assert.strictEqual(budget({ run_max_ms: 5400000 }).runMaxMs, 5400000);
  assert.strictEqual(budget({ run_max_ms: "5400000" }).runMaxMs, 5400000, "a numeric string is still a ceiling");
  // The whole hazard: work-loop.js reads `maxAgeMs > 0` / `idleMs > 0`, so a
  // value that lands on 0 is NO CEILING AT ALL. Every shape a typo takes must
  // therefore inherit, not disable — `Number("")`, `Number(false)` and
  // `Number([])` are all a finite 0, which is exactly what a naive clamp would
  // hand the runner as "run forever".
  for (const junk of ["soon", "", "  ", false, true, [], {}, null, -1, 0, 0.5, 1.9, NaN, Infinity]) {
    assert.strictEqual(budget({ run_max_ms: junk }).runMaxMs, null, `run_max_ms ${JSON.stringify(junk)} must inherit the worker's ceiling`);
  }
  // The other end of the same hazard: a ceiling no run ever reaches is an
  // absent one, so an extra-zeros typo CLAMPS to the longest run `spor work`
  // itself accepts rather than parsing to 2.7 billion years.
  assert.strictEqual(budget({ run_max_ms: 8.64e19 }).runMaxMs, 2592000000);
  assert.strictEqual(budget({ run_idle_ms: 8.64e19 }).runIdleMs, 2592000000);
  assert.strictEqual(budget({}).runMaxMs, null, "undeclared inherits — a factory that says nothing must not shorten a worker's watchdog");
  // `run_idle_ms` is the one knob §2.1 gives a disabling value: 0 disables idle
  // detection for a lane whose steps genuinely run that long (WORKERS.md §8),
  // so it is carried through where the same 0 on run_max_ms is not.
  assert.strictEqual(budget({ run_idle_ms: 0 }).runIdleMs, 0);
  assert.strictEqual(budget({ run_idle_ms: 2700000 }).runIdleMs, 2700000);
  for (const junk of ["soon", "", "  ", false, [], {}, null, -1, 0.5, NaN, Infinity]) {
    assert.strictEqual(budget({ run_idle_ms: junk }).runIdleMs, null, `run_idle_ms ${JSON.stringify(junk)} must inherit, never read as a declared disable`);
  }
});

test("no launch field is declarable on an implementation stage — every one of them is named, never dropped", () => {
  // The rule is dec-spor-declarative-harness-machine-binds-execution and the
  // list is the profile guard's own, so a field added there is refused here by
  // construction. A factory author who wrote `command` believes it is doing
  // something, which is why each is an error naming the key.
  for (const field of sat.GRAPH_LAUNCH_FIELDS) {
    const { factory, errors } = stageFactory({ implementation: { [field]: "npm run agent" } });
    assert.strictEqual(factory, null, `'${field}' must refuse the factory`);
    assert.ok(
      errors.some((e) => e.includes(`implementation: '${field}' is not declarable in the graph`)),
      `'${field}' must be named in the refusal: ${errors.join("; ")}`
    );
    assert.ok(errors.some((e) => e.includes("dispatch.harness.<id>")), "…and the refusal must say where it DOES belong");
  }
});

test("a falsy-but-present launch field ('', 0, false) on an implementation stage is still refused", () => {
  // issue-spor-satisfiability-graph-launch-fields-exempts-empty-string: the
  // guard is presence, not truthiness. `graphLaunchFields` used to exempt
  // `""` specifically (it parsed clean with no refusal); `0`/`false` were
  // already refused under the old filter too — both are asserted here as
  // characterization coverage so a future rewrite to a bare truthiness check
  // can't reintroduce the hole for any of the three.
  for (const falsy of ["", 0, false]) {
    const { factory, errors } = stageFactory({ implementation: { command: falsy } });
    assert.strictEqual(factory, null, `command: ${JSON.stringify(falsy)} must refuse the factory`);
    assert.ok(
      errors.some((e) => e.includes("implementation: 'command' is not declarable in the graph")),
      `command: ${JSON.stringify(falsy)} must be named in the refusal: ${errors.join("; ")}`
    );
  }
  // null/undefined (a key genuinely not written) stay absent — a stage with
  // no launch field at all is still legal.
  assert.ok(stageFactory({ implementation: { command: null } }).factory, "null command stays absent");
  assert.ok(stageFactory({ implementation: {} }).factory, "no command key at all stays absent");
});

test("the §2.4 validation table: a mistyped stage refuses the factory, and a legal one is read", () => {
  // FACTORY-IMPLEMENTATION-STAGE.md §2.4, row for row. A non-empty `errors`
  // refuses to start the worker (WORKERS.md §10.1's fatal list), so the
  // valid/invalid split IS the contract.
  const INTEGRATION = { command: "npm test", target_ref: "main" };
  const ROWS = [
    ["V1", {}, null],
    ["V2", { implementation: {} }, null],
    ["V3", { implementation: { author_checks: ["typecheck"] } }, null],
    ["V4", { implementation: { budget: { attempts: 3 } }, completion: { by: "controller", after: "gates" } }, null],
    ["V5", { implementation: { candidate: { publish: "branch", remote: "origin" } } }, null],
    ["E1", { implementation: [] }, /^implementation: must be a JSON object$/],
    ["E2", { implementation: { command: "npm run agent" } }, /implementation: 'command' is not declarable in the graph — route by 'profile' and bind the harness on the machine \(dispatch\.harness\.<id>\)/],
    ["E3", { implementation: { author_checks: ["nope"] } }, /implementation\.author_checks names 'nope', which is not a declared gate id/],
    ["E4", { implementation: { author_checks: ["adversarial-review"] } }, /implementation\.author_checks may name command gates only — 'adversarial-review' is an agent-review gate/],
    ["E7", { completion: { after: "integration" } }, /completion\.after 'integration' but no integration stage is declared — the completion boundary would never be reached/],
    ["E8", { completion: { by: "nobody" } }, /completion\.by 'nobody' must be one of: agent, controller/],
    // E9: a parse cannot read a checkout, so a `branch` publish with no remote
    // is DEFERRED to the worker-startup capability check, not refused here.
    ["E9", { implementation: { candidate: { publish: "branch" } } }, null],
    // E10: the completion boundary is adoptable ALONE — the stage's routing
    // and budget stay default, and `by` is what the operator wrote.
    ["E10", { completion: { by: "controller" } }, null],
    ["V7", { implementation: { candidate: { publish: "bundle", bundle_store: "file:///srv/spor/candidates" } } }, null],
    ["V8", { implementation: { candidate: { publish: "bundle" } } }, null],
    ["V9", { gates: [{ id: "acceptance", kind: "command", command: "npm test", rejudge_on_repin: false }] }, null],
    // E11: `none` was the word an earlier draft accepted; a candidate always
    // carries a portable reference, so it is refused like any other stranger.
    ["E11", { implementation: { candidate: { publish: "none" } } }, /^implementation\.candidate\.publish 'none' must be one of: bundle, branch, both — a candidate always carries a portable reference \(§3\.4\)$/],
    ["E12", { implementation: { candidate: { publish: "bundle", bundle_store: "s3://bucket/x" } } }, /^implementation\.candidate\.bundle_store must be a file:\/\/ or https:\/\/ URI — 's3:\/\/' cannot be reached without a signing dependency$/],
    ["E13", { gates: [{ ref: "gate-adversarial-review", rejudge_on_repin: true }] }, /rejudge_on_repin is not declarable on an agent-review gate — a review always re-judges a moved tip \(§3\.3\)/],
    // E14: an `https://` store in LOCAL mode is a worker-startup refusal, not
    // a parse error — a parse cannot know the mode, so the scheme is all it
    // judges here.
    ["E14", { implementation: { candidate: { publish: "bundle", bundle_store: "https://x/" } } }, null],
  ];
  // E13's referenced gate: a shareable review gate the payload points at.
  const GATE_NODES = new Map([["gate-adversarial-review", { kind: "agent-review", profile: "profile-codex-review" }]]);
  const stageFactoryWithRefs = (payload) => gates.parseFactory(STAGE_BODY({ ...STAGE_BASE, ...payload }), { gateNodes: GATE_NODES });
  for (const [row, payload, expected] of ROWS) {
    const { factory, errors } = stageFactoryWithRefs(payload);
    if (expected === null) {
      assert.deepStrictEqual(errors, [], `${row} must be valid: ${errors.join("; ")}`);
      assert.ok(factory, `${row} must produce a factory`);
    } else {
      assert.strictEqual(factory, null, `${row} must refuse the factory`);
      assert.match(errors.join("; "), expected, `${row} must name what is wrong`);
    }
  }
  // The rows whose verdict is a VALUE, not just a verdict.
  assert.strictEqual(stageFactory(ROWS[3][1]).factory.implementation.budget.attempts, 3);
  const reachable = stageFactory({ completion: { after: "integration" }, integration: INTEGRATION });
  assert.deepStrictEqual(reachable.errors, [], "E7 fires only when the boundary is genuinely unreachable");
  assert.strictEqual(reachable.factory.completion.after, "integration");
  // E10 takes the stage's DEFAULTS, not no stage: every controller-contract
  // consumer (the candidate pin + submission, publication, the attempt
  // ledger) keys on the block, and a null one never submitted the candidate
  // the completion write is gated on
  // (issue-spor-controller-completion-without-implementation-block-never-submits-candidate).
  const boundaryAlone = stageFactory({ completion: { by: "controller" } }).factory;
  const emptyStage = stageFactory({ implementation: {} }).factory;
  assert.deepStrictEqual(boundaryAlone.implementation, emptyStage.implementation, "E10: the boundary alone takes exactly what `implementation: {}` parses to");
  assert.ok(boundaryAlone.implementation, "E10: the boundary alone still carries a stage");
  assert.deepStrictEqual(boundaryAlone.definition, emptyStage.definition, "E10: same normalized definition, same digest, as the explicit empty block");
  assert.strictEqual(stageFactory({ completion: { by: "agent" } }).factory.implementation, null, "an agent boundary adopts no stage");
  assert.strictEqual(stageFactory({}).factory.implementation, null, "a factory declaring neither key adopts no stage");
  assert.strictEqual(stageFactory({ completion: { by: "controller" } }).factory.completion.by, "controller");
  // E5/E6: a bounded count CLAMPS, the convention `cycles` and `reruns` keep —
  // it is not an error, and it is never unbounded.
  assert.strictEqual(stageFactory({ implementation: { budget: { attempts: 9 } } }).factory.implementation.budget.attempts, 3);
  assert.strictEqual(stageFactory({ implementation: { retry: { attempts: -1 } } }).factory.implementation.retry.attempts, 0);
  assert.strictEqual(stageFactory({ implementation: { retry: { backoff_ms: 1 } } }).factory.implementation.retry.backoffMs, 1000);
  assert.strictEqual(stageFactory({ implementation: { retry: { backoff_ms: 9999999 } } }).factory.implementation.retry.backoffMs, 600000);
  // …but only a value READABLE as a number clamps. `Number("")`,
  // `Number(null)`, `Number(false)` and `Number([])` are all a finite 0, so an
  // unreadable one used to run that clamp and land on the FLOOR — silently 0
  // infrastructure retries, or a 1s backoff — instead of the default §2.1
  // documents, which is the same trap `msOrInherit` exists to close one type
  // up. E5/E6 clamp a NUMBER; a typo takes the default.
  for (const junk of ["", "  ", null, false, true, [], {}, "soon"]) {
    const label = `${JSON.stringify(junk)}`;
    const r = stageFactory({ implementation: { retry: { attempts: junk, backoff_ms: junk }, budget: { attempts: junk } } });
    assert.deepStrictEqual(r.errors, [], `an unreadable count is a fallback, not a refusal (${label})`);
    assert.strictEqual(r.factory.implementation.retry.attempts, 1, `retry.attempts ${label} must take the documented default, never the 0 floor`);
    assert.strictEqual(r.factory.implementation.retry.backoffMs, 60000, `retry.backoff_ms ${label} must take the documented default, never the 1s floor`);
    assert.strictEqual(r.factory.implementation.budget.attempts, 1, `budget.attempts ${label} must take the documented default`);
  }
  // A payload node is JSON, so `NaN`/`Infinity` can only reach a factory as
  // `null` — but the pure function takes a plain object from any caller, and
  // there the number that is not a COUNT must fall back too.
  for (const junk of [NaN, Infinity, -Infinity]) {
    const impl = gates.parseImplementation({ implementation: { retry: { attempts: junk, backoff_ms: junk }, budget: { attempts: junk } } }).implementation;
    assert.deepStrictEqual({ ...impl.retry, budget: impl.budget.attempts }, { attempts: 1, backoffMs: 60000, budget: 1 }, `${junk} is not a count`);
  }
  // …and a sub-block that is not an object is named, never ignored: an author
  // who wrote `"budget": 5400000` believes it is doing something.
  const flat = stageFactory({ implementation: { budget: 5400000 } });
  assert.strictEqual(flat.factory, null);
  assert.match(flat.errors.join("; "), /implementation\.budget: must be a JSON object/);
  // …and neither is a key whose SHAPE is wrong quieter than E3's typo: an
  // author_checks that is not a list of ids is named, never emptied.
  for (const junk of [{ typecheck: true }, ["typecheck", 123], 7, ""]) {
    const shape = stageFactory({ implementation: { author_checks: junk } });
    assert.strictEqual(shape.factory, null, `author_checks ${JSON.stringify(junk)} must refuse`);
    assert.match(shape.errors.join("; "), /implementation\.author_checks: must be a list of command gate ids/);
  }
  assert.deepStrictEqual(stageFactory({ implementation: { author_checks: "typecheck" } }).errors, [], "a lone id may be written as a bare string, the way every other list field is");
  const publish = stageFactory({ implementation: { candidate: { publish: "ftp" } } });
  assert.strictEqual(publish.factory, null);
  assert.match(publish.errors.join("; "), /implementation\.candidate\.publish 'ftp' must be one of: bundle, branch, both — a candidate always carries a portable reference/);
  // V7/V8/E14 as VALUES: a declared store is read as a URI prefix (trailing
  // slash dropped, scheme lowercased — never the root slash of `file:///`),
  // an undeclared one is "" so the worker resolves the per-mode default, and
  // the https:// store E14 defers is carried for that startup check to judge.
  assert.strictEqual(stageFactory(ROWS.find(([r]) => r === "V7")[1]).factory.implementation.candidate.bundleStore, "file:///srv/spor/candidates");
  assert.strictEqual(stageFactory(ROWS.find(([r]) => r === "V8")[1]).factory.implementation.candidate.bundleStore, "");
  assert.strictEqual(stageFactory(ROWS.find(([r]) => r === "E14")[1]).factory.implementation.candidate.bundleStore, "https://x");
  assert.strictEqual(stageFactory({ implementation: { candidate: { bundle_store: "FILE:///srv/x//" } } }).factory.implementation.candidate.bundleStore, "file:///srv/x");
  assert.strictEqual(stageFactory({ implementation: { candidate: { bundle_store: "file:///" } } }).factory.implementation.candidate.bundleStore, "file:///");
  // …and it is validated whenever it is WRITTEN, whatever the publish form:
  // an author who declared a store believes it is doing something.
  assert.match(stageFactory({ implementation: { candidate: { publish: "branch", bundle_store: "s3://b/x" } } }).errors.join("; "), /bundle_store must be a file:\/\/ or https:\/\/ URI — 's3:\/\/'/);
  for (const [junk, shown] of [["/srv/spor/candidates", "'/srv/spor/candidates'"], ["", "''"], ["candidates", "'candidates'"], [7, "7"], [true, "true"], [["file:///x"], '["file:///x"]'], [{ file: "/x" }, '{"file":"/x"}']]) {
    const r = stageFactory({ implementation: { candidate: { bundle_store: junk } } });
    assert.strictEqual(r.factory, null, `bundle_store ${JSON.stringify(junk)} must refuse`);
    assert.ok(r.errors.some((e) => e === `implementation.candidate.bundle_store must be a file:// or https:// URI — ${shown} names no scheme`), `bundle_store ${JSON.stringify(junk)}: ${r.errors.join("; ")}`);
  }
  for (const scheme of ["http", "s3", "gs", "ssh", "ftp"]) {
    assert.match(stageFactory({ implementation: { candidate: { bundle_store: `${scheme}://x/y` } } }).errors.join("; "), new RegExp(`'${scheme}://' cannot be reached without a signing dependency`), scheme);
  }
  assert.deepStrictEqual(stageFactory({ implementation: { candidate: { bundle_store: null } } }).errors, [], "an explicit null is the same as undeclared");
  const badCompletion = stageFactory({ completion: "controller" });
  assert.strictEqual(badCompletion.factory, null);
  assert.match(badCompletion.errors.join("; "), /completion: must be a JSON object/);
  assert.match(stageFactory({ completion: { after: "never" } }).errors.join("; "), /completion\.after 'never' must be one of: gates, integration/);
  // …and the refused word is never CARRIED: a caller that ignored `errors`
  // must not find `by: "nobody"` on the boundary to act on.
  assert.deepStrictEqual(gates.parseImplementation({ completion: { by: "nobody", after: "never" } }).completion, { by: "agent", after: "gates" });
});

test("completion.after 'integration' is refused as fatally unreachable AND is never carried on the boundary", () => {
  // `after` is a legal WORD (it's in COMPLETION_AFTER) even when it names an
  // unreachable boundary, so the vocabulary check alone doesn't exclude it —
  // the fatal-unreachable check must ALSO gate what gets returned, the same
  // way an outright unrecognized word already does.
  const r = gates.parseImplementation({ completion: { after: "integration" } });
  assert.match(r.errors.join("; "), /completion\.after 'integration' but no integration stage is declared/);
  assert.strictEqual(r.completion.after, "gates", "the refused, unreachable word must not be carried, exactly like an unrecognized one");
  // Declaring the integration block makes the same word legal and it IS carried.
  const reachable = gates.parseImplementation({ integration: {}, completion: { after: "integration" } });
  assert.deepStrictEqual(reachable.errors, []);
  assert.strictEqual(reachable.completion.after, "integration");
});

test("completion.by / completion.after / candidate.publish read an explicit falsy JSON value, not the default", () => {
  // `raw.x || default` used to take the default for `0`/`false`/`""` too,
  // silently — the vocabulary check below is what must refuse them, not a
  // truthiness test above it that never lets them arrive.
  const by = gates.parseImplementation({ completion: { by: false } });
  assert.match(by.errors.join("; "), /completion\.by 'false' must be one of: agent, controller/);
  assert.strictEqual(by.completion.by, "agent", "a refused value still falls back to the default, just for the right reason");

  const after = gates.parseImplementation({ completion: { after: 0 } });
  assert.match(after.errors.join("; "), /completion\.after '0' must be one of: gates, integration/);
  assert.strictEqual(after.completion.after, "gates");

  const publish = gates.parseImplementation({ implementation: { candidate: { publish: false } } });
  assert.match(publish.errors.join("; "), /implementation\.candidate\.publish 'false' must be one of: bundle, branch, both/);
  assert.strictEqual(publish.implementation, null, "an unreadable candidate.publish still refuses the stage");

  // `undefined`/`null` remain "not specified" — the file's standing convention
  // for every other optional sub-key — so those two still take the default.
  assert.strictEqual(gates.parseImplementation({ completion: { by: null } }).completion.by, "agent");
  assert.strictEqual(gates.parseImplementation({ completion: { after: undefined } }).completion.after, "gates");
  assert.deepStrictEqual(gates.parseImplementation({ implementation: { candidate: { publish: null } } }).errors, []);
});

test("a duplicate gate id in the `gates` list handed to parseImplementation is refused, not silently collapsed to the last one", () => {
  // `resolveGates` guarantees unique ids for a real factory payload, but
  // `parseImplementation` is also called directly with a hand-built list
  // (it stands alone on a payload — see the test below) — nothing there
  // prevents a caller from passing a duplicate.
  const dupeGates = [
    { id: "typecheck", kind: "command" },
    { id: "typecheck", kind: "agent-review", profile: "profile-codex-review" },
  ];
  const r = gates.parseImplementation({ implementation: { author_checks: ["typecheck"] } }, { gates: dupeGates });
  assert.match(r.errors.join("; "), /implementation: gate list has duplicate id\(s\) typecheck/);
  assert.strictEqual(r.implementation, null, "a factory built off an ambiguous gate list must refuse, not guess which 'typecheck' was meant");
  // A deduplicated list (what resolveGates always hands it) is unaffected.
  const clean = gates.parseImplementation({ implementation: { author_checks: ["typecheck"] } }, { gates: [{ id: "typecheck", kind: "command" }] });
  assert.deepStrictEqual(clean.errors, []);
});

test("an implementation stage that did not PARSE must not move the completion boundary", () => {
  // The controller default is keyed on adopting the stage, and a block that
  // refuses the factory adopted nothing — the return value already says so
  // (`implementation: null`). Moving the boundary as well would mean a typo in
  // the stage silently changed WHO retires the item for a caller that read
  // past `errors`, and `controller` is the one value the operator never wrote.
  const broken = { implementation: { command: "npm run agent" } };
  assert.strictEqual(stageFactory(broken).factory, null, "the stage is refused");
  assert.deepStrictEqual(
    gates.parseImplementation(broken).completion,
    { by: "agent", after: "gates" },
    "an invalid stage leaves the boundary exactly where a factory declaring none leaves it"
  );
  // Every other way the block can refuse reads the same.
  for (const bad of [{ implementation: [] }, { implementation: { budget: 5400000 } }, { implementation: { author_checks: 7 } }, { implementation: { candidate: { publish: "ftp" } } }, { implementation: { author_checks: ["nope"] } }]) {
    const r = gates.parseImplementation(bad);
    assert.ok(r.errors.length, `${JSON.stringify(bad)} must refuse`);
    assert.strictEqual(r.completion.by, "agent", `${JSON.stringify(bad)} must leave the boundary on the agent`);
  }
  // An EXPLICIT boundary still wins either way — it is the operator's word,
  // not an inference off the block (§2.4 E10).
  assert.strictEqual(gates.parseImplementation({ ...broken, completion: { by: "controller" } }).completion.by, "controller");
  assert.strictEqual(gates.parseImplementation({ ...broken, completion: { by: "agent" } }).completion.by, "agent");
  // …and a block that DOES parse still moves it, which is the whole point of
  // the default.
  assert.strictEqual(gates.parseImplementation({ implementation: {} }).completion.by, "controller");
  // A completion error of its own is not an implementation failure: the
  // boundary a valid stage asked for is still the one reported.
  const completionOnlyError = gates.parseImplementation({ implementation: {}, completion: { by: "nobody" } });
  assert.strictEqual(completionOnlyError.completion.by, "controller");
  // issue-spor-parse-implementation-completion-error-nulls-implementation: the
  // regression this guards. `implementation` used to be nulled off the
  // COMBINED `errors` array — which also holds completion errors — so a
  // completion-only mistake discarded an implementation block that parsed
  // clean, contradicting both this file's own comment ("Every error pushed so
  // far came from the implementation: block") and `implementationFailed`
  // itself, which is computed from exactly that and then ignored at the
  // return statement.
  assert.notStrictEqual(completionOnlyError.implementation, null, "a completion-only error must not discard a cleanly parsed implementation block");
  assert.deepStrictEqual(completionOnlyError.implementation, {
    profile: "",
    instructions: "",
    authorChecks: [],
    budget: { runMaxMs: null, runIdleMs: null, attempts: 1 },
    retry: { attempts: 1, backoffMs: 60000 },
    candidate: { requireClean: true, publish: "bundle", remote: "", bundleStore: "" },
  });
  assert.deepStrictEqual(completionOnlyError.errors, ["completion.by 'nobody' must be one of: agent, controller"], "errors carries only the one completion mistake");
});

test("parseImplementation stands alone on a payload, the way parseIntegration and parseRescue do", () => {
  // The stage is parsed from the same payload, so the pure function is usable
  // without a factory node — with the caveat that `author_checks` can only be
  // resolved against a gate list the caller passes.
  const bare = gates.parseImplementation({ implementation: { author_checks: ["typecheck"] } });
  assert.strictEqual(bare.implementation, null);
  assert.match(bare.errors.join("; "), /not a declared gate id/, "no gates passed, no ids to resolve against");
  const withGates = gates.parseImplementation({ implementation: { author_checks: ["typecheck"] } }, { gates: [{ id: "typecheck", kind: "command" }] });
  assert.deepStrictEqual(withGates.errors, []);
  assert.deepStrictEqual(withGates.implementation.authorChecks, ["typecheck"]);
  assert.deepStrictEqual(gates.parseImplementation(null), { implementation: null, completion: { by: "agent", after: "gates" }, errors: [] }, "a payload that is not an object declares no stage");
});

test("the schema-factory candidate's own worked example parses clean", () => {
  // The doc's worked example is prose, not a fenced payload the compiler
  // would ever read at runtime — nothing else exercises it, so a spec drift
  // (a gate name that moved, a boundary that outran its own stage) can sit
  // undetected in a document meant to be copied verbatim.
  const body = fs.readFileSync(path.join(__dirname, "..", "lib", "seed", "candidates", "schema-factory.md"), "utf8");
  const start = body.indexOf("convention schema nodes use:");
  assert.notStrictEqual(start, -1, "the doc's own anchor text moved — update this test's extraction");
  const blockStart = body.indexOf("    {\n", start);
  const blockEnd = body.indexOf("\n    }\n", blockStart) + "\n    }".length;
  const indented = body.slice(blockStart, blockEnd);
  const dedented = indented.replace(/^ {4}/gm, "");
  const payload = JSON.parse(dedented); // throws if the example itself isn't even valid JSON
  const gateNodes = new Map([["gate-adversarial-review", { kind: "agent-review", profile: "profile-codex-review" }]]);
  const { factory, errors } = gates.parseFactory(["```json", JSON.stringify(payload), "```"].join("\n"), { gateNodes });
  assert.deepStrictEqual(errors, [], `the worked example must parse clean: ${errors.join("; ")}`);
  assert.ok(factory, "the worked example must produce a factory");
});

test("gates[].rejudge_on_repin: a command gate re-judges the tip by default, only an explicit false opts out, and no other kind may declare it", () => {
  // Acceptance is a property of the TIP (FACTORY-IMPLEMENTATION-STAGE.md §3.3):
  // a command gate whose pass is on an ancestor is re-run on the tip unless
  // the operator explicitly stands on the ancestor for it (§2.4 V9). The knob
  // is carried on every command gate — a parse cannot see the completion
  // boundary the runner reads it under — so an existing factory that never
  // heard of it parses with `true`, which is the safe direction: an extra
  // suite run, never a dispatch.
  const gateOf = (raw, gateNodes) => {
    const { factory, errors } = gates.parseFactory(STAGE_BODY({ gates: [raw] }), { gateNodes });
    return { gate: factory ? factory.gates[0] : null, errors };
  };
  const cmd = (extra) => ({ id: "acceptance", kind: "command", command: "npm test", ...extra });
  assert.strictEqual(gateOf(cmd({})).gate.rejudgeOnRepin, true, "undeclared re-judges");
  assert.strictEqual(gateOf(cmd({ rejudge_on_repin: true })).gate.rejudgeOnRepin, true);
  assert.strictEqual(gateOf(cmd({ rejudge_on_repin: false })).gate.rejudgeOnRepin, false, "V9: the explicit opt-out");
  // Anything that is not an explicit `false` fails toward the extra suite
  // run, the way `require_clean` fails toward the refusal.
  for (const junk of ["false", "no", 0, null, "", [], {}]) {
    const r = gateOf(cmd({ rejudge_on_repin: junk }));
    assert.deepStrictEqual(r.errors, [], `rejudge_on_repin ${JSON.stringify(junk)} is not a refusal`);
    assert.strictEqual(r.gate.rejudgeOnRepin, true, `rejudge_on_repin ${JSON.stringify(junk)} is not an opt-out`);
  }
  // E13: a review ALWAYS re-judges a moved tip, and `false` is refused the
  // same way as `true` — the author believes either is doing something.
  // Inline, or written beside a `ref` to a shareable gate node, or on the
  // node itself: the overlay makes the three one gate.
  const REVIEW = { kind: "agent-review", profile: "profile-codex-review" };
  const E13 = /gate\[0\]: rejudge_on_repin is not declarable on an agent-review gate — a review always re-judges a moved tip \(§3\.3\)/;
  for (const value of [true, false]) {
    const inline = gateOf({ id: "adversarial-review", ...REVIEW, rejudge_on_repin: value });
    assert.strictEqual(inline.gate, null);
    assert.match(inline.errors.join("; "), E13, `inline ${value}`);
    const beside = gateOf({ ref: "gate-adversarial-review", rejudge_on_repin: value }, new Map([["gate-adversarial-review", REVIEW]]));
    assert.strictEqual(beside.gate, null);
    assert.match(beside.errors.join("; "), E13, `beside a ref ${value}`);
    const onNode = gateOf({ ref: "gate-adversarial-review" }, new Map([["gate-adversarial-review", { ...REVIEW, rejudge_on_repin: value }]]));
    assert.strictEqual(onNode.gate, null);
    assert.match(onNode.errors.join("; "), E13, `on the node ${value}`);
  }
  // A human gate is an approval, not a suite: the knob is a command gate's only.
  const human = gateOf({ id: "security-approval", kind: "human", rejudge_on_repin: true });
  assert.strictEqual(human.gate, null);
  assert.match(human.errors.join("; "), /gate\[0\]: rejudge_on_repin is not declarable on a human gate — it is a command-gate knob \(§2\.1\)/);
  // …and neither carries the field at all, so no consumer can read a default
  // off a kind that has none.
  assert.ok(!("rejudgeOnRepin" in gateOf({ id: "adversarial-review", ...REVIEW }).gate));
  assert.ok(!("rejudgeOnRepin" in gateOf({ id: "security-approval", kind: "human" }).gate));
});

test("parseRescueReport reads the structured diagnosis in code — last fence wins, unknown category reads unknown, prose-only is unread but salvaged", () => {
  const r = gates.parseRescueReport(
    "I looked.\n```json\n{\"diagnosis\": \"draft\"}\n```\nMore.\n```json\n{\"diagnosis\": \"the reviewer demanded a refactor the item never asked for\", \"category\": \"Reviewer Drift\", \"fixed\": true, \"filed\": [\"task-tighten-review-instructions\", \"not a valid id\"]}\n```"
  );
  assert.deepStrictEqual(r, { ok: true, diagnosis: "the reviewer demanded a refactor the item never asked for", category: "reviewer-drift", fixed: true, filed: ["task-tighten-review-instructions"] }, "malformed filed ids are dropped, the category normalizes");
  assert.strictEqual(gates.parseRescueReport('{"diagnosis":"x","category":"cosmic-rays","fixed":"yes"}').category, "unknown", "a bare object is accepted; an unknown category is unknown");
  assert.strictEqual(gates.parseRescueReport('{"diagnosis":"x","category":"cosmic-rays","fixed":"yes"}').fixed, true);
  const prose = gates.parseRescueReport("I could not tell what went wrong, the suite is red on main.");
  assert.strictEqual(prose.ok, false);
  assert.strictEqual(prose.category, "unknown");
  assert.match(prose.diagnosis, /suite is red on main/, "the prose tail is kept for the escalation");
  assert.match(prose.error, /no structured diagnosis/);
  const empty = gates.parseRescueReport("");
  assert.deepStrictEqual([empty.ok, empty.diagnosis, empty.error], [false, "", "the rescue left no report"]);
});

// issue-spor-rescue-and-fix-sessions-end-turn-waiting-on-background-job: the
// two report shapes a headless session that backgrounds its suite leaves
// behind. (1) The paid-for one — prose only, ending on "I'll commit once the
// notification arrives": unread, tail salvaged for the escalation, so the
// person sees what the rescue was waiting on. (2) The shape the prompt now
// asks for — the block written EARLY, before verification, with the session
// cut short after it: the early block is read, so a truncated rescue still
// yields its category instead of "unknown".
test("parseRescueReport on a session that ended its turn waiting on a background suite: prose-only is unread with the waiting sentence salvaged; an EARLY block survives the truncation", () => {
  const waiting = gates.parseRescueReport(
    "Diagnosed F1 as a real off-by-one and fixed it in x.js with a test. Four targeted suites pass. The only remaining item is the commit, which waits on the full suite that is already running in the background. I'll commit as soon as its completion notification arrives."
  );
  assert.strictEqual(waiting.ok, false, "no fenced block was emitted — unread");
  assert.strictEqual(waiting.category, "unknown");
  assert.match(waiting.diagnosis, /I'll commit as soon as its completion notification arrives\.$/, "the escalation shows the person the sentence the session ended on");
  const early = gates.parseRescueReport(
    "Diagnosis first, as asked:\n```json\n{\"diagnosis\": \"F1 is a real off-by-one the fixer kept widening\", \"category\": \"real-defect\", \"fixed\": false, \"filed\": []}\n```\nNow fixing. Edited x.js and the test; the full suite is running in the backgr"
  );
  assert.deepStrictEqual(early, { ok: true, diagnosis: "F1 is a real off-by-one the fixer kept widening", category: "real-defect", fixed: false, filed: [] }, "the early block is the diagnosis even though the session never restated it");
});

// task-spor-review-gate-durable-debt-flag-checklist: the durable-debt table
// is ONE constant rendered into the review, fix and worker prompts, so the
// rows are named the same way everywhere ("row (c)" means the same thing to a
// reviewer, a fixer and a commit message).
test("the durable-debt checklist has the four fixed rows, lettered, and indents as one block", () => {
  assert.deepStrictEqual(
    gates.DURABLE_FLAG_FAILURE_MODES.map((m) => m.key),
    ["write-fails", "clear-before-owe", "check-then-write", "stale-flag"]
  );
  const text = gates.renderDurableFlagChecklist();
  const lines = text.split("\n");
  assert.strictEqual(lines.length, 4);
  assert.match(lines[0], /^\(a\) the flag write itself fails — /);
  assert.match(lines[1], /^\(b\) clear-before-owe ordering and the crash window — /);
  assert.match(lines[2], /^\(c\) the check-then-write race — /);
  assert.match(lines[3], /^\(d\) a stale flag against already-settled state — /);
  for (const l of gates.renderDurableFlagChecklist({ indent: "   " }).split("\n")) assert.match(l, /^   \([a-d]\) /);
  assert.ok(Object.isFrozen(gates.DURABLE_FLAG_FAILURE_MODES), "the table is a contract, not a mutable list");
});

// task-spor-review-gate-outcome-field-forwarding-instruction: a sibling to the
// durable-debt checklist above, prompted the same way — one constant rendered
// into the review, fix and worker prompts.
test("the outcome-field-forwarding check is one constant, and indents as a block", () => {
  const text = gates.renderOutcomeFieldForwardingCheck();
  assert.strictEqual(text, gates.OUTCOME_FIELD_FORWARDING_CHECK);
  assert.match(text, /more than one write site/);
  assert.match(text, /forwards the new field/);
  assert.match(text, /F7: a `flake` flag reached the/);
  const indented = gates.renderOutcomeFieldForwardingCheck({ indent: "   " }).split("\n");
  assert.strictEqual(indented.length, text.split("\n").length);
  for (const l of indented) assert.match(l, /^   /);
});

// --- a carried finding names the mechanism, not the next row ---------------
// (task-spor-review-gate-carried-finding-names-the-mechanism-not-the-next-row)
// A reviewer confirming a prior finding open may enumerate the mechanism's
// remaining `rows`; the ledger carries them to the fixer and the next review,
// and a finding carried ROW_BY_ROW_CARRY+ fix cycles that is still answered
// with fewer than two rows reads row-by-row. Pure protocol: pass/fail unchanged.
test("a confirmed-open prior finding's `rows` are read, cleaned, capped, and folded onto the ledger; a resolved one has none", () => {
  const prior = [
    { id: "F1", severity: "blocking", file: "a.js", summary: "a", evidence: "ran a", opened: 0, rows: ["stale row from cycle 0"] },
    { id: "F2", severity: "blocking", file: "b.js", summary: "b", evidence: "ran b", opened: 0, rows: [] },
  ];
  const text =
    "```json\n" +
    JSON.stringify({
      verdict: "changes_requested",
      prior: [
        { id: "F1", status: "open", note: "still there", rows: ["  the Claude stream ", "", 7, null, "the Codex  stream", "x".repeat(300)] },
        { id: "F2", status: "resolved", note: "fixed", rows: ["should be dropped"] },
      ],
      findings: [],
    }) +
    "\n```";
  const v = gates.parseReviewVerdict(text, { prior, cycle: 1 });
  assert.strictEqual(v.ok, true, v.error);
  assert.strictEqual(v.passed, false);
  const f1 = v.findings.find((f) => f.id === "F1");
  assert.deepStrictEqual(f1.rows.slice(0, 2), ["the Claude stream", "the Codex stream"], "rows are trimmed, whitespace-collapsed, non-strings dropped");
  assert.strictEqual(f1.rows.length, 3);
  assert.strictEqual(f1.rows[2].length, 240, "each row is capped");
  assert.deepStrictEqual(v.prior.find((f) => f.id === "F2").rows, [], "a resolved finding carries no rows");
  // Folded onto the ledger, and read back into the next prior set.
  const ledger = [
    { id: "F1", severity: "blocking", file: "a.js", summary: "a", evidence: "ran a", blocking: true, status: "open", opened: 0, closed: null, rows: ["stale row from cycle 0"] },
    { id: "F2", severity: "blocking", file: "b.js", summary: "b", evidence: "ran b", blocking: true, status: "open", opened: 0, closed: null },
  ];
  const next = gates.applyReviewToLedger(ledger, v, 1);
  assert.deepStrictEqual(next[0].rows, f1.rows, "the reviewer's rows replace the earlier list");
  assert.strictEqual(next[0].rowsCycle, 1, "stamped with the cycle that enumerated them");
  assert.deepStrictEqual(next[0].earlierRows, [], "a fresh enumeration supersedes the earlier list outright");
  assert.deepStrictEqual(next[1].rows, [], "a resolved entry's rows are cleared");
  assert.deepStrictEqual(gates.openPriorFindings(next).map((p) => [p.id, p.rows.length, p.rowsCycle]), [["F1", 3, 1]]);
  // A later verdict that names no rows does NOT inherit the ledger's list as
  // its own enumeration (F1 on the second cut: stale rows suppressed the
  // row-by-row flag and read as the current mechanism enumeration). This
  // review's `rows` are empty — so F1, carried 2 fix cycles, reads
  // row-by-row — and the earlier list rides beside them as history, stamped
  // with the cycle it came from.
  const v2 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open"}],"findings":[]}\n```', { prior: gates.openPriorFindings(next), cycle: 2 });
  assert.deepStrictEqual(v2.findings[0].rows, [], "a confirmation naming no rows carries none");
  assert.deepStrictEqual(v2.findings[0].earlierRows, f1.rows);
  assert.strictEqual(v2.findings[0].earlierRowsCycle, 1);
  assert.deepStrictEqual(gates.rowByRowFindings(v2.findings, 2).map((f) => f.id), ["F1"], "an inherited list must not suppress the flag");
  const after = gates.applyReviewToLedger(next, v2, 2);
  assert.deepStrictEqual(after[0].rows, [], "the ledger's current rows are what the last review enumerated: none");
  assert.strictEqual(after[0].rowsCycle, null);
  assert.deepStrictEqual(after[0].earlierRows, f1.rows, "the earlier enumeration is kept as history");
  assert.strictEqual(after[0].earlierRowsCycle, 1);
  const replayed = gates.openPriorFindings(after)[0];
  assert.deepStrictEqual([replayed.rows, replayed.earlierRows, replayed.earlierRowsCycle], [[], f1.rows, 1]);
  // A third review that still names nothing keeps the same history (it is
  // not re-stamped as the current cycle's), and one that enumerates anew
  // supersedes it.
  const v3 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open"}],"findings":[]}\n```', { prior: gates.openPriorFindings(after), cycle: 3 });
  assert.deepStrictEqual([v3.findings[0].rows, v3.findings[0].earlierRows, v3.findings[0].earlierRowsCycle], [[], f1.rows, 1]);
  const after3 = gates.applyReviewToLedger(after, v3, 3);
  assert.deepStrictEqual([after3[0].rows, after3[0].earlierRows, after3[0].earlierRowsCycle], [[], f1.rows, 1]);
  const v4 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","rows":["row a","row b"]}],"findings":[]}\n```', { prior: gates.openPriorFindings(after3), cycle: 4 });
  assert.deepStrictEqual([v4.findings[0].rows, v4.findings[0].earlierRows], [["row a", "row b"], []]);
  assert.deepStrictEqual(gates.rowByRowFindings(v4.findings, 4), []);
  const after4 = gates.applyReviewToLedger(after3, v4, 4);
  assert.deepStrictEqual([after4[0].rows, after4[0].rowsCycle, after4[0].earlierRows, after4[0].earlierRowsCycle], [["row a", "row b"], 4, [], null]);
  // A cleared finding drops both lists; an unanswered one carries only history.
  const v5 = gates.parseReviewVerdict('```json\n{"verdict":"pass","prior":[{"id":"F1","status":"resolved"}],"findings":[]}\n```', { prior: gates.openPriorFindings(after4), cycle: 5 });
  assert.deepStrictEqual([v5.prior[0].rows, v5.prior[0].earlierRows], [[], []]);
  assert.deepStrictEqual(gates.applyReviewToLedger(after4, v5, 5)[0].earlierRows, []);
  // …and an UNANSWERED one (no answer at all) is carried exactly as it stood:
  // the last enumeration stays current, never demoted to history (F2, third cut).
  assert.deepStrictEqual(gates.carriedRowsOf({ rows: ["x", "y"], rowsCycle: 2 }, undefined), { rows: ["x", "y"], rowsCycle: 2, earlierRows: [], earlierRowsCycle: null });
  // …and a rollback of a cycle restores the rows AND the history the fold moved.
  assert.deepStrictEqual(gates.rollbackCycle(next, 1)[0].rows, ["stale row from cycle 0"]);
  const back = gates.rollbackCycle(after, 2)[0];
  assert.deepStrictEqual([back.rows, back.rowsCycle, back.earlierRows, back.earlierRowsCycle], [f1.rows, 1, [], null]);
  // The row list is capped at 12.
  const many = gates.mechanismRows(Array.from({ length: 20 }, (_, i) => `row ${i}`));
  assert.strictEqual(many.length, 12);
  assert.deepStrictEqual(gates.mechanismRows("one string"), ["one string"], "a single string reads as one row");
  assert.deepStrictEqual(gates.mechanismRows(undefined), []);
});

test("row-by-row: a prior finding carried ROW_BY_ROW_CARRY+ fix cycles and confirmed open with fewer than two rows is flagged; fewer carries or two rows are not", () => {
  assert.strictEqual(gates.ROW_BY_ROW_CARRY, 2);
  const at = (opened, cycle) => gates.carriedFixCycles({ opened }, cycle);
  assert.strictEqual(at(0, 0), 0);
  assert.strictEqual(at(0, 1), 1);
  assert.strictEqual(at(0, 3), 3);
  assert.strictEqual(at(2, 1), 0, "never negative");
  assert.strictEqual(gates.carriedFixCycles({ opened: 0 }, "tree"), 0, "the dirty-tree round-trip carries nothing");
  assert.strictEqual(gates.carriedFixCycles({}, 2), 0, "a fresh finding has no opened cycle");
  const open = (id, opened, rows) => ({ id, origin: "prior", status: "open", opened, rows });
  const flagged = gates.rowByRowFindings(
    [
      open("F1", 0, []), // carried 2, no rows -> row-by-row
      open("F2", 0, ["only the next row"]), // carried 2, one row -> row-by-row
      open("F3", 0, ["the Claude stream", "the Codex stream"]), // enumerated -> fine
      open("F4", 1, []), // carried once -> not yet required
      { ...open("F5", 0, []), status: "resolved" }, // resolved -> not open
      { id: "F6", origin: "new", status: "open", opened: 0 }, // not a prior finding
    ],
    2
  );
  assert.deepStrictEqual(flagged.map((f) => f.id), ["F1", "F2"]);
  assert.deepStrictEqual(gates.rowByRowFindings([open("F1", 0, [])], "tree"), []);
  // The rendered line carries the tag and the rows, one indented line each.
  const text = gates.renderFindings([
    { id: "F1", severity: "blocking", file: "a.js", summary: "a", blocking: true, rowByRow: true, rows: ["the Claude stream", "the Codex stream"] },
    { id: "F2", severity: "blocking", file: "b.js", summary: "b", blocking: true },
  ]);
  assert.strictEqual(text, "F1 [blocking, row-by-row] a.js — a\n    row: the Claude stream\n    row: the Codex stream\nF2 [blocking] b.js — b");
  // An earlier enumeration the review did not re-confirm renders as history,
  // never as `row:` — and only when the review enumerated nothing itself.
  assert.strictEqual(
    gates.renderFindings([{ id: "F1", severity: "blocking", file: "a.js", summary: "a", blocking: true, rowByRow: true, rows: [], earlierRows: ["the Claude stream"], earlierRowsCycle: 1 }]),
    "F1 [blocking, row-by-row] a.js — a\n    row (enumerated at cycle 1, not re-confirmed by this review): the Claude stream"
  );
  assert.strictEqual(
    gates.renderFindings([{ id: "F1", severity: "blocking", file: "a.js", summary: "a", blocking: true, rows: ["now"], earlierRows: ["then"], earlierRowsCycle: 1 }]),
    "F1 [blocking] a.js — a\n    row: now"
  );
});

// F2 on the third cut: a prior finding the review IGNORED is not a rowless
// confirmation. Its current enumeration stays current (not demoted to
// history), the ledger does not record the review as answering it, and it is
// never tagged row-by-row — rule 3 already fails the review for ignoring it.
test("an unanswered prior finding keeps its rows, is not folded as answered, and is never row-by-row", () => {
  const ledger = [
    { id: "F1", severity: "blocking", file: "a.js", summary: "over-reads", evidence: "node -e ...", blocking: true, status: "open", opened: 0, answered: 2, rows: ["the empty list", "the one-element list"], rowsCycle: 2 },
  ];
  const prior = gates.openPriorFindings(ledger);
  // Ignored outright (no `prior` block), on the review after fix cycle 3.
  const ignored = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"b.js","summary":"new","evidence":"npm test"}]}\n```', { prior, cycle: 3 });
  assert.strictEqual(ignored.ok, false);
  assert.deepStrictEqual(ignored.unanswered, ["F1"]);
  const f = ignored.findings[0];
  assert.strictEqual(f.answered, false);
  assert.deepStrictEqual([f.rows, f.rowsCycle, f.earlierRows, f.earlierRowsCycle], [["the empty list", "the one-element list"], 2, [], null], "the last enumeration stays current");
  assert.deepStrictEqual(gates.rowByRowFindings(ignored.findings, 3), [], "an ignored finding was not confirmed at all, so it is not confirmed row-by-row");
  const after = gates.applyReviewToLedger(ledger, ignored, 3);
  assert.deepStrictEqual(after, ledger, "the ledger entry is untouched: not answered this cycle, rows not demoted, no snapshot");
  assert.strictEqual(after[0].answered, 2);
  // Unreadable outright (an unrecognized word) — the same carry.
  const odd = gates.parseReviewVerdict('```json\n{"verdict":"needs_work","findings":[]}\n```', { prior, cycle: 3 });
  assert.strictEqual(odd.findings[0].answered, false);
  assert.deepStrictEqual([odd.findings[0].rows, odd.findings[0].rowsCycle], [["the empty list", "the one-element list"], 2]);
  assert.deepStrictEqual(gates.rowByRowFindings(odd.findings, 3), []);
  assert.deepStrictEqual(gates.applyReviewToLedger(ledger, odd, 3), ledger);
  // Half-answered: F1 confirmed rowless (answered, demoted, row-by-row) beside
  // an ignored F2 (carried as it stood) — the two are told apart per finding.
  const two = [...ledger, { id: "F2", severity: "blocking", file: "c.js", summary: "leaks", evidence: "npm test", blocking: true, status: "open", opened: 0, answered: 2, rows: ["row p", "row q"], rowsCycle: 2 }];
  const half = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","note":"still"}],"findings":[]}\n```', { prior: gates.openPriorFindings(two), cycle: 3 });
  assert.deepStrictEqual(half.unanswered, ["F2"]);
  assert.deepStrictEqual(half.findings.map((x) => [x.id, x.answered, x.rows, x.earlierRows]), [["F1", true, [], ["the empty list", "the one-element list"]], ["F2", false, ["row p", "row q"], []]]);
  assert.deepStrictEqual(gates.rowByRowFindings(half.findings, 3).map((x) => x.id), ["F1"]);
  const folded = gates.applyReviewToLedger(two, half, 3);
  assert.deepStrictEqual([folded[0].answered, folded[0].rows, folded[0].earlierRows, folded[0].earlierRowsCycle], [3, [], ["the empty list", "the one-element list"], 2]);
  assert.deepStrictEqual(folded[1], two[1], "the ignored one is untouched");
  // A confirmation that names no rows still demotes — the demotion is for a
  // confirmation, not for silence.
  const confirmed = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open"}],"findings":[]}\n```', { prior, cycle: 3 });
  assert.deepStrictEqual([confirmed.findings[0].answered, confirmed.findings[0].rows, confirmed.findings[0].earlierRows], [true, [], ["the empty list", "the one-element list"]]);
  assert.deepStrictEqual(gates.rowByRowFindings(confirmed.findings, 3).map((x) => x.id), ["F1"]);
});

// --- the finding CATEGORY (task-spor-review-gate-item-done-condition-vs-
// implementer-conclusion) ----------------------------------------------------
// A finding is a DEFECT or an UNMET DONE CONDITION, and the two are answered
// differently: a defect is fixed, a condition is met by a fresh attempt or
// re-scoped by a person. The category is read off the verdict, folded onto the
// ledger, replayed to the next review, and — once a condition has been carried
// UNMET_CONDITION_CARRY fix cycles — read by the runner as "stop dispatching
// fixes at this". Pass/fail is unchanged: an unmet condition blocks on exactly
// the same demonstrated-only terms as anything else.
test("a finding's category is read, defaults to correctness, and rides the ledger; only a stated one reclassifies", () => {
  assert.deepStrictEqual([...gates.FINDING_CATEGORIES], ["correctness", "unmet-condition", "unrequested-mechanism", "out-of-repo"]);
  assert.strictEqual(gates.UNMET_CONDITION, "unmet-condition");
  assert.strictEqual(gates.UNMET_CONDITION_CARRY, 2);
  // The spellings a reviewer reaches for, on each side. Both sets match
  // EXACTLY; anything else is no statement at all rather than `correctness`,
  // so an echo of the verdict shape's own `"correctness|unmet-condition"`
  // cannot RECLASSIFY a carried finding (F2 on the fourth cut of this gate
  // put that field on the prior shape).
  for (const w of ["unmet-condition", "unmet_condition", "UNMET CONDITION", "done-condition-unmet", "scope", "re-scope"]) {
    assert.strictEqual(gates.findingCategory(w), "unmet-condition", w);
  }
  for (const w of ["correctness", "bug", "defect", "data-loss", "contract-break"]) assert.strictEqual(gates.findingCategory(w), "correctness", w);
  assert.strictEqual(gates.findingCategory(""), null, "unstated is null — the caller decides what silence means");
  assert.strictEqual(gates.findingCategory(undefined), null);
  assert.strictEqual(gates.findingCategory("correctness|unmet-condition — OPTIONAL, only to RECLASSIFY it"), null, "an echo of the shape states nothing");
  assert.strictEqual(gates.findingCategory("wibble"), null, "a word neither set knows states nothing");
  // …but every CALLER still resolves an unstated category the way it did:
  // a ledger entry (legacy or unreadable) reads as `correctness`, and a fresh
  // finding takes it as its default.
  assert.strictEqual(gates.categoryOf({}), "correctness", "a legacy ledger entry with no category reads as correctness");
  assert.strictEqual(gates.categoryOf({ category: "wibble" }), "correctness");

  const v0 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[' +
      '{"severity":"blocking","category":"unmet-condition","file":"prompts/x.md","summary":"suppresses 6.78% against a 6% budget","evidence":"node scripts/intent-eval"},' +
      '{"severity":"blocking","file":"lib/y.js","summary":"drops the last row","evidence":"npm test"}]}\n```',
    { prior: [], cycle: 0 }
  );
  assert.strictEqual(v0.passed, false);
  assert.deepStrictEqual(v0.findings.map((f) => [f.category, f.blocking]), [["unmet-condition", true], ["correctness", true]]);
  const led0 = gates.applyReviewToLedger([], v0, 0);
  assert.deepStrictEqual(led0.map((e) => [e.id, e.category]), [["F1", "unmet-condition"], ["F2", "correctness"]]);
  // The next review is handed the category with the finding…
  const prior = gates.openPriorFindings(led0);
  assert.deepStrictEqual(prior.map((p) => p.category), ["unmet-condition", "correctness"]);
  // …and a confirmation that says nothing about it leaves it alone, while a
  // stated one reclassifies (a defect that turns out to be a scope dispute).
  const v1 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","note":"still 6.78%"},{"id":"F2","status":"open","note":"asked for more than this","category":"unmet-condition"}],"findings":[]}\n```',
    { prior, cycle: 1 }
  );
  assert.deepStrictEqual(v1.findings.map((f) => [f.id, f.category]), [["F1", "unmet-condition"], ["F2", "unmet-condition"]]);
  const led1 = gates.applyReviewToLedger(led0, v1, 1);
  assert.deepStrictEqual(led1.map((e) => e.category), ["unmet-condition", "unmet-condition"]);
  // …and rolling that cycle back restores the category the entry had before it.
  assert.deepStrictEqual(gates.rollbackCycle(led1, 1).map((e) => e.category), ["unmet-condition", "correctness"]);
  // A confirmation that ECHOES the shape's own placeholder is not a
  // reclassification either — it leaves both entries exactly as they were.
  const echoed = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","note":"still 6.78%","category":"correctness|unmet-condition — OPTIONAL, only to RECLASSIFY it"}],"findings":[]}\n```',
    { prior: gates.openPriorFindings(led1), cycle: 2 }
  );
  assert.deepStrictEqual(echoed.findings.filter((f) => f.id === "F1").map((f) => f.category), ["unmet-condition"]);
});

// --- unrequested mechanism (task-spor-factory-review-gate-fix-cycles-grow-
// unrequested-mechanism) -----------------------------------------------------
// A defect in mechanism the item's acceptance does not require, which deleting
// that mechanism would close, is ADVISORY however well it is demonstrated: the
// run that named this spent all three fix cycles on true findings against a
// derived id scheme the fix cycles themselves had added, each cycle growing
// the surface the next review attacked.
test("an unrequested-mechanism finding is recorded advisory and never blocks, at both doors", () => {
  assert.strictEqual(gates.UNREQUESTED_MECHANISM, "unrequested-mechanism");
  for (const w of ["unrequested-mechanism", "unrequested", "UNASKED", "scope_creep", "gold-plating", "out-of-acceptance"]) {
    assert.strictEqual(gates.findingCategory(w), "unrequested-mechanism", w);
  }
  // Disjoint from the done-condition vocabulary: `scope` still means the
  // done-condition dispute, and the creep spelling is `scope-creep`.
  assert.strictEqual(gates.findingCategory("scope"), "unmet-condition");
  assert.strictEqual(gates.categoryTag({ category: "unrequested" }), ", unrequested-mechanism");
  assert.strictEqual(gates.categoryTag({}), "", "the default category is not tagged");

  // Door 1 — a FRESH finding, demonstrated and (on a fix cycle) introduced by
  // the fix, which would otherwise clear every floor there is.
  const v = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[' +
      '{"severity":"blocking","category":"unrequested-mechanism","file":"skills/x.md","summary":"the derived sibling id is not injective","evidence":"printf | sha256sum showed a collision","introduced_by_fix":true},' +
      '{"severity":"blocking","file":"lib/y.js","summary":"drops the last row","evidence":"npm test","introduced_by_fix":true}]}\n```',
    { prior: [], cycle: 1 }
  );
  assert.strictEqual(v.passed, false, "the correctness finding still blocks");
  assert.deepStrictEqual(v.findings.map((f) => [f.category, f.blocking]), [["unrequested-mechanism", false], ["correctness", true]]);
  assert.match(v.findings[0].note, /acceptance does not require/);
  const led = gates.applyReviewToLedger([], v, 1);
  assert.deepStrictEqual(led.map((e) => [e.id, e.status]), [["F1", "advisory"], ["F2", "open"]]);
  // …so it never becomes a prior the next review must answer, and never
  // spends a cycle.
  assert.deepStrictEqual(gates.openPriorFindings(led).map((p) => p.id), ["F2"]);

  // A verdict carrying ONLY unrequested-mechanism findings is a pass with
  // notes — the whole point: the item's acceptance is met, so it lands.
  const only = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"unrequested-mechanism","file":"skills/x.md","summary":"the sibling write races","evidence":"two shells","introduced_by_fix":true}]}\n```',
    { prior: [], cycle: 2 }
  );
  assert.strictEqual(only.passed, true);
  assert.strictEqual(only.ok, true);
});

// --- out-of-repo (task-spor-factory-review-gate-cross-repo-acceptance-is-
// rescope-not-blocking) -------------------------------------------------------
// A condition whose only remediation lies in ANOTHER repo is a re-scope
// signal: the run that named this held F1 ("the hosted card shows the diff",
// fixable only in spor-server) open through three cycles and a rescue.
test("an out-of-repo finding is released advisory at both doors and never spends a fix cycle", () => {
  assert.strictEqual(gates.OUT_OF_REPO, "out-of-repo");
  for (const w of ["out-of-repo", "out_of_repo", "cross-repo", "Other Repo", "sibling-repo"]) assert.strictEqual(gates.findingCategory(w), "out-of-repo", w);
  // `re-scope` stays the done-condition dispute: only "another repo" lands here.
  assert.strictEqual(gates.findingCategory("re-scope"), "unmet-condition");
  assert.strictEqual(gates.categoryTag({ category: "cross-repo" }), ", out-of-repo");
  assert.strictEqual(gates.isReleased({ category: "out-of-repo" }), true);
  assert.strictEqual(gates.isReleased({ category: "unrequested-mechanism" }), true);
  assert.strictEqual(gates.isReleased({ category: "unmet-condition" }), false);

  // Door 1 — a fresh, demonstrated finding: advisory, and a verdict carrying
  // only it passes with a note naming the re-scope.
  const v = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"out-of-repo","file":"server/candidate-bundle.js","summary":"spor-server bundleRange cannot read an anchored bundle, so the hosted card shows no diff","evidence":"git fetch from the bundle in an empty repo fails"}]}\n```',
    { prior: [], cycle: 0 }
  );
  assert.strictEqual(v.passed, true);
  assert.deepStrictEqual(v.findings.map((f) => [f.category, f.blocking]), [["out-of-repo", false]]);
  assert.match(v.findings[0].note, /outside this item's repo \(out-of-repo\)/);
  assert.match(v.note, /1 finding can only be closed outside this item's repo \(out-of-repo — a re-scope signal/);
  assert.doesNotMatch(v.note, /unrequested-mechanism/, "the note names the reason that applied");
  const led = gates.applyReviewToLedger([], v, 0);
  assert.deepStrictEqual(led.map((e) => [e.id, e.status]), [["F1", "advisory"]]);
  assert.deepStrictEqual(gates.openPriorFindings(led), [], "never carried as a prior");
  assert.deepStrictEqual(gates.raisedUndemonstrated(led), [], "never offered for upgrade");

  // Door 2 — a carried UNMET CONDITION reclassified out-of-repo on its prior
  // entry: the escape valve for the loop that named this.
  const led0 = gates.applyReviewToLedger(
    [],
    gates.parseReviewVerdict(
      '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"unmet-condition","file":"lib/shell/candidate-publish.js","summary":"the hosted sign-off card does not show the diff","evidence":"read server/candidate-bundle.js"}]}\n```',
      { prior: [], cycle: 0 }
    ),
    0
  );
  const v1 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","note":"only spor-server can read it","category":"out-of-repo"}],"findings":[]}\n```',
    { prior: gates.openPriorFindings(led0), cycle: 1 }
  );
  assert.strictEqual(v1.passed, true);
  assert.deepStrictEqual(gates.unmetConditionFindings(v1.findings, 2), [], "no longer a scope dispute the runner short-circuits on");
  const led1 = gates.applyReviewToLedger(led0, v1, 1);
  assert.deepStrictEqual(led1.map((e) => [e.id, e.status, e.blocking, e.category]), [["F1", "advisory", false, "out-of-repo"]]);
  assert.match(led1[0].note, /reclassified out-of-repo at cycle 1 — .*re-scope signal/);
  assert.deepStrictEqual(gates.rollbackCycle(led1, 1).map((e) => [e.status, e.category]), [["open", "unmet-condition"]]);
  // Mixed release note: both reasons named.
  const both = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"out-of-repo","file":"a","summary":"x","evidence":"y"},{"severity":"blocking","category":"unrequested-mechanism","file":"b","summary":"z","evidence":"w"}]}\n```',
    { prior: [], cycle: 0 }
  );
  assert.strictEqual(both.passed, true);
  assert.match(both.note, /1 finding targets mechanism .*; 1 finding can only be closed outside/);
});

test("a carried finding RECLASSIFIED as unrequested mechanism stops blocking and goes advisory on the ledger", () => {
  const led0 = gates.applyReviewToLedger(
    [],
    gates.parseReviewVerdict(
      '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"skills/x.md","summary":"the derived sibling id is not durable across retries","evidence":"killed mid-write"}]}\n```',
      { prior: [], cycle: 0 }
    ),
    0
  );
  assert.deepStrictEqual(led0.map((e) => [e.id, e.status, e.blocking]), [["F1", "open", true]]);
  const prior = gates.openPriorFindings(led0);
  // The escape valve for a loop already running: the reviewer recognizes on a
  // later cycle that deleting the mechanism closes the finding.
  const v1 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","note":"the item never asked for a derived id; deleting it closes this","category":"unrequested-mechanism"}],"findings":[]}\n```',
    { prior, cycle: 1 }
  );
  assert.strictEqual(v1.passed, true, "nothing blocks once the carried finding is reclassified");
  assert.deepStrictEqual(v1.findings.map((f) => [f.id, f.category, f.blocking]), [["F1", "unrequested-mechanism", false]]);
  const led1 = gates.applyReviewToLedger(led0, v1, 1);
  assert.deepStrictEqual(led1.map((e) => [e.id, e.status, e.blocking]), [["F1", "advisory", false]]);
  assert.match(led1[0].note, /no longer blocks/);
  assert.deepStrictEqual(gates.openPriorFindings(led1), [], "and it is not carried again");
  // …and it is not tagged row-by-row on the way out: the tag means a BLOCKING
  // finding carried twice and answered with one row, and this one was
  // answered by "delete the mechanism".
  const carriedTwice = { id: "F1", origin: "prior", status: "open", answered: true, opened: 0, rows: [] };
  assert.deepStrictEqual(gates.rowByRowFindings([carriedTwice], 2).map((f) => f.id), ["F1"], "a blocking one still is");
  assert.deepStrictEqual(gates.rowByRowFindings([{ ...carriedTwice, blocking: false }], 2), []);
  // …and rolling that cycle back restores the blocking entry exactly.
  assert.deepStrictEqual(gates.rollbackCycle(led1, 1).map((e) => [e.id, e.status, e.blocking, e.category]), [["F1", "open", true, "correctness"]]);
});

test("an unrequested-mechanism finding is rendered with its tag on the fixer's prompt and the ledger", () => {
  const line = gates.renderFindings([{ id: "F3", severity: "blocking", category: "unrequested-mechanism", file: "skills/x.md", summary: "the sibling id is 212 chars", blocking: false, note: "recorded as advisory" }]);
  assert.match(line, /F3 \[blocking, advisory, unrequested-mechanism\] skills\/x\.md — the sibling id is 212 chars/);
  const ledger = gates.renderLedger([{ id: "F3", severity: "blocking", category: "unrequested-mechanism", status: "advisory", opened: 2, file: "skills/x.md", summary: "the sibling id is 212 chars" }]);
  assert.match(ledger, /F3 \[blocking, unrequested-mechanism\] advisory \(cycle 2\)/);
});

// Review finding 1 on this change: an entry RELEASED on acceptance grounds is
// advisory WITH evidence, so it falls outside `raised` (whose inheritance
// protects a category) but used to sit inside `advisoryIdSet` (which decides
// what an id may upgrade). A reviewer numbering its own findings into a
// collision therefore re-opened the released entry as a blocking
// `correctness` one, restarting the fix cycles the release exists to end.
test("a released finding's id is not upgradable — a fresh finding reusing it mints a new entry instead of re-opening it", () => {
  const led0 = gates.applyReviewToLedger(
    [],
    gates.parseReviewVerdict(
      '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"unrequested-mechanism","file":"skills/x.md","summary":"the derived sibling id is not injective","evidence":"printf | sha256sum collided"}]}\n```',
      { prior: [], cycle: 0 }
    ),
    0
  );
  assert.deepStrictEqual(led0.map((e) => [e.id, e.status, e.category]), [["F1", "advisory", "unrequested-mechanism"]]);
  // It is not offered for demonstration either: it was not downgraded for
  // want of evidence, and no evidence can make it blocking.
  assert.deepStrictEqual(gates.raisedUndemonstrated(led0), []);
  const v1 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"skills/x.md","summary":"the id is still not injective","evidence":"same collision","introduced_by_fix":true}]}\n```',
    { prior: gates.openPriorFindings(led0), cycle: 1, raised: gates.raisedUndemonstrated(led0) }
  );
  const led1 = gates.applyReviewToLedger(led0, v1, 1);
  assert.deepStrictEqual(led1.map((e) => [e.id, e.status, e.category]), [["F1", "advisory", "unrequested-mechanism"], ["F2", "open", "correctness"]], "the released entry is untouched; the reused id minted a new one");
  assert.match(led1[1].note, /already-used ledger id F1/);
  // An unrequested-mechanism entry with NO evidence is released on the same
  // grounds, so it is excluded from both sets too — no evidence could make it
  // blocking, so there is nothing for a later review to demonstrate.
  const ledU = gates.applyReviewToLedger(
    [],
    gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"unrequested-mechanism","file":"skills/x.md","summary":"unneeded surface"}]}\n```', { prior: [], cycle: 0 }),
    0
  );
  assert.deepStrictEqual(gates.raisedUndemonstrated(ledU), []);
  // …while a plain undemonstrated finding is still offered, and an upgrade of
  // it still counts as raised at its original cycle.
  const ledP = gates.applyReviewToLedger(
    [],
    gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/y.js","summary":"drops the last row"}]}\n```', { prior: [], cycle: 0 }),
    0
  );
  const raisedP = gates.raisedUndemonstrated(ledP);
  assert.deepStrictEqual(raisedP.map((r) => [r.id, r.category]), [["F1", "correctness"]]);
  const vP = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"lib/y.js","summary":"drops the last row","evidence":"npm test"}]}\n```',
    { prior: [], cycle: 1, raised: raisedP }
  );
  assert.deepStrictEqual(vP.findings.map((f) => [f.id, f.blocking]), [["F1", true]]);
  assert.deepStrictEqual(gates.applyReviewToLedger(ledP, vP, 1).map((e) => [e.id, e.status]), [["F1", "open"]], "still one entry, upgraded in place");
});

// Review finding 2 on this change: `self-inflicted` is the natural English for
// "my own fix caused this" — `introduced_by_fix`, the qualifier that makes a
// fix-cycle finding BLOCKING — so reading it as a scope statement passed a
// demonstrated fix-introduced regression as advisory.
test("`self-inflicted` states causation, not scope, and is read as no category statement at all", () => {
  assert.strictEqual(gates.findingCategory("self-inflicted"), null);
  const v = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"self-inflicted","file":"lib/y.js","summary":"the fix drops the last row","evidence":"npm test failed","introduced_by_fix":true}]}\n```',
    { prior: [], cycle: 1 }
  );
  assert.strictEqual(v.passed, false);
  assert.deepStrictEqual(v.findings.map((f) => [f.category, f.blocking]), [["correctness", true]]);
});

// Review finding 3 on this change: the note is the durable record of WHY a
// `changes_requested` passed (the gate fact carries it), so a release on
// ACCEPTANCE grounds must not be filed as "demonstrated nothing".
test("the pass note names the acceptance release, not a missing demonstration", () => {
  const demonstrated = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[' +
      '{"severity":"blocking","category":"unrequested-mechanism","file":"skills/x.md","summary":"the sibling write races","evidence":"two shells raced it"},' +
      '{"severity":"minor","file":"lib/y.js","summary":"name the constant"}]}\n```',
    { prior: [], cycle: 1 }
  );
  assert.strictEqual(demonstrated.passed, true);
  assert.match(demonstrated.note, /nothing it rated blocking is enforceable: 1 finding targets mechanism the item's acceptance does not require \(unrequested-mechanism — deleting it closes it\), the rest are advisory/);
  assert.doesNotMatch(demonstrated.note, /demonstrated nothing/);
  // An UNDEMONSTRATED one is released on the same grounds, not counted under
  // rule 5's "rated it blocking and demonstrated none".
  const undemonstrated = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"unrequested-mechanism","file":"skills/x.md","summary":"unneeded surface"}]}\n```',
    { prior: [], cycle: 0 }
  );
  assert.strictEqual(undemonstrated.passed, true);
  assert.strictEqual(undemonstrated.undemonstrated, undefined);
  assert.match(undemonstrated.note, /acceptance does not require/);
  // …and a plain undemonstrated finding still reads exactly as it did.
  const plain = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","file":"lib/y.js","summary":"drops the last row"}]}\n```',
    { prior: [], cycle: 0 }
  );
  assert.strictEqual(plain.undemonstrated, 1);
  assert.match(plain.note, /demonstrated none of them/);
});

// The two short-circuits are independent: a done-condition dispute the
// reviewer reclassifies as unrequested mechanism stops blocking, so it also
// stops being the finding that ENDS the fix cycles — there is no refusal left
// for `noRetry` to shorten.
test("an unmet-condition finding reclassified as unrequested mechanism leaves the noRetry short-circuit with nothing to fire on", () => {
  const ledger = [{ id: "F1", severity: "blocking", category: "unmet-condition", file: "p.md", summary: "the budget is not met", evidence: "the eval", status: "open", blocking: true, opened: 0 }];
  const prior = gates.openPriorFindings(ledger);
  const v = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","note":"the item never asked for this classifier at all","category":"unrequested-mechanism"}],"findings":[]}\n```',
    { prior, cycle: 2 }
  );
  assert.strictEqual(v.passed, true);
  assert.deepStrictEqual(gates.unmetConditionFindings(v.findings, 2), [], "it is no longer a done-condition dispute");
  assert.deepStrictEqual(gates.applyReviewToLedger(ledger, v, 2).map((e) => [e.status, e.category]), [["advisory", "unrequested-mechanism"]]);
});

// F1 on the fourth cut of this gate: an UNDEMONSTRATED unmet-condition finding
// demonstrated by id on a later cycle is an UPGRADE, and the upgrade inherits
// the entry's category. `parseReviewVerdict` projected the raised ledger
// entries down to file+summary, so the inheritance read `correctness` for every
// upgrade and `applyReviewToLedger` wrote that back over the recorded
// `unmet-condition` — defeating the short-circuit for exactly the finding it
// exists for, and spending the whole fix-cycle budget on it.
test("an upgrade of an earlier undemonstrated finding keeps its category, and the short-circuit still fires on it", () => {
  const led0 = gates.applyReviewToLedger(
    [],
    gates.parseReviewVerdict(
      '```json\n{"verdict":"changes_requested","findings":[{"severity":"blocking","category":"unmet-condition","file":"prompts/x.md","summary":"suppresses 6.78% against a 6% budget"}]}\n```',
      { prior: [], cycle: 0 }
    ),
    0
  );
  // Rated blocking without evidence: recorded advisory, and replayed to the
  // next review as an upgradeable finding.
  assert.deepStrictEqual(led0.map((e) => [e.id, e.status, e.category]), [["F1", "advisory", "unmet-condition"]]);
  const raised = gates.raisedUndemonstrated(led0);
  assert.deepStrictEqual(raised.map((r) => r.category), ["unmet-condition"]);

  // Cycle 1 demonstrates it by id, restating no category.
  const v1 = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","file":"prompts/x.md","summary":"still 6.78%","evidence":"node scripts/intent-eval/run.js — 4/59"}]}\n```',
    { prior: [], cycle: 1, raised }
  );
  assert.deepStrictEqual(v1.findings.map((f) => [f.id, f.category, f.blocking]), [["F1", "unmet-condition", true]]);
  const led1 = gates.applyReviewToLedger(led0, v1, 1);
  assert.deepStrictEqual(led1.map((e) => [e.id, e.status, e.category]), [["F1", "open", "unmet-condition"]]);
  // …so the next confirmation is its UNMET_CONDITION_CARRY'th carry and the
  // runner short-circuits rather than spending the last fix cycle.
  const v2 = gates.parseReviewVerdict('```json\n{"verdict":"changes_requested","prior":[{"id":"F1","status":"open","note":"argued, not attempted"}],"findings":[]}\n```', {
    prior: gates.openPriorFindings(led1),
    cycle: 3,
  });
  assert.deepStrictEqual(gates.unmetConditionFindings(v2.findings, 3).map((f) => f.id), ["F1"]);
  // A review that RESTATES a category on the upgrade still wins over the entry's.
  const restated = gates.parseReviewVerdict(
    '```json\n{"verdict":"changes_requested","findings":[{"id":"F1","severity":"blocking","category":"correctness","file":"prompts/x.md","summary":"still 6.78%","evidence":"npm test"}]}\n```',
    { prior: [], cycle: 1, raised }
  );
  assert.deepStrictEqual(restated.findings.map((f) => f.category), ["correctness"]);
  assert.deepStrictEqual(gates.applyReviewToLedger(led0, restated, 1).map((e) => e.category), ["correctness"]);
});

test("unmetConditionFindings: an unmet done condition confirmed open for the UNMET_CONDITION_CARRY'th time short-circuits; fewer carries, a defect, or an unanswered finding do not", () => {
  const open = (id, opened, category) => ({ id, origin: "prior", status: "open", opened, category, blocking: true, answered: true });
  const flagged = gates.unmetConditionFindings(
    [
      open("F1", 0, "unmet-condition"), // carried 2 -> short-circuit
      open("F2", 1, "unmet-condition"), // carried 1 -> one more fix cycle first
      open("F3", 0, "correctness"), // a defect is fixed, not re-scoped
      open("F4", 0, undefined), // a legacy entry reads as correctness
      { ...open("F5", 0, "unmet-condition"), status: "resolved" },
      { ...open("F6", 0, "unmet-condition"), answered: false }, // ignored, not confirmed
      { id: "F7", origin: "new", status: "open", opened: 0, category: "unmet-condition" },
    ],
    2
  );
  assert.deepStrictEqual(flagged.map((f) => f.id), ["F1"]);
  assert.deepStrictEqual(gates.unmetConditionFindings([open("F1", 0, "unmet-condition")], "tree"), [], "the dirty-tree round-trip carries nothing");
  // The tag rides both renderers, so the fact and the fixer's prompt say which
  // kind of finding stood.
  assert.strictEqual(
    gates.renderFindings([
      { id: "F1", severity: "blocking", category: "unmet-condition", file: "p.md", summary: "budget missed", blocking: true },
      { id: "F2", severity: "blocking", file: "y.js", summary: "drops a row", blocking: true },
    ]),
    "F1 [blocking, unmet-condition] p.md — budget missed\nF2 [blocking] y.js — drops a row"
  );
  assert.strictEqual(
    gates.renderLedger([{ id: "F1", severity: "blocking", category: "unmet-condition", status: "open", opened: 0, file: "p.md", summary: "budget missed" }]),
    "F1 [blocking, unmet-condition] OPEN since cycle 0 — p.md — budget missed"
  );
});

// --- no-code outcomes (task-spor-factory-no-code-outcome-convention) ---------
// The pure half of §10.11: reading the run's fixed-form claim, and deciding
// whether that claim checks out against what the graph says. Both are
// fail-closed by construction — every unproven path answers `ok: false` with a
// reason, and the caller's fall-through is the empty-diff refusal.

test("parseNoCodeReport reads the fixed form off the FIRST line only, tolerating a markdown wrapper", () => {
  assert.deepStrictEqual(gates.parseNoCodeReport("SCOPED: rescoped art-x-y — already shipped"), {
    ok: true,
    outcome: "rescoped",
    resolver: "art-x-y",
    reason: "already shipped",
  });
  // A wrapper on either side of the colon, a heading, an ASCII dash, and no
  // reason at all are all still the fixed form.
  for (const line of ["**SCOPED:** rescoped art-x-y - already shipped", "## SCOPED: rescoped art-x-y", "`SCOPED`: rescoped art-x-y"]) {
    const r = gates.parseNoCodeReport(line);
    assert.strictEqual(r.ok, true, line);
    assert.strictEqual(r.outcome, "rescoped", line);
    assert.strictEqual(r.resolver, "art-x-y", line);
  }
  // Leading blank lines are skipped; anything else first is not a claim.
  assert.strictEqual(gates.parseNoCodeReport("\n\nSCOPED: duplicate art-a\n").outcome, "duplicate");
  assert.strictEqual(gates.parseNoCodeReport("I scoped it.\nSCOPED: rescoped art-x-y"), null, "prose, not a declaration");
  assert.strictEqual(gates.parseNoCodeReport("DECLINED: wrong repo"), null, "a decline is the other fixed form");
  assert.strictEqual(gates.parseNoCodeReport(""), null);
  // Present but unreadable is NOT "no claim": the pipeline says so rather than
  // silently refusing as though the run had declared nothing.
  const bad = gates.parseNoCodeReport("SCOPED: rescoped");
  assert.strictEqual(bad.ok, false);
  assert.match(bad.error, /does not read as/);
  const unknown = gates.parseNoCodeReport("SCOPED: reorganised art-x");
  assert.strictEqual(unknown.ok, false);
  assert.match(unknown.error, /not a declared no-code outcome/);
  // The separator is SPACE-DELIMITED, so a hyphen inside the id can never be
  // read as one: a dropped dash refuses the line rather than silently
  // truncating the id and refusing against a node the run never wrote.
  for (const line of ["SCOPED: rescoped art-scoping-foo the premise is stale", "SCOPED: premise-stale art-x-y-z because reasons"]) {
    const r = gates.parseNoCodeReport(line);
    assert.strictEqual(r.ok, false, line);
    assert.match(r.error, /does not read as/, line);
  }
  assert.deepStrictEqual([...gates.NO_CODE_OUTCOMES], ["rescoped", "premise-stale", "duplicate"]);
});

test("verifyNoCodeOutcome demands a write a do-nothing run could not have made, and names what is missing", () => {
  const claim = { ok: true, outcome: "rescoped", resolver: "art-scoping", reason: "the server half shipped" };
  const resolver = { id: "art-scoping", type: "artifact", outcome: "rescoped", edges: [{ type: "resolves", to: "task-a" }] };
  const moved = { id: "task-a", repo: "spor", status: "open" };
  const verify = (nodes, patch = {}) => gates.verifyNoCodeOutcome({ nodeId: "task-a", claim, claimedRepo: "spor-server", nodes, ...patch });

  // Re-stamped: the item's repo is no longer the one this pipeline claimed it
  // under. That is what keeps the branch run-relative.
  const ok = verify({ "art-scoping": resolver, "task-a": moved });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.outcome, "rescoped");
  assert.strictEqual(ok.resolver, "art-scoping");
  assert.strictEqual(ok.found, null, "a rescope is a MOVE, not a finding — it needs no found node");
  assert.match(ok.detail, /re-stamped from repo 'spor-server' to 'spor'/);

  // A `rescoped` claim is a MOVE and ONLY a move: no supersession, however
  // asserted, is evidence for it.
  const same = { id: "task-a", repo: "spor-server", status: "open" };
  for (const item of [{ ...same, status: "superseded" }, { ...same, superseded_by: "task-b" }]) {
    const r = verify({ "art-scoping": resolver, "task-a": item });
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /a 'rescoped' outcome has to re-stamp the item to the repo that owns it/);
  }

  // THE two holes this check exists to close. A live resolving edge is the
  // precondition for being gated at all, so a run that did nothing but write
  // its resolver already has one...
  const unchanged = verify({ "art-scoping": resolver, "task-a": { ...same, status: "done" } });
  assert.strictEqual(unchanged.ok, false);
  assert.match(unchanged.reason, /task-a is unchanged/);
  assert.match(unchanged.reason, /being resolved is what got this run gated in the first place/);
  // ...and the resolver is the one node the run certainly authored, so a
  // supersession it asserts about the item is exactly as free.
  const selfSupersede = gates.verifyNoCodeOutcome({
    nodeId: "task-a",
    claim: { ok: true, outcome: "duplicate", resolver: "art-scoping", reason: "" },
    claimedRepo: "spor-server",
    nodes: {
      "art-scoping": { ...resolver, outcome: "duplicate", edges: [{ type: "supersedes", to: "task-a" }, { type: "derived-from", to: "task-b" }] },
      "task-a": { ...same, superseded_by: ["art-scoping"] },
      "task-b": { id: "task-b" },
    },
  });
  assert.strictEqual(selfSupersede.ok, false);
  assert.match(selfSupersede.reason, /the only thing superseding it is `art-scoping`, the very node this run declared/);
  // A LIST, so the resolver's own entry can never hide a third party's — the
  // single-winner reading would depend on which file was indexed last.
  const alsoOther = gates.verifyNoCodeOutcome({
    nodeId: "task-a",
    claim: { ok: true, outcome: "duplicate", resolver: "art-scoping", reason: "" },
    claimedRepo: "spor-server",
    nodes: {
      "art-scoping": { ...resolver, outcome: "duplicate", edges: [{ type: "supersedes", to: "task-a" }, { type: "derived-from", to: "task-b" }] },
      "task-a": { ...same, superseded_by: ["art-scoping", "task-b"] },
      "task-b": { id: "task-b" },
    },
  });
  assert.strictEqual(alsoOther.ok, true);
  assert.match(alsoOther.detail, /superseded by task-b/);
  // The same claim with a THIRD party asserting the supersession passes.
  const byOther = gates.verifyNoCodeOutcome({
    nodeId: "task-a",
    claim: { ok: true, outcome: "duplicate", resolver: "art-scoping", reason: "" },
    claimedRepo: "spor-server",
    nodes: {
      "art-scoping": { ...resolver, outcome: "duplicate", edges: [{ type: "relates-to", to: "task-a" }, { type: "derived-from", to: "task-b" }] },
      "task-a": { ...same, superseded_by: "task-b" },
      "task-b": { id: "task-b" },
    },
  });
  assert.strictEqual(byOther.ok, true, "a bare string is accepted too — the server's enrichment reports one");
  assert.match(byOther.detail, /superseded by task-b/);

  // Every other refusal names its own check.
  const refusals = [
    [{ nodes: { "task-a": moved }, claim: null }, /declared no no-code outcome/],
    [{ claim: { ok: false, error: "the `SCOPED:` line does not read as ..." }, nodes: { "task-a": moved } }, /does not read as/],
    [{ nodes: { "task-a": moved } }, /`art-scoping` could not be read from the graph/],
    [{ nodes: { "art-scoping": { ...resolver, outcome: null }, "task-a": moved } }, /carries no `outcome:`/],
    [{ nodes: { "art-scoping": { ...resolver, outcome: "duplicate" }, "task-a": moved } }, /declares `outcome: duplicate`, but the report claims 'rescoped'/],
    [{ nodes: { "art-scoping": { ...resolver, edges: [{ type: "mentions", to: "task-a" }] }, "task-a": moved } }, /carries no resolves\/answers\/relates-to\/derived-from\/supersedes edge/],
    [{ nodes: { "art-scoping": { ...resolver, edges: [{ type: "relates-to", to: "task-other" }] }, "task-a": moved } }, /carries no resolves\/answers\/relates-to\/derived-from\/supersedes edge/],
    // An unreadable ITEM is not "unchanged" — say which fact is missing.
    [{ nodes: { "art-scoping": resolver } }, /task-a itself could not be read from the graph/],
  ];
  for (const [patch, expected] of refusals) {
    const r = gates.verifyNoCodeOutcome({ nodeId: "task-a", claim, claimedRepo: "spor-server", nodes: {}, ...patch });
    assert.strictEqual(r.ok, false, `${expected}`);
    assert.match(r.reason, expected);
  }
});

test("a FINDING outcome names a node that exists — candidates exclude the item and the resolver, and a dangling edge refuses", () => {
  const claim = { ok: true, outcome: "premise-stale", resolver: "art-scoping", reason: "" };
  const resolver = {
    id: "art-scoping",
    outcome: "premise-stale",
    edges: [
      { type: "relates-to", to: "task-a" },
      { type: "derived-from", to: "art-shipped" },
    ],
  };
  const moved = { id: "task-a", repo: "spor", status: "open" };
  const verify = (nodes) => gates.verifyNoCodeOutcome({ nodeId: "task-a", claim, claimedRepo: "spor-server", nodes });

  const ok = verify({ "art-scoping": resolver, "task-a": moved, "art-shipped": { id: "art-shipped" } });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.found, "art-shipped");

  // The edge is there but nothing is behind it: the graph accepts a dangling
  // edge by design, so its presence demonstrates nothing.
  const dangling = verify({ "art-scoping": resolver, "task-a": moved });
  assert.strictEqual(dangling.ok, false);
  assert.match(dangling.reason, /names `art-shipped` as what it found, and no such node is on the graph/);

  // No such edge at all reads differently from one that dangles.
  const naked = verify({ "art-scoping": { ...resolver, edges: [{ type: "relates-to", to: "task-a" }] }, "task-a": moved });
  assert.strictEqual(naked.ok, false);
  assert.match(naked.reason, /names nothing it found/);

  // An id that spells an Object.prototype key is not a node: the existence
  // check is an OWN-key lookup, or `derived-from: constructor` would read as
  // present and re-open the dangling-edge bypass.
  const proto = gates.verifyNoCodeOutcome({
    nodeId: "task-a",
    claim,
    claimedRepo: "spor-server",
    nodes: { "art-scoping": { ...resolver, edges: [{ type: "relates-to", to: "task-a" }, { type: "derived-from", to: "constructor" }] }, "task-a": moved },
  });
  assert.strictEqual(proto.ok, false);
  assert.match(proto.reason, /names `constructor` as what it found, and no such node is on the graph/);

  // The read-back CAP lives with the candidate list, so the refusal can never
  // name a target the check did not actually test.
  assert.strictEqual(gates.NO_CODE_FOUND_READS, 4);
  assert.deepStrictEqual(
    gates.noCodeFoundCandidates({ nodeId: "task-a", resolver: { id: "art-scoping", edges: [1, 2, 3, 4, 5, 6].map((n) => ({ type: "derived-from", to: `art-${n}` })) } }),
    ["art-1", "art-2", "art-3", "art-4"]
  );

  // A found edge pointing back at the ITEM, or at the resolver itself, is not
  // a finding about it — neither is offered as a candidate.
  assert.deepStrictEqual(
    gates.noCodeFoundCandidates({
      nodeId: "task-a",
      resolver: { id: "art-scoping", edges: [{ type: "derived-from", to: "task-a" }, { type: "supersedes", to: "art-scoping" }, { type: "derived-from", to: "art-shipped" }, { type: "derived-from", to: "art-shipped" }, { type: "relates-to", to: "art-other" }] },
    }),
    ["art-shipped"],
    "self-references, duplicates and non-finding edge types are all dropped"
  );
  const selfref = verify({ "art-scoping": { ...resolver, edges: [{ type: "derived-from", to: "task-a" }] }, "task-a": moved });
  assert.strictEqual(selfref.ok, false);
  assert.match(selfref.reason, /names nothing it found/);
});

// ------------------------------------------- stale premise (§10.11 sibling) --
// task-spor-factory-skip-resolved-items-with-empty-diff: an item's OWN
// `commits:` stamps can already be landed on the trusted ref before its run
// was ever dispatched — no declaration needed, since the evidence predates
// the run.

test("verifyStalePremise settles on a non-empty, fully-landed commit list", () => {
  const ok = gates.verifyStalePremise({
    nodeId: "issue-a",
    commitsLanded: { known: true, checked: ["spor@0efea66"], landed: true, unlanded: [] },
  });
  assert.strictEqual(ok.ok, true);
  assert.strictEqual(ok.outcome, gates.STALE_PREMISE_OUTCOME);
  assert.match(ok.detail, /issue-a's recorded commit \(spor@0efea66\) is already an ancestor of the trusted ref/);
  assert.match(ok.detail, /nothing was left to do/);

  const plural = gates.verifyStalePremise({
    nodeId: "issue-a",
    commitsLanded: { known: true, checked: ["spor@aaa", "spor@bbb"], landed: true, unlanded: [] },
  });
  assert.match(plural.detail, /commits \(spor@aaa, spor@bbb\) are already an ancestor/);
});

test("verifyStalePremise refuses on anything short of fully-verified, fully-landed evidence", () => {
  // Unreadable evidence (no checkout, git errored, trusted ref does not
  // resolve) is not "unlanded" — it is not evidence of anything.
  const unknown = gates.verifyStalePremise({ nodeId: "issue-a", commitsLanded: { known: false, checked: [], landed: null } });
  assert.strictEqual(unknown.ok, false);
  assert.match(unknown.reason, /could not be checked against the trusted ref/);
  assert.strictEqual(gates.verifyStalePremise({ nodeId: "issue-a", commitsLanded: null }).ok, false);

  // An item with NO verifiable commits: stamps has made no claim that
  // something already covered it — a vacuously "landed" empty list must
  // never route as a stale premise (the do-nothing run this whole check
  // exists to keep out from behind a manufactured evidence gap).
  const none = gates.verifyStalePremise({ nodeId: "issue-a", commitsLanded: { known: true, checked: [], landed: null } });
  assert.strictEqual(none.ok, false);
  assert.match(none.reason, /carries no commits: stamps this checkout can verify/);

  // Recorded, but not (all) landed: refused, naming what is not.
  const partial = gates.verifyStalePremise({
    nodeId: "issue-a",
    commitsLanded: { known: true, checked: ["spor@aaa", "spor@bbb"], landed: false, unlanded: ["spor@bbb"] },
  });
  assert.strictEqual(partial.ok, false);
  assert.match(partial.reason, /not all land on the trusted ref \(spor@bbb do not\)/);
});

// ------------------------------------ classifyExecutionOutcome (§5.3) --------
//
// task-spor-factory-execution-outcome-classifier: ONE pure table, over what a
// run record already carries, that separates an infrastructure OUTAGE from a
// code FAILURE — plus the two rules that bound it. Driven as a table so a row
// added on one side of the client can never be added on the other only.

test("classifyExecutionOutcome maps §5.3's table, outcome and pool together", () => {
  const rows = [
    // [what the record says, outcome, pool]
    [{ state: "failed", termination_class: "environment", termination_signal: "credit-exhausted" }, "infrastructure", "retry"],
    [{ state: "failed", termination_class: "environment", termination_signal: "rate-limited" }, "infrastructure", "retry"],
    [{ state: "failed_launch", termination_class: "launch", termination_signal: "launch-failed" }, "infrastructure", "retry"],
    [{ state: "failed_launch", termination_class: "launch", termination_signal: "launcher-nonzero" }, "infrastructure", "retry"],
    [{ state: "failed", termination_class: "unknown", termination_signal: "supervisor-gone" }, "infrastructure", "retry"],
    [{ state: "done", termination_class: "completed", terminal_enforced: false, terminal_unreachable: true }, "infrastructure", "retry"],
    [{ state: "failed", termination_class: "failed", termination_signal: "nonzero-exit" }, "failed", "implementation"],
    [{ state: "failed", termination_class: "idle", termination_signal: "idle-timeout" }, "cancelled", "implementation"],
    [{ state: "done", termination_class: "completed", terminal_state: "declined", declined_reason: "the item is already done" }, "declined", null],
    [{ state: "done", termination_class: "completed", termination_signal: "turn-complete" }, "completed", null],
  ];
  for (const [record, outcome, pool] of rows) {
    const got = gates.classifyExecutionOutcome(record);
    assert.strictEqual(got.outcome, outcome, JSON.stringify(record));
    assert.strictEqual(got.pool, pool, JSON.stringify(record));
    assert.ok(got.reason, "every reading says why");
  }
});

test("rule 1: ambiguity classifies `failed`, the BOUNDED side — never `infrastructure`", () => {
  // An infrastructure reading spends a pool that does not consume the item's
  // attempts, so a misclassification there LOOPS; the same misclassification
  // the other way costs one attempt and stops.
  for (const record of [
    { state: "vanished", termination_class: "unknown", termination_signal: "empty-transcript" },
    { state: "vanished", termination_class: "unknown", termination_signal: "no-transcript" },
    // A signal a NEWER client wrote and this one does not know.
    { state: "failed", termination_class: "quantum-flux", termination_signal: "who-knows" },
    // Unenforced for some reason OTHER than an unreachable graph: the runner's
    // own provisional patch is unenforced too, and reading that as an outage
    // is exactly the loop rule 1 forbids.
    { state: "failed", terminal_enforced: false },
    {},
  ]) {
    const got = gates.classifyExecutionOutcome(record);
    assert.strictEqual(got.outcome, "failed", JSON.stringify(record));
    assert.strictEqual(got.pool, "implementation");
  }
});

test("rule 2: a refusal is not an attempt — `unroutable`, and neither pool", () => {
  const got = gates.classifyExecutionOutcome(null, "cannot dispatch task-a: this box cannot satisfy profile-x");
  assert.strictEqual(got.outcome, "unroutable");
  assert.strictEqual(got.pool, null);
  assert.match(got.reason, /cannot satisfy profile-x/);
  // The object form the shell's own refusals arrive in.
  assert.strictEqual(gates.classifyExecutionOutcome(null, { reason: "no launcher resolved" }).outcome, "unroutable");
  // A RECORD is the evidence when there is one: a refusal is only read when
  // no record was ever created, so the two rows of the table cannot disagree.
  const withRecord = gates.classifyExecutionOutcome({ state: "failed", termination_class: "environment" }, "a stale refusal string");
  assert.strictEqual(withRecord.outcome, "infrastructure");
  // Neither a record nor a refusal names nothing — the bounded side again.
  assert.strictEqual(gates.classifyExecutionOutcome(null, null).outcome, "failed");
});

test("executionOutcomeSettles: every reading but `completed` settles its attempt", () => {
  for (const o of ["failed", "infrastructure", "cancelled", "declined", "unroutable"]) assert.strictEqual(gates.executionOutcomeSettles(o), true, o);
  assert.strictEqual(gates.executionOutcomeSettles("completed"), false, "a clean run's outcome is what it produced");
  assert.strictEqual(gates.executionOutcomeSettles("nonsense"), false);
});

// issue-spor-unpublishable-reference-shape-classified-infrastructure-until-
// pool-drains: the candidate PUBLISHER (shell/candidate-publish.js) answers a
// different question than classifyExecutionOutcome above — not "did the
// dispatch run" but "did the candidate reach a reader" — but the two spend
// the SAME per-pipeline `retry` pool, so `publishOutcomePool` is the one
// table that decides which publish classifications may charge it.
test("publishOutcomePool: only a genuine infrastructure outage charges the retry pool", () => {
  assert.strictEqual(gates.publishOutcomePool("infrastructure"), "retry");
  for (const cls of ["unpublishable", "candidate-mismatch", "publish-conflict"]) {
    assert.strictEqual(gates.publishOutcomePool(cls), null, cls);
  }
  // An unrecognized classification — written by a newer client — is the
  // bounded reading, same as rule 1's ambiguity above: never assumed
  // retriable.
  assert.strictEqual(gates.publishOutcomePool("something-new"), null);
  assert.strictEqual(gates.publishOutcomePool(null), null);
  assert.strictEqual(gates.publishOutcomePool(undefined), null);
});

test("the pool caps come from the declared stage — a factory that declared none has neither pool", () => {
  const { implementation } = gates.parseImplementation({ implementation: { profile: "profile-impl", budget: { attempts: 2 }, retry: { attempts: 3 } } });
  assert.strictEqual(gates.executionPoolCap(implementation, "implementation"), 2);
  assert.strictEqual(gates.executionPoolCap(implementation, "retry"), 3);
  assert.strictEqual(gates.executionPoolHeadroom(implementation, "retry", 3), 0);
  assert.strictEqual(gates.executionPoolHeadroom(implementation, "retry", 1), 2);
  // Undeclared: no stage, no pools — the no-cliff posture.
  assert.strictEqual(gates.executionPoolCap(null, "retry"), 0);
  assert.strictEqual(gates.executionPoolCap(null, "implementation"), 0);
  assert.strictEqual(gates.executionPoolHeadroom(null, "retry", 0), 0);
  // The defaults §2.1 declares, when the block is there but the budgets are not.
  const { implementation: defaults } = gates.parseImplementation({ implementation: { profile: "profile-impl" } });
  assert.strictEqual(gates.executionPoolCap(defaults, "implementation"), 1);
  assert.strictEqual(gates.executionPoolCap(defaults, "retry"), 1);
  // A pool nobody named is not a pool.
  assert.strictEqual(gates.executionPoolCap(defaults, "cycle"), 0);
});

// --- definition provenance (task-spor-factory-gate-attestation) --------------
test("parseFactory attaches definition digests that are stable under payload key order and change when a gate changes", () => {
  const body = (payload) => ["```json", JSON.stringify(payload), "```"].join("\n");
  const a = gates.parseFactory(body({ factory: "t", trusted_ref: "main", gates: [{ id: "acc", kind: "command", command: "npm test" }] }), { id: "factory-t" });
  const b = gates.parseFactory(body({ gates: [{ command: "npm test", kind: "command", id: "acc" }], trusted_ref: "main", factory: "t" }), { id: "factory-t" });
  assert.deepStrictEqual(a.errors, []);
  assert.match(a.factory.definition.factory.digest, /^sha256:[0-9a-f]{64}$/);
  assert.strictEqual(a.factory.definition.factory.digest, b.factory.definition.factory.digest, "key order never changes the digest");
  assert.strictEqual(a.factory.definition.gates.length, 1);
  assert.strictEqual(a.factory.definition.gates[0].id, "acc");
  assert.strictEqual(a.factory.definition.gates[0].source, "inline");
  assert.strictEqual(a.factory.definition.gates[0].digest, b.factory.definition.gates[0].digest);
  assert.strictEqual(a.factory.definition.factory.revision, null, "no node behind a bare payload — the shell stamps revisions");

  const c = gates.parseFactory(body({ factory: "t", trusted_ref: "main", gates: [{ id: "acc", kind: "command", command: "npm run test:all" }] }), { id: "factory-t" });
  assert.notStrictEqual(c.factory.definition.factory.digest, a.factory.definition.factory.digest, "a changed command is a changed definition");
  assert.notStrictEqual(c.factory.definition.gates[0].digest, a.factory.definition.gates[0].digest);

  // An inline gate and the same gate referenced by id digest IDENTICALLY —
  // the runner cannot tell them apart, so neither can the attestation.
  const shared = { id: "acc", kind: "command", command: "npm test" };
  const inline = gates.parseFactory(body({ factory: "t", trusted_ref: "main", gates: [shared] }), { id: "factory-t" });
  const referenced = gates.parseFactory(body({ factory: "t", trusted_ref: "main", gates: [{ ref: "gate-acc" }] }), { id: "factory-t", gateNodes: new Map([["gate-acc", shared]]) });
  assert.deepStrictEqual(referenced.errors, []);
  assert.strictEqual(referenced.factory.definition.gates[0].source, "gate-acc");
  // `source` is provenance the runner never branches on, so it is NOT in the
  // digest: the gate digests are equal, and so are the factory digests (the
  // runtime-effective definition is the same). Provenance still rides beside
  // the digest, and a validator recomputes over the same effective shape.
  assert.match(referenced.factory.definition.gates[0].digest, /^sha256:/);
  assert.strictEqual(referenced.factory.definition.gates[0].digest, inline.factory.definition.gates[0].digest, "inline vs referenced never changes the gate digest");
  assert.strictEqual(referenced.factory.definition.factory.digest, inline.factory.definition.factory.digest, "inline vs referenced never changes the factory digest");
  assert.strictEqual(inline.factory.definition.gates[0].source, "inline");
  assert.strictEqual(gates.definitionDigest(gates.effectiveGate(referenced.factory.gates[0])), referenced.factory.definition.gates[0].digest, "a validator recomputes the gate digest over the effective gate");
  assert.strictEqual(gates.definitionDigest(gates.effectiveFactory(referenced.factory)), referenced.factory.definition.factory.digest, "a validator recomputes the factory digest over the effective factory");

  // The shell's half: revisions ride per node — an inline gate inherits the
  // factory node's, a referenced one gets its own node's.
  gates.stampDefinitionRevisions(referenced.factory, { factory: "f-rev", gates: { "gate-acc": "g-rev" } });
  assert.strictEqual(referenced.factory.definition.factory.revision, "f-rev");
  assert.strictEqual(referenced.factory.definition.gates[0].revision, "g-rev");
  gates.stampDefinitionRevisions(inline.factory, { factory: "f-rev", gates: {} });
  assert.strictEqual(inline.factory.definition.gates[0].revision, "f-rev");
});

test("canonicalJson sorts keys recursively, drops undefined, and definitionDigest is sha256 over it", () => {
  assert.strictEqual(gates.canonicalJson({ b: [3, { z: 1, y: undefined, x: 2 }], a: "s" }), '{"a":"s","b":[3,{"x":2,"z":1}]}');
  assert.strictEqual(gates.definitionDigest({ a: 1, b: 2 }), gates.definitionDigest({ b: 2, a: 1 }));
  assert.match(gates.definitionDigest({}), /^sha256:[0-9a-f]{64}$/);
});

// --- the off-diff flake pass (task-spor-factory-flake-rescue-should-not-burn-
// when-failure-is-off-diff) ---
//
// The properties worth pinning are the ones that keep this from laundering a
// real failure into a flake: it reads PATHS and nothing else, it only ever
// finds FEWER files when it is unsure, and "off-diff" is a claim it refuses to
// make unless it read at least one file and the change touches none of them.

test("failingFiles reads the repo-relative source paths a suite's failure names, and drops everything outside the judged tree", () => {
  const out = [
    "\u001b[31m✖ the launch handshake (40001.2ms)\u001b[0m",
    "  AssertionError [ERR_ASSERTION]: the record was never written",
    "      at TestContext.<anonymous> (/tmp/gate-tree/test/codex-dispatch.test.js:120:5)",
    "      at node:internal/test_runner/test:1050:5",
    "      at Module._compile (/tmp/gate-tree/node_modules/foo/index.js:3:1)",
    "      at run (./lib/shell/dispatch.js:9:2)",
    "      at fetch (https://example.com/some/page.js:1:1)",
    "✖ failing tests:",
    "",
    "test/codex-dispatch.test.js:118:1",
    "ℹ pass 1022",
  ].join("\n");
  assert.deepStrictEqual(gates.failingFiles(out, { dir: "/tmp/gate-tree" }), [
    "test/codex-dispatch.test.js",
    "lib/shell/dispatch.js",
  ], "the absolute frame folds onto the relative one, node_modules and an internal frame are dropped, and ./ is normalized");
  // A URL survives ONLY because it has no tree to be outside of; with the root
  // known it is absolute-and-elsewhere, which is exactly the drop rule.
  assert.ok(!gates.failingFiles(out, { dir: "/tmp/gate-tree" }).some((f) => f.includes("example.com")));
  // With no root, every absolute path is unresolvable and dropped — the
  // direction that finds fewer files, so the caller cannot claim off-diff on
  // paths it could not place.
  assert.deepStrictEqual(gates.failingFiles(out), ["lib/shell/dispatch.js", "test/codex-dispatch.test.js"]);
  assert.deepStrictEqual(gates.failingFiles(""), []);
  assert.deepStrictEqual(gates.failingFiles("npm test exited 1\nFailed tasks: server:test"), [], "an exit-code-only failure names nothing");
  assert.strictEqual(gates.failingFiles(Array.from({ length: 200 }, (_, i) => `✖ boom\ntest/f${i}.test.js:1:1`).join("\n")).length, 20, "bounded");
});

// The single most dangerous way this could launder a red suite: a whole-suite
// run prints a line per file it RAN, and a set of PASSING files is trivially
// off-diff and trivially passes in isolation. Collection is therefore scoped to
// the failure's own region, never to every path in the log.
test("failingFiles folds a Windows drive-lettered frame onto the tree's root", () => {
  // The drive is part of the path token, or `C:\\r\\test\\x.js` reads as the
  // rootless `\\r\\...` and is dropped as outside the tree.
  const dir = "C:\\Users\\RUNNER~1\\Temp\\tree";
  const out = `✖ boom\n  at T (${dir}\\test\\a.test.js:1:1)\n  at U (${dir}/lib/b.js:2:2)\n  at V (D:\\elsewhere\\c.js:3:3)\n`;
  assert.deepStrictEqual(gates.failingFiles(out, { dir }), ["test/a.test.js", "lib/b.js"]);
});

test("failingFiles collects from the FAILURE's region only — a passing file's own line, and the block under it, are never the failure's files", () => {
  const tap = [
    "TAP version 13",
    "# Subtest: test/passes-first.test.js",
    "    ok 1 - a thing that throws TypeError on bad input",
    "    1..1",
    "ok 1 - test/passes-first.test.js",
    "  ---",
    "  duration_ms: 12.3",
    "  location: 'test/passes-first.test.js:1:1'",
    "  ...",
    "# Subtest: test/flaky.test.js",
    "    not ok 1 - the launch handshake",
    "      ---",
    "      location: 'test/flaky.test.js:120:5'",
    "      error: 'the record was never written'",
    "      ...",
    "not ok 2 - test/flaky.test.js",
    "  ---",
    "  failureType: 'subtestsFailed'",
    "  ...",
    "# pass 1021",
    "# fail 1",
  ].join("\n");
  assert.deepStrictEqual(gates.failingFiles(tap), ["test/flaky.test.js"], "only the file the run said NOT OK");
  // The same property in the spec reporter's vocabulary, where a passing file
  // is a group heading and its passing test NAMES may carry failure words.
  const spec = [
    "▶ test/passes-first.test.js",
    "  ✔ rejects with an AssertionError (2ms)",
    "  location: test/passes-first.test.js:4:1",
    "◀ test/passes-first.test.js (9ms)",
    "▶ test/flaky.test.js",
    "  ✖ the launch handshake (40001ms)",
    "    AssertionError: the record was never written",
    "        at TestContext.<anonymous> (test/flaky.test.js:120:5)",
    "◀ test/flaky.test.js (40s)",
  ].join("\n");
  assert.deepStrictEqual(gates.failingFiles(spec), ["test/flaky.test.js"]);
});

test("offDiffRuns folds EVERY failed run, so an on-diff failure on one run is never overwritten by an off-diff one on the next", () => {
  const onDiffRun = "✖ boom\n  at x (lib/kernel/queue.js:3:1)\n  at y (test/queue.test.js:9:1)";
  const offDiffRun = "✖ boom\n  at x (test/flaky.test.js:9:1)";
  const changed = ["lib/kernel/queue.js"];
  assert.strictEqual(gates.offDiffRuns([offDiffRun, offDiffRun], changed).offDiff, true, "both runs failed off the diff");
  const mixed = gates.offDiffRuns([onDiffRun, offDiffRun], changed);
  assert.strictEqual(mixed.offDiff, false, "run 1 named a file the change edits — the claim has to hold for every run");
  assert.deepStrictEqual(mixed.onDiff, ["lib/kernel/queue.js"]);
  // A run whose output named nothing readable leaves the set unreadable: there
  // is no off-diff claim to be made about a run that could not be read.
  const unread = gates.offDiffRuns([offDiffRun, "Failed tasks: server:test"], changed);
  assert.deepStrictEqual([unread.offDiff, unread.unreadable], [false, true]);
  assert.strictEqual(gates.offDiffRuns([], changed).offDiff, false);
});

test("mentionsChanged is the reference half of off-diff: it fails CLOSED on every spelling of a path a test could use", () => {
  const changed = ["bin/spor.js", "lib/kernel/gates.js"];
  assert.deepStrictEqual(gates.mentionsChanged('const CLI = path.join(__dirname, "..", "bin", "spor.js");', changed), ["bin/spor.js"], "a segmented path.join spelling — the shape the refusal that prompted this feature had");
  assert.deepStrictEqual(gates.mentionsChanged('require("../lib/kernel/gates.js")', changed), ["lib/kernel/gates.js"]);
  assert.deepStrictEqual(gates.mentionsChanged("// see bin/spor.js for why", changed), ["bin/spor.js"], "a comment counts: the question is whether the change is implicated, not how");
  assert.deepStrictEqual(gates.mentionsChanged('const g = require("../lib/kernel/gates");', changed), ["lib/kernel/gates.js"], "an extensionless specifier");
  assert.deepStrictEqual(gates.mentionsChanged("const x = 1;\n// unrelated\n", changed), []);
  assert.deepStrictEqual(gates.mentionsChanged("gates and spor are words in prose", changed), [], "a bare word is not a reference — only a path, a basename token or a quoted specifier");
  assert.deepStrictEqual(gates.mentionsChanged("", changed), []);
});

test("referencedCandidates names the local files a source itself points at, one hop out", () => {
  const src = 'require("./helpers/launch");\nconst {x} = require("../lib/shell/dispatch-harnesses.js");\nfs.readFileSync("test/fixtures/a.json");\nrequire("node:fs");\nrequire("../node_modules/foo/index.js");';
  const got = gates.referencedCandidates(src, "test/codex-dispatch.test.js");
  assert.ok(got.includes("lib/shell/dispatch-harnesses.js"), "a relative specifier resolves against the file's own directory");
  assert.ok(got.includes("test/helpers/launch.js"), "an extensionless specifier gets the extensions a resolver would try");
  assert.ok(!got.some((p) => p.includes("node_modules")), "a dependency is never a hop");
  assert.deepStrictEqual(gates.referencedCandidates("", "test/a.test.js"), []);
});

test("offDiffFailure claims off-diff only when it read a file AND the change touches none of them", () => {
  const off = gates.offDiffFailure(["test/codex-dispatch.test.js"], ["lib/kernel/queue.js", "API.md"]);
  assert.deepStrictEqual([off.offDiff, off.onDiff], [true, []]);
  const on = gates.offDiffFailure(["test/queue.test.js", "lib/kernel/queue.js"], ["lib/kernel/queue.js"]);
  assert.deepStrictEqual([on.offDiff, on.onDiff], [false, ["lib/kernel/queue.js"]], "one touched file is enough to make the whole failure the change's to answer for");
  assert.strictEqual(gates.offDiffFailure([], ["lib/x.js"]).offDiff, false, "a failure that named nothing is never off-diff");
  assert.strictEqual(gates.offDiffFailure(null, null).offDiff, false);
  assert.strictEqual(gates.offDiffFailure(["test\\win.test.js"], ["test/win.test.js"]).offDiff, false, "separators are normalized before the comparison");
});

test("isolatableTests takes TEST files only, and only while there are few enough of them for 'flake' to be the likelier reading", () => {
  assert.deepStrictEqual(gates.isolatableTests(["test/a.test.js", "lib/kernel/queue.js", "spec/b_spec.rb", "tests/test_c.py"]), ["test/a.test.js", "spec/b_spec.rb", "tests/test_c.py"], "a lib path scraped from a stack frame is never handed to a test runner (where a file with no tests in it exits 0)");
  assert.deepStrictEqual(gates.isolatableTests(["lib/a.js", "lib/b.js"]), []);
  assert.deepStrictEqual(gates.isolatableTests(Array.from({ length: 6 }, (_, i) => `test/f${i}.test.js`)), [], "six files failing at once is a breakage, not a flake");
  assert.strictEqual(gates.isolatableTests(Array.from({ length: 6 }, (_, i) => `test/f${i}.test.js`), { max: 6 }).length, 6);
});

test("isolateCommand fills the declared {files} token, and refuses a template or a file set that cannot make one", () => {
  assert.strictEqual(gates.isolateCommand({ isolate: "node --test {files}" }, ["test/a.test.js", "test/b.test.js"]), "node --test 'test/a.test.js' 'test/b.test.js'");
  assert.strictEqual(gates.isolateCommand({ isolate: "npx jest {files} --ci" }, ["a.test.js"]), "npx jest 'a.test.js' --ci");
  assert.strictEqual(gates.isolateCommand({ isolate: "node --test {files}" }, []), "");
  assert.strictEqual(gates.isolateCommand({ isolate: "npm test" }, ["a.test.js"]), "", "a template with no token has nowhere to put them");
  assert.strictEqual(gates.isolateCommand({}, ["a.test.js"]), "");
  assert.strictEqual(gates.isolateCommand({ isolate: "t {files}" }, ["it's.test.js"]), "t 'it'\\''s.test.js'", "single-quoted regardless of what the extractor's character class already guarantees");
});

test("a command gate's `isolate` must carry a {files} token, and a factory that gets it wrong refuses to start", () => {
  const ok = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: " node --test {files} " }] }), { id: "factory-demo" });
  assert.deepStrictEqual(ok.errors, []);
  assert.strictEqual(ok.factory.gates[0].isolate, "node --test {files}");
  const bad = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "acceptance", kind: "command", command: "npm test", isolate: "node --test" }] }), { id: "factory-demo" });
  assert.match(bad.errors.join("\n"), /must carry a \{files\} token/);
  assert.strictEqual(bad.factory, null);
  // Declaring nothing is the default posture: no template, and the runner's
  // isolation pass is gated on it, so an existing factory is unchanged.
  const bare = gates.parseFactory(factoryBody({ ...INLINE, gates: [{ id: "acceptance", kind: "command", command: "npm test" }] }), { id: "factory-demo" });
  assert.strictEqual(bare.factory.gates[0].isolate, "");
});

test("describeFailingFiles is the per-file telemetry a charged failure carries, and says nothing when it read nothing", () => {
  const off = gates.offDiffFailure(["test/a.test.js"], ["lib/x.js"]);
  assert.match(gates.describeFailingFiles(off), /names 1 file\(s\) — test\/a\.test\.js — none of which the change touches/);
  assert.match(gates.describeFailingFiles(off, { ok: false, files: ["test/a.test.js"], reason: "exited 1" }), /re-running test\/a\.test\.js on its own \(exited 1\) failed too/);
  assert.strictEqual(gates.describeFailingFiles(off, { ok: true, files: ["test/a.test.js"] }).includes("failed too"), false, "an isolated PASS is a flake, never a charged failure");
  const on = gates.offDiffFailure(["lib/x.js"], ["lib/x.js"]);
  assert.match(gates.describeFailingFiles(on), /1 of which the change touches \(lib\/x\.js\)/);
  assert.strictEqual(gates.describeFailingFiles(gates.offDiffFailure([], [])), "");
  assert.strictEqual(gates.describeFailingFiles(null), "");
});

test("describeFlake says what failed, that the change does not touch it, that it passed alone — and where the flake was filed", () => {
  const d = gates.describeFlake("npm test", "node --test 'test/a.test.js'", ["test/a.test.js"], "issue-flake-test-a-test-js-abcd1234");
  assert.match(d, /`npm test` failed on test\/a\.test\.js, which the change does not touch/);
  assert.match(d, /passed on the same tree/);
  assert.match(d, /not a failure of the change/);
  assert.match(d, /filed as issue-flake-test-a-test-js-abcd1234/);
  assert.doesNotMatch(gates.describeFlake("npm test", "x", ["test/a.test.js"]), /filed as/);
});

test("failure path truncation cannot certify an omitted on-diff failure", () => {
  const output = Array.from({ length: 21 }, (_, i) => `✖ fail\n test/f${i}.test.js:1:1`).join("\n");
  const files = gates.failingFiles(output);
  assert.equal(files.length, 20);
  assert.equal(files.truncated, true);
  const classified = gates.offDiffRuns([output], ["test/f20.test.js"]);
  assert.equal(classified.truncated, true);
  assert.equal(classified.offDiff, false);
  assert.match(gates.describeFailingFiles(classified), /limit was exceeded/);
  assert.equal(gates.offDiffRuns([output.split("✖ fail").slice(0, 21).join("✖ fail")], ["lib/x.js"]).offDiff, true, "exactly the cap with no omitted path remains complete");
});
