# Recorded run · 2026-12-17 (b)

A full evening on a real local OpenClaw Gateway, with the current engine.
Synthetic dinner data. Replay it, no model or account needed:

```bash
npm run replay:recorded     # or: node scripts/dashboard.ts --recorded evidence/recorded-run-2026-12-17-b
```

`frames/` holds the dashboard's read-only projection: 52 files, saved each time
it changed while the dashboard followed the plugin's store (`--record`). They
are kept exactly as recorded and carry no secrets, session ids, consent tokens
or file paths. Two files were added beside them later, without touching them:

- `chapters.json`: the chapter index the replay opens with (frames 8, 11, 19,
  21, 25, 33, 40, 44, 47, 52). The replay opens on frame 8.
- `log-excerpt.jsonl`: the two blocked `before_tool_call` entries of the
  plugin log for this dinner, sanitized (no ids, no paths). The replay uses
  it only to show the logged reason next to the matching blocked entries.

**Runtime.** OpenClaw 2026.12.14, Node 24.22.2, Windows 11, Gateway on
loopback only, isolated profile. Agent `vigilia`, model
`anthropic/claude-sonnet-5-5` through OpenClaw's `claude-cli` runtime.

**Real.** Six chat turns went through the Gateway's own WebChat (Control UI,
headless Chrome): the pasted chat, Jo, Sam, "rolls are in", "+10 minutes",
"sauce not started". The agent extracted the dinner in one turn, with its own
ids and labels and the dinner clock starting at 18:00 (frame 1). It committed
the standing-order reorder for Sam itself and explained options A and B. Wakes
came from a native OpenClaw automation (every minute, isolated session, no
prompt). "Plugin calls observed" in each frame comes from the plugin's own log
inside the Gateway process; its times are the computer's clock, not the
dinner clock.

| Dinner clock | Input | Outcome |
|---|---|---|
| 18:00 | WebChat: pasted chat | Draft: tart 19:25, rolls 19:45, sauce 19:46, table 19:30, dinner 20:00 |
| 19:10 | Host view: confirm | Plan revision 1. The next native wake delivered the first cards: host, Alex, Bea, Lee |
| 19:15 | WebChat: "Running 20 minutes late, sorry!" (Jo) | Fact recorded. No plan change, no card |
| 19:16 | WebChat: "Stuck in traffic, I'm 20 minutes late. The tart is with me." (Sam) | The agent committed the reorder: rolls 19:25–19:40, tart 19:40–20:00. Only Alex and Bea got new instructions after Sam's delay |
| 19:16 | (none) | `before_tool_call` blocked two `deliver_cue` attempts from a scheduled wake (computer time 22:45:14 and 22:45:15). Logged reason: "Stale instruction: prepared for plan revision 1, current revision is 2." The log does not say who they were for |
| 19:25 | Native wake | Reminder to Bea: rolls now |
| 19:25 | WebChat: "Rolls are in the oven." (Bea) | Start recorded; Bea's card marks them under way (progress, not a plan change) |
| 19:30 | Native wake | Reminder to Lee: set the table. Lee's plan never changed |
| 19:32 | WebChat: "The rolls need another 10 minutes." (Bea) | Host choice: A, everything at 20:10, or B, dinner at 20:00 and tart at 20:10 if the sauce starts by 19:40. Tart and sauce on hold |
| 19:41 | Native wake | Question to Bea: has the sauce started? |
| 19:41 | Host view: choose B (harness probe) | Refused: status unknown |
| 19:41 | WebChat: "I haven't started the sauce yet." (Bea) | B withdrawn; the plan is still revision 2 and 20:10 is only proposed |
| 19:41 | Host view: approve A | Plan revision 3. The next native wake changed three local cards: host, Alex and Bea |

Plan updates and reminders are different things here. Plan updates after the
first cards: Alex and Bea at 19:16 (Sam); the host, Alex and Bea at 19:32 (the
choice, with tasks on hold); the host at 19:41 (B withdrawn); then the host,
Alex and Bea at 19:41 (A). Reminders and questions: Bea at 19:25, Lee at 19:30,
Bea at 19:41.

**Counts.** Over the evening the plugin log shows 17 `due_actions`, 17
`deliver_cue`, 5 `preview_change`, 1 `commit_change` and 1 `draft_dinner`.
The 12 "cron" and 8 "user" figures count hook invocations, not wakes or
messages.

**Test harness, labelled.** The dinner clock was simulated and set on the
dashboard's private host view by `scripts/host-action.mjs`, which also made
the host's clicks (confirm, the refused B probe, A). Cards are local files;
nothing was sent on Telegram or any other channel. The two blocked attempts
happened on their own (a wake racing the chat turn); no stale action was
injected.

An earlier attempt (`eve-run3`) stopped at the first turn on a provider usage
limit; it produced no plan. A separate, shorter check of context
(`../context-check-2026-12-17/`) is its own recording, not part of this
evening.
