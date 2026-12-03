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

So far the agent can open, navigate and close its own tabs and read the pages in them (outline, text, search, scroll), on the sites your rules allow. It cannot click or type yet.

`npm run e2e` checks all of this in your real Chrome against the practice pages in `test/pages`, served from localhost. It opens background tabs and closes them. The first run asks you about three local addresses and tells you what to answer.

## Site rules

`~/.web-hands/rules.json` says what the agent may do where:

```json
{
  "default": "ask",
  "sites": {
    "news.example.com": "read",
    "*.example.org": "read",
    "bank.example.com": "block"
  }
}
```

| Level | Meaning |
|---|---|
| `block` | Nothing. The site is not opened and its pages and frames are not read. |
| `ask` | Not decided. Chrome asks you the first time, and your answer is saved here. |
| `read` | Open and read. |
| `write`, `auto` | Reserved for clicking and typing, which do not exist yet. |

- `*.example.org` covers every subdomain of example.org, but not example.org itself.
- `default` applies to sites that are not listed. It can be `block`, `ask` or `read`.
- The agent can edit this file, and you can ask it to. A change that gives more permission anywhere does nothing until you approve it in a window Chrome opens. The window appears the next time the agent uses a web-hands tool, not at the moment the file is saved. A change that takes permission away applies immediately.
- A file that is not valid is ignored whole, and the rules that were in force stay. `npm run doctor` says what is wrong with it.
- Only `http` and `https` pages can ever be used. Local files, `chrome://` pages and the Chrome Web Store are blocked whatever the rules say.

`block` stops the agent from opening and reading a site. It does not stop Chrome from connecting to it: a page on an allowed site can redirect to a blocked one or embed it, and Chrome will load it. web-hands then refuses to read it.

## License

[Apache-2.0](LICENSE)

This project is not affiliated with Google, Anthropic, or any website.
