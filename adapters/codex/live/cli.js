const store = require("./store");

module.exports = async function live(cfg, args) {
  if (!process.features.typescript) throw Error("Spor Live requires Node 22.18+ with type stripping");
  const [option, session = process.env.CODEX_THREAD_ID] = args;
  if (option === "--list") {
    const fs = require("node:fs");
    const path = require("node:path");
    const dir = path.join(cfg.userConfigHome(), "journal", "live", "codex");
    if (!fs.existsSync(dir)) return;
    for (const file of fs.readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
      const meta = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      const active = store.scope(process.cwd(), meta.session, cfg);
      if (active?.key === meta.key)
        console.log(meta.session, meta.mode, fs.statSync(active.base + ".json").mtime.toISOString());
    }
    return;
  }
  if (args.length > 2 || (option && !["--pair", "--serve", "--json"].includes(option)))
    throw Error("Usage: spor live [--list|--pair|--serve|--json] [thread-id]");
  const s = store.scope(process.cwd(), session, cfg);
  if (!s) throw Error("Run in an enabled Codex workspace with CODEX_THREAD_ID or specify the thread ID");
  let meta;
  try { meta = store.binding(s); }
  catch { throw Error("No live journal for this workspace and thread. Start Codex with SPOR_LIVE=1."); }
  if (option === "--pair") return void console.log(meta.code);
  const { snapshot, listen } = require("./server");
  if (option === "--serve") {
    const { origin } = await listen();
    console.log(origin + "/#" + meta.code);
    return;
  }
  const data = snapshot(s);
  if (option === "--json") return void console.log(JSON.stringify(data));
  console.log("Spor Live · %s · %s · %s", data.mode, data.workspace, session);
  for (const c of data.captures)
    console.log("#%d %s [%s] %s", c.n, c.kind, c.writeError || c.retracted || c.nodeId || c.matchedId || "shadow", c.text);
  for (const need of data.needs) console.log("Lookup: %s → %s", need.query, need.failed || need.shown.join(", "));
  console.log("%d checks · %d pointers · spor live --serve for review", data.checks.length, data.summary.pointers);
};
