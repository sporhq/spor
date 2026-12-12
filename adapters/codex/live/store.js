// Only the trusted user home holds pairing capabilities and transcript paths.
// A repo marker may point graphHome at a shared working tree.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { loadConfig } = require("../../../lib/config");
const { isSystemSession, spawnDetached } = require("../../../scripts/engines/util");

const hash = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
function atomic(file, data) {
  const tmp = file + "." + crypto.randomUUID();
  fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}

function scope(cwd, session, cfg = loadConfig({ cwd })) {
  if (!cwd || !path.isAbsolute(cwd) || !/^[a-zA-Z0-9_-]{1,128}$/.test(session || "") ||
      !cfg.enabled() || cfg.tenantError()) return null;
  cwd = fs.realpathSync(cwd);
  const dir = path.join(cfg.userConfigHome(), "journal", "live", "codex");
  // A stored credential refresh must not orphan the active thread. For a
  // foreign bearer we cannot infer a user, so keep it isolated by token.
  const tenant = cfg.tenant();
  const identity = tenant?.key && tenant.org && (tenant.person || tenant.email)
    ? [tenant.key, tenant.person || tenant.email] : hash(cfg.token());
  const key = hash([cwd, cfg.graphHome(), cfg.server(), tenant?.org, identity, session]);
  return { cwd, session, dir, key, mode: cfg.mode(), base: path.join(dir, key) };
}

function binding(s) {
  const meta = JSON.parse(fs.readFileSync(s.base + ".json", "utf8"));
  if (meta.key !== s.key) throw Error("Session scope changed");
  return meta;
}

function paired(code) {
  if (!/^[a-f0-9]{32}$/.test(code || "")) throw Error("Invalid pairing code");
  const dir = path.join(loadConfig().userConfigHome(), "journal", "live", "codex");
  const { cwd, session } = JSON.parse(fs.readFileSync(path.join(dir, code + ".pair"), "utf8"));
  const s = scope(cwd, session);
  if (!s || binding(s).code !== code) throw Error("Session unavailable");
  return s;
}

function read(s) {
  const state = { captures: [], checks: [], needs: [] };
  if (!fs.existsSync(s.base + ".jsonl")) return state;
  for (const line of fs.readFileSync(s.base + ".jsonl", "utf8").split("\n")) {
    if (!line) continue;
    const { row, ...value } = JSON.parse(line);
    state[row + "s"].push(value);
  }
  return state;
}

function save(s, state) {
  const lines = [];
  for (const row of ["capture", "check", "need"]) {
    for (const item of state[row + "s"]) lines.push(JSON.stringify({ row, ...item }));
  }
  atomic(s.base + ".jsonl", lines.join("\n") + "\n");
}

function locked(s, fn) {
  const lock = s.base + ".lock";
  try {
    fs.writeFileSync(lock, String(process.pid), { flag: "wx", mode: 0o600 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
    const pid = Number(fs.readFileSync(lock, "utf8"));
    try { if (pid) process.kill(pid, 0); }
    catch (err) {
      if (err.code === "ESRCH") {
        fs.unlinkSync(lock);
        return locked(s, fn);
      }
    }
    throw Error("Check in progress");
  }
  try { return fn(); } finally { fs.unlinkSync(lock); }
}

function hook(cfg, event, payload) {
  if (isSystemSession() || process.env.SPOR_LIVE !== "1" || !process.features.typescript) return;
  const s = scope(payload.cwd || process.cwd(), payload.session_id, cfg);
  if (!s) return;
  fs.mkdirSync(s.dir, { recursive: true, mode: 0o700 });
  const meta = fs.existsSync(s.base + ".json") ? binding(s) :
    { ...s, code: crypto.randomBytes(16).toString("hex"), steps: 0 };
  if (payload.transcript_path) meta.transcript = payload.transcript_path;
  if (event === "post-tool") meta.steps++;
  if (event === "distill") meta.steps = 0;
  atomic(s.base + ".json", JSON.stringify(meta));
  const pair = path.join(s.dir, meta.code + ".pair");
  if (!fs.existsSync(pair)) atomic(pair, JSON.stringify({ cwd: s.cwd, session: s.session }));
  if (event === "distill" || (event === "post-tool" && meta.steps % require("../../../mods/spor-live/hooks/capture.mts").STEP_EVERY === 0)) {
    const trigger = event === "distill" ? "turn" : "step";
    atomic(s.base + ".pending", trigger);
    spawnDetached([require.resolve("./worker"), meta.code]);
  }
  if (event === "prompt-context" && fs.existsSync(s.base + ".pointers")) {
    const file = s.base + ".pointers";
    const claimed = file + "." + process.pid;
    fs.renameSync(file, claimed);
    try { return fs.readFileSync(claimed, "utf8"); }
    finally { fs.unlinkSync(claimed); }
  }
}
module.exports = { scope, binding, paired, read, save, locked, hook, atomic };
