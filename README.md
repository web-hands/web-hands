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

The agent can open, navigate and close its own tabs, read the pages in them (outline, text, search, scroll, screenshot), and, where you allow writing, click, type, choose from dropdowns, upload files and answer dialogs. It never touches tabs you opened yourself.

`npm run e2e` checks all of this in your real Chrome against the practice pages in `test/pages`, served from localhost. It opens background tabs and closes them. It needs you at the keyboard: Chrome asks about a few local addresses, about writing, and about uploading a small sample file, and the script tells you what to answer each time.

## Seeing what it did

Click the web-hands icon in Chrome's toolbar. The page that opens shows:

- the sites the agent may write to right now and for how much longer, with a button that withdraws all of it;
- the rules in force (which can differ from `rules.json` while a change waits for your approval);
- recent activity, newest first: every tool call, every refusal, every question you were asked and what you answered. Tick "refused only" to see just what was stopped.

The same record is kept as text in `~/.web-hands/log/`, one file per day. Nothing is sent anywhere. `~/.web-hands/config.json` has two settings:

```json
{ "keepDays": 30, "logText": false }
```

`keepDays` is how many days of log files to keep. With `logText` off, the log records how many characters were typed, not what; turn it on to record the text as well, which includes anything typed into password fields. Page content and screenshots are never logged.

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
| `write` | Also click, type and upload. Before the first action Chrome asks you: refuse, allow once, or allow for 15 minutes on that site. |
| `auto` | The same without asking. This level cannot be chosen in a window: you have to write it into the file yourself, and approve the change. |

- `*.example.org` covers every subdomain of example.org, but not example.org itself.
- `default` applies to sites that are not listed. It can be `block`, `ask` or `read`.
- The agent can edit this file, and you can ask it to. A change that gives more permission anywhere does nothing until you approve it in a window Chrome opens. The window appears the next time the agent uses a web-hands tool, not at the moment the file is saved. A change that takes permission away applies immediately.
- A file that is not valid is ignored whole, and the rules that were in force stay. `npm run doctor` says what is wrong with it.
- Only `http` and `https` pages can ever be used. Local files, `chrome://` pages and the Chrome Web Store are blocked whatever the rules say.

## Writing

- **You confirm.** On a `write` site the window names the site and the action ("Click: button \"Send\"", "Type 12 characters in: textbox \"Title\""). What is typed is not shown, only how much. "Allow for 15 minutes" covers that one site; it ends when the browser closes, when the rule is lowered, or when you press Cancel on Chrome's debugging bar.
- **Uploads are asked about every time**, on every site and at every level, with the file's real path shown (symbolic links followed) and a warning for hidden files. That path is the file that is sent.
- **Frames.** To act on an element inside a frame, writing must be allowed on the frame's site and on the site of the page around it.
- **Real input.** Clicks and keys are sent as real input events through Chrome's debugger, which is why Chrome shows a "started debugging this browser" bar while the agent writes. It goes away about 20 seconds after the last action. web-hands sends the debugger a short fixed list of commands (mouse, keys, text, screenshot, set a file, answer a dialog) and none that run script in a page.
- **A click goes to whatever is at that spot.** If another element covers the target, the click is refused. Text is typed only after the cursor is confirmed to be in the field.
- **Dialogs.** When a page opens an alert, confirm or prompt, the agent is told what it says and the page's other tools wait. Dismissing it needs no confirmation; accepting it counts as a write.
- **Screenshots** are refused on pages that embed frames your rules do not allow reading, because the picture would show them.
- Not supported: uploading into a file field inside a frame from another site; keyboard shortcuts with modifier keys; drag and drop.

`block` stops the agent from opening and reading a site. It does not stop Chrome from connecting to it: a page on an allowed site can redirect to a blocked one or embed it, and Chrome will load it. web-hands then refuses to read it.

## License

[Apache-2.0](LICENSE)

This project is not affiliated with Google, Anthropic, or any website.
