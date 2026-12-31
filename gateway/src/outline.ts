// Red boxes on the page itself, around what the user is being asked about: the target of the
// action, and every field that was changed or added. They are there only while the question is
// open, take no clicks, and are gone before the page is compared again and the action runs.
//
// They are drawn with script in the page's own world, like the readings in action.ts, so a hostile
// page could hide or move them. The answer never depends on them.

import { inTime } from './action.ts';

import type { ElementHandle, Frame, JSHandle } from 'playwright';

export type Mark = { element: ElementHandle<Element>, tag: string, isTarget?: boolean };

// Runs in the page. A styled checkbox or file field is often an invisible element in a visible one.
export function visiblePart(el: Element): Element {
  let part = el;
  for (let up = 0; up < 4; up++) {
    const { width, height } = part.getBoundingClientRect();
    if ((width >= 8 && height >= 8) || !part.parentElement)
      break;
    part = part.parentElement;
  }
  return part;
}

// Runs in the page. Styles are set one by one, because a page's CSP can forbid a style sheet.
function draw({ marks, life }: { marks: { element: Element, tag: string, isTarget?: boolean }[], life: number }): { remove: () => void } {
  const host = document.createElement('div');
  host.setAttribute('aria-hidden', 'true');
  host.setAttribute('data-localbrowser-outline', '');
  host.style.cssText = 'all: initial; display: block; position: fixed; inset: 0; width: 100vw; height: 100vh; pointer-events: none; z-index: 2147483647; background: none; overflow: hidden;';
  const root = host.attachShadow({ mode: 'closed' });
  const boxes = marks.map(({ element, tag, isTarget }) => {
    const box = document.createElement('div');
    box.style.cssText = 'position: fixed; box-sizing: border-box; border: 4px solid #e5001f; border-radius: 6px; box-shadow: 0 0 0 2px #fff, 0 0 12px 4px rgba(229, 0, 31, 0.45); pointer-events: none;';
    const label = document.createElement('div');
    label.textContent = tag;
    label.style.cssText = 'position: fixed; background: #e5001f; color: #fff; font: 600 12px/18px system-ui, sans-serif; padding: 0 6px; border-radius: 4px; white-space: nowrap;';
    root.append(box, label);
    return { element, box, label, isTarget };
  });
  let frame = 0;
  const place = () => {
    for (const { element, box, label, isTarget } of boxes) {
      const { x, y, width, height } = element.getBoundingClientRect();
      box.style.display = label.style.display = element.isConnected && width > 0 && height > 0 ? 'block' : 'none';
      box.style.left = `${x - 6}px`;
      box.style.top = `${y - 6}px`;
      box.style.width = `${width + 12}px`;
      box.style.height = `${height + 12}px`;
      // A tag must not cover a value the user is reading: beside a field, under the button.
      const { width: w, height: h } = label.getBoundingClientRect();
      const beside = !isTarget && x + width + 12 + w <= innerWidth;
      const under = y + height + 10 + h <= innerHeight;
      label.style.left = `${beside ? x + width + 12 : Math.max(0, Math.min(x - 6, innerWidth - w))}px`;
      label.style.top = `${beside ? y + (height - h) / 2 : under ? y + height + 10 : y - 10 - h}px`;
    }
    frame = requestAnimationFrame(place);
  };
  const remove = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timer);
    host.remove();
  };
  // If the gateway goes away, the boxes do too.
  const timer = setTimeout(remove, life);
  document.documentElement.append(host);
  // Above a dialog of the page as well.
  try {
    host.popover = 'manual';
    host.showPopover();
  } catch { /* an older browser: the z-index has to do */ }
  place();
  return { remove };
}

// Draws the boxes and returns what takes them away. A page that cannot be drawn on in time gets none.
export async function outline(marks: Mark[], lifeSeconds: number): Promise<() => Promise<void>> {
  const drawn: JSHandle<{ remove: () => void }>[] = [];
  const clear = async (handle: JSHandle<{ remove: () => void }>) => {
    await inTime(handle.evaluate(it => it.remove()), 1000).catch(() => {});
    void handle.dispose().catch(() => {});
  };
  let over = false;
  const frames = new Map<Frame, Mark[]>();
  await Promise.all(marks.map(async mark => {
    const frame = await inTime(mark.element.ownerFrame(), 1000).catch(() => null);
    if (frame)
      frames.set(frame, [...frames.get(frame) ?? [], mark]);
  }));
  await Promise.all([...frames].map(async ([frame, inFrame]) => {
    const drawing = frame.evaluateHandle(draw, { marks: inFrame, life: lifeSeconds * 1000 }) as unknown as Promise<JSHandle<{ remove: () => void }>>;
    // One that comes late, after the answer, is taken away as soon as it is there.
    const kept = drawing.then(async handle => {
      if (over)
        await clear(handle);
      else
        drawn.push(handle);
    });
    await inTime(kept, 1000).catch(() => {});
    kept.catch(() => {});
  }));
  return async () => {
    over = true;
    await Promise.all(drawn.splice(0).map(clear));
  };
}
