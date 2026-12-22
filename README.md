# Vigilia

*Paste the dinner chat. OpenClaw keeps the kitchen on schedule, updates only the
cooks whose plans change, and asks you to choose while you still have a choice.*

An OpenClaw plugin, agent and skill. The agent turns a pasted group chat into a
plan, records late guests and kitchen updates as facts, reorders on its own only
when course times and cooks stay the same, and otherwise offers the host
options with deadlines. Instructions land on local task cards, rechecked at
delivery. Everything here uses synthetic data.

## Start here: one dinner run from a Telegram group

**Replay in one command.** From this repository, use Node 24.22.1 or later in
the 24.x line, or Node 26.12.1 or later. Check `node -v` first.
The replay and static demo commands below work without `npm install`.
Run one server at a time and stop it with Ctrl+C.

In the replay, compare Jo and Sam in chapters 2 and 3. In the static demo,
open [Try a delay at 20 minutes](http://127.0.0.1:18970/vigilia/?mode=delay&late=20)
after starting the static server. Click **+1 min**. Who decides now?

`evidence/telegram-evening-2026-12-18/` is the main recorded run. On a local OpenClaw Gateway (2026.12.14),
after a WebChat setup, seven messages typed in a private Telegram forum group
drove one dinner (`eve-tg2`): Sam's late tart reordered the oven within the
standing orders, a wake's question reached Bea's topic, her answer withdrew
option B, "Host: approve A." typed in the chat changed nothing, and the host
chose A on the private host view. The relay posted only what each cook had to
do, in their own topic.

```bash
npm run replay:evening   # http://127.0.0.1:18953/ · the 96 saved frames, 13 chapters, no model, account or Gateway
npm run demo:build       # the same run as one static page, with the Telegram transcript and a delay experiment
npm run demo:serve       # http://127.0.0.1:18970/vigilia/ · plain file server, loopback only
```

What was real and what was not:

- One person played every role (Jo, Sam, Alex, Bea, the host) in a private
  group made for the test, where every member sees every topic. A name in a
  message is a role, not an identity; seeing a message in a topic is not
  proof of private delivery or that anyone read it.
- The dinner was set up in WebChat. The dinner clock and the host's two
  clicks (confirm, choose A) came from a local test harness on the host view.
- Same dinner throughout, with one Gateway restart: after the first two relay
  outcomes came back uncertain, the relay was switched off, its answer reader
  fixed and the Gateway restarted.
- Seven bot messages, all seen by the test account in the expected topics:
  three for Alex, four for Bea, none in Lee's topic or in General. Five were
  confirmed by OpenClaw's answer (message id, chat and topic); two stayed
  uncertain and were not resent. The send cap of seven stopped two later
  questions (frames 88–96, after the finale).
- The plugin has changed since (a stricter outbound guard, below). The run on
  Telegram is the one of 2026-12-18; the new version was checked offline only.

Where to look: the run's [README](evidence/telegram-evening-2026-12-18/README.md) (inputs, steps, what was
simulated), [`inputs/`](evidence/telegram-evening-2026-12-18/inputs/) (every message as typed),
[`outbox.json`](evidence/telegram-evening-2026-12-18/outbox.json) (the relay's ledger),
[`plugin-log-excerpt.jsonl`](evidence/telegram-evening-2026-12-18/plugin-log-excerpt.jsonl) (sanitized),
[`frames/`](evidence/telegram-evening-2026-12-18/frames/). The code: [`src/inbound.ts`](src/inbound.ts)
(binding and guard), [`src/relay.ts`](src/relay.ts) (claims and sends),
[`src/options.ts`](src/options.ts) and [`src/solver.ts`](src/solver.ts)
(the decision), [`demo/eve-tg2.story.json`](demo/eve-tg2.story.json)
(chapters and transcript, kept apart from the frames).

## Layout

| Path | What it is |
|---|---|
| `index.ts`, `openclaw.plugin.json` | Plugin entry: six tools, a `before_tool_call` guard, the optional Telegram switches |
| `src/solver.ts` | Deterministic scheduler over data (people, items, resources, tasks, courses, preferences) |
| `src/engine.ts` | Facts, proposals, standing orders, host consent, due actions, delivery |
| `src/store.ts` | File store: serialized writes, cross-process lock, monotone versions, cards, board |
| `src/scenario.ts` | `solve(input)` adapter for the external scheduling check; `delayOutcome()` for the delay experiment |
| `skills/vigilia/SKILL.md` | Extraction and relay rules for the agent |
| `agent/` | Workspace files for the `vigilia` agent |
| `scripts/dashboard.ts`, `web/` | Dashboard: read-only page at `/`, private host view at `/<secret>/` (the way to approve), replays |
| `scripts/host-console.ts` | Older host-only page, same consent rules; kept for the plain HTML board |
| `scripts/replay.ts` | Local replay of the example evening, no OpenClaw |
| `evidence/` | Recorded runs on a real local Gateway, with what was simulated: run b (full evening) and a separate context check |
| `src/projection.ts`, `src/present.ts`, `src/chapters.ts` | Read-only projection; wording and display names derived from it; replay chapters |
| `src/relay.ts` | Optional Telegram relay to the cooks' topics through OpenClaw's message CLI (off by default) |
| `src/inbound.ts` | Optional binding of one Telegram group to one dinner, and the guard that lets only relay messages out (off by default) |
| `src/options.ts` | The decision after a change: nothing, a reorder within the standing orders, or options for the host |
| `demo/`, `scripts/build-demo.ts` | Static page of the Telegram evening and the delay experiment, built into `dist/demo/` |

Tools: `draft_dinner`, `read_dinner`, `preview_change`, `commit_change`,
`due_actions`, `deliver_cue`.

## Check without OpenClaw

Node 24.22.1+ (or 26.12.1+).

```bash
npm ci
npm run check      # TypeScript, no emit
npm test           # engine, store, tool and state-transition tests with a controlled clock
npm run replay     # LOCAL REPLAY of the example evening (add -- --choose B)
```

## Dashboard

Browser checks use Playwright Core with an installed Chrome browser.
Set `CHROME_PATH` to its executable if Chrome is outside the default Windows location.

```bash
npm run demo        # LOCAL SIMULATION: prints a read-only URL (/) and a private host URL
npm run ui:check    # Playwright + local Chrome: double click, stale consent, read-only, resize, screenshots
node scripts/dashboard.ts --data <dataDir> --dinner <id> --source openclaw --record <dir>   # follow a real run
```

`/` is read-only (no secrets, no write routes). The host view adds consent
buttons (token bound to draft, proposal, option and facts revision; single
use) and a separate test-clock and scene section. The page polls a minimal
projection (`src/projection.ts`) with ETags; no scheduling runs in the browser.
`src/present.ts` turns that projection into the page's short sentences and
display names; it reads only the projection, so a saved frame and a live view
are worded the same way and frames are never rewritten.

### Replay a recorded run (no model, no account, no Gateway)

```bash
npm run replay:recorded    # http://127.0.0.1:18950/ · the full evening on OpenClaw, by chapter
npm run replay:context     # http://127.0.0.1:18951/ · the separate context check (Jo and Luca)
npm run replay:check       # Playwright: chapters, links, play/pause, last chapter, sizes, layout
```

`npm run replay:evening` replays the Telegram evening with the chapters of
`demo/eve-tg2.story.json` (`--chapters <file>`); its frames are untouched.

A replay opens on its first chapter, the confirmed plan before anyone is late,
and never on the outcome. Restart, Previous, Play/Pause and Next move between
chapters (arrow keys too); Play stops on the last one. Titles of chapters not
yet reached stay hidden. "All frames" steps through every saved frame for
inspection (Shift+arrow keys); some frames are moments between two steps.
Links: `?chapter=4`, `?frame=24`, `?dwell=4` (seconds per chapter while
playing, 2–30), `?play=1`, `?motion=reduced`. Anything else is refused and
the replay opens at the start. Chapters come from `chapters.json` next to the
frames when present, otherwise they are derived from the frames. A sanitized
`log-excerpt.jsonl`, when present, only adds the logged reason to blocked
attempts that match a frame exactly.

### Static page (one folder, any static host)

```bash
npm run demo:build   # node scripts/build-demo.ts --out dist/demo
npm run demo:serve   # node scripts/serve-static.mjs --dir dist/demo --base /vigilia/ --port 18970
npm run demo:check   # Playwright on a copy of dist/demo outside the project: 1440×900, 1280×720, 390 px touch,
                     # text and geometry (first screen, nothing cut, covered or overlapping)
```

`dist/demo/` is the whole site: `index.html`, the dashboard's `app.js` and
`style.css`, `demo.js`, `demo.css`, `data/run.json` (the 96 frames as the
replay presents them), `data/story.json` (each chapter's typed input, a short
summary with its details, and the relay lines, resolved from `inputs/` and
`outbox.json` and checked against the frames) and `engine/` (`src/scenario.ts`, `options.ts`, `solver.ts`,
`clock.ts`, `model.ts` with types stripped). All paths are relative, so it
works under any sub-path, such as a GitHub Pages project site. No server code,
account, host URL, tracking, storage or external request; a strict CSP. The
build refuses to write outside a folder it made, fails on anything shaped like
a chat id, topic link, token, session key or host URL, and writes
`build.json` (sizes and SHA-256 of every file). Publish only that folder,
never the repository.

**Watch the real run** is the replay above, with the Telegram transcript next
to the scene: the message typed in the group (or the host console action, or
the wake), one sentence on what happened at that dinner-clock time, then the
relay lines it posted and their transport outcome. Plan revisions, CLI timings
and how the test account typed each line are folded under Details. Chapter
buttons show only number and time (the current title is written once, above
them); a link from the transcript leads to the cook cards and back without
changing chapter.
**Try a delay** asks "How late can Sam be before dinner has to change?": the
slider (0–30 minutes, ±1) runs `delayOutcome()` in the browser, which calls
`decideChange()` and the solver the plugin uses. From the confirmed plan at
19:16: up to 5 minutes nothing changes; from 6 the rolls go before the tart
and dinner stays at 20:00 (20 is the recorded run); from 21 the host must
choose between moving dinner (A) or serving the tart later (B). OpenClaw is
not running there: no agent, wake, consent or message.

## Run with OpenClaw

Tested with OpenClaw 2026.12.14. Use a separate state directory so nothing
touches an existing profile. The example uses Bash, the OpenClaw CLI and an
authenticated Claude CLI. Replace paths with absolute paths and start in
the repository root. Create a fresh test workspace. Save the JSON5 block
below as `vigilia.patch.json5` before running the commands. Keep your
real configuration, credentials and runtime data outside this repository.
Use the same dinner ID (`christmas-eve`) in WebChat, the dashboard,
the scheduled job and any optional Telegram settings.

```bash
export OPENCLAW_STATE_DIR=/path/to/test-state
export OPENCLAW_CONFIG_PATH=$OPENCLAW_STATE_DIR/openclaw.json
openclaw onboard --non-interactive --accept-risk --mode local --auth-choice anthropic-cli \
  --gateway-bind loopback --gateway-auth token --skip-daemon --skip-channels \
  --workspace /path/to/test-workspace --agent-name Vigilia
cp agent/*.md /path/to/test-workspace/ && rm -f /path/to/test-workspace/BOOTSTRAP.md
openclaw config patch --file vigilia.patch.json5
openclaw gateway run --bind loopback
```

`vigilia.patch.json5`:

```json5
{
  plugins: {
    load: { paths: ["/path/to/vigilia"] },
    entries: { vigilia: { enabled: true, config: { dataDir: "/path/to/vigilia-data" } } },
  },
  agents: { entries: { vigilia: { tools: { allow: ["vigilia", "read"] } } } },
}
```

Keep the Gateway running. **Repeat both exports above in each additional
terminal before using OpenClaw** so the dashboard and cron job use the
isolated profile. Run the first command in a second terminal and the
remaining commands in a third. Create the scheduled job once and retain
its ID to remove it after testing. Select the `vigilia` agent in WebChat.
For the same inputs as the film, copy the [recorded setup chat](evidence/telegram-evening-2026-12-18/inputs/1-setup-chat.txt)
into WebChat, changing `eve-tg2` to `christmas-eve` on the first line.
Check the proposed times and assignments before confirming. The model
may ask follow-up questions or use different task IDs.

```bash
node scripts/dashboard.ts --data /path/to/vigilia-data --dinner christmas-eve --source openclaw
                                                                 # prints the read-only URL and the private host URL
openclaw cron add --name vigilia-watch --every 1m --agent vigilia --session isolated --no-deliver \
  --message "Automated wake for dinner christmas-eve (no human message). Call due_actions, then deliver_cue once for each returned action with its exact actionId and planRevision. Reply with one line per delivery, or 'Nothing due.'"
openclaw dashboard
```

The host confirms the draft and chooses options only on the private host URL
(`/<secret>/`, new at every launch). The dinner clock is simulated and set in
the host view's Test controls. `scripts/host-console.ts --data <dir>` is an
older host page with the same consent rules. Cards are written to
`<dataDir>/christmas-eve/cards/` and `board.html`. They are local files, not
messages.

If `npm test` fails with `spawn EPERM` in a restricted shell, run the same
files in one process: `node --test --test-isolation=none test/*.test.ts`.

## Optional: Telegram for one dinner (off by default)

Two separate switches in the private plugin config, both off unless enabled
for one named dinner. Nothing in the chat can turn them on, pick a dinner, a
destination or a recipient, or stand in for the host's consent.

### Out: tell the cooks in their own topics (`relay`)

After `deliver_cue` updates a cook's local card, the plugin compares that card
with the cook's previous one, task by task, and posts one short line to the
cook's own topic of a private Telegram forum group when something they must do
changed:

| Event | Example |
|---|---|
| A planned task moved | "Alex, bake the tart at 19:40 instead of 19:25. Dinner stays at 20:00." |
| A task put on hold, also in the same revision as a move | "Bea, don't start "Make the sauce" yet: it's on hold until the host decides." |
| A hold lifted, for example after the host's choice | "Alex, the hold on "Bake the tart" is lifted: start it at 19:50. Dinner moves to 20:10." |
| A status question still unanswered | "Bea, has "Make the sauce" started? Reply here: "started" or "not started"." |

Recipients and words come from the engine's data (the cards' task snapshots
and course times), never from names or from the model. Nothing else is
posted: no first plan, no host messages, no proposals, no progress (started,
done), no reminders, nothing for time passing or for another cook's task. A
question is dropped once its answer is recorded, and a card replaced by a
later one is not posted. The local cards keep working as before, and the
dashboard, demo, replays and tests never post anything.

```json5
{
  plugins: { entries: { vigilia: { config: { relay: {
    enabled: true, dinnerId: "christmas-eve", channel: "telegram",
    chatId: "<private group id>", topics: { alex: "<topic id>", bea: "<topic id>", lee: "<topic id>" },
    maxSends: 7,     // optional: most messages ever claimed for this dinner, counted on disk
    // dryRun: true  // asks OpenClaw for a dry run: nothing is sent
  } } } } },
}
```

Settings with a missing, duplicate or General topic (id 1), an unknown key or
a cook who is not at the dinner keep the relay off or silent; there is no
fallback topic.

How a message goes out (`src/relay.ts`): under the store lock the plugin
rechecks that the plan revision is current, the card is still the latest (or
the question still open), the change still holds in the live state, the cook
has a topic and the send limit is not reached. It records a claim in
`outbox.json` keyed by dinner, plan revision, cook and action, releases the
lock, and runs OpenClaw's own `openclaw message send --target
<chat>:topic:<topic> --json` with separate arguments and no shell. The
outcome is `accepted` only with positive evidence (a clean exit, OpenClaw's
Telegram send result for the requested topic, a platform message id, and no
sign of failure at any level of the answer), `failed` (OpenClaw reported
`failed` or `suppressed` with nothing sent), `uncertain` (timeout, crash, or
any missing, contradictory or malformed answer) or `dry-run`. A claim is never
sent again automatically, after a timeout, an error or a restart: at most once
per claim, not exactly once. The plugin log records statuses and reasons
without chat or topic ids.

### In: reports from the group (`inbound`)

Routing and the sender check belong to OpenClaw's own Telegram channel: one
allowlisted group whose topics route to the `vigilia` agent, one allowed user
id, direct messages disabled, a mention required, no streaming preview, no
acknowledgement reaction and no automatic group history:

```json5
{
  channels: { telegram: {
    enabled: true, tokenFile: "/path/to/private/bot-token",
    dmPolicy: "disabled", groupPolicy: "allowlist", groupAllowFrom: ["<your user id>"],
    groups: { "<private group id>": { requireMention: true, topics: {
      "1": { agentId: "vigilia" }, "<alex topic>": { agentId: "vigilia" }, "<bea topic>": { agentId: "vigilia" }, "<lee topic>": { agentId: "vigilia" },
    } } },
    streaming: { mode: "off" }, ackReaction: "", historyLimit: 0,
  } },
  plugins: { entries: { vigilia: { config: { inbound: {
    enabled: true, dinnerId: "christmas-eve", chatId: "<private group id>", senderId: "<your user id>",
  } } } } },
}
```

On top of that, the plugin (`src/inbound.ts`) checks every Vigilia tool call
made in a Telegram turn: it reads the session key field by field
(`agent:<id>:telegram:group:<chat>[:topic:<n>]`) and compares the group as a
whole integer, so an id with a digit more or less is another group; it acts
only on the bound dinner (a call naming another one is refused), only from the
bound group and, when OpenClaw reports the sender, only from the bound user;
`draft_dinner` is refused; a de-duplication key that holds the chat id is
stored with "group" instead. The model has no messaging tool. "Approve A" in
the chat records nothing: host choices are made only on the host's private
console.

While either switch is on, two hooks guard what is bound for Telegram (other
channels are left alone). In OpenClaw 2026.12.14 the relay's `openclaw message
send` reaches `message_sending` with the target and thread and no session;
an agent's reply in a turn carries its session and also passes through
`reply_payload_sending`.

- `message_sending` lets a message through only if it has no turn session,
  its address is the bound group as a whole integer with a topic other than
  General (`<chat>:topic:<n>`, `<chat>:<n>` or a separate thread id, with or
  without OpenClaw's `telegram:` and `group:` prefixes, and a thread id that
  agrees), and an open claim in the relay's ledger names the same dinner,
  group, topic and text. Repeating a claim's words is not enough, and a claim
  stored as text only counts for nothing. An ambiguous address, General, or a
  missing or different topic is refused.
- `reply_payload_sending` cancels every reply bound for Telegram.

So model replies and error notices never reach the group. These rules were
tightened after the recorded runs, with offline tests on the address forms
above (`test/inbound.test.ts`); they have not been run again on Telegram.

A name in a message ("Bea: the rolls are in") is the character the person is
playing, a claim and not an identity. In a forum group all members see every
topic: a test with one account shows which topic each message landed in, not
private delivery or that anyone read it.

### Recorded proof

`evidence/telegram-check-2026-12-18/` is a real run of the outbound relay on a
local Gateway (dinner `eve-tg1`): after the reorder, OpenClaw accepted one
message for Alex and one for Bea, none for Lee, and the test account saw them
in those topics. Its README lists inputs, frames, the sanitized log, the
ledger and what was simulated. Replay it from a clone with
`node scripts/dashboard.ts --recorded evidence/telegram-check-2026-12-18 --port 18952`
(not in the npm package).

`evidence/telegram-evening-2026-12-18/` is a real run of both directions on a
local Gateway (dinner `eve-tg2`): after a WebChat setup, seven messages typed
in the group drove the dinner; a wake's question reached Bea's topic, her
answer withdrew option B, "approve A" in chat changed nothing, and the host
chose A on the host view. The relay posted seven messages (2 + 2 + 1 + 2): five
recorded as accepted, the first two as uncertain because of an answer shape
the relay did not yet read (reader fixed during the run, neither message resent). Its README
keeps accepted, uncertain and seen apart. Replay it with
`npm run replay:evening` (chapters from `demo/eve-tg2.story.json`) or, with
chapters derived from the frames,
`node scripts/dashboard.ts --recorded evidence/telegram-evening-2026-12-18 --port 18953`.

## Repository and npm package

| | Repository | `npm pack` |
|---|---|---|
| Plugin, skill, agent, data, scripts, web, demo, README | yes | yes |
| `evidence/telegram-evening-2026-12-18/` (the main run: replay and static page) | yes | yes |
| `evidence/recorded-run-2026-12-17-b/`, `evidence/context-check-2026-12-17/` (the two earlier replays) | yes | yes |
| `evidence/telegram-check-2026-12-18/` (outbound check, `eve-tg1`) | yes | no, deliberately: the package carries only what its replays need |
| `test/`, `tsconfig.json` | yes | no |
| `dist/` (the built static page), `node_modules/`, `.runtime/`, logs | no | no |

The package list is the `files` field of `package.json`; check it with
`npm pack --dry-run`.

## What the engine guarantees

- Host consent is bound to the exact draft, proposal, option and facts
  revision, is single use, and is rechecked under the store lock.
- A plan that can no longer run puts only the affected tasks on hold, tells
  the host, and refuses cues computed before the change. A later fact that
  makes the plan work again releases the hold.
- Equipment busy with a started task stays busy until it ends, plus the
  resource's `changeover` when the next job needs a different setting.
- A repeated message is a receipt: nothing is applied or proposed again.
- A different start time for a started task is a question, never an
  overwrite; a confirmed correction names the fact it replaces.
- Card updates are identified by transition, cues by who starts what and when.

## Limits

- The host view proves access to a loopback page, not who clicked. Chat
  messages carry claimed authors only; nothing here authenticates a guest.
- The recorded evening covers one menu; the engine itself takes any
  tasks, cooks and constraints as data. Durations are planning assumptions.
- Extraction quality depends on the model; the host confirms the summary and
  dependencies before anything is planned.
