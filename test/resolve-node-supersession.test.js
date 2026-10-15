"use strict";
// issue-spor-scoped-duplicate-outcome-check-misses-supersedes-then-empty-bundle-
// escalates: the server's `superseded_by` enrichment is an OBJECT
// (`{by, title, date, note}`, API.md §3). resolveNode used to read `.id` off it
// and so reported every real supersession as null — which the no-code check
// then read as "nothing supersedes it". And with `{inbound: true}` it lists
// every inbound `supersedes` source, since the enrichment names one winner.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const { loadConfig } = require("../lib/config.js");
const sporCli = require("../bin/spor.js");

function stub() {
  const urls = [];
  const srv = http.createServer((req, res) => {
    urls.push(req.url);
    const id = decodeURIComponent(req.url.split("?")[0].split("/").pop());
    const body = {
      id,
      raw: `---\nid: ${id}\ntype: task\nrepo: demo\ntitle: T\nsummary: S\n---\nbody\n`,
      superseded_by: { by: "task-canonical", title: "Canonical", date: "2026-10-15", note: "superseded by task-canonical" },
    };
    if (/[?&]inbound=1/.test(req.url)) {
      body.inbound_edges = [
        { from: "art-scoping", type: "relates-to" },
        { from: "art-scoping", type: "supersedes" },
        { from: "task-canonical", type: "supersedes" },
      ];
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  return new Promise((resolve) => srv.listen(0, "127.0.0.1", () => resolve({ srv, urls, base: `http://127.0.0.1:${srv.address().port}` })));
}

test("resolveNode reads the server's `{by: …}` superseded_by object, and lists every inbound supersedes source on request", async (t) => {
  const { srv, urls, base } = await stub();
  t.after(() => srv.close());
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "spor-resolve-sup-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cfg = loadConfig({ cwd: home, env: { SPOR_HOME: home, XDG_CONFIG_HOME: home, SPOR_SERVER: base, SPOR_TOKEN: "t" } });
  assert.strictEqual(cfg.mode(), "remote");

  const plain = await sporCli.resolveNode(cfg, "task-demo");
  assert.strictEqual(plain.superseded_by, "task-canonical");
  assert.strictEqual(plain.inbound_supersedes, null, "not asked for, not read");
  assert.doesNotMatch(urls[0], /inbound/);

  const full = await sporCli.resolveNode(cfg, "task-demo", null, { inbound: true });
  assert.strictEqual(full.superseded_by, "task-canonical");
  assert.deepStrictEqual(full.inbound_supersedes, ["art-scoping", "task-canonical"]);
  assert.match(urls[1], /\?inbound=1$/);
});
