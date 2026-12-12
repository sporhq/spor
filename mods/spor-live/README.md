# spor-live (in-session capture and graph pointers)

A Claude Code mod, separate from the `spor` plugin, that moves graph upkeep out
of the main session. After each turn, every 6th step of a long turn, and before
a compaction, it forks the session (`$.model.fork`: the main model over the
prompt-cached transcript) and asks what belongs in the Spor graph. The main
session does not have to remember to capture anything. The same fork can ask
for a graph lookup and hand the agent pointers to entries it should know.

The Claude mod itself is not installed by npm. The package includes its pure
capture, writer and view modules for the [Codex adapter](../../adapters/codex/README.md#spor-live-opt-in). Other hosts keep the command-hook
engines.

## Captures

The fork answers `capture: none`, or up to three
`capture: <decision|answer|dead-end|deferred|question> | <text>` lines, and may
`amend:` or `retract:` an earlier capture by number. An `answer` is a fact or
decision that a named person gave and the user relayed ("Carl said …", a Teams
reply). When the session shows the open `question-` node it settles, the line
ends in `| answers <question-id>` and the node gets an `answers` edge.

Each capture becomes a typed node, written with `spor put-node -` on stdin.
`spor add` defaults to `task`, so the mod always sets the type and status:

| Fork kind | Node | Status | On retract |
| --- | --- | --- | --- |
| `decision` | `decision` | `active` | `rejected` |
| `answer` | `decision` | `active` | `rejected` |
| `dead-end` | `decision` | `rejected` | marker only |
| `deferred` | `task` | `open` | `abandoned` |
| `question` | `question` | `open` | marker only |

A later amend patches the node's summary and title. A retract sets
`retracted_why: <why>` and the status above. Nothing is deleted.

**Match before write.** Separate sessions can capture the same fact in other
words. Before a write, the mod searches the graph for the capture and keeps
same-type entries that share enough words. One fork per check then judges
whether any of them already records the same fact. Word overlap alone cannot
decide: real duplicates and related-but-different facts overlap about as much.
A match is not written. The capture links to the existing node, and later
amends and retracts leave that node alone.

## Pointers to the agent

The fork may add one `need: <search query>` line when the agent is at a point
where the graph plausibly holds something that would change its next step. It
always does so when the agent is about to write open questions for people
(recall before asking). The mod runs `spor search`, and a second fork picks
every result that would change what the agent does next (usually none). The
picks reach the agent as one appended message per lookup: each entry's id, a
dozen words of its title and why it matters now, and `spor get <id>`. Never
the body.

- Relevance decides how many entries a lookup shows, not a count: nodes are
  atomic, so one point in the work can rest on several of them.
- A budget of 6,000 characters (about 1,500 tokens) per context window stops a
  runaway. The budget, the entries already shown and the queries already asked
  reset at each compaction, because the summary can drop what the agent saw.
- Never before a compaction. Any failure shows nothing.

## Review

Every node the mod writes carries `captured_by: spor-live`, plus
`captured_session`, `captured_trigger` and `captured_kind`.

```bash
spor query --where captured_by=spor-live --summary
```

Accept a node:

```bash
spor patch <id> --unset captured_by
```

Reject one with `spor set-status <id> rejected` (`abandoned` for a task).

## Using it

```bash
claude --plugin-dir ~/repos/spor/mods/spor-live
```

A one-row overview sits above the prompt: what was written, failed writes,
captures already in the graph, pointers given and the latest capture. Its
`history` button opens the pane with every capture, the node it went to (or why
the write failed), and each lookup with what it showed. The plugin option
`showBand` turns the overview off.

- `/spor-live` opens the pane.
- `/spor-live check` forces a check now.
- `/spor-live prune` runs the closing review: one more fork that may only amend
  or retract what was noted. It is manual because `session.end` hooks share
  about 1.5 s, too short for a fork.

Turn off the `SessionEnd` distiller and the post-tool capture nudge while the
mod runs, or they file and prompt for the same facts: set
`"distill": {"enabled": false}` and `"nudge": {"enabled": false}` in
`~/.spor/config.json`. The distill switch skips only the distill call; the
session-end lease and pending-nudge steps still run.

## Switches

- `SPOR_LIVE_WRITE=0`: shadow mode. Captures stay in session state, the pane
  and the journal, and nothing is written to the graph.
- `SPOR_LIVE_SURFACE=0`: no pointers to the agent.
- `SPOR_LIVE_SPOR_BIN`: the `spor` executable when it is not on `PATH` (a shell
  alias does not count: the mod runs it without a shell).
- Off inside the distiller's own headless session (`SPOR_DISTILLING`).

Each check also goes to `~/.spor/journal/live/<session-id>.jsonl`: one
`capture` row per capture, one `check` row per fork with latency and token
counts, and one `need` row per lookup with what it showed.

## Known gaps

- The fork links an answer only to a question whose id the session shows. It
  does not search for a matching open question.
- Each check is one fork over the cached transcript, plus one more for a lookup
  and one more when a capture has match candidates. The pane shows output and
  uncached input tokens.

## Developing

```bash
claude plugin validate mods/spor-live
claude plugin test mods/spor-live
```

Once a session has loaded the mod, the engine lays its types under
`.claude-plugin/types/` (gitignored) and `tsc -p mods/spor-live` type-checks it.
