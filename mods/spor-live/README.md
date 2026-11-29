# spor-live (spike: shadow captures, live pointers)

A Claude Code mod, separate from the `spor` plugin, that watches a session and
does two things. It works out what it would capture into the Spor graph
(**shadow only: it writes nothing to the graph**), to measure whether in-session
capture can replace or supplement the `SessionEnd` distiller. And it may hand
the agent a one-line pointer to an existing graph entry (**live**).

It is not part of the published npm package (`mods/` is not in `package.json`
`files`), and it is Claude Code-only: the other hosts keep the command-hook
engines.

## What it does

On the main thread only, it forks the session (`$.model.fork`: the main model
over the prompt-cached transcript) every 6th step of a turn, at each turn's
end, and before a compaction. The fork answers `capture: none`, or up to three
`capture: <decision|dead-end|deferred|question> | <text>` lines, and may
`amend:` or `retract:` an earlier capture by number.

Results go to session state, a status entry, a toast, and
`~/.spor/journal/live-shadow/<session-id>.jsonl` (one `capture` row per
would-be capture, one `check` row per fork with latency and token counts).

## Pointers to the agent

The same fork may add one `need: <search query>` line when the agent is at a
point where the graph plausibly holds something that would change its next
step. The mod then runs `spor search`, and a second fork decides whether any
result is worth an interruption (usually not). A chosen entry reaches the agent
as one reminder line: its id, a dozen words of its title, and `spor get <id>`.
Never the body.

- At most 3 pointers a session, never the same entry twice, never before a
  compaction. Any failure shows nothing.
- `SPOR_LIVE_SURFACE=0` turns pointers off (captures stay in shadow).
- `SPOR_LIVE_SPOR_BIN` names the `spor` executable when it is not on `PATH`
  (a shell alias does not count: the mod runs it without a shell).
- Measured on 22 replayed sessions: about one pointer a session, 1 in 6 judged
  useful. That is why it is a pointer and not the entry.

It is off inside the distiller's own headless session (`SPOR_DISTILLING`).

## Using it

```bash
claude --plugin-dir ~/repos/spor/mods/spor-live
```

- `/spor-live` opens the pane.
- `/spor-live check` forces a check now.
- `/spor-live prune` runs the closing review: one more fork that may only amend or
  retract what was noted. It is manual because `session.end` hooks share about
  1.5 s, too short for a fork.

## Developing

```bash
claude plugin validate mods/spor-live
claude plugin test mods/spor-live
```

Once a session has loaded the mod, the engine lays its types under
`.claude-plugin/types/` (gitignored) and `tsc -p mods/spor-live` type-checks it.
