# Codex CLI adapter

Codex's hooks are a near-clone of Claude Code's (same JSON-over-stdin payload
fields, same `hookSpecificOutput.additionalContext` envelope), so this adapter
is just a manifest over `bin/spor-hook.js`.

## Install

1. Clone this repo somewhere stable, e.g. `~/tools/spor`.
2. Install the Codex plugin, hook manifest, and backfill custom agent:

   ```sh
   ~/tools/spor/bin/spor install codex
   ```

   This registers this checkout as the `spor` Codex marketplace, runs
   `codex plugin add spor@spor`, resolves the hook path placeholder, and keeps
   the custom agent sourced from `agents/backfill.md`.

3. Manual hook-only install, if you are debugging the adapter without the Codex
   plugin:

   ```sh
   SPOR_ROOT=~/tools/spor
   sed "s|__SPOR_ROOT__|$SPOR_ROOT|g" \
     "$SPOR_ROOT/adapters/codex/hooks.json" > ~/.codex/hooks.json
   ```

   (Or merge into an existing `~/.codex/hooks.json` / `[hooks]` table in
   `~/.codex/config.toml`. Per-repo installs go in `<repo>/.codex/hooks.json`.)

4. Add the backfill custom agent manually, only if you skipped
   `spor install codex`:

   ```sh
   mkdir -p ~/.codex/agents
   {
     printf 'name = "spor-backfill"\n'
     printf 'description = "Populate or extend a project'\''s Spor graph (its nodes/ dir) from existing sources -- git history, issue/plan docs, specs, or external trackers (GitHub/Jira/Confluence via gh CLI or MCP tools). Use when bootstrapping a graph from scratch or importing a new source into an existing graph."\n'
     printf 'developer_instructions = """\n'
     awk 'BEGIN { n = 0 } /^---$/ { n++; next } n >= 2 { print }' "$SPOR_ROOT/agents/backfill.md"
     printf '"""\n'
   } > ~/.codex/agents/spor-backfill.toml
   ```

5. Approve the hooks in Codex's `/hooks` trust prompt on first run.
6. Environment (the same variables on every host):

   ```sh
   export SPOR_SERVER=https://spor.example.com   # remote mode
   export SPOR_TOKEN=spor_pat_...
   # Capture-nudge defaults to `codex exec --model gpt-5.4-mini -`; distill
   # defaults to `codex exec -`. Set SPOR_NUDGE_CMD / SPOR_DISTILL_CMD only to
   # override those defaults; SPOR_NUDGE=0 disables the nudge.
   ```

   (Legacy `SUBSTRATE_*` names are still read.) See
   [adapters/README.md](../README.md) for the nudge bounds (`SPOR_NUDGE_MAX`,
   `SPOR_NUDGE_TIMEOUT`).

## Event mapping

| Spor engine | Codex event | Notes |
|---|---|---|
| session-start (briefing) | `SessionStart`, matcher `startup\|resume` | identical payload (`cwd`, `source`) |
| prompt-context (digest) | `UserPromptSubmit` | identical payload (`prompt`) |
| post-tool (journal) | `PostToolUse`, matcher `*` | dispatcher maps `tool_input.path` → `file_path`; calls with no file path are skipped |
| distill (capture) | `Stop` + `--debounce 900` | Codex has no `SessionEnd` and `Stop` fires at **turn** scope (and `async` hooks aren't supported) — so the hook spools the payload (incl. `transcript_path`) in milliseconds and a detached watcher distills once the session has been quiet for 15 minutes |

## Caveats

- Codex rollout transcripts are not Claude's JSONL shape; the distiller falls
  back to a generic extractor (every nested `.text` string). Works, but the
  role prefixes (`user:`/`assistant:`) are absent, so distill quality may be
  slightly lower than on Claude Code.
- A session resumed after a quiet period may distill twice; the second pass
  sees the first pass's facts in the graph index it dedups against, so
  duplicates are unlikely but not impossible.
- `SPOR_DISTILLING=1` is exported around the distill backend call, and
  the distill engine short-circuits on it — so a `codex exec` distiller that
  fires its own Stop hook cannot recurse.
- MCP: add the Spor server to `~/.codex/config.toml` for on-demand graph
  access (`query_graph`, `capture`, `show_queue`) — `spor install codex --mcp`
  writes this automatically:

  ```toml
  [mcp_servers.spor]
  url = "https://spor.example.com/mcp"
  bearer_token_env_var = "SPOR_TOKEN"
  ```

## Spor Live (opt in)

Use Node 22.18+ with native TypeScript stripping and a Codex CLI with a working
model provider. A custom provider can supply its own authentication.
The footer uses the experimental custom status line API tested against Codex
0.177.1. Install from this checkout with `node bin/spor.js install codex`.
Keep the checkout available for the hooks. Enable Spor in the target repo
with `spor enable` if needed.

Launch Codex in that repo with the following environment.

```sh
SPOR_LIVE=1 codex --enable tui_extensions_statusline
```

Open `/statusline`, select **Choose a status line provider**, then
**Spor Live · spor@spor**. Press Escape to return to the prompt.
If only the default provider appears, check `codex plugin marketplace list`
and `codex mcp list`. The spor marketplace must point to this checkout and
the MCP inventory must include `spor-live`. To switch from another checkout,
run `codex plugin marketplace remove spor` and repeat the install above.
For persistent selection across launches, enable **Custom status line** in
`/experimental` and restart. Keep SPOR_LIVE set on launches that should
capture. The selected provider replaces the built-in footer. Before the first hook runs, the footer shows a waiting message.
Once a hook registers the thread, the History link appears.

- **History ↗** opens the thread's browser view on the Codex host. This
  requires a terminal with link support and browser access to that host's
  loopback interface. The server stops with the MCP process.
- **Desktop** hosts supporting MCP App thread tabs can open **Spor Live
  history**. Run `spor live --pair` in the originating workspace and enter
  the code in the pane. Treat the code and browser URL as private. They
  authorize review actions, including graph writes. The pane never guesses
  a thread. Set SPOR_LIVE in the environment of the process launching Codex.
- **CLI** runs independently of the footer. Use `spor live` for a summary,
  `spor live --json` for details or `spor live --serve` for browser review.
  Run from the same directory as the session. Outside a Codex shell, use
  `spor live --list` then supply the thread ID, e.g. `spor live --serve ID`.
  Use `node /path/to/checkout/bin/spor.js` in place of `spor` if your
  global CLI is older.

### Desktop with an exe.dev provider

In an attached exe.dev VM with the LLM integration enabled, this is a tested
user config for the [exe.dev gateway](https://exe.dev/docs/integrations-llm).
Choose a model available to your integration.

```toml
model_provider = "exe-llm"
model = "gpt-6.2-sol"

[model_providers.exe-llm]
name = "exe-llm"
base_url = "https://llm.int.exe.xyz/v1"
wire_api = "responses"
requires_openai_auth = false
```

Install the adapter in the same profile that Desktop uses. Review and trust
the four Spor user commands in Codex's `/hooks` menu. Start Desktop with
`SPOR_LIVE=1` and both `node` and `codex` on PATH. Open a new Codex thread
in an enabled workspace. After sending a prompt, open **New tab → Spor Live
history** and pair using the CLI instructions above. The first turn check
runs automatically after the reply. A decision appears in shadow mode until
you accept it. Check the **Errors** filter for provider or inventory failures.

### Capture and review

Live replaces the normal capture nudge and paid Stop distillation in that
Codex process. Each Stop and every sixth tool completion queues a background
check. Concurrent triggers coalesce. Each check sends up to 24,000 characters
of recent user and assistant messages to a separate ephemeral, read-only
`codex exec` in a temporary directory. It uses the provider, authentication
and model from the Codex user config in `$CODEX_HOME/config.toml` (normally
`~/.codex/config.toml`). Set `SPOR_LIVE_MODEL` to override only the model.
A model selected just for the foreground chat does not change this default.
The worker disables hooks, plugins and the shell tool. It uses
`codex mcp list --json` to disable each configured MCP server and skips the
model call if it cannot read the inventory. Checks, duplicate matching and pointer
selection consume model usage. No model call runs in the foreground hook.
Graph pointers are delivered on the next prompt. SPOR_LIVE_SURFACE=0
disables new pointer lookups.

**Shadow mode is the default.** Accept searches for a matching node before
publishing. Reject dismisses a suggestion or retracts a previously written
capture. Matches never modify the original. Retry reattempts a failed write.
Check now runs an extra check. Prune asks the model to amend or retract
unreviewed captures and may update the graph in automatic mode.

SPOR_LIVE_WRITE=1 enables automatic writes, amendments and retractions.
Both modes use the originating workspace's Spor CLI configuration. Hosted
lookups send search text to the configured server even in shadow mode.
The journal, pairing records and transcript path stay on the Codex host,
under the personal Spor home in `journal/live/codex/`. Access is scoped by
workspace, graph, account and thread. Refreshing a stored account keeps its
journal. A different account or an unrecognized bearer gets a separate journal. Remove the corresponding journal files and pairing record after
closing Codex to clear history. No remote history sync is performed.
