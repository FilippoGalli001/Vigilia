// Chapters of a recorded run: a few frames worth stopping at, so a replay can
// open before anything goes wrong and step through the evening. A curated
// index (chapters.json next to the frames) wins; without one, chapters are
// derived from the frames themselves. Frames are never changed.
import type { DashboardView } from './projection.ts';
import { present } from './present.ts';

export interface Chapter {
  /** 1-based chapter number. */
  n: number;
  /** 1-based frame index, in file order. */
  frame: number;
  title: string;
  clock: string;
}

export interface ChapterIndex {
  chapters: Chapter[];
  /** Frame the replay opens on when the link names none. */
  open: number;
  source: 'index' | 'derived';
}

const blockedCount = (v: DashboardView) => (v.proof.observed ?? []).filter((o) => o.kind === 'hook' && o.blocked).length;
const settled = (v: DashboardView) => v.people.every((p) => p.pending.length === 0);
const signature = (v: DashboardView) => JSON.stringify([
  v.factsRevision, v.planRevision, v.proof.deliveries.length, v.decision?.options.map((o) => o.state) ?? null, blockedCount(v),
]);

/** Checks a curated index against the frames. Throws with a plain message when it does not fit. */
export function readIndex(raw: unknown, frames: DashboardView[]): ChapterIndex {
  const list = (raw as { chapters?: unknown })?.chapters;
  if (!Array.isArray(list) || !list.length || list.length > 40) throw new Error('chapters.json needs a "chapters" list of 1 to 40 entries.');
  let prev = 0;
  const chapters = list.map((c, i): Chapter => {
    const frame = (c as { frame?: unknown }).frame;
    const title = (c as { title?: unknown }).title;
    if (!Number.isInteger(frame) || (frame as number) < 1 || (frame as number) > frames.length) throw new Error(`Chapter ${i + 1}: frame must be a whole number from 1 to ${frames.length}.`);
    if ((frame as number) <= prev) throw new Error(`Chapter ${i + 1}: frames must increase.`);
    if (typeof title !== 'string' || !title.trim() || title.length > 90) throw new Error(`Chapter ${i + 1}: title must be 1 to 90 characters.`);
    prev = frame as number;
    return { n: i + 1, frame: frame as number, title: title.trim(), clock: frames[(frame as number) - 1]!.clock.time };
  });
  return { chapters, open: chapters[0]!.frame, source: 'index' };
}

/**
 * Derived chapters: the first settled frame of each new state of the dinner
 * (facts, plan, deliveries, options), plus the last frame of each run of
 * blocked attempts. Opens on the first chapter with a confirmed plan.
 */
export function deriveChapters(frames: DashboardView[]): ChapterIndex {
  const out: Chapter[] = [];
  let last = '';
  let prev: DashboardView | null = null;
  frames.forEach((v, i) => {
    const b = blockedCount(v);
    const rising = i > 0 && b > blockedCount(frames[i - 1]!);
    const stillRising = i + 1 < frames.length && blockedCount(frames[i + 1]!) > b;
    let title: string | null = null;
    if (rising && !stillRising) {
      const tool = present(v).display.openclaw.blockedTool;
      title = `OpenClaw blocked ${b} ${tool === 'deliver_cue' ? 'delivery ' : ''}${b === 1 ? 'attempt' : 'attempts'}`;
    } else if (settled(v) && signature(v) !== last) {
      const d = present(v).display;
      const sameStory = prev && prev.factsRevision === v.factsRevision && prev.planRevision === v.planRevision
        && JSON.stringify(prev.decision?.options.map((o) => o.state) ?? null) === JSON.stringify(v.decision?.options.map((o) => o.state) ?? null);
      const fresh = prev ? v.proof.deliveries.slice(prev.proof.deliveries.length) : [];
      if (sameStory && fresh.length && fresh.every((x) => x.kind !== 'card update')) {
        title = fresh.map((x) => `${x.kind === 'reminder' ? 'Reminder' : 'Question'} to ${x.recipient}`).join(', ');
      } else title = `${d.event}${d.effect ? ` ${d.effect}` : ''}`;
      title = title.slice(0, 90);
    }
    if (!title) return;
    last = signature(v);
    prev = v;
    out.push({ n: out.length + 1, frame: i + 1, title, clock: v.clock.time });
  });
  if (!out.length) out.push({ n: 1, frame: frames.length, title: 'Last saved frame', clock: frames.at(-1)!.clock.time });
  const open = out.find((c) => frames[c.frame - 1]!.planRevision >= 1) ?? out[0]!;
  return { chapters: out, open: open.frame, source: 'derived' };
}

/** The chapter a frame belongs to: the last one at or before it. */
export function chapterAt(index: ChapterIndex, frame: number): Chapter | null {
  return [...index.chapters].reverse().find((c) => c.frame <= frame) ?? null;
}

/** Strict 1-based number from a query value, or null. */
export function wholeNumber(raw: string | null, max: number): number | null {
  if (raw === null || !/^\d{1,4}$/.test(raw)) return null;
  const n = Number(raw);
  return n >= 1 && n <= max ? n : null;
}
