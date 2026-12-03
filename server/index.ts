// MCP server. Claude Code starts one per session and talks to it over stdio.
// stdout carries MCP messages only; anything else must go to stderr.
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';

const handle = serveStdio(() => new McpServer({ name: 'web-hands', version: '0.1.0' }));
process.on('SIGINT', () => void handle.close());
