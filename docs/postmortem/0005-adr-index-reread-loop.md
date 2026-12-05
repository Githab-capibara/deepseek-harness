# Post-mortem 0005: An ADR-by-ADR sweep re-read the same file 27 times while the guards fought each other and the code graph sat unused

English | [中文](0005-adr-index-reread-loop.zh.md)

Status: resolved

## Executive summary

An agent asked to audit the ADR corpus of `fs-rs` spent 3 h 31 min and
230 tool calls sweeping documentation file by file, re-reading the ADR
index 27 times and one ADR 20 times through the identical read window.
The loop guard refused every repeat (74 `LOOP_GUARD_DUPLICATE` messages
spliced into the inbox), and the stall watchdog answered each refused
step by aborting the turn — ten of the eleven turns died that way, and
each fresh turn began by re-issuing the very call the previous turn had
been killed for. No guard told the model what to do instead, so the
cheapest action stayed the same call. The code graph, whose tools sat in
the catalogue, was never invoked once: `impact` is described in fifteen
thousand characters without marking the `target` argument the server
actually requires. The loop ended only when the session budget did. The
fixes make refusal cost the turn (with an instruction for the next
step), count re-reads per file instead of per byte-exact call, count
re-reads that go through the shell, mark required MCP arguments, and
order graph-first reconnaissance in the persona.

## Summary

The evidence is the persisted event log of session
`88259256-16fa-4f75-9446-79ab3e93490d` (cwd `/home/d/my/fs-rs`, preset
`ultracode`, permission `danger-full-access`, approval policy `never`).
The timeline below follows its events.

The session made 234 steps and 230 tool calls in 210.9 minutes and
ended with one completed turn and ten aborted ones. Reads were 42 % of
all calls: 97 of them. The task — a documentation consistency audit —
invites reading; what the model actually did was a mechanical sweep of
one file at a time through fixed read windows, repeating the windows it
had already seen:

| Repeated read | Times | Window |
|---|---|---|
| `docs/adr/README.md` (the index) | 27 | `limit 67` |
| `docs/adr/ADR-05-foq-as-the-only-local-model.md` | 20 | `offset 43, limit 70` |
| `docs/benchmarks/README.md` | 7 | `limit 67` |
| `docs/adr/ADR-03-…` | 4 | `offset 36, limit 70` |
| `README.md`, `docs/README.md` | 4 each | `limit 120`–`140` |

ADR-05 is 70 lines long; `offset 43, limit 70` is its tail, and the file
had already been read whole at step 5 before the twenty repeats began.
The sweep pattern — index, then each ADR through a window of 67–80
lines — never changed across turns. Shell use was 92 calls of build and
probe work; `glob` 7; `grep` 1. No MCP tool — `impact`, `query`,
`context`, `trace`, `cypher`, `detect_changes` — appears anywhere in the
230 calls.

## Impact

The user received, 3.5 hours later, a consolidated report for work that
a grep plus one full read of each ADR would have produced in minutes;
the per-turn cost was roughly nineteen minutes and each turn's only
product was the same read call. The ten early aborts were silent: with
the approval policy at `never`, nothing surfaced until the budget was
spent.

## Timeline

- Turn 1 opens the sweep: `docs/adr/README.md` with `limit 67`, then
  ADR-01, ADR-02, ADR-03 — each whole, each a window of ≤ 80 lines.
- The first repeats begin inside turn 1: ADR-03 read again at
  `offset 36, limit 70`, three times; ADR-04 four times. The loop guard
  fingerprints whole tool calls, so a byte-identical window is refused
  and the refusal is spliced into the inbox as
  `LOOP_GUARD_DUPLICATE`.
- A refused call executes nothing. The stall watchdog's "the step
  reasoned without acting" guard therefore reads each refused step as
  inaction and aborts the turn: turns 1–10 all end with that reason.
- Each new turn reconstructs the same context and re-issues the same
  read. In the loop's centre — ADR-05 at `offset 43, limit 70` — the
  pair produces the observed rhythm: refusal, abort, identical call.
  74 refusals and 10 aborts later, turn 11 completes with the model's
  own diagnosis: stop the mechanical ADR-by-ADR loop and consolidate.

## Root cause

The mechanism is four guards each correct alone and perverse together.

1. **The loop guard refuses but does not end the turn.** Blocking the
   call leaves the turn alive with its budget, and the refusal text was
   a bare "stop repeating" — no alternative, no instruction. A model
   that ignores the sentence spends the turn re-issuing the same call.
   (f1a1e356ef)
2. **A refused call looks like inaction.** The "reasoned without
   acting" guard was written for a model that emits prose and no tool
   call; a call the loop guard had already blocked is not that. The two
   guards amplified each other into ten turn aborts, each of which only
   reset the model to the same context. (f1a1e356ef)
3. **Fingerprint dedup is byte-exact.** A re-read through a *new*
   window never fills a repeat group; only the accidental byte-identity
   of these windows tripped the guard at all. Counting reads per file
   per turn catches both shapes. (109ec9f77d)
4. **The graph was unusable as it stood, and unmandated.** `impact`
   ships a description of about fifteen thousand characters that lists
   only `direction` while the server refuses calls without `target`;
   the model reads a description too long to hold and then calls the
   tool without the argument that decides its answer. Nothing in the
   persona said to explore the code through the graph before reading
   files one by one. (f1a1e356ef, `dsh-mcp-schema-trimmer`)

Underneath: the task itself licensed "read every ADR" as a plan, and
nothing in the harness priced repetition. A window of 67–80 lines on a
70-line file is a full read, so each repeat cost the model nothing it
could feel.

## Guardrails added

- **Refusal now ends the turn.** The stall watchdog counts refusals and
  ends a turn after two of them, handing the next step a message that
  says what to do instead of repeating; the "reasoned without acting"
  guard fires only for turns that never called a tool at all.
  (f1a1e356ef)
- **Re-reads are counted per file, not per call.** The watchdog counts
  reads of one file per turn and interrupts at the fourth
  (`maxReadsPerFile`), naming the file. The runtime spells the argument
  `file_path`; `grep` and `glob` are deliberately not counted — they
  ask a different question each time. (109ec9f77d)
- **Shell re-reads are counted.** A read-only single-file command
  (`cat`, `head`, `tail`, `sed -n '60,120p' file`) reduces to the file
  it views; pipelines, redirects, writes and relative paths are left
  alone. The guarding check script proves the case fails against the
  previous plugin. (918ab03783)
- **MCP schemas are trimmed and their required arguments marked.** The
  schema trimmer cuts descriptions to a budget and marks the arguments
  the server actually demands, so `impact` is called with `target` the
  first time. (f1a1e356ef)
- **The persona explores through the graph first.** UltraCode now says
  to explore the code through the graph before reading files one by
  one — and that the graph indexes code, not prose, so documents are
  read and grepped, not queried.
- **Regression checks.** `ecosystem/scripts/dsh-stall-watchdog-check`
  covers the shell re-read, a command that only mentions a path, and
  the extractor's accept/reject matrix; the `guard-check`,
  `autonomy-check` and `wt-check` fixtures run the guards end to end.
- **The machines and the indexed repos now say the same thing.**
  Per-repo `AGENTS.md` blocks written by `gitnexus analyze` order
  graph-first reconnaissance, and the machine-level instructions
  (`~/.config/opencode/AGENTS.md`) wire the `gitnexus` MCP server and
  add the anti-repeat rule: a file read twice is a loop, not research.

## Lessons

- A guard that only refuses teaches the loop. The refusal must end the
  turn and hand the next step an instruction, or the model pays nothing
  for repeating.
- A blocked call is not "no action". Two guards that answer each
  other's signal can amplify into turn churn; define which guard owns
  which stop condition.
- Byte-exact dedup misses windowed re-reads. Count per resource, not
  per call.
- A tool whose description does not mark its required arguments is a
  tool the model cannot call correctly the first time — the schema is
  part of the prompt.
- "Read every file one by one" is not reconnaissance. Grep the corpus,
  read each file once, consolidate; the graph answers code questions
  before any window is opened.
- An approval policy of `never` is part of the root cause when a run
  can burn 3.5 hours without a user-visible checkpoint.