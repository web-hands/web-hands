# web-hands

Lets a local AI agent operate your own Chrome, under site rules you set. No external server.

[한국어](README.ko.md)

> **Status: early development.** Nothing is usable yet. This page will be filled in as the pieces land.

## What it will be

- **Local only.** An MCP server, a native messaging host and a Chrome extension, all running on your machine. There is no web-hands server and web-hands collects nothing. Page content the agent reads is passed to the AI tool you connect, and what happens to it from there follows that tool's policy.
- **You set the rules.** A rules file says, per site, whether the agent may do nothing, read, or write. Sites that are not listed ask you first.
- **The extension enforces them.** Rules are checked at the last point before a page is touched, and writes ask for confirmation.

## What it will not do

No detection evasion (pretending to be human, solving CAPTCHAs, dodging rate limits) and no bulk scraping or crawling features.

## Development

Requires Node.js 22 or later and macOS.

```sh
npm install
npm test         # builds first, then runs the tests
npm run setup    # builds, installs the native host for your user, prints the remaining steps
npm run doctor   # checks every link between Claude Code and the extension
```

`npm run setup` writes to two places outside this folder: `~/.web-hands/` (the host, its launcher and the activity log) and Chrome's `NativeMessagingHosts` folder (one file that tells Chrome where the host is). It does not load the extension or change your Claude Code configuration; it prints how to do both.

So far the agent can open, navigate and close its own tabs and read the pages in them (outline, text, search, scroll). It cannot click or type yet, and site rules are not enforced yet: it can open and read any http(s) page.

`npm run e2e` checks the reading tools in your real Chrome against the practice pages in `test/pages`, served from localhost. It opens one background tab and closes it.

## License

[Apache-2.0](LICENSE)

This project is not affiliated with Google, Anthropic, or any website.
