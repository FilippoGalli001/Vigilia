// Vigilia dashboard: one page, two views, loopback only.
//
//   /            read-only view for filming. No secrets, no write actions.
//   /<secret>/   host view: the same page plus host consent and test controls.
//                The secret changes at every launch and is printed once.
//
// Host consent stays on the server: each choice carries a token bound to the
// exact draft, proposal, option and facts revision, and the engine accepts a
// consent once. The page polls a small projection (ETag, 304 when unchanged).
//
//   node scripts/dashboard.ts --demo                         local simulation, scene by scene
//   node scripts/dashboard.ts --data <dir> --dinner <id> [--source openclaw] [--record <dir>]
//   node scripts/dashboard.ts --recorded <dir>               replay saved frames, read-only, by chapter
//   node scripts/dashboard.ts --recorded <dir> --chapters <file>   the same, with a chapter index kept elsewhere
//
// A replay opens on its first chapter, never on the last frame. Links can name
// a chapter (?chapter=3) or a frame (?frame=21); anything else is refused.
import { createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { clockLabel } from '../src/clock.ts';
import type { DinnerState } from '../src/engine.ts';
import { hostApprove, VigiliaError } from '../src/engine.ts';
import type { ChapterIndex } from '../src/chapters.ts';
import { chapterAt, deriveChapters, readIndex, wholeNumber } from '../src/chapters.ts';
import type { LogExcerptEntry } from '../src/present.ts';
import { present } from '../src/present.ts';
import type { DashboardView, Source, SourceKind } from '../src/projection.ts';
import { observedCalls, project, sourceLabel, stampOf } from '../src/projection.ts';
import type { SceneScript } from '../src/scenes.ts';
import { SceneRunner } from '../src/scenes.ts';
import { DinnerStore } from '../src/store.ts';
import { DEFAULT_DINNER, toMinute } from '../src/tools.ts';

const here = dirname(fileURLToPath(import.meta.url));
const webDir = join(here, '..', 'web');
const { values } = parseArgs({
  options: {
    demo: { type: 'boolean', default: false },
    data: { type: 'string' },
    dinner: { type: 'string' },
    source: { type: 'string', default: 'local' },
    record: { type: 'string' },
    recorded: { type: 'string' },
    // A chapter index kept outside the recording, e.g. demo/eve-tg2.story.json.
    chapters: { type: 'string' },
    port: { type: 'string', default: '18950' },
    'host-url-file': { type: 'string' },
  },
});

const secret = randomBytes(18).toString('base64url');
const port = Number(values.port);

// ---------------------------------------------------------------- sources

interface Backend {
  source: Source;
  view(): DashboardView | null;
  state(): DinnerState | null;
  store: DinnerStore | null;
  dinnerId: string;
}

let runner: SceneRunner | null = null;
let backend: Backend;
let frames: DashboardView[] = [];
let chapters: ChapterIndex | null = null;
let excerpt: LogExcerptEntry[] = [];

function storeBackend(store: DinnerStore, dinnerId: string, kind: SourceKind, dataRoot: string | null): Backend {
  const source: Source = { kind, recorded: false };
  return {
    source, store, dinnerId,
    state: () => store.read(dinnerId),
    view() {
      const state = store.read(dinnerId);
      if (!state) return null;
      let observed = null;
      if (kind === 'openclaw' && dataRoot) {
        const log = join(dataRoot, 'runtime-evidence.jsonl');
        observed = existsSync(log) ? observedCalls(readFileSync(log, 'utf8'), dinnerId) : [];
      }
      return project(state, store.now(state), source, observed);
    },
  };
}

function demoBackend(): Backend {
  const script = JSON.parse(readFileSync(join(here, '..', 'data', 'demo-scenes.json'), 'utf8')) as SceneScript;
  const dir = mkdtempSync(join(tmpdir(), 'vigilia-demo-'));
  const store = new DinnerStore(dir);
  runner = new SceneRunner(store, script);
  return storeBackend(store, script.dinnerId, 'simulation', null);
}

if (values.recorded) {
  const dir = join(values.recorded, 'frames');
  frames = readdirSync(dir).filter((f) => f.endsWith('.json')).sort().map((f) => JSON.parse(readFileSync(join(dir, f), 'utf8')) as DashboardView);
  if (!frames.length) { console.error('No frames in', dir); process.exit(2); }
  const index = values.chapters ?? join(values.recorded, 'chapters.json');
  try {
    chapters = existsSync(index) ? readIndex(JSON.parse(readFileSync(index, 'utf8')), frames) : deriveChapters(frames);
  } catch (e) { console.error(`chapters.json: ${(e as Error).message}`); process.exit(2); }
  // Optional sanitized excerpt of the plugin log, used only to show why a hook blocked a call.
  const ex = join(values.recorded, 'log-excerpt.jsonl');
  if (existsSync(ex)) excerpt = readFileSync(ex, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l) as LogExcerptEntry);
  backend = { source: { kind: frames[0]!.source.kind, recorded: true }, store: null, dinnerId: '', state: () => null, view: () => null };
} else if (values.demo) {
  backend = demoBackend();
  await runner!.next();
} else if (values.data) {
  const kind = values.source === 'openclaw' ? 'openclaw' : 'local';
  backend = storeBackend(new DinnerStore(values.data), values.dinner ?? DEFAULT_DINNER, kind, values.data);
} else {
  console.error('Usage: node scripts/dashboard.ts --demo | --data <dir> --dinner <id> [--source openclaw] | --recorded <dir>');
  process.exit(2);
}

// ---------------------------------------------------------------- recording

let lastRecorded = '';
function record(view: DashboardView | null): void {
  if (!values.record || !view) return;
  const stamp = stampOf(view);
  if (stamp === lastRecorded) return;
  lastRecorded = stamp;
  const dir = join(values.record, 'frames');
  mkdirSync(dir, { recursive: true });
  const n = readdirSync(dir).filter((f) => f.endsWith('.json')).length;
  writeFileSync(join(dir, `${String(n + 1).padStart(3, '0')}-v${view.version}.json`), JSON.stringify(view, null, 1));
}
if (values.record) setInterval(() => record(backend.view()), 500).unref();

// ---------------------------------------------------------------- host consent

const tokenFor = (draftId: string, proposalId: string, optionId: string, factsRevision: number) =>
  createHmac('sha256', secret).update([draftId, proposalId, optionId, factsRevision].join('|')).digest('base64url').slice(0, 24);

function hostExtras(state: DinnerState | null) {
  const open = state?.proposals.find((p) => p.status === 'open' && p.kind !== 'standing-order');
  return {
    canApprove: !!backend.store,
    consent: open && state ? Object.fromEntries(open.options.filter((o) => o.status === 'open')
      .map((o) => [o.id, { proposalId: open.id, optionId: o.id, factsRevision: state.factsRevision, token: tokenFor(state.draftId, open.id, o.id, state.factsRevision) }])) : {},
    scenes: runner?.status() ?? null,
    clock: state ? { time: clockLabel(state.spec.origin, backend.store!.now(state)), mode: state.clock.mode } : null,
  };
}

// ---------------------------------------------------------------- http

const STATIC: Record<string, string> = { '': 'index.html', 'index.html': 'index.html', 'app.js': 'app.js', 'style.css': 'style.css' };
const TYPES: Record<string, string> = { html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };
const SECURITY = {
  'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY', 'cache-control': 'no-store',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

function send(res: ServerResponse, status: number, body: string, type = 'application/json; charset=utf-8', extra: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': type, ...SECURITY, ...extra }).end(body);
}
const json = (res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}) => send(res, status, JSON.stringify(body), undefined, extra);

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let body = '';
  for await (const chunk of req) { body += chunk; if (body.length > 10_000) throw new VigiliaError('too_large', 'Request too large.'); }
  try { return JSON.parse(body || '{}') as Record<string, unknown>; } catch { throw new VigiliaError('bad_request', 'Expected JSON.'); }
}

class BadRequest extends Error {}

function viewFor(url: URL, host: boolean): { body: unknown; stamp: string } | null {
  if (frames.length) {
    const idx = chapters!;
    const rawChapter = url.searchParams.get('chapter');
    const rawFrame = url.searchParams.get('frame');
    let frame = idx.open;
    if (rawChapter !== null) {
      const n = wholeNumber(rawChapter, idx.chapters.length);
      if (n === null) throw new BadRequest(`There is no chapter ${rawChapter.slice(0, 8)}. Chapters go from 1 to ${idx.chapters.length}.`);
      frame = idx.chapters[n - 1]!.frame;
    } else if (rawFrame !== null) {
      const n = wholeNumber(rawFrame, frames.length);
      if (n === null) throw new BadRequest(`There is no frame ${rawFrame.slice(0, 8)}. Frames go from 1 to ${frames.length}.`);
      frame = n;
    }
    // A saved frame is shown as a recording, whatever it was when it was live.
    const f = frames[frame - 1]!;
    const source = { kind: f.source.kind, recorded: true };
    const view = present({ ...f, source: { ...source, label: sourceLabel(source) } }, { excerpt, excerptSource: 'log-excerpt.jsonl (sanitized plugin log)' });
    const chapter = chapterAt(idx, frame);
    const body = {
      view,
      recording: { index: frame, count: frames.length, open: idx.open, chapters: idx.chapters, chapterSource: idx.source, chapter: chapter?.n ?? null, atChapter: chapter?.frame === frame },
    };
    return { body, stamp: stampOf(body) };
  }
  const raw = backend.view();
  record(raw);
  const view = raw && present(raw);
  const body = host ? { view, host: hostExtras(backend.state()) } : { view };
  return { body, stamp: stampOf(body) };
}

async function hostPost(action: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const store = backend.store;
  if (!store) return json(res, 405, { ok: false, code: 'read_only', message: 'A recording cannot be changed.' });
  const body = await readJson(req);
  if (action === 'approve') {
    const proposalId = String(body.proposalId ?? '');
    const optionId = String(body.optionId ?? '');
    const factsRevision = Number(body.factsRevision);
    const token = String(body.token ?? '');
    const state = store.read(backend.dinnerId);
    if (!state || token !== tokenFor(state.draftId, proposalId, optionId, factsRevision)) {
      return json(res, 409, { ok: false, code: 'stale_consent', message: 'This choice was prepared for an earlier state of the dinner. Review the options again.' });
    }
    const { result } = await store.update(backend.dinnerId, (s, now) => hostApprove(s, { proposalId, optionId, factsRevision, consentId: `console-${token}` }, now));
    return json(res, 200, { ok: true, message: `${optionId === 'setup' ? 'Plan confirmed' : `Option ${optionId} chosen`}. Plan revision ${result.revision}. Cards go out at the next wake.` });
  }
  if (action === 'clock') {
    await store.update(backend.dinnerId, (s) => {
      const m = toMinute(s.spec.origin, String(body.now ?? ''));
      if (typeof m !== 'number' || !Number.isInteger(m)) throw new VigiliaError('bad_time', 'Use HH:MM.');
      s.clock = { mode: 'manual', now: m };
      s.version += 1;
      s.timeline.push({ version: s.version, at: m, kind: 'clock', text: `Test clock set to ${clockLabel(s.spec.origin, m)} on the host page (simulated time).` });
    });
    return json(res, 200, { ok: true, message: 'Clock set.' });
  }
  if (action === 'scene' && runner) {
    if (body.action === 'restart') {
      backend = demoBackend();
      await runner.next();
      return json(res, 200, { ok: true, message: 'Simulation restarted.' });
    }
    try {
      const status = await runner.next();
      return json(res, 200, { ok: true, message: `Scene ${status.index}: ${status.last?.title}.` });
    } catch (e) {
      return json(res, 409, { ok: false, code: 'scene_blocked', message: (e as Error).message });
    }
  }
  return json(res, 404, { ok: false, code: 'not_found', message: 'Not found.' });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const parts = url.pathname.split('/').slice(1);
    const host = parts[0] === secret;
    if (host) parts.shift();
    const path = parts.join('/');
    if (req.method === 'GET' && path in STATIC) {
      const file = STATIC[path]!;
      return send(res, 200, readFileSync(join(webDir, file), 'utf8'), TYPES[file.split('.').pop()!]);
    }
    if (req.method === 'GET' && path === 'api/view') {
      const v = viewFor(url, host);
      const etag = `"${v!.stamp}"`;
      if (req.headers['if-none-match'] === etag) { res.writeHead(304, { etag, ...SECURITY }).end(); return; }
      return json(res, 200, v!.body, { etag });
    }
    if (req.method === 'POST' && host && path.startsWith('api/')) {
      const origin = req.headers.origin;
      if (!origin || origin !== `http://127.0.0.1:${port}` && origin !== `http://localhost:${port}`) return json(res, 403, { ok: false, code: 'forbidden', message: 'Forbidden.' });
      if (!String(req.headers['content-type'] ?? '').startsWith('application/json')) return json(res, 415, { ok: false, code: 'bad_request', message: 'Expected JSON.' });
      return await hostPost(path.slice(4), req, res);
    }
    return send(res, 404, 'Not found', 'text/plain; charset=utf-8');
  } catch (e) {
    if (e instanceof BadRequest) return json(res, 400, { ok: false, code: 'bad_link', message: e.message });
    if (e instanceof VigiliaError) return json(res, 409, { ok: false, code: e.code, message: e.message });
    console.error(e);
    return json(res, 500, { ok: false, code: 'internal', message: 'Unexpected error. Nothing was changed unless the page shows it.' });
  }
});

server.listen(port, '127.0.0.1', () => {
  const base = `http://127.0.0.1:${port}/`;
  console.log(`Vigilia dashboard (${frames.length ? 'recorded frames' : backend.source.kind}) · read-only view: ${base}`);
  if (!frames.length) console.log(`Host view (private, this launch only): ${base}${secret}/`);
  if (values['host-url-file'] && !frames.length) writeFileSync(values['host-url-file'], `${base}${secret}/\n`);
});
