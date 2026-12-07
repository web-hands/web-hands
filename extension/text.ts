// Content script: extracts the readable text of a page with Mozilla's Readability (the engine behind
// Firefox's reader view). Injected only when page_text is called, into every frame of the tab.
import { Readability } from '@mozilla/readability';
import type { PageText } from '../shared/protocol.js';

const BLOCKS = new Set(['P', 'DIV', 'TR', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'FIGURE', 'FIGCAPTION', 'DT', 'DD']);

const NOT_TEXT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'FRAME', 'SVG', 'svg', 'CANVAS', 'OBJECT', 'EMBED']);

/** `depth` is how many lists we are inside; `fresh` is true right after a list marker, until the item's text starts. */
type State = { depth: number; fresh: boolean };

/**
 * Plain text with line breaks where blocks end; headings keep a "#" marker and list items a "-",
 * indented by how deeply they are nested. With `live`, the nodes are part of the page, and
 * whatever is not drawn is left out.
 */
function toText(node: Node, out: string[], live = false, state: State = { depth: 0, fresh: false }): void {
  // On the live page, follow what is drawn: a custom element shows its shadow tree, and a slot in
  // that tree shows the children the page gave the element. (A copy of the document, as Readability
  // gets, has neither.)
  let children: Iterable<Node> = node.childNodes;
  if (live && node instanceof HTMLSlotElement && node.assignedNodes({ flatten: true }).length > 0) children = node.assignedNodes({ flatten: true });
  else if (live && node instanceof Element && node.shadowRoot) children = node.shadowRoot.childNodes;
  for (const child of children) {
    if (child.nodeType === Node.TEXT_NODE) {
      const text = (child.nodeValue ?? '').replace(/\s+/g, ' ');
      if (text.trim()) state.fresh = false;
      out.push(text);
    } else if (child instanceof Element) {
      if (NOT_TEXT.has(child.tagName)) continue;
      // `display: contents` has no box of its own, so the browser's check calls it invisible, but its children are drawn.
      if (live && (child.getAttribute('aria-hidden') === 'true' || !(child.checkVisibility({ checkVisibilityCSS: true }) || getComputedStyle(child).display === 'contents'))) continue;
      if (child.tagName === 'BR') {
        out.push('\n');
      } else if (child.tagName === 'UL' || child.tagName === 'OL') {
        state.depth++;
        toText(child, out, live, state);
        state.depth--;
        out.push('\n');
      } else if (child.tagName === 'LI') {
        out.push(`\n${'  '.repeat(Math.max(0, state.depth - 1))}- `);
        state.fresh = true;
        toText(child, out, live, state);
        out.push('\n');
      } else {
        const block = BLOCKS.has(child.tagName);
        // An item's text often sits in a block of its own: it belongs on the marker's line.
        if (block && !state.fresh) out.push('\n');
        const heading = /^H([1-6])$/.exec(child.tagName);
        if (heading) out.push(`${'#'.repeat(Number(heading[1]))} `);
        // On the live page a button's label is set off in brackets. Run together with the text
        // around it, "Like 2.9k Dislike 503 comments" reads as if 503 were the dislikes.
        const button = live && (child.tagName === 'BUTTON' || child.getAttribute('role') === 'button');
        if (button) out.push(' [');
        toText(child, out, live, state);
        if (button) out.push('] ');
        if (block) out.push('\n');
      }
    }
  }
}

function tidy(text: string): string {
  return text
    .split('\n')
    .map((line) => (/^\s*- /.test(line) ? line.trimEnd() : line.trim())) // list items keep their indentation
    .filter((line) => !/^\s*-$/.test(line)) // an item with no text of its own, only a nested list
    .join('\n')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .replace(/ \[\]/g, '') // a button with no words (an icon)
    .replace(/(\S)[ \t]{2,}/g, '$1 ') // runs of spaces inside a line; the indentation of nested items stays
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^(\s*- .*)\n\n(?=\s*- )/gm, '$1\n') // keep list items on consecutive lines
    .trim();
}

function read(all: boolean): PageText {
  // A frame that is not drawn (display: none, or zero size) has nothing a person could read. Ad and
  // tracking frames are usually like this, and their "text" is script source.
  // ponytail: a size threshold. An article frame fills most of the window; ad slots are smaller than this.
  const tooSmall = window !== window.top && (innerWidth < 400 || innerHeight < 300);
  if (tooSmall || !document.body?.checkVisibility()) return { title: document.title, url: location.href, text: '', total: 0 };

  // Everything a person can see on the page. Not innerText: for content that is not drawn it
  // returns everything, script source included.
  const visible: string[] = [];
  toText(document.body, visible, true);
  const whole = tidy(visible.join(''));
  if (all) return { title: document.title, url: location.href, text: whole, total: whole.length };

  // Readability rewrites the document it is given, so it gets a copy.
  const article = new Readability(document.cloneNode(true) as Document).parse();
  let text = '';
  if (article?.content) {
    const parts: string[] = [];
    toText(new DOMParser().parseFromString(article.content, 'text/html').body, parts);
    text = parts.join('');
  }
  text = tidy(text) || whole;
  return { title: article?.title || document.title, url: location.href, text, total: whole.length };
}

(globalThis as unknown as { __webHandsText?: (all: boolean) => PageText }).__webHandsText = read;
