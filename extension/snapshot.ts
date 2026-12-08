// Content script, injected into every frame of a tab on demand. It runs in the extension's isolated
// world: it sees the page's DOM but shares no variables with the page's own scripts.
// It only reads the page and scrolls it. Nothing here clicks, types, or runs code supplied by the agent.
import type { FrameLine, FrameSnapshot, Scroll } from '../shared/protocol.js';

type State = {
  token: string;
  nextRef: number;
  refs: WeakMap<Element, number>;
  elements: Map<number, WeakRef<Element>>;
  /** Which child frame sits in which iframe element, learned from the child's announcement. */
  children: WeakMap<Element, string>;
};
type Failed = { error: string };
type Point = { x: number; y: number };
type Api = {
  announce(): void;
  snapshot(all: boolean): FrameSnapshot;
  scroll(to: string | number): Scroll | Failed;
  position(): Scroll;
  link(ref: number): { href: string } | Failed;
  token(): string;
  label(ref: number): { text: string } | Failed;
  point(ref: number): Point | Failed;
  framePoint(child: string, at: Point): Point | Failed;
  hovered(ref: number): boolean;
  focused(ref: number): boolean;
  oneLine(ref: number): boolean;
  frameFocused(child: string): boolean;
  select(ref: number, option: string): { text: string } | Failed;
};

const INTERACTIVE = [
  'a[href]', 'button', 'input:not([type="hidden"])', 'select', 'textarea', 'summary',
  '[contenteditable=""]', '[contenteditable="true"]', '[contenteditable="plaintext-only"]',
  ...['button', 'link', 'checkbox', 'radio', 'tab', 'menuitem', 'option', 'switch', 'combobox', 'textbox', 'searchbox'].map((role) => `[role="${role}"]`),
  '[tabindex]:not([tabindex="-1"])',
].join(',');

// An element with none of these inside is a run of plain text and becomes one line. (A slot counts:
// it stands for whatever the page put into a custom element, which may be anything.)
const STRUCTURE = `${INTERACTIVE},slot,h1,h2,h3,h4,h5,h6,img,iframe,frame,p,div,li,ul,ol,table,tr,td,th,section,article,main,nav,header,footer,aside,form,blockquote,pre,dl,dt,dd,figure,details`;

const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'SVG', 'svg', 'CANVAS', 'VIDEO', 'AUDIO', 'OBJECT', 'EMBED']);

/**
 * Whether the element and what is inside it are drawn. An element with `display: contents` has no
 * box of its own, and the browser's own check calls it invisible, but its children are drawn as
 * if it were not there: custom elements are often styled this way.
 */
const drawn = (el: Element) => el.checkVisibility({ checkVisibilityCSS: true }) || getComputedStyle(el).display === 'contents';

const squash = (text: string | null | undefined, max: number): string => {
  const clean = (text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
};
const quote = (text: string) => JSON.stringify(text);

const NO_TEXT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

/**
 * An element's text as a person sees it: without script and style source and <noscript>
 * fallbacks, and with what custom elements inside it draw in their shadow roots (a button's
 * label is often drawn that way).
 */
function plain(el: Element): string {
  if (!el.querySelector('script,style,noscript,template') && ![...el.querySelectorAll('*')].some((inner) => inner.shadowRoot)) return el.textContent ?? '';
  let text = '';
  const collect = (node: Node): void => {
    for (const child of node.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) text += child.nodeValue ?? '';
      else if (child instanceof Element && !NO_TEXT.has(child.tagName)) {
        if (child.shadowRoot) collect(child.shadowRoot);
        collect(child);
        text += ' ';
      }
    }
  };
  if (el.shadowRoot) collect(el.shadowRoot);
  collect(el);
  return text;
}

function role(el: Element): string {
  const explicit = el.getAttribute('role');
  if (explicit) return explicit;
  if (el instanceof HTMLLabelElement && el.control) return role(el.control);
  if (el instanceof HTMLAnchorElement) return 'link';
  if (el instanceof HTMLButtonElement || el.tagName === 'SUMMARY') return 'button';
  if (el instanceof HTMLSelectElement) return 'combobox';
  if (el instanceof HTMLTextAreaElement) return 'textbox';
  if (el instanceof HTMLInputElement) {
    if (el.type === 'checkbox' || el.type === 'radio') return el.type;
    if (['button', 'submit', 'reset', 'image'].includes(el.type)) return 'button';
    if (el.type === 'range') return 'slider';
    if (el.type === 'file') return 'file input';
    return 'textbox';
  }
  if (el instanceof HTMLElement && el.isContentEditable) return 'textbox';
  return 'element';
}

const isField = (el: Element) =>
  el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || (el instanceof HTMLElement && el.isContentEditable);

function name(el: Element): string {
  const label = el.getAttribute('aria-label');
  if (label) return squash(label, 120);
  const labelledBy = el.getAttribute('aria-labelledby');
  if (labelledBy) {
    const text = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    if (text.trim()) return squash(text, 120);
  }
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
    // A label often wraps its control. Its text is the name; the control's own text (a select's options) is not.
    const label = el.labels?.[0];
    if (label && labelText(label)) return labelText(label);
    if (el instanceof HTMLInputElement && ['button', 'submit', 'reset'].includes(el.type)) return squash(el.value, 120);
    return squash(el.getAttribute('placeholder') || el.getAttribute('alt') || el.getAttribute('title') || el.getAttribute('name'), 120);
  }
  // For an editable region its text is its value, not its name.
  if (isField(el)) return squash(el.getAttribute('title'), 120);
  return squash(plain(el), 120) || squash(el.getAttribute('title') || el.querySelector('img')?.getAttribute('alt'), 120);
}

function state(el: Element): string {
  let out = '';
  if (el instanceof HTMLInputElement) {
    // The value of a password field is never read.
    if (el.type === 'password') out += ' (password)';
    else if (el.type === 'checkbox' || el.type === 'radio') out += el.checked ? ' checked' : '';
    else if (!['button', 'submit', 'reset', 'image', 'file'].includes(el.type) && el.value) out += ` value=${quote(squash(el.value, 100))}`;
  } else if (el instanceof HTMLTextAreaElement) {
    if (el.value) out += ` value=${quote(squash(el.value, 100))}`;
  } else if (el instanceof HTMLSelectElement) {
    out += ` value=${quote(squash(el.selectedOptions[0]?.textContent, 100))}`;
  } else if (el instanceof HTMLElement && el.isContentEditable) {
    const text = squash(el.textContent, 100);
    if (text) out += ` value=${quote(text)}`;
  }
  if (el.getAttribute('aria-checked') === 'true' || el.getAttribute('aria-selected') === 'true') out += ' checked';
  if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') out += ' disabled';
  return out;
}

/** For a link with no text to go by (an icon, a picture): where it leads, shortened. */
function destination(el: Element): string {
  if (!(el instanceof HTMLAnchorElement) || name(el) !== '') return '';
  try {
    const url = new URL(el.href);
    const where = (url.host === location.host ? '' : url.host) + decodeURIComponent(url.pathname + url.search);
    return ` to ${quote(where.length > 80 ? `${where.slice(0, 80)}…` : where)}`;
  } catch {
    return '';
  }
}

/** A label's own words, without the text of a control it wraps. */
function labelText(label: Element): string {
  const copy = label.cloneNode(true) as Element;
  for (const control of copy.querySelectorAll('input,select,textarea,button')) control.remove();
  return squash(copy.textContent, 120);
}

/**
 * Something that can take the keyboard focus only because it holds other controls (a toolbar, a
 * row of buttons, a card): it is walked into, not listed as one thing.
 */
function isGroup(el: Element): boolean {
  if (role(el) !== 'element') return false; // a real control, or one that says what it is
  return el.querySelector(INTERACTIVE) !== null || [...el.querySelectorAll('*')].some((inner) => inner.shadowRoot);
}

function install(): Api {
  const state_: State = { token: crypto.randomUUID(), nextRef: 1, refs: new WeakMap(), elements: new Map(), children: new WeakMap() };

  // A child frame cannot be matched to its <iframe> element from outside, so each child announces a
  // token to its parent (see announce below). The page can see and forge these messages; the token
  // is used only to decide where a frame's lines are shown.
  window.addEventListener('message', (event) => {
    const token: unknown = event.data?.__webHandsFrame;
    if (typeof token !== 'string' || token.length > 64) return;
    for (const frame of document.querySelectorAll('iframe,frame')) {
      if ((frame as HTMLIFrameElement).contentWindow === event.source) state_.children.set(frame, token);
    }
  });

  function refFor(el: Element): number {
    let ref = state_.refs.get(el);
    if (ref === undefined) {
      ref = state_.nextRef++;
      state_.refs.set(el, ref);
      state_.elements.set(ref, new WeakRef(el));
    }
    return ref;
  }

  function build(all: boolean): FrameLine[] {
    const lines: FrameLine[] = [];

    // Many sites draw part of the page inside "shadow roots" attached to their own custom elements
    // (a vote count, a whole post). An element's ordinary text does not include what is drawn
    // there, so an element that has such a custom element anywhere inside it must be walked, not
    // summed up as one line of text. Found once per tree, not once per element.
    const holders = new Map<Node, Set<Element>>();
    const holdsShadow = (el: Element): boolean => {
      const tree = el.getRootNode();
      let found = holders.get(tree);
      if (!found) {
        found = new Set();
        for (const host of (tree as ParentNode).querySelectorAll('*')) {
          if (!host.shadowRoot) continue;
          for (let up: Element | null = host; up && !found.has(up); up = up.parentElement) found.add(up);
        }
        holders.set(tree, found);
      }
      return found.has(el);
    };
    const inView = (rect: DOMRect) =>
      (rect.width > 0 || rect.height > 0) && (all || (rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth));
    const shown = (el: Element) => inView(el.getBoundingClientRect());

    function visit(el: Element, depth: number): void {
      if (SKIP.has(el.tagName) || el.getAttribute('aria-hidden') === 'true') return;
      if (!drawn(el)) return;

      if (el.matches('iframe,frame')) {
        if (!shown(el)) return;
        const label = squash(el.getAttribute('title') || el.getAttribute('name'), 80);
        const token = state_.children.get(el);
        lines.push({ depth, text: label ? `iframe ${quote(label)}` : 'iframe', ...(token === undefined ? {} : { frame: token }) });
      } else if (el instanceof HTMLLabelElement && el.control) {
        const control = el.control;
        if (drawn(control) && shown(control)) {
          // The label's text is already the name of its control, so only what is inside it is listed.
          for (const inner of el.querySelectorAll(INTERACTIVE)) visit(inner, depth);
        } else if (shown(el)) {
          // A styled checkbox: the real one is hidden and the label is what people see and click.
          // The label stands in for it, and a click on the label is what toggles it.
          lines.push({ depth, text: `${role(control)} ${quote(labelText(el))}${state(control)}`, ref: refFor(el) });
        }
      } else if (el.matches(INTERACTIVE) && !isGroup(el)) {
        if (shown(el)) lines.push({ depth, text: `${role(el)} ${quote(name(el))}${state(el)}${destination(el)}`, ref: refFor(el) });
      } else if (/^H[1-6]$/.test(el.tagName)) {
        if (shown(el)) lines.push({ depth, text: `heading ${quote(squash(plain(el), 200))} (${el.tagName.toLowerCase()})` });
        for (const inner of el.querySelectorAll(INTERACTIVE)) visit(inner, depth + 1);
        if (holdsShadow(el)) for (const inner of el.querySelectorAll('*')) if (inner.shadowRoot) walk(inner.shadowRoot.childNodes, depth + 1);
      } else if (el instanceof HTMLSlotElement) {
        // A slot is where a custom element shows the children the page gave it, in that place.
        // (Checked before the "plain run of text" case below: a slot has no children of its own to judge by.)
        const given = el.assignedNodes({ flatten: true });
        walk(given.length > 0 ? given : el.childNodes, depth);
      } else if (el.tagName === 'IMG') {
        const alt = squash(el.getAttribute('alt'), 120);
        if (alt && shown(el)) lines.push({ depth, text: `img ${quote(alt)}` });
      } else if (!holdsShadow(el) && !el.querySelector(STRUCTURE)) {
        // Plain text has a ref too: some pages react to a click on it (the title line of an editor that draws its own text).
        const text = squash(plain(el), 300);
        if (text && shown(el)) lines.push({ depth, text: `text ${quote(text)}`, ref: refFor(el) });
      } else {
        // What a custom element draws is its shadow tree; its own children appear only where that tree has slots for them.
        walk((el.shadowRoot ?? el).childNodes, depth);
      }
    }

    function walk(nodes: Iterable<Node>, depth: number): void {
      for (const child of nodes) {
        if (child instanceof Element) {
          visit(child, depth);
        } else if (child.nodeType === Node.TEXT_NODE) {
          const text = squash(child.nodeValue, 300);
          if (!text) continue;
          const range = document.createRange();
          range.selectNodeContents(child);
          if (inView(range.getBoundingClientRect())) lines.push({ depth, text: `text ${quote(text)}` });
        }
      }
    }

    if (document.body) visit(document.body, 0);

    // Whatever holds the keyboard focus is always listed, even if it is hidden or has no size:
    // editors that draw their own text take the keys in a field nobody sees, and that field is
    // the one to type into.
    const active = activeElement();
    if (active?.matches('iframe,frame')) {
      const token = state_.children.get(active);
      if (token !== undefined && !lines.some((line) => line.frame === token)) lines.push({ depth: 0, text: 'iframe (not visible)', frame: token });
    } else if (active) {
      const ref = refFor(active);
      if (!lines.some((line) => line.ref === ref)) lines.push({ depth: 0, text: `${describe(active)}${state(active)} (not visible)`, ref });
    }
    return lines;
  }

  /** The element that has the keyboard focus in this document, looking inside shadow roots; nothing when it is the page itself. */
  const activeElement = (): Element | undefined => {
    let active = document.activeElement;
    while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
    return active && active !== document.body && active !== document.documentElement ? active : undefined;
  };
  const describe = (el: Element) => `${role(el) === 'element' ? 'text' : role(el)} ${quote(name(el))}`;
  // Text that lets the pointer through (a placeholder) is clicked by clicking what is behind it.
  const standIns = new WeakMap<Element, WeakRef<Element>>();

  const GONE: Failed = { error: 'That ref is not on the page (any more). Take a new snapshot.' };
  const find = (ref: number): Element | undefined => {
    const el = state_.elements.get(ref)?.deref();
    return el?.isConnected ? el : undefined;
  };
  /** The iframe element holding the child frame that announced this token. */
  const frameWith = (child: string): HTMLIFrameElement | undefined =>
    [...document.querySelectorAll('iframe,frame')].find((frame) => state_.children.get(frame) === child) as HTMLIFrameElement | undefined;

  const scrollState = (): Scroll => ({
    y: Math.round(scrollY),
    height: document.documentElement.scrollHeight,
    viewport: innerHeight,
  });

  return {
    // Called in every frame before a snapshot, as a separate step: by the time the snapshot runs,
    // each parent has heard from its children. No timer is involved, because Chrome slows timers
    // down in background tabs, which is where the agent's tabs are.
    announce() {
      if (window.parent !== window) window.parent.postMessage({ __webHandsFrame: state_.token }, '*');
    },
    snapshot(all) {
      const lines = build(all);
      const active = activeElement();
      const child = active?.matches('iframe,frame') ? state_.children.get(active) : undefined;
      const focus = child !== undefined ? { frame: child } : active && !active.matches('iframe,frame') ? { ref: refFor(active) } : undefined;
      return { token: state_.token, title: document.title, url: location.href, scroll: scrollState(), lines, ...(focus ? { focus } : {}) };
    },
    token: () => state_.token,

    // ---- For writing. The click itself is not made here: it is a real input event sent by the
    // extension's worker. These only say what an element is, where it is, and whether it has focus.

    label(ref) {
      const el = find(ref);
      return el ? { text: describe(el) } : GONE;
    },

    // The point to click, in this frame's own coordinates. The element is scrolled into view
    // first, and the click is refused if something else would receive it there.
    point(ref) {
      const el = find(ref);
      if (!el) return GONE;
      if (el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') return { error: 'That element is disabled.' };
      // Scrolled only if it is not already fully in view: every scroll moves the page under the
      // point being worked out, and a scroll asked for inside a frame reaches the pages around it late.
      const box = el.getBoundingClientRect();
      if (box.top < 0 || box.left < 0 || box.bottom > innerHeight || box.right > innerWidth) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
      // The first box, not the bounding box: a link that wraps over two lines has a bounding box whose centre may be empty.
      const rect = [...el.getClientRects()].find((box) => box.width > 0 && box.height > 0);
      if (!rect) return { error: 'That element has no visible area to click. If it is the hidden field an editor types into, click the visible text of the editor first: a snapshot then marks the field holding the cursor as focused, and typing into that one needs no click.' };
      const at = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
      const hit = document.elementFromPoint(at.x, at.y);
      // A click on a control's label reaches the control, so a label in front of it is not in the way.
      // Placeholder text often lets the pointer through to the box it sits in. A person clicking
      // the words clicks that box, so the box stands in for the text, but nothing further away does.
      const behind = hit !== null && role(el) === 'element' && getComputedStyle(el).pointerEvents === 'none' && (hit.contains(el) || el.parentElement?.contains(hit) === true);
      if (behind) standIns.set(el, new WeakRef(hit!));
      else standIns.delete(el);
      if (!hit || !(el.contains(hit) || hit.closest('label')?.control === el || behind)) {
        return { error: `Something else is in front of that element${hit ? ` (${role(hit)} ${quote(name(hit))})` : ''}. Take a new snapshot.` };
      }
      return at;
    },

    // Turns a point inside a child frame into a point in this frame, and checks that the child's
    // iframe is really what is drawn there: a click goes to whatever document is under the pixel.
    framePoint(child, at) {
      const frame = frameWith(child);
      if (!frame) return { error: 'The frame holding that element could not be located. Take a new snapshot.' };
      const style = getComputedStyle(frame);
      const locate = () => {
        const rect = frame.getBoundingClientRect();
        return { x: rect.left + frame.clientLeft + parseFloat(style.paddingLeft) + at.x, y: rect.top + frame.clientTop + parseFloat(style.paddingTop) + at.y };
      };
      let point = locate();
      if (point.x < 0 || point.y < 0 || point.x > innerWidth || point.y > innerHeight) {
        frame.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        point = locate();
      }
      if (document.elementFromPoint(point.x, point.y) !== frame) return { error: 'The frame holding that element is covered or scrolled out of view. Take a new snapshot.' };
      return point;
    },

    // Whether the mouse pointer is over the element right now, as the browser itself sees it. Asked
    // after the pointer has been moved and before the button is pressed: it is the one check that
    // covers everything between the tab's corner and the element, in every frame at once.
    hovered(ref) {
      const el = find(ref);
      if (!el) return false;
      const labels = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement ? [...(el.labels ?? [])] : [];
      return el.matches(':hover') || labels.some((label) => label.matches(':hover')) || standIns.get(el)?.deref()?.matches(':hover') === true;
    },

    // Typed text goes wherever the focus is, so the focus is checked before anything is typed.
    focused(ref) {
      const el = find(ref);
      const active = document.activeElement;
      return el !== undefined && active !== null && (active === el || el.contains(active));
    },
    frameFocused: (child) => document.activeElement === frameWith(child),
    // Whether the cursor is in a one-line field, where Enter sends the form instead of starting a line.
    oneLine(ref) {
      const el = find(ref);
      const active = document.activeElement;
      return (active !== null && el?.contains(active) ? active : el) instanceof HTMLInputElement;
    },

    // A <select> opens a menu drawn by the system, which input events cannot reach. Its value is
    // set directly and the page is told with the same events a user's choice would fire.
    select(ref, option) {
      const el = find(ref);
      if (!el) return GONE;
      if (!(el instanceof HTMLSelectElement)) return { error: 'That element is not a dropdown.' };
      if (el.disabled) return { error: 'That element is disabled.' };
      const wanted = [...el.options].find((o) => squash(o.textContent, 200) === option.trim() || o.value === option);
      if (!wanted) return { error: `No such option. The options are: ${[...el.options].map((o) => quote(squash(o.textContent, 60))).join(', ')}` };
      if (wanted.disabled) return { error: 'That option is disabled.' };
      el.value = wanted.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { text: squash(wanted.textContent, 200) };
    },

    // Where a link leads, so the agent can follow it by navigating. Nothing is clicked and none of
    // the page's own scripts run.
    link(ref) {
      const el = state_.elements.get(ref)?.deref();
      if (!el?.isConnected) return { error: 'That ref is not on the page (any more). Take a new snapshot.' };
      const anchor = el.closest('a[href]');
      if (!(anchor instanceof HTMLAnchorElement)) return { error: 'That element is not a link with an address. Following it needs a click, which is not available.' };
      return { href: anchor.href };
    },
    position: scrollState,
    scroll(to) {
      if (typeof to === 'number') {
        const el = state_.elements.get(to)?.deref();
        // Returned, not thrown: an exception here would show up as an extension error in chrome://extensions.
        if (!el?.isConnected) return { error: 'That ref is not on the page (any more). Take a new snapshot.' };
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
      } else {
        const page = innerHeight * 0.85;
        const top = to === 'top' ? 0 : to === 'bottom' ? document.documentElement.scrollHeight : scrollY + (to === 'up' ? -page : page);
        scrollTo({ top, behavior: 'instant' });
      }
      return scrollState();
    },
  };
}

// Injected again on every call; keep the first copy so refs stay the same for the life of the document.
const scope = globalThis as unknown as { __webHands?: Api };
scope.__webHands ??= install();
