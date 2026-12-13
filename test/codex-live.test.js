require("./helpers/tmp-cleanup");
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const http = require("node:http");
const { execFileSync, execFile } = require("node:child_process");
const { hermeticEnv } = require("./helpers/env");
const cli = require.resolve("../bin/spor.js");
const store = require("../adapters/codex/live/store");
const server = require("../adapters/codex/live/server");
const { loadConfig } = require("../lib/config");
const live = process.features.typescript ? test : test.skip;
const sample = "capture: decision | Use the scoped journal because threads share a workspace.";

function fixture(t, extra = {}) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "spor-live-test-"));
  const home = path.join(cwd, ".home");
  const old = process.env;
  process.env = hermeticEnv({ SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_ENABLED: "1",
    SPOR_LIVE: "1", CODEX_THREAD_ID: "thread-A", ...extra });
  t.after(() => { process.env = old; fs.rmSync(cwd, { force: true, recursive: true }); });
  const session_id = "thread-A";
  const transcript_path = path.join(cwd, "session.jsonl");
  fs.writeFileSync(transcript_path, JSON.stringify({ type: "response_item", payload: {
    type: "message", role: "user", content: [{ text: "Scope the journal by workspace." }] } }));
  const payload = { cwd, session_id, transcript_path };
  const cfg = loadConfig({ cwd });
  store.hook(cfg, "session-start", payload);
  const s = store.scope(cwd, session_id);
  const code = store.binding(s).code;
  return { s, code, payload, cfg, home };
}

live("isolated local graph, shadow review, lookup delivery, CLI and footer", t => {
  const { work } = require("../adapters/codex/live/worker");
  const { s, home, cfg, payload, code } = fixture(t);
  fs.mkdirSync(path.join(home, "nodes"));
  const ask = prompt => prompt.includes("Show every entry") ? "show: dec-x | Scope matters." :
    sample + "\nneed: journal scope";
  work(s, "check", null, ask, () => "- **dec-x — Scoped journal** (active): workspace journals");
  assert.equal(store.read(s).captures.length, 1);
  assert.deepEqual(fs.readdirSync(path.join(home, "nodes")), []);
  assert.match(store.hook(cfg, "prompt-context", payload), /dec-x/);
  assert.equal(store.hook(cfg, "prompt-context", payload), undefined);
  const thread = { id: s.session, workspace: { cwd: s.cwd } };
  assert.match(JSON.stringify(server.footer(thread, "http://localhost")), /1 shadow/);
  const waiting = server.footer({ ...thread, id: "thread-B" }, "");
  assert.match(JSON.stringify(waiting), /waiting for first hook/);
  assert.ok(!JSON.stringify(waiting).includes(code));
  const invoke = (...args) => execFileSync(process.execPath, [cli, "live", ...args], { cwd: s.cwd, encoding: "utf8" });
  assert.equal(invoke("--pair").trim(), code);
  work(s, "accept", 1, () => "new: 1");
  const item = JSON.parse(invoke("--json")).captures[0];
  assert.equal(item.writeError, undefined);
  assert.equal(item.accepted, true);
  assert.doesNotMatch(fs.readFileSync(path.join(home, "nodes", item.nodeId + ".md"), "utf8"), /^captured_by:/m);
  assert.throws(() => work(s, "reject", 1));
  process.env.SPOR_MODE = "auto";
  process.env.SPOR_SERVER = "https://example.invalid";
  assert.throws(() => store.paired(code));
});

live("duplicate match, failure, retry and rejection preserve unrelated nodes", t => {
  const { work } = require("../adapters/codex/live/worker");
  const { s } = fixture(t, { SPOR_LIVE_WRITE: "1" });
  const writes = [];
  let created;
  const run = (args, input) => {
    if (args[0] === "put-node") created = input;
    if (args[0] === "get") return created;
    if (args[0] === "search") return "- **dec-journal — Scoped journal** (active): Use the scoped journal because threads share a workspace.";
    writes.push(args);
    return "";
  };
  work(s, "turn", null, prompt => prompt.includes("same:") ? "same: 1 | dec-journal" : sample, run);
  assert.equal(store.read(s).captures[0].matchedId, "dec-journal");
  work(s, "reject", 1, null, run);
  assert.deepEqual(writes, []);
  work(s, "check", null, () => "capture: deferred | Test retry logic", () => { throw Error("offline"); });
  assert.equal(store.read(s).captures[1].writeError, "offline");
  work(s, "retry", 2, null, run);
  work(s, "reject", 2, null, run);
  assert.equal(writes.at(-1)[2], "abandoned");
  work(s, "prune", null, () => sample, run);
  assert.equal(store.read(s).captures.length, 2);
});

live("MCP thread entrypoint, paired history, browser origin and capability checks", async t => {
  const { s, code } = fixture(t);
  const { tools } = await server.respond("tools/list");
  assert.deepEqual(tools.map(x=>x._meta["openai/ui"]?.entrypoints[0].type), ["statusline","thread",undefined]);
  const { contents } = await server.respond("resources/read", { uri: tools[1]._meta.ui.resourceUri });
  assert.match(contents[0].text, /ui\/initialize/);
  const { origin, server: listener } = await server.listen();
  t.after(()=>listener.close());
  const post = (key, from) => fetch(origin + "/review", { method:"POST",
    headers: { Origin: from, "Content-Type":"application/json" }, body: JSON.stringify({ code:key }) });
  assert.equal((await post(code, "https://example.org")).status, 403);
  assert.equal((await post("../foo", origin)).status, 400);
  assert.equal((await (await post(code, origin)).json()).session, s.session);
  const result = await server.respond("tools/call", { name:"spor_live_review", arguments:{code} });
  assert.equal(result.structuredContent.mode, "local");
});

live("hosted graph uses CLI digest and validated create against a loopback tenant", async t => {
  const calls = [];
  const api = http.createServer(async (req,res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    calls.push([req.url, req.headers.authorization, body]);
    res.setHeader("Content-Type","application/json");
    res.end(JSON.stringify(req.url === "/v1/nodes" ? {results:[{ok:true,status:"created",id:"dec-example"}]} :
      {found:false}));
  });
  await new Promise(resolve=>api.listen(0,"127.0.0.1",resolve));
  t.after(()=>api.close());
  const { s, code } = fixture(t, { SPOR_SERVER:"http://127.0.0.1:"+api.address().port, SPOR_TOKEN:"fake-tenant" });
  const { work } = require("../adapters/codex/live/worker");
  work(s,"check",null,()=>sample);
  await require("node:util").promisify(execFile)(process.execPath, [
    require.resolve("../adapters/codex/live/worker"),code,"accept","1"], {cwd:s.cwd});
  const item = store.read(s).captures[0];
  assert.equal(item.writeError, undefined);
  assert.ok(calls.some(([url])=>url==="/v1/digest"));
  const [,auth,body] = calls.find(([url])=>url==="/v1/nodes");
  assert.equal(auth,"Bearer fake-tenant");
  assert.match(JSON.parse(body).nodes[0].node,/captured_session: thread-A/);
  assert.equal(item.accepted,true);
});

live("real Stop hook launches detached shadow check and suppresses recursive classifiers", {
  skip: process.platform === "win32" && "test backend is a POSIX executable",
}, async t => {
  const { s, payload, home } = fixture(t);
  fs.mkdirSync(path.join(home, "nodes"));
  fs.writeFileSync(path.join(s.cwd, "codex"), `#!/bin/sh
[ "$SPOR_DISTILLING" = 1 ] || exit 2
if [ "$1" = mcp ]; then
  echo '[{"name":"unrelated-server","enabled":true,"transport":{"env":{"TOKEN":"private"}}}]'
  exit 0
fi
printf '%s\\n' "$@" > "$SPOR_HOME/worker-args"
grep -q 'Scope the journal by workspace' || exit 3
echo '{"type":"item.completed","item":{"type":"agent_message","text":"${sample}"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":60,"cached_input_tokens":20,"output_tokens":10}}'
`, {mode:0o700});
  const env = {...process.env, PATH: s.cwd + path.delimiter + process.env.PATH};
  const stop = overrides => execFileSync(process.execPath, [
    require.resolve("../bin/spor-hook.js"), "distill", "--host", "codex",
  ], {cwd:s.cwd, env:{...env,...overrides}, input:JSON.stringify({...payload,hook_event_name:"Stop"})});
  stop({SUBSTRATE_DISTILLING:"1"});
  assert.equal(fs.existsSync(s.base+".pending"),false);
  stop({});
  for (let i=0;i<100 && !store.read(s).checks.length;i++) await new Promise(resolve=>setTimeout(resolve,50));
  const state = store.read(s);
  assert.equal(state.checks[0]?.outcome,"ok");
  assert.equal(state.checks[0].uncachedInputTokens,40);
  assert.equal(state.captures[0].nodeId,undefined);
  assert.equal(state.captures[0].trigger,"turn");
  const args = fs.readFileSync(path.join(home, "worker-args"), "utf8").trim().split("\n");
  assert.equal(args[0], "exec");
  assert.ok(!args.includes("--ignore-user-config"));
  assert.ok(!args.includes("--model"));
  assert.ok(!args.join(" ").includes("private"));
  for (const flag of ["plugins", "hooks", "shell_tool"])
    assert.ok(args.some((arg, i) => arg === "--disable" && args[i + 1] === flag));
  assert.ok(args.includes("mcp_servers.unrelated-server.enabled=false"));
});

live("stored tenant refresh maintains history without crossing account boundaries", t => {
  const { s, cfg } = fixture(t);
  const tenant = { key: "team", org: "team", person: "person-one", token: "first" };
  cfg.tenant = () => tenant;
  const key = () => store.scope(s.cwd, s.session, cfg).key;
  const original = key();
  tenant.token = "refreshed";
  assert.equal(key(), original);
  tenant.person = "person-two";
  assert.notEqual(key(), original);
  tenant.person = "person-one";
  tenant.org = "other";
  assert.notEqual(key(), original);
  tenant.key = null;
  const foreign = key();
  tenant.token = "another";
  assert.notEqual(key(), foreign);
});

live("model override keeps native provider config and failed MCP inventory prevents execution", {
  skip: process.platform === "win32" && "test backend is a POSIX executable",
}, t => {
  const { work } = require("../adapters/codex/live/worker");
  const { s, home } = fixture(t, { SPOR_LIVE_MODEL: "test-model" });
  process.env.PATH = s.cwd + path.delimiter + process.env.PATH;
  process.env.CODEX_HOME = home;
  fs.writeFileSync(path.join(s.cwd, "codex"), `#!/bin/sh
if [ "$1" = mcp ]; then
  if [ -f "$CODEX_HOME/bad" ]; then echo "invalid"; else echo "[]"; fi
  exit 0
fi
printf '%s\\n' "$@" >> "$CODEX_HOME/argv"
echo '{"type":"item.completed","item":{"type":"agent_message","text":"capture: none"}}'
`, {mode:0o700});
  work(s, "check");
  const log = path.join(home, "argv");
  const args = fs.readFileSync(log, "utf8");
  assert.match(args, /--model\ntest-model\n/);
  assert.doesNotMatch(args, /ignore-user-config|model_provider/);
  assert.equal(store.read(s).checks[0].outcome, "ok");
  fs.writeFileSync(path.join(home, "bad"), "");
  work(s, "check");
  assert.match(store.read(s).checks[1].outcome, /Cannot isolate/);
  assert.equal(fs.readFileSync(log, "utf8"), args);
});
