// MCP server. Claude Code starts one per session and talks to it over stdio.
// stdout carries MCP messages only; anything else must go to stderr.
import { randomBytes } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import * as z from 'zod/v4';
import type { PageSnapshot, PageText, Scroll, TabInfo } from '../shared/protocol.js';
import { call } from './bridge.js';
import { renderFind, renderSnapshot, renderText, untrusted } from './render.js';

/** A fresh id for the untrusted-content markers of one response. */
const marker = () => randomBytes(6).toString('hex');

async function answer(run: () => Promise<string>) {
  try {
    return { content: [{ type: 'text' as const, text: await run() }] };
  } catch (error) {
    return { content: [{ type: 'text' as const, text: error instanceof Error ? error.message : String(error) }], isError: true };
  }
}

const tabLine = (tab: TabInfo) => `tab ${tab.id}: ${tab.hidden ? `(not shown: ${tab.hidden})` : tab.title || '(no title)'} | ${tab.url}`;
const tab = z.number().int().describe('Tab id from tab_open or tabs_list');
const readOnly = { readOnlyHint: true, openWorldHint: true };

function createServer(): McpServer {
  const server = new McpServer({ name: 'web-hands', version: '0.1.0' });

  server.registerTool(
    'tabs_list',
    {
      description: 'List the browser tabs this session opened. Tabs the user opened themselves are never listed and cannot be used.',
      annotations: { readOnlyHint: true },
    },
    () =>
      answer(async () => {
        const tabs = (await call('tabs_list')) as TabInfo[];
        return tabs.length === 0 ? 'No tabs. Open one with tab_open.' : untrusted(tabs.map(tabLine).join('\n'), marker());
      }),
  );

  server.registerTool(
    'tab_open',
    {
      description:
        "Open an http(s) URL in a new background tab of the user's Chrome and wait for it to load. Returns the tab id. " +
        'The user decides which sites may be used: a site they have not decided about opens a question in Chrome and this call waits for the answer; a blocked site is refused.',
      inputSchema: z.object({ url: z.string().describe('Absolute URL, e.g. https://example.com') }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    ({ url }) =>
      answer(async () => {
        const opened = (await call('tab_open', { url })) as TabInfo;
        return `Opened tab ${opened.id}.\n${untrusted(tabLine(opened), marker())}`;
      }),
  );

  server.registerTool(
    'tab_navigate',
    {
      description: 'Move one of this session\'s tabs: to an http(s) URL, to where a link on the page leads (give the link\'s ref), or back or forward in its history. Waits for the page to load.',
      inputSchema: z.object({
        tab,
        url: z.string().optional().describe('Absolute URL to go to'),
        ref: z.string().optional().describe('Ref of a link from a snapshot, e.g. e12: go where it leads'),
        to: z.enum(['back', 'forward']).optional().describe('Go back or forward in history'),
      }),
      annotations: { readOnlyHint: false, openWorldHint: true },
    },
    (args) => answer(async () => untrusted(tabLine((await call('tab_navigate', args)) as TabInfo), marker())),
  );

  server.registerTool(
    'tab_close',
    {
      description: 'Close one of this session\'s tabs.',
      inputSchema: z.object({ tab }),
      annotations: { readOnlyHint: false },
    },
    (args) => answer(async () => `Closed tab ${((await call('tab_close', args)) as TabInfo).id}.`),
  );

  server.registerTool(
    'page_snapshot',
    {
      description:
        'Outline of a page: headings, text, and the elements you can act on, each with a ref like [e12]. ' +
        'Shows the part visible in the window unless all is true. Refs stay the same until the page navigates. ' +
        'To read an article, page_text is shorter.',
      inputSchema: z.object({ tab, all: z.boolean().optional().describe('Whole page instead of the visible part') }),
      annotations: readOnly,
    },
    (args) => answer(async () => renderSnapshot((await call('page_snapshot', args)) as PageSnapshot, args.all === true, marker())),
  );

  server.registerTool(
    'page_text',
    {
      description: 'The readable text of a page: by default the main article or post, without navigation and ads; with all=true, all visible text. Long pages come in parts.',
      inputSchema: z.object({
        tab,
        all: z.boolean().optional().describe('All visible text instead of only the main article'),
        start: z.number().int().min(0).optional().describe('Character offset to continue from, as given by a previous call'),
      }),
      annotations: readOnly,
    },
    (args) => answer(async () => renderText((await call('page_text', { tab: args.tab, all: args.all === true })) as PageText, args.start ?? 0, args.all === true, marker())),
  );

  server.registerTool(
    'page_find',
    {
      description: 'Search the whole page outline for text (case-insensitive) and return the matching lines with their refs. Cheaper than a full snapshot on large pages.',
      inputSchema: z.object({ tab, text: z.string().min(1).describe('Text to look for') }),
      annotations: readOnly,
    },
    (args) => answer(async () => renderFind((await call('page_snapshot', { tab: args.tab, all: true })) as PageSnapshot, args.text, marker())),
  );

  server.registerTool(
    'page_scroll',
    {
      description: 'Scroll a page by about one screen (up, down), to its top or bottom, or until the element with the given ref is in view.',
      inputSchema: z.object({
        tab,
        to: z.enum(['up', 'down', 'top', 'bottom']).optional(),
        ref: z.string().optional().describe('Ref from a snapshot, e.g. e12'),
      }),
      annotations: readOnly,
    },
    (args) =>
      answer(async () => {
        const { y, height, viewport } = (await call('page_scroll', args)) as Scroll;
        return `Now showing ${y}–${Math.min(y + viewport, height)} of ${height}px.`;
      }),
  );

  return server;
}

const handle = serveStdio(createServer);
process.on('SIGINT', () => void handle.close());
