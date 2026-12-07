// Joins the outlines of a tab's frames into one page outline. Pure, so it runs in tests as well as in the extension.
import type { FrameSnapshot, PageLine, PageSnapshot } from './protocol.js';

export type FrameResult = { frameId: number; snapshot: FrameSnapshot };

/** "e5" in the top frame, "f12e5" in frame 12. */
export const refName = (frameId: number, ref: number) => (frameId === 0 ? `e${ref}` : `f${frameId}e${ref}`);

export function parseRef(ref: unknown): { frameId: number; ref: number } | undefined {
  const match = typeof ref === 'string' ? /^(?:f(\d+))?e(\d+)$/.exec(ref) : null;
  return match ? { frameId: Number(match[1] ?? 0), ref: Number(match[2]) } : undefined;
}

export function mergeFrames(frames: FrameResult[]): PageSnapshot {
  const top = frames.find((frame) => frame.frameId === 0);
  if (!top) throw new Error('The page did not answer. It may still be loading, or Chrome does not allow extensions on it.');

  // Tokens come through a channel the page can see, so they decide only where a frame's lines are
  // shown. Which frames exist, and their ids, come from Chrome.
  const byToken = new Map(frames.map((frame) => [frame.snapshot.token, frame]));
  const placed = new Set<FrameResult>();

  // Where the cursor is. Every document remembers a focused element of its own, including frames
  // the focus left long ago, so the answer is followed down from the top page: only the frame the
  // page above points at counts.
  let focused: { frame: FrameResult; ref: number } | undefined;
  for (let at: FrameResult | undefined = top, seen = new Set<FrameResult>(); at && !seen.has(at); ) {
    seen.add(at);
    const focus: FrameSnapshot['focus'] = at.snapshot.focus;
    if (focus === undefined) break;
    if ('ref' in focus) {
      focused = { frame: at, ref: focus.ref };
      break;
    }
    at = byToken.get(focus.frame);
  }
  const lines: PageLine[] = [];

  const add = (frame: FrameResult, depth: number): void => {
    placed.add(frame);
    for (const line of frame.snapshot.lines) {
      const child = line.frame === undefined ? undefined : byToken.get(line.frame);
      const usable = child !== undefined && !placed.has(child);
      lines.push({
        depth: depth + line.depth,
        text: (usable ? `${line.text} ${child.snapshot.url}` : line.text) + (focused?.frame === frame && focused.ref === line.ref ? ' focused' : ''),
        ...(line.ref === undefined ? {} : { ref: refName(frame.frameId, line.ref) }),
      });
      if (usable) add(child, depth + line.depth + 1);
    }
  };
  add(top, 0);

  // A frame we could not place is still part of the page: show it rather than drop it.
  for (const frame of frames) {
    if (placed.has(frame) || frame.snapshot.lines.length === 0) continue;
    lines.push({ depth: 0, text: `frame (position on the page unknown) ${frame.snapshot.url}` });
    add(frame, 1);
  }

  return { title: top.snapshot.title, url: top.snapshot.url, scroll: top.snapshot.scroll, lines };
}
