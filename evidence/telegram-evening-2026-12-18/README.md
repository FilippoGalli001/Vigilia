# Telegram evening · 2026-12-18

One dinner (`eve-tg2`) coordinated after the setup through a private Telegram
forum group, on the local OpenClaw Gateway: the cooks' messages came in through
OpenClaw's native Telegram channel, routed to the `vigilia` agent and bound to
this dinner; the plugin's relay posted the changes in each cook's topic. It is
separate from `../telegram-check-2026-12-18/` (outbound only, `eve-tg1`) and
from the two replays; nothing is merged with them. Synthetic data. The frames
replay without a model, account or Gateway:

```bash
node scripts/dashboard.ts --recorded evidence/telegram-evening-2026-12-18 --port 18953
```

**Question.** After the setup, can the dinner run from the group chat alone,
with a question born from a wake landing in Bea's topic, Bea's answer there
withdrawing option B, and the host still the only one who can choose A?

**Destination and limits.** A private forum group made for this test, with one
human account and the bot, topics General, Alex, Bea and Lee. One account
typed every cook's line, so a name in a message is a role, not an identity.
Every member sees every topic: this shows which topic each message landed in,
not private delivery or reading. Channel settings: DMs disabled, group
allowlist with one chat and one sender id, mention required, the `vigilia`
agent on General and the cook topics, streaming off, no reactions, no history.
The plugin bound the input to this dinner (`inbound`), filled in `dinnerId`,
refused drafting from chat, and let only relay texts it had claimed reach
Telegram. The relay was capped at 7 sends, counted from the ledger before each
claim. No chat, topic, sender or session id, token or bot name is kept here.

**Inputs.** Setup in WebChat: `inputs/1-setup-chat.txt` (no clarifying
question was needed; the agent's reply is `replies/01-setup.txt`). Then
Telegram, `inputs/2-…` to `inputs/8-…`: each body is the quote the agent
recorded with the fact, the mention written as `@bot`.

| Dinner clock | Input (topic) | What happened | Telegram from the bot |
|---|---|---|---|
| 19:10 | Host view: confirm | First cards for the host, Alex, Bea, Lee | 0 (first instructions are not relayed) |
| 19:15 | Jo (General) | Delay recorded, plan unchanged | 0 |
| 19:16 | Sam (General) | Standing-order reorder, revision 2 | Alex 1, Bea 1 |
| 19:20 | Alex, roast out (General; the script said the Alex topic) | `done` recorded for the roast | 0 |
| 19:25 | Native wake, then Bea (Bea) | Local reminder to Bea; rolls `started` | 0 |
| 19:30 | Native wake | Local reminder to Lee | 0 |
| 19:32 | Bea, rolls need 10 more minutes (Bea) | Host choice A/B opened; tart and sauce on hold | Alex 1, Bea 1 (holds) |
| 19:41 | Native wake, no prompt | Question to Bea about the sauce | Bea 1 |
| 19:41 | Bea, sauce not started (Bea) | `not_started` recorded, B withdrawn, A still open | 0 |
| 19:41 | "Host: approve A." (General) | Read only; nothing recorded, plan unchanged | 0 |
| 19:41 | Host view: choose A | Revision 3 by the host console; next wake | Alex 1, Bea 1 |
| 19:50–20:00 | Three native wakes | Local reminders; two new start questions | 0 (send limit reached) |

Messages, as in `outbox.json`:

1. Alex: "Alex, bake Sam's tart at 19:40 instead of 19:25. Dinner stays at 20:00."
2. Bea: "Bea, bake rolls at 19:25 instead of 19:45. Dinner stays at 20:00."
3. Alex: "Alex, don't start "Bake Sam's tart" yet: it's on hold until the host decides."
4. Bea: "Bea, don't start "Gravy-style sauce" yet: it's on hold until the host decides."
5. Bea: "Bea, has "Gravy-style sauce" started? Reply here: "started" or "not started"."
6. Alex: "Alex, the hold on "Bake Sam's tart" is lifted: start it at 19:50. Dinner moves to 20:10."
7. Bea: "Bea, the hold on "Gravy-style sauce" is lifted: start it at 19:55. Dinner moves to 20:10."

The task names are the agent's own from the setup ("Sam's tart", "rolls",
"Gravy-style sauce"), so the wording differs a little from the script; times
and recipients are as planned. Looking at the group, the test account saw
each message in the topic listed, the question in Bea's topic only, nothing
from the bot in Lee's topic or in General, and no other bot message.

**Outcomes, kept apart.**

- *Accepted* (OpenClaw's answer gave a message id, the requested chat and the
  requested topic): messages 3–7.
- *Uncertain*: messages 1–2, `not a Telegram send result (exit 0)`. The CLI had
  handed both to the Gateway's Telegram plugin, an answer shape the relay did
  not yet read. The relay was switched off, the reader fixed and tested, the
  Gateway restarted, the relay switched back on. The two entries stay
  uncertain in the ledger; they were not resent and still count toward the cap.
- *Seen by the test account*: all seven, each in its topic; Lee and General empty.
- Each send took 41–50 s from claim to answer; that is the CLI run, its
  start-up included, not a measure of the bot's latency.
- *Not sent*: two start questions after 19:50 (Alex about the tart, Bea about
  the sauce). The relay chose them, as the engine asked them, and the cap of 7
  stopped them before the claim. They are on the local cards.
- The agent's own text replies to the group were dropped by the plugin's guard
  (14 payloads, `reply_payload_sending`); none reached Telegram.

**Files.** `frames/` (96 dashboard frames, as recorded), `inputs/`,
`replies/` (session id removed), `plugin-log-excerpt.jsonl` (tool, hook,
inbound, outbound and relay lines from this run; tool call ids removed),
`outbox.json` (the relay ledger: recipient, plan revision, text, status,
times).

**Test harness, labelled.** The dinner clock and the host's two clicks
(confirm, choose A) were set on the dashboard's private host view by
`scripts/host-action.mjs`. The wakes are an OpenClaw cron job, every minute,
with no delivery of its own.
