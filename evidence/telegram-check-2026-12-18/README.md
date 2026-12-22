# Telegram check · 2026-12-18

A separate recording on the same local OpenClaw Gateway, with the optional
Telegram relay switched on for this dinner only (`eve-tg1`). It is not part of
`../recorded-run-2026-12-17-b/` or `../context-check-2026-12-17/`, and nothing
is merged with them. Synthetic data. The dashboard frames replay without a
model, account or Gateway:

```bash
node scripts/dashboard.ts --recorded evidence/telegram-check-2026-12-18 --port 18952
```

**Question.** After the reorder, do only the cooks whose plan changed hear
about it on Telegram, each in their own topic, without anyone opening the
dashboard?

**Destination.** A private Telegram forum group made for this test, with one
human account and the bot, and three topics: Alex, Bea, Lee. Every member can
see every topic, so this shows which topic each message landed in. It does not
show private delivery, reading or a silent phone. The Telegram channel was
configured for outbound use only: inbound DMs and group messages were dropped
by policy, the `vigilia` agent had no messaging tool, and the native wake ran
with `--no-deliver`. No chat or topic id, token or account name is kept here.

**Inputs.** WebChat, exactly as sent: `inputs/1-setup-chat.txt`; one setup
answer, `inputs/2-setup-answer.txt` ("Alex handles the roast.", because the
agent asked who takes the roast out; the context check had asked about Bea
instead); then `inputs/3-jo.txt` and `inputs/4-luca.txt`, with the same bodies
as the context check: `[19:15] Jo: I'm 20 minutes late.` and
`[19:16] Luca: I'm 20 minutes late.` The agent drafted the same plan as before:
tart 19:25, rolls 19:45, sauce 19:46, table 19:30, dinner 20:00.

| Dinner clock | Input | Local cards | Telegram |
|---|---|---|---|
| 19:10 | Host view: confirm | First cards for the host, Alex, Bea, Lee | 0 (first instructions are not relayed) |
| 19:15 | WebChat: Jo | No change | 0 |
| 19:16 | WebChat: Luca | Agent reorder under standing orders: new cards for Alex and Bea; Lee unchanged | Alex 1, Bea 1, Lee 0 |
| 19:16 | Three more native wakes, "Nothing due" | No change | 0 |

Messages, built from the plan before and after the reorder:

- Alex's topic: "Alex, bake the tart at 19:40 instead of 19:25. Dinner stays at 20:00."
- Bea's topic: "Bea, bake the rolls at 19:25 instead of 19:45. Dinner stays at 20:00."

Each was claimed in `outbox.json` before the network call and recorded as
`accepted`, meaning OpenClaw's `message send` reported success (about 52 s
per call, the CLI's own start-up included). That is the channel's
confirmation, not proof that anyone read them. Looking at the group
afterwards, the test account saw one message in the Alex topic, one in Bea and
none in Lee, with the texts above. The relay was switched off
right after the check; the Telegram channel too.

**Files.** `frames/` (26 dashboard frames, as recorded), `inputs/`,
`replies/` (the agent's WebChat replies, session id removed),
`plugin-log-excerpt.jsonl` (tool, hook and relay lines for this dinner, tool
call ids removed), `outbox.json` (the relay's ledger: recipient, plan
revision, text, status, times).

**Test harness, labelled.** The dinner clock (19:10, 19:15, 19:16) and the
host's confirmation were set on the dashboard's private host view by
`scripts/host-action.mjs`.
