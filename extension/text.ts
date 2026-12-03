// Content script: extracts the readable text of a page with Mozilla's Readability (the engine behind
// Firefox's reader view). Injected only when page_text is called, into every frame of the tab.
import { Readability } from '@mozilla/readability';
import type { PageText } from '../shared/protocol.js';

const BLOCKS = new Set(['P', 'DIV', 'LI', 'TR', 'BLOCKQUOTE', 'PRE', 'SECTION', 'ARTICLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'TABLE', 'FIGURE', 'FIGCAPTION', 'DT', 'DD']);

const NOT_TEXT = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'IFRAME', 'FRAME', 'SVG', 'svg', 'CANVAS', 'OBJECT', 'EMBED']);

/**
 * Plain text with line breaks where blocks end; headings and list items keep a light marker.
 * With `live`, the nodes are part of the page, and whatever is not drawn is left out.
 */
function toText(node: Node, out: string[], live = false): void {
  for (const child of node.childNodes) {
    if (child.nodeType === Node.TEXT_NODE) {
      out.push((child.nodeValue ?? '').replace(/\s+/g, ' '));
    } else if (child instanceof Element) {
      if (NOT_TEXT.has(child.tagName)) continue;
      if (live && (child.getAttribute('aria-hidden') === 'true' || !child.checkVisibility({ checkVisibilityCSS: true }))) continue;
      if (child.tagName === 'BR') {
        out.push('\n');
        continue;
      }
      const block = BLOCKS.has(child.tagName);
      if (block) out.push('\n');
      const heading = /^H([1-6])$/.exec(child.tagName);
      if (heading) out.push(`${'#'.repeat(Number(heading[1]))} `);
      if (child.tagName === 'LI') out.push('- ');
      toText(child, out, live);
      if (block) out.push('\n');
    }
  }
}

function tidy(text: string): string {
  return text
    .split('\n').map((line) => line.trim()).join('\n')
    .replace(/^-\n+(?=\S)/gm, '- ') // a list item whose text sits in a nested block
    .replace(/^-$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^(- .*)\n\n(?=- )/gm, '$1\n') // keep list items on consecutive lines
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
