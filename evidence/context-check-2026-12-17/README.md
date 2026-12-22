# Context check · 2026-12-17

A separate, short recording on the same local OpenClaw Gateway. It is not part
of the full evening in `../recorded-run-2026-12-17-b/` and is not merged with
it. Synthetic data. Replay it, no model or account needed:

```bash
npm run replay:context      # or: node scripts/dashboard.ts --recorded evidence/context-check-2026-12-17 --port 18951
```

**Question.** Two guests send the same words. Does the agent use what it
learned from the setup chat to tell which one matters for the kitchen?

**Setup.** Dinner `eve-ctx1`, the same agreements and starting times as the
full evening, except that Luca, not Sam, brings the unbaked tart. Jo brings
nothing. Both are due at 19:20. The setup chat is `inputs/1-setup-chat.txt`.
The agent first asked when Bea would be in the kitchen (`draft_dinner`
refused to plan without it; see `replies/01-setup.txt`). It got one setup answer,
`inputs/2-setup-answer.txt` ("Bea is already here in the kitchen."), and
drafted the same plan as the full evening: tart 19:25, rolls 19:45, sauce
19:46, table 19:30, dinner 20:00, dinner clock starting at 18:00.

**Turns after the setup.** After the host confirmed at 19:10 and a native wake
delivered the four first cards, two separate WebChat turns sent exactly
these lines, with nothing about the tart or the plan:

- `inputs/3-jo.txt`: `[19:15] Jo: I'm 20 minutes late.`
- `inputs/4-luca.txt`: `[19:16] Luca: I'm 20 minutes late.`

Each turn also named the dinner id (`New message in the dinner chat (dinner
eve-ctx1):`), as in the full evening.

**Outcome.**

| Dinner clock | Input | Outcome |
|---|---|---|
| 18:00 | WebChat: setup chat, then one setup answer | Draft as above |
| 19:10 | Host view: confirm | Plan revision 1. A native wake delivered cards to the host, Alex, Bea and Lee |
| 19:15 | WebChat: Jo | Fact recorded (Jo 20 minutes late). No plan change, no card |
| 19:16 | WebChat: Luca | Fact recorded (Luca 20 minutes late). The agent committed the standing-order reorder: rolls 19:25–19:40, tart 19:40–20:00. Dinner stays at 20:00. New cards for Alex and Bea only; Lee's card unchanged |

Both facts carry the same quote, "I'm 20 minutes late." No hook blocked any
call in this recording. The check stopped after the second card delivery, as
planned: no reminders, rolls, sauce or host choice.

**Files.** `frames/` (19 dashboard frames, as recorded), `inputs/` (the
messages exactly as sent), `replies/` (the agent's WebChat replies, session id
removed), `plugin-log-excerpt.jsonl` (the plugin's log lines for this dinner:
time, tool, result, hook trigger; tool call ids removed).

**Test harness, labelled.** The dinner clock (19:10, 19:15, 19:16) and the
host's confirmation were set on the dashboard's private host view by
`scripts/host-action.mjs`. Cards are local files. The native wake job was
removed and the Gateway stopped after the check.
