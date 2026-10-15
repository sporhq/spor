"use strict";
// The candidate bundle's TENANT ASSET copy (task-spor-worker-uploads-candidate-
// bundle-asset, dec-spor-candidate-bundle-as-tenant-asset): after a verified
// bundle publish, `spor work` in remote mode also uploads the bundle through
// the asset client (POST /v1/assets, digest-pinned) and records the asset ref
// on the candidate — or, when the upload fails, records why and no asset. The
// publish never depends on it. Driven against a stub asset server.
require("./helpers/tmp-cleanup"); // scratch-home leak guard
const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { pathToFileURL, fileURLToPath } = require("node:url");
const { gitEnv } = require("./helpers/git.js");

const candidate = require("../lib/kernel/candidate.js");
const content = require("../lib/kernel/content.js");
const publisher = require("../lib/shell/candidate-publish.js");
const assetLib = require("../lib/shell/asset.js");
const { candidateAssetUploader, approvalAssetFields } = require("../lib/shell/gate-deps.js");

const sha256 = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest("hex");
const shaBytes = (b) => `sha256:${crypto.createHash("sha256").update(b).digest("hex")}`;

function scratch(t, stem) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `spor-${stem}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function producerRepo(t) {
  const dir = scratch(t, "cand-asset-repo");
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: gitEnv(), stdio: "ignore" });
  const g = (...args) => execFileSync("git", ["-C", dir, ...args], { env: gitEnv(), encoding: "utf8" }).trim();
  g("config", "user.email", "t@t");
  g("config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  g("add", "-A");
  g("commit", "-q", "-m", "trusted");
  const base = g("rev-parse", "HEAD");
  g("checkout", "-q", "-b", "impl");
  fs.writeFileSync(path.join(dir, "b.txt"), "two\n");
  g("add", "-A");
  g("commit", "-q", "-m", "work");
  return { dir, base, commit: g("rev-parse", "HEAD"), tree: g("rev-parse", "HEAD^{tree}") };
}

function mintFor(repo) {
  const r = candidate.mintCandidate(
    {
      repo: "spor",
      node_id: "task-x",
      commit: repo.commit,
      tree: repo.tree,
      base: { ref: "main", commit: repo.base, merge_base: repo.base },
      branch: "impl",
      clean: true,
      changed_paths: ["b.txt"],
    },
    { sha256 }
  );
  assert.deepStrictEqual(r.errors, [], r.errors.join("; "));
  return r.candidate;
}

// A stub of the server's upload door that takes a NON-image asset when
// `bundles` is on (the server half of the decision), refuses it as
// unsupported media otherwise (today's image-only server), and answers 413
// past `maxBytes` (the tenant's asset size limit).
async function startStub({ bundles = true, maxBytes = Infinity, forgeDigest = false } = {}) {
  const uploads = [];
  const bodies = [];
  const journal = new Map();
  const send = (res, status, body) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://stub");
    if (req.headers.authorization !== "Bearer tok") return send(res, 401, { error: { code: "unauthorized", message: "no" } });
    if (req.method !== "POST" || url.pathname !== "/v1/assets") return send(res, 404, { error: { code: "not_found", message: "no" } });
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    bodies.push(body);
    const key = req.headers["idempotency-key"];
    const sp = url.searchParams;
    uploads.push({ key, query: Object.fromEntries(sp), contentType: req.headers["content-type"], length: body.length });
    if (body.length > maxBytes) return send(res, 413, { error: { code: "too_large", message: `asset exceeds ${maxBytes} bytes` } });
    if (!bundles) return send(res, 415, { error: { code: "unsupported_media", message: "not a recognizable PNG, JPEG, GIF or WebP image" } });
    const digest = shaBytes(body);
    if (sp.get("digest") && sp.get("digest") !== digest) return send(res, 422, { error: { code: "digest_mismatch", message: "no" } });
    const replay = journal.has(key);
    const id = journal.get(key) || `art-asset-${sha256(key).slice(0, 16)}`;
    journal.set(key, id);
    const served = forgeDigest ? `sha256:${"0".repeat(64)}` : digest;
    return send(res, replay ? 200 : 201, {
      status: replay ? "replayed" : "created",
      idempotency_key: key,
      descriptor: { id, revision: "f".repeat(40) },
      asset: { id, uri: content.formatAssetUri({ id, digest: served }), digest: served, media_type: req.headers["content-type"], bytes: body.length, width: null, height: null },
      warnings: [],
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  return { url, uploads, bodies, close: () => new Promise((r) => srv.close(r)) };
}

const remoteCfg = (url) => ({ mode: () => "remote", server: () => url, token: () => "tok", get: () => undefined });

async function publishWith(t, uploadAsset) {
  const repo = producerRepo(t);
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  const cand = mintFor(repo);
  const r = await publisher.publishCandidate(cand, { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset });
  return { repo, store, cand, r };
}

test("remote: a verified bundle is uploaded as a digest-pinned tenant asset and its ref recorded on the candidate", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const upload = candidateAssetUploader(remoteCfg(stub.url), { slug: "spor", nodeId: "task-x" });
  const { cand, r } = await publishWith(t, upload);
  assert.strictEqual(r.ok, true, r.reason);
  const ref = r.candidate.reference;
  const a = r.candidate.asset;
  assert.ok(a, "the asset ref rides the candidate");
  assert.strictEqual(r.candidate.asset_error, undefined);
  // The asset is its OWN self-contained bundle, not the thin reference bytes:
  // digest-pinned to what was uploaded, and carrying the declared base.
  assert.match(a.digest, /^sha256:[0-9a-f]{64}$/);
  assert.notStrictEqual(a.digest, `sha256:${ref.sha256}`);
  assert.strictEqual(a.digest, shaBytes(stub.bodies[0]));
  assert.strictEqual(a.bytes, stub.bodies[0].length);
  assert.strictEqual(a.base, cand.base.merge_base);
  assert.strictEqual(a.media_type, publisher.BUNDLE_MEDIA_TYPE);
  assert.strictEqual(a.uri, content.formatAssetUri({ id: a.id, digest: a.digest }));
  assert.ok(a.uploaded_at);
  // The upload was digest-pinned, typed as a git bundle, and captioned.
  assert.strictEqual(stub.uploads.length, 1);
  const u = stub.uploads[0];
  assert.strictEqual(u.contentType, "application/x-git-bundle");
  assert.strictEqual(u.query.digest, a.digest);
  assert.strictEqual(u.query.project, "spor");
  assert.match(u.query.title, new RegExp(cand.candidate_id));
  assert.match(u.key, /^spor-candidate\.[0-9a-f]{40}$/);
  // The file:// reference is unchanged — the asset is an addition, not a replacement.
  assert.strictEqual(ref.kind, "bundle");
  assert.ok(ref.locator.startsWith("file://"));
  assert.strictEqual(candidate.candidateSubmitted(r.candidate), true);
});

test("remote: re-publishing the same candidate replays onto the same asset (one key per candidate + digest)", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const upload = candidateAssetUploader(remoteCfg(stub.url), { slug: "spor" });
  const repo = producerRepo(t);
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  const first = await publisher.publishCandidate(mintFor(repo), { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: upload });
  const again = await publisher.publishCandidate(mintFor(repo), { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: upload });
  assert.strictEqual(first.ok && again.ok, true);
  assert.strictEqual(stub.uploads.length, 2);
  assert.strictEqual(stub.uploads[0].key, stub.uploads[1].key);
  assert.strictEqual(again.candidate.asset.id, first.candidate.asset.id);
});

test("a server that takes no bundle assets: the publish stands, asset_error says why, and no asset is recorded", async (t) => {
  const stub = await startStub({ bundles: false });
  t.after(stub.close);
  const { r } = await publishWith(t, candidateAssetUploader(remoteCfg(stub.url), { slug: "spor" }));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(candidate.candidateSubmitted(r.candidate), true);
  assert.strictEqual(r.candidate.asset, undefined);
  assert.strictEqual(r.candidate.asset_error.code, "unsupported_media");
  assert.match(r.candidate.asset_error.reason, /could not be uploaded to the tenant asset store/);
  assert.strictEqual(r.candidate.asset_error.digest, shaBytes(stub.bodies[0]));
  assert.strictEqual(r.candidate.asset_error.base, r.candidate.base.merge_base);
});

test("a bundle over the server's asset size limit is recorded as too_large, never blocking the publish", async (t) => {
  const stub = await startStub({ maxBytes: 10 });
  t.after(stub.close);
  const { r } = await publishWith(t, candidateAssetUploader(remoteCfg(stub.url), { slug: "spor" }));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.candidate.asset, undefined);
  assert.strictEqual(r.candidate.asset_error.code, "too_large");
});

test("a dead server, or an uploader that throws, records asset_error and the publish stands", async (t) => {
  const dead = candidateAssetUploader(remoteCfg("http://127.0.0.1:1"), { slug: "spor" });
  const a = await publishWith(t, dead);
  assert.strictEqual(a.r.ok, true, a.r.reason);
  assert.ok(a.r.candidate.asset_error, "an outage is recorded");
  assert.strictEqual(a.r.candidate.asset, undefined);

  const b = await publishWith(t, async () => {
    throw new Error("boom");
  });
  assert.strictEqual(b.r.ok, true, b.r.reason);
  assert.match(b.r.candidate.asset_error.reason, /boom/);
});

test("a server asset whose digest is not the bundle's is not recorded as the bundle's asset", async (t) => {
  // importRemote's own drift check refuses it before the publisher sees it.
  const stub = await startStub({ forgeDigest: true });
  t.after(stub.close);
  const { r } = await publishWith(t, candidateAssetUploader(remoteCfg(stub.url), { slug: "spor" }));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(r.candidate.asset, undefined);
  assert.strictEqual(r.candidate.asset_error.code, "verification_failed");
  // And the publisher's own check holds even for an uploader that skips it.
  const forged = await publishWith(t, async () => ({ ok: true, asset: { id: "art-asset-x", digest: `sha256:${"1".repeat(64)}` } }));
  assert.strictEqual(forged.r.candidate.asset, undefined);
  assert.match(forged.r.candidate.asset_error.reason, /not the bundle's/);
});

test("local mode uploads nothing: no uploader, and the candidate carries no asset fields (byte-identical)", async (t) => {
  assert.strictEqual(candidateAssetUploader({ mode: () => "local" }), null);
  const { r } = await publishWith(t, null);
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual("asset" in r.candidate, false);
  assert.strictEqual("asset_error" in r.candidate, false);
});

test("a failed bundle publish uploads nothing", async (t) => {
  let called = 0;
  const repo = producerRepo(t);
  const r = await publisher.publishCandidate(mintFor(repo), {
    cwd: repo.dir,
    publish: "bundle",
    bundleStore: null,
    bundleStoreReason: "no store",
    uploadAsset: async () => {
      called++;
      return { ok: true, asset: {} };
    },
  });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(called, 0);
});

test("importRemote with a declared mediaType uploads a non-image under that type and checks digest + bytes", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const dir = scratch(t, "cand-asset-blob");
  const file = path.join(dir, "x.bundle");
  fs.writeFileSync(file, "# v2 git bundle\nnot an image\n");
  const r = await assetLib.importRemote({ cfg: remoteCfg(stub.url), remote: require("../lib/remote.js"), file, opts: { key: "spor-candidate.test0001", mediaType: "application/x-git-bundle" } });
  assert.strictEqual(r.asset.media_type, "application/x-git-bundle");
  assert.strictEqual(r.asset.digest, shaBytes(fs.readFileSync(file)));
  // Without the declared type the image rules still apply, before any send.
  await assert.rejects(
    assetLib.importRemote({ cfg: remoteCfg(stub.url), remote: require("../lib/remote.js"), file, opts: { key: "spor-candidate.test0002" } }),
    (e) => e.code === "unsupported_media"
  );
  assert.strictEqual(stub.uploads.length, 1);
});

// The decision's reader: a server with NO checkout. What it was sent must
// verify in an empty git dir and hold the pinned commit, its tree and the
// declared base, with the base an ancestor of the commit inside the bundle.
test("the uploaded bundle is self-contained: an empty git dir verifies it and finds the commit, tree and declared base", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const { repo: producer, cand, r } = await publishWith(t, candidateAssetUploader(remoteCfg(stub.url), { slug: "spor" }));
  assert.strictEqual(r.ok, true, r.reason);
  assert.ok(r.candidate.asset);
  const dir = scratch(t, "cand-asset-empty");
  const file = path.join(dir, "upload.bundle");
  fs.writeFileSync(file, stub.bodies[0]);
  const repo = path.join(dir, "empty.git");
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { env: gitEnv(), encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "--bare", repo], { env: gitEnv(), stdio: "ignore" });
  const verify = execFileSync("git", ["-C", repo, "bundle", "verify", file], { env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.doesNotMatch(verify, /requires/i, "an empty repository needs no prerequisite");
  const heads = execFileSync("git", ["bundle", "list-heads", file], { env: gitEnv(), encoding: "utf8" });
  assert.match(heads, new RegExp(`${cand.commit} ${publisher.candidateRef(cand.candidate_id)}`));
  assert.match(heads, new RegExp(`${cand.base.merge_base} ${publisher.candidateBaseRef(cand.candidate_id)}`));
  g("fetch", "-q", file, `${publisher.candidateRef(cand.candidate_id)}:refs/c`, `${publisher.candidateBaseRef(cand.candidate_id)}:refs/b`);
  assert.strictEqual(g("rev-parse", "refs/c"), cand.commit);
  assert.strictEqual(g("rev-parse", "refs/c^{tree}"), cand.tree);
  assert.strictEqual(g("rev-parse", "refs/b"), cand.base.merge_base);
  execFileSync("git", ["-C", repo, "merge-base", "--is-ancestor", "refs/b", "refs/c"], { env: gitEnv() });
  // And the producing checkout is left exactly as it was found: no temp refs.
  const left = execFileSync("git", ["-C", producer.dir, "for-each-ref", "refs/spor"], { env: gitEnv(), encoding: "utf8" }).trim();
  assert.strictEqual(left, "");
});

test("a self-contained bundle over the cap is measured, never sent, and recorded as too_large with the size and cap", async (t) => {
  let called = 0;
  const repo = producerRepo(t);
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  const cand = mintFor(repo);
  const r = await publisher.publishCandidate(cand, {
    cwd: repo.dir,
    publish: "bundle",
    bundleStore: store,
    assetMaxBytes: 64,
    uploadAsset: async () => {
      called++;
      return { ok: true, asset: {} };
    },
  });
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(called, 0, "an over-cap bundle is never uploaded");
  assert.strictEqual(r.candidate.asset, undefined);
  const e = r.candidate.asset_error;
  assert.strictEqual(e.code, "too_large");
  assert.strictEqual(e.max_bytes, 64);
  assert.ok(e.bytes > 64);
  assert.strictEqual(e.base, cand.base.merge_base);
  assert.match(e.reason, /over the 64-byte asset cap/);
  // The default cap is the server's own asset limit.
  assert.strictEqual(publisher.BUNDLE_ASSET_MAX_BYTES, content.ASSET_MAX_BYTES);
  // Size is the one failure a re-pin does not retry.
  assert.strictEqual(publisher.assetUploadOwed(r.candidate), false);
});

test("a re-pin retries an owed upload on an already-published candidate without re-publishing it", async (t) => {
  const refusing = await startStub({ bundles: false });
  t.after(refusing.close);
  const repo = producerRepo(t);
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  const first = await publisher.publishCandidate(mintFor(repo), { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: candidateAssetUploader(remoteCfg(refusing.url), { slug: "spor" }) });
  assert.strictEqual(first.ok, true, first.reason);
  assert.strictEqual(first.candidate.asset_error.code, "unsupported_media");
  assert.strictEqual(publisher.assetUploadOwed(first.candidate), true);

  // The server now takes bundles: the next pin uploads, the reference stands.
  const taking = await startStub();
  t.after(taking.close);
  const again = await publisher.publishCandidate(first.candidate, { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: candidateAssetUploader(remoteCfg(taking.url), { slug: "spor" }) });
  assert.strictEqual(again.ok, true, again.reason);
  assert.strictEqual(again.published, false);
  assert.strictEqual(again.uploaded, true);
  assert.ok(again.candidate.asset, "the owed asset landed");
  assert.strictEqual(again.candidate.asset_error, undefined, "the stale error is replaced");
  assert.deepStrictEqual(again.candidate.reference, first.candidate.reference);
  assert.deepStrictEqual(again.candidate.publish_attempts, first.candidate.publish_attempts);
  assert.strictEqual(publisher.assetUploadOwed(again.candidate), false);

  // Nothing owed: no upload at all.
  const third = await publisher.publishCandidate(again.candidate, { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: candidateAssetUploader(remoteCfg(taking.url), { slug: "spor" }) });
  assert.strictEqual(third.candidate, again.candidate);
  assert.strictEqual(taking.uploads.length, 1);
  // Local mode (no uploader) never retries either.
  const local = await publisher.publishCandidate(first.candidate, { cwd: repo.dir, publish: "bundle", bundleStore: store });
  assert.strictEqual(local.candidate, first.candidate);
});

test("an owed upload is retried a bounded number of times, never on every re-pin forever", async (t) => {
  const refusing = await startStub({ bundles: false });
  t.after(refusing.close);
  const repo = producerRepo(t);
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  const opts = { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: candidateAssetUploader(remoteCfg(refusing.url), { slug: "spor" }) };
  let cur = (await publisher.publishCandidate(mintFor(repo), opts)).candidate;
  assert.strictEqual(cur.asset_error.attempts, 1);
  for (let n = 2; n <= publisher.ASSET_UPLOAD_MAX_ATTEMPTS; n++) {
    assert.strictEqual(publisher.assetUploadOwed(cur), true, `try ${n} is still owed`);
    const r = await publisher.publishCandidate(cur, opts);
    assert.strictEqual(r.uploaded, true);
    cur = r.candidate;
    assert.strictEqual(cur.asset_error.attempts, n);
  }
  assert.strictEqual(publisher.assetUploadOwed(cur), false, "the cap stops the retry");
  const before = refusing.uploads.length;
  const done = await publisher.publishCandidate(cur, opts);
  assert.strictEqual(done.candidate, cur);
  assert.strictEqual(refusing.uploads.length, before, "no upload past the cap");
  // A record from before the count existed reads as one try, so it is still owed.
  const { attempts: _n, ...legacy } = cur.asset_error;
  assert.strictEqual(publisher.assetUploadOwed({ ...cur, asset_error: legacy }), true);
});

test("the self-contained bundle never clobbers or deletes a ref it did not create", async (t) => {
  const repo = producerRepo(t);
  const g = (...args) => execFileSync("git", ["-C", repo.dir, ...args], { env: gitEnv(), encoding: "utf8" }).trim();
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  // Published with the upload refused, so the re-pin path (which runs ONLY the
  // self-contained bundle, never the reference publish) is what is exercised.
  const first = await publisher.publishCandidate(mintFor(repo), { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: async () => ({ ok: false, reason: "not yet" }) });
  assert.strictEqual(first.ok, true, first.reason);
  assert.strictEqual(publisher.assetUploadOwed(first.candidate), true);
  const cand = first.candidate;
  const ref = publisher.candidateRef(cand.candidate_id);
  const baseRef = publisher.candidateBaseRef(cand.candidate_id);
  const opts = { cwd: repo.dir, publish: "bundle", bundleStore: store, uploadAsset: async ({ digest }) => ({ ok: true, asset: { id: "art-asset-cand", digest } }) };
  // A pre-existing ref naming the RIGHT object is used and left in place.
  g("update-ref", ref, repo.commit);
  const ok = await publisher.publishCandidate(cand, opts);
  assert.ok(ok.candidate.asset, ok.candidate.asset_error && ok.candidate.asset_error.reason);
  assert.strictEqual(g("rev-parse", ref), repo.commit, "a found ref is not deleted");
  assert.strictEqual(g("for-each-ref", baseRef), "", "the ref it made is removed");
  // A pre-existing ref naming anything else is refused, never overwritten.
  g("update-ref", "-d", ref);
  g("update-ref", baseRef, repo.commit);
  const refused = await publisher.publishCandidate(cand, opts);
  assert.strictEqual(refused.ok, true, "the publish stands");
  assert.match(refused.candidate.asset_error.reason, /already names/);
  assert.strictEqual(g("rev-parse", baseRef), repo.commit, "a foreign ref is untouched");
  assert.strictEqual(g("for-each-ref", ref), "", "the candidate ref it made is still cleaned up");
});

// A repo whose history AND snapshot are heavy (the spor-server shape,
// issue-spor-candidate-bundle-over-asset-cap-for-large-repos): a large
// incompressible blob added and deleted before the base, another one sitting
// unchanged in the base's tree, and an implementer branch that changes a path
// full of pattern metacharacters and merges a side branch forked below the
// base — so the cut must include that side branch's parent too, or the heavy
// history rides along.
function heavyHistoryRepo(t) {
  const dir = scratch(t, "cand-asset-heavy");
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: gitEnv(), stdio: "ignore" });
  const g = (...args) => execFileSync("git", ["-C", dir, ...args], { env: gitEnv(), encoding: "utf8" }).trim();
  g("config", "user.email", "t@t");
  g("config", "user.name", "Test");
  fs.writeFileSync(path.join(dir, "a.txt"), "one\n");
  fs.writeFileSync(path.join(dir, "heavy.bin"), crypto.randomBytes(256 * 1024));
  g("add", "-A");
  g("commit", "-q", "-m", "heavy");
  fs.rmSync(path.join(dir, "heavy.bin"));
  g("add", "-A");
  g("commit", "-q", "-m", "drop heavy");
  const fork = g("rev-parse", "HEAD");
  fs.writeFileSync(path.join(dir, "c.txt"), "trusted\n");
  fs.writeFileSync(path.join(dir, "snapshot.bin"), crypto.randomBytes(256 * 1024));
  fs.writeFileSync(path.join(dir, "we ird [x]!.txt"), "before\n");
  g("add", "-A");
  g("commit", "-q", "-m", "trusted");
  const base = g("rev-parse", "HEAD");
  g("checkout", "-q", "-b", "side", fork);
  fs.writeFileSync(path.join(dir, "side.txt"), "side\n");
  g("add", "-A");
  g("commit", "-q", "-m", "side");
  g("checkout", "-q", "-b", "impl", base);
  fs.writeFileSync(path.join(dir, "b.txt"), "two\n");
  fs.writeFileSync(path.join(dir, "we ird [x]!.txt"), "after\n");
  g("add", "-A");
  g("commit", "-q", "-m", "work");
  g("merge", "-q", "--no-edit", "side");
  return { dir, base, fork, commit: g("rev-parse", "HEAD"), tree: g("rev-parse", "HEAD^{tree}") };
}

// Read an uploaded bundle the way a server with NO checkout must: list its
// refs, declare the cut commits shallow, fetch with object checking on.
function readAnchored(t, body, cand) {
  const dir = scratch(t, "cand-asset-reader");
  const file = path.join(dir, "upload.bundle");
  fs.writeFileSync(file, body);
  const repo = path.join(dir, "empty.git");
  execFileSync("git", ["init", "-q", "--bare", repo], { env: gitEnv(), stdio: "ignore" });
  const g = (...args) => execFileSync("git", ["-C", repo, ...args], { env: gitEnv(), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  g("bundle", "verify", file);
  const prefix = publisher.candidateShallowPrefix(cand.candidate_id);
  const cut = g("bundle", "list-heads", file)
    .split("\n")
    .map((l) => l.split(" "))
    .filter(([, name]) => name && name.startsWith(prefix))
    .map(([sha]) => sha);
  fs.writeFileSync(path.join(repo, "shallow"), cut.map((sha) => `${sha}\n`).join(""));
  // The filter in the header makes it a partial clone; its promisor is
  // unreachable, so a blob the bundle lacks is an error, never a lazy fetch.
  assert.match(fs.readFileSync(file).subarray(0, 512).toString("latin1"), /\n@filter=sparse:oid=[0-9a-f]{40}\n/);
  g("config", "extensions.partialClone", "bundle");
  g("config", "remote.bundle.promisor", "true");
  g("config", "remote.bundle.url", "https://promisor.invalid/");
  g("config", "protocol.allow", "never");
  g("config", "protocol.file.allow", "always");
  g("-c", "transfer.fsckObjects=true", "fetch", "--no-tags", "-q", file, "+refs/*:refs/bundle/*");
  return { g, cut };
}

test("a full-history bundle over the cap is cut at the declared base to the changed paths: it uploads under the cap and an empty repo reads the diff from it", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const repo = heavyHistoryRepo(t);
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  const cand = mintFor(repo);
  const cap = 128 * 1024;
  const r = await publisher.publishCandidate(cand, {
    cwd: repo.dir,
    publish: "bundle",
    bundleStore: store,
    assetMaxBytes: cap,
    uploadAsset: candidateAssetUploader(remoteCfg(stub.url), { slug: "spor" }),
  });
  assert.strictEqual(r.ok, true, r.reason);
  const a = r.candidate.asset;
  assert.ok(a, r.candidate.asset_error && r.candidate.asset_error.reason);
  assert.strictEqual(r.candidate.asset_error, undefined);
  assert.strictEqual(a.history, "anchored");
  assert.strictEqual(a.base, repo.base);
  assert.strictEqual(stub.uploads.length, 1);
  assert.ok(a.bytes <= cap, `${a.bytes} bytes is under the ${cap}-byte cap`);
  assert.strictEqual(a.digest, shaBytes(stub.bodies[0]));

  // The reader: the cut is self-described — the base AND the side branch's
  // fork parent — and from it alone the commit, tree, ancestry and diff read.
  const { g, cut } = readAnchored(t, stub.bodies[0], cand);
  assert.deepStrictEqual(cut.slice().sort(), [repo.base, repo.fork].sort());
  assert.strictEqual(g("rev-parse", `${cand.commit}^{commit}`), cand.commit);
  assert.strictEqual(g("rev-parse", `${cand.commit}^{tree}`), cand.tree);
  assert.strictEqual(g("rev-parse", `refs/bundle/spor/candidate-bases/${cand.candidate_id}`), repo.base);
  g("merge-base", "--is-ancestor", repo.base, cand.commit);
  assert.deepStrictEqual(g("diff", "--name-only", "-z", repo.base, cand.commit).split("\0").filter(Boolean).sort(), ["b.txt", "side.txt", "we ird [x]!.txt"]);
  // The whole diff computes, both sides of the metacharacter path included.
  const patch = g("diff", "--no-renames", repo.base, cand.commit);
  assert.match(patch, /^-before$/m);
  assert.match(patch, /^\+after$/m);
  // Neither heavy blob left the box: not the pre-base one, not the unchanged one.
  assert.throws(() => g("cat-file", "-e", `${repo.fork}~1:heavy.bin`));
  assert.throws(() => g("cat-file", "-e", `${repo.base}:snapshot.bin`));
  assert.ok(a.bytes < 64 * 1024, `${a.bytes} bytes carries neither heavy blob`);

  // And the producing checkout gained no ref and no shallow state.
  const left = execFileSync("git", ["-C", repo.dir, "for-each-ref", "refs/spor"], { env: gitEnv(), encoding: "utf8" }).trim();
  assert.strictEqual(left, "");
  assert.strictEqual(fs.existsSync(path.join(repo.dir, ".git", "shallow")), false);
});

test("a small repo still uploads its FULL-history bundle — the anchored cut is only the over-cap fallback", async (t) => {
  const stub = await startStub();
  t.after(stub.close);
  const { r } = await publishWith(t, candidateAssetUploader(remoteCfg(stub.url), { slug: "spor" }));
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual("history" in r.candidate.asset, false);
  const heads = stub.bodies[0].toString("latin1").split("\n\n")[0];
  assert.doesNotMatch(heads, /candidate-shallow/);
});

test("an anchored bundle still over the cap is too_large with both sizes, and is not retried", async (t) => {
  let called = 0;
  const repo = heavyHistoryRepo(t);
  const store = pathToFileURL(scratch(t, "cand-asset-store")).href;
  const r = await publisher.publishCandidate(mintFor(repo), {
    cwd: repo.dir,
    publish: "bundle",
    bundleStore: store,
    assetMaxBytes: 64,
    uploadAsset: async () => {
      called++;
      return { ok: true, asset: {} };
    },
  });
  assert.strictEqual(r.ok, true, r.reason);
  assert.strictEqual(called, 0);
  const e = r.candidate.asset_error;
  assert.strictEqual(e.code, "too_large");
  assert.ok(e.full_bytes > e.bytes, "the anchored bundle is the smaller one");
  assert.ok(e.bytes > 64);
  assert.match(e.reason, /even anchored at its declared base with only its changed paths' blobs/);
  assert.strictEqual(publisher.assetUploadOwed(r.candidate), false);
});

test("the approval item binds the candidate's asset only when it is the judged commit", () => {
  const head = "a".repeat(40);
  const asset = { id: "art-asset-1", uri: `spor-asset:art-asset-1@sha256:${"b".repeat(64)}`, digest: `sha256:${"b".repeat(64)}` };
  assert.deepStrictEqual(approvalAssetFields({ candidate_id: "cand-1", commit: head, asset }, head.toUpperCase()), {
    candidate_id: "cand-1",
    candidate_asset: asset.uri,
    candidate_asset_digest: asset.digest,
  });
  // The declared base rides along when the asset carries one.
  assert.strictEqual(approvalAssetFields({ candidate_id: "cand-1", commit: head, asset: { ...asset, base: "d".repeat(40) } }, head).candidate_base, "d".repeat(40));
  assert.strictEqual(approvalAssetFields({ candidate_id: "cand-1", commit: "c".repeat(40), asset }, head), null);
  assert.strictEqual(approvalAssetFields({ candidate_id: "cand-1", commit: head }, head), null);
  assert.strictEqual(approvalAssetFields(null, head), null);
  assert.strictEqual(approvalAssetFields({ commit: head, asset: { ...asset, digest: "nope" } }, head), null);
});
