// Builds the static demo into one folder, servable as plain files from any
// path (a GitHub Pages project site included). Repeatable: the same sources
// give the same bytes. No server code, host URL, credentials or network.
//
//   node scripts/build-demo.ts --out dist/demo
//
// What goes in:
// - index.html, demo.js, demo.css from demo/; app.js and style.css from web/.
// - data/run.json: the recorded run's frames, presented exactly as the
//   dashboard's replay presents them, with the chapter index of
//   demo/eve-tg2.story.json. The frames themselves are not changed.
// - data/story.json: each chapter's transcribed input, decision and relay
//   messages, resolved from the run's inputs/ and outbox.json and checked
//   against the frames.
// - engine/*.js: src/scenario.ts, options.ts, solver.ts, clock.ts and
//   model.ts with their types stripped, and the example dinner as a module.
//   The browser runs the plugin's own scheduling code; nothing is precomputed.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { stripTypeScriptTypes } from 'node:module';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readIndex } from '../src/chapters.ts';
import { present } from '../src/present.ts';
import type { DashboardView } from '../src/projection.ts';
import { sourceLabel } from '../src/projection.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { values } = parseArgs({ options: { out: { type: 'string' }, story: { type: 'string', default: 'demo/eve-tg2.story.json' } } });
if (!values.out) { console.error('Usage: node scripts/build-demo.ts --out <dir>'); process.exit(2); }
const out = resolve(root, values.out);
const MARK = '.vigilia-demo';
const fail = (msg: string): never => { console.error(`build-demo: ${msg}`); process.exit(1); };

// The output folder is wiped first, so it must be one this script made, and never a source folder.
const inside = (dir: string) => out === resolve(root, dir) || out.startsWith(resolve(root, dir) + sep);
if (out === root || ['src', 'web', 'demo', 'evidence', 'data', 'scripts', 'test', 'agent', 'skills', 'node_modules'].some(inside)) fail(`refusing to write into ${relative(root, out) || '.'}`);
if (existsSync(out)) {
  if (readdirSync(out).length && !existsSync(join(out, MARK))) fail(`${out} exists and was not made by this script`);
  rmSync(out, { recursive: true, force: true });
}
mkdirSync(join(out, 'data'), { recursive: true });
mkdirSync(join(out, 'engine'), { recursive: true });

const read = (p: string) => readFileSync(join(root, p), 'utf8');
const written: string[] = [];
const write = (p: string, text: string) => { writeFileSync(join(out, p), text); written.push(p); };

// ---------------------------------------------------------------- the recorded run

// summary: one or two short sentences shown by the scene ("{words}" marks the link to the cook cards);
// detail: the longer explanation, behind a disclosure.
interface StoryChapter { frame: number; title: string; input: { kind: string; file?: string; text?: string; aside?: string }; summary: string; detail: string; telegram?: string; relay?: string[] }
interface Story { run: string; dinner: string; chapters: StoryChapter[]; tail: { from: number; to: number; title: string; summary: string; text: string }; limits: string[] }
interface LedgerEntry { recipient: string; actionId: string; text: string; status: string; planRevision: number; claimedAt: string; settledAt?: string }

const story = JSON.parse(read(values.story!)) as Story;
const runDir = story.run;
const frameFiles = readdirSync(join(root, runDir, 'frames')).filter((f) => f.endsWith('.json')).sort();
const frames = frameFiles.map((f) => JSON.parse(read(join(runDir, 'frames', f))) as DashboardView);
const index = readIndex(story, frames);
const ledger = Object.values((JSON.parse(read(join(runDir, 'outbox.json'))) as { entries: Record<string, LedgerEntry> }).entries);
const log = read(join(runDir, 'plugin-log-excerpt.jsonl')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
const runReadme = read(join(runDir, 'README.md'));

// Presented exactly as the dashboard's replay does it.
const presented = frames.map((f) => {
  const source = { kind: f.source.kind, recorded: true };
  return present({ ...f, source: { ...source, label: sourceLabel(source) } });
});

const nameOf = (id: string) => id.charAt(0).toUpperCase() + id.slice(1);
function telegramInput(file: string) {
  const [head, line] = read(join(runDir, file)).trim().split('\n');
  const topic = /^Telegram, topic (\w+),/.exec(head ?? '')?.[1];
  const m = /^@bot (\w+): (.+)$/.exec(line ?? '');
  if (!topic || !m) fail(`${file} is not a transcribed Telegram input`);
  return { topic: topic!, role: m![1]!, said: m![2]! };
}

const chapters = story.chapters.map((c, i) => {
  const frame = frames[c.frame - 1]!;
  const clock = frame.clock.time;
  const input = c.input.kind === 'telegram' ? { kind: 'telegram', ...telegramInput(c.input.file!), ...(c.input.aside ? { aside: c.input.aside } : {}) }
    : { kind: c.input.kind, text: c.input.text ?? fail(`chapter ${i + 1}: input needs a text`) };
  // A transcribed message must be the fact the agent recorded, when it recorded one.
  if (input.kind === 'telegram' && !/approve/.test(c.input.file!)) {
    const quote = `${(input as { role: string }).role}: ${(input as { said: string }).said}`;
    if (!frame.proof.facts.some((f) => f.quote === quote)) fail(`chapter ${i + 1}: "${quote}" is not a recorded fact at frame ${c.frame}`);
  }
  const relay = (c.relay ?? []).map((id) => {
    const e = ledger.find((x) => x.actionId === id) ?? fail(`chapter ${i + 1}: ${id} is not in the ledger`);
    // Decision first, transport after: the card must already be delivered at this frame.
    if (!frame.proof.deliveries.some((d) => d.actionId === id)) fail(`chapter ${i + 1}: ${id} is not delivered at frame ${c.frame}`);
    if (!['accepted', 'uncertain'].includes(e.status)) fail(`${id}: unexpected status ${e.status}`);
    const seconds = Math.round((Date.parse(e.settledAt!) - Date.parse(e.claimedAt)) / 1000);
    return { topic: nameOf(e.recipient), recipient: e.recipient, text: e.text, status: e.status, planRevision: e.planRevision, seconds };
  });
  if (!c.summary || !c.detail) fail(`chapter ${i + 1} needs a summary and a detail`);
  if ((c.summary.match(/\{[^}]+\}/g) ?? []).length > 1) fail(`chapter ${i + 1}: one link at most in the summary`);
  return { n: i + 1, frame: c.frame, title: index.chapters[i]!.title, clock, input, summary: c.summary, detail: c.detail, ...(c.telegram ? { telegram: c.telegram } : {}), relay };
});

// Every ledger entry appears once, in the chapter of its decision.
const told = chapters.flatMap((c) => c.relay.map((r) => r.text));
if (told.length !== ledger.length || new Set(told).size !== ledger.length) fail('the chapters must cover each relay message exactly once');
if (story.tail.from <= index.chapters.at(-1)!.frame || story.tail.to !== frames.length) fail('the tail must come after the last chapter and end on the last frame');
if (log.filter((e) => e.kind === 'relay' && String(e.reason ?? '').includes('send limit')).length !== 2) fail('the tail says two questions were stopped by the send limit');
if (!/Seen by the test account\*: all seven/.test(runReadme)) fail('the run README must record that the test account saw all seven messages');

const setupChat = read(join(runDir, 'inputs', '1-setup-chat.txt')).trim();
const story0 = {
  kind: 'webchat', clock: presented[0]!.clock.time,
  input: { kind: 'webchat', text: 'The host pastes the group chat into WebChat.', chat: setupChat },
  summary: 'The agent drafts the plan. Nothing reaches a cook until the host confirms it.',
  detail: 'The draft waits for the host on the private host view.',
  telegram: 'No Telegram message yet.',
};

write('data/run.json', JSON.stringify({
  label: 'Recorded OpenClaw run · Simulated dinner clock',
  run: runDir,
  recording: { count: frames.length, open: index.open, chapters: index.chapters, chapterSource: index.source },
  frames: presented,
}));
write('data/story.json', JSON.stringify({ run: runDir, dinner: story.dinner, frames: frames.length, setup: story0, chapters, tail: story.tail, limits: story.limits }, null, 1));

// ---------------------------------------------------------------- the engine, for the browser

const ENGINE = ['scenario', 'options', 'solver', 'clock', 'model'];
for (const name of ENGINE) {
  let code = stripTypeScriptTypes(read(`src/${name}.ts`), { mode: 'strip' });
  code = code.replace(/import example from '\.\.\/data\/christmas-eve\.json' with \{ type: 'json' \};/, "import example from './christmas-eve.json.js';");
  code = code.replace(/from '\.\/(\w+)\.ts'/g, (_, m: string) => {
    if (!ENGINE.includes(m)) fail(`src/${name}.ts imports ${m}.ts, which the browser build does not ship`);
    return `from './${m}.js'`;
  });
  if (/from ['"]node:|require\(|\.ts['"]/.test(code)) fail(`src/${name}.ts still needs Node or TypeScript after stripping`);
  write(`engine/${name}.js`, `// Built from src/${name}.ts by scripts/build-demo.ts: types stripped, nothing else changed.\n${code}`);
}
write('engine/christmas-eve.json.js', `// Built from data/christmas-eve.json by scripts/build-demo.ts.\nexport default ${JSON.stringify(JSON.parse(read('data/christmas-eve.json')))};\n`);

// ---------------------------------------------------------------- the page

write('index.html', read('demo/index.html'));
write('demo.js', read('demo/demo.js'));
write('demo.css', read('demo/demo.css'));
write('app.js', read('web/app.js'));
write('style.css', read('web/style.css'));
write('.nojekyll', '');

// ---------------------------------------------------------------- what must never ship

const PRIVATE: Array<[string, RegExp]> = [
  ['a Telegram group id', /-100\d{6,}/],
  ['a Telegram topic link', /t\.me\/c\//],
  ['a bot token shape', /\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/],
  ['a Telegram session key', /:telegram:group:/],
  ['a host URL', /\/host\/[A-Za-z0-9_-]{16,}/],
  ['a tool call id', /toolCallId|toolu_[A-Za-z0-9]/],
  ['an external URL', /https?:\/\/(?!127\.0\.0\.1|localhost)/],
];
for (const p of written) {
  const text = readFileSync(join(out, p), 'utf8');
  for (const [what, re] of PRIVATE) if (re.test(text)) fail(`${p} contains ${what}`);
}

const files = written.map((p) => {
  const buf = readFileSync(join(out, p));
  return { path: p, bytes: buf.length, sha256: createHash('sha256').update(buf).digest('hex') };
});
writeFileSync(join(out, MARK), 'Made by scripts/build-demo.ts. The whole folder is replaced on each build.\n');
writeFileSync(join(out, 'build.json'), JSON.stringify({ builtBy: 'scripts/build-demo.ts', story: values.story, run: runDir, frames: frames.length, chapters: index.chapters.length, files }, null, 1));
const total = files.reduce((s, f) => s + f.bytes, 0);
console.log(`Static demo in ${relative(root, out)}: ${files.length} files, ${(total / 1024).toFixed(0)} KiB, ${frames.length} frames, ${index.chapters.length} chapters.`);
