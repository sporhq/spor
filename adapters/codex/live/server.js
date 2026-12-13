const fs = require("node:fs");
const path = require("node:path");
const http = require("node:http");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const store = require("./store");

const footerURI = "ui://spor-live/footer";
const historyURI = "ui://spor-live/history";
const html = fs.readFileSync(path.join(__dirname, "history.html"), "utf8");
const resources = [
  { name: "Spor Live", uri: footerURI, mimeType: "application/json" },
  { name: "Capture history", uri: historyURI, mimeType: "text/html;profile=mcp-app" },
];
const actions = ["check", "prune", "accept", "reject", "retry"];
const empty = { type: "object", properties: {}, additionalProperties: false };
const tools = [
  { name: "spor_live_footer", title: "Spor Live", description: "Codex thread capture status.",
    inputSchema: empty, annotations: { readOnlyHint: true },
    _meta: { "openai/ui": { entrypoints: [{ type: "statusline", resourceUri: footerURI }] } } },
  { name: "spor_live_history", title: "Spor Live history", description: "Open the session review tab.",
    inputSchema: empty, annotations: { readOnlyHint: true },
    _meta: { ui: { resourceUri: historyURI }, "openai/ui": { entrypoints: [{ type: "thread" }] } } },
  { name: "spor_live_review", title: "Review captures", description: "Private paired journal and review controls.",
    inputSchema: { type: "object", properties: { code: { type: "string" },
      action: { enum: ["read", ...actions] }, n: { type: "integer" } }, required: ["code"] },
    _meta: { ui: { visibility: ["app"] } } },
];

function snapshot(s) {
  const state = store.read(s);
  const summary = require("../../../mods/spor-live/hooks/view.mts").summarize(state);
  return { ...state, summary, mode: s.mode, session: s.session, workspace: path.basename(s.cwd),
    busy: fs.existsSync(s.base + ".lock") };
}

async function review({ code, action = "read", n }) {
  const s = store.paired(code);
  if (action !== "read") {
    if (!actions.includes(action)) throw Error("Invalid action");
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [require.resolve("./worker"), code, action, String(n)],
        { cwd: s.cwd, stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", status => status === 0 ? resolve() : reject(Error("Review failed or busy")));
    });
  }
  return snapshot(s);
}

function footer(thread, origin) {
  if (!thread?.workspace?.cwd || !thread.id || !process.features.typescript) return null;
  const s = store.scope(thread.workspace.cwd, thread.id);
  if (!s) return null;
  if (!fs.existsSync(s.base + ".json")) {
    const hint = process.env.SPOR_LIVE === "1" ? "waiting for first hook" : "start with SPOR_LIVE=1";
    return { type: "text", children: ["◈ Spor Live · " + hint] };
  }
  const { summary: a, busy, checks } = snapshot(s);
  const text = value => ({ type: "text", props: { maxLines: 1 }, children: [value] });
  const children = [text("◈ Spor " + (busy ? "checking" : "Live")),
    { type: "link", props: { href: origin + "/#" + store.binding(s).code }, children: ["History ↗"] }];
  if (checks.at(-1)?.outcome && checks.at(-1).outcome !== "ok") children.push(text("Check failed"));
  for (const [count, label] of [[a.failed, "failed"], [a.written, "written"], [a.unwritten, "shadow"],
    [a.known, "known"], [a.pointers, "pointers"]]) {
    if (count) children.push(text(count + " " + label));
  }
  if (a.latest) children.push(text(a.latest.text.replace(/[\x00-\x1f]/g, " ").slice(0, 100)));
  return { type: "row", props: { gap: 2, rowGap: 0, wrap: "wrap" }, children };
}

// Fragment capability never enters HTTP access logs. No cookies, cross-origin
// access, arbitrary paths or graph commands. Only start HTTP on footer demand.
async function listen() {
  let origin;
  const server = http.createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'");
    if ("http://" + req.headers.host !== origin) return res.writeHead(403).end();
    if (req.method === "GET" && req.url === "/")
      return res.writeHead(200, { "Content-Type": "text/html;charset=utf-8" }).end(html);
    if (req.method !== "POST" || req.url !== "/review" || req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/json") return res.writeHead(403).end();
    try {
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024) return res.writeHead(413).end();
      }
      const result = await review(JSON.parse(body));
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
    } catch { res.writeHead(400).end(); }
  });
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  origin = "http://127.0.0.1:" + server.address().port;
  return { origin, server };
}

let browser;
async function respond(method, params = {}) {
  switch (method) {
    case "initialize": return { protocolVersion: "2025-06-18", capabilities: { resources: {}, tools: {} },
      serverInfo: { name: "spor-live", version: "1.0.0" } };
    case "ping": return {};
    case "resources/list": return { resources };
    case "resources/templates/list": return { resourceTemplates: [] };
    case "tools/list": return { tools };
    case "tools/call": {
      if (params.name === "spor_live_review") {
        const data = await review(params.arguments);
        return { content: [], structuredContent: data };
      }
      const tool = tools.find(t => t.name === params.name);
      if (!tool) throw Error();
      return { content: [{ type: "text", text: tool.title }] };
    }
    case "resources/read": {
      const resource = resources.find(r => r.uri === params.uri);
      if (!resource) throw Error();
      let text = html;
      if (params.uri === footerURI) {
        const thread = params._meta?.["com.openai/codex-statusline-state"]?.thread;
        try {
          const tree = footer(thread, "");
          if (tree?.type === "row") {
            browser ??= listen();
            tree.children[1].props.href = (await browser).origin + tree.children[1].props.href;
          }
          text = JSON.stringify(tree);
        } catch { text = "null"; }
      }
      return { contents: [{ uri: resource.uri, mimeType: resource.mimeType, text }] };
    }
    default: throw Error();
  }
}

if (require.main === module) {
  const lines = readline.createInterface({ input: process.stdin });
  lines.on("line", async line => {
    let msg;
    try {
      msg = JSON.parse(line);
      if (msg.id === undefined) return;
      const result = await respond(msg.method, msg.params);
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
    } catch {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg?.id ?? null,
        error: { code: -32602, message: "Unavailable request. Check the pairing code and session." } }));
    }
  });
  lines.on("close", async () => (await browser)?.server.close());
}
module.exports = { snapshot, footer, listen, respond };
