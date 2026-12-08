# web-hands

Lets a local AI agent operate your own Chrome, under site rules you set. No external server.

[한국어](README.ko.md)

> **Status: early version (0.1.0).** macOS and Chrome only, installed from source, tested with Claude Code. Reading has been used on real sites. Clicking, typing and uploading have so far been exercised only on the practice pages in this repository. Expect rough edges, and please report them.

## What it is

- **Local only.** An MCP server, a native messaging host and a Chrome extension, all running on your machine. There is no web-hands server and web-hands collects nothing. Page content the agent reads is passed to the AI tool you connect, and what happens to it from there follows that tool's policy. See [PRIVACY.md](PRIVACY.md).
- **You set the rules.** A rules file says, per site, whether the agent may do nothing, read, or write. Sites that are not listed ask you first.
- **The extension enforces them.** Rules are checked at the last point before a page is touched, and writes ask for confirmation in a Chrome window the agent cannot see or answer.

The agent can open, navigate and close its own tabs, read the pages in them (outline, text, search, scroll, screenshot), and, where you allow writing, click, type, choose from dropdowns, upload files and answer dialogs. It works in background tabs, kept in a tab group named "web-hands". It never touches tabs you opened yourself.

## Install

You need macOS, Chrome, Node.js 22 or later, and Claude Code.

```sh
git clone https://github.com/web-hands/web-hands.git
cd web-hands
npm install
npm run setup    # builds, installs the native host for your user, prints the remaining steps
```

`npm run setup` writes to two places outside this folder: `~/.web-hands/` (the host, its launcher, your rules and settings, the activity log, and a socket per connected Chrome profile) and Chrome's `NativeMessagingHosts` folder (one file that tells Chrome where the host is). It does not load the extension or change your Claude Code configuration. It prints how to do both, with the exact paths:

1. **Load the extension.** Open `chrome://extensions`, turn on "Developer mode", click "Load unpacked" and choose the `dist/extension` folder (not `extension`). The ID on its card must match the one setup printed.
2. **Register the MCP server.** `claude mcp add --scope user web-hands -- node /path/to/web-hands/dist/server/index.js`
3. **Check.** `npm run doctor` checks every link between Claude Code and the extension and says which one is broken.

Then start a new Claude Code session and ask it to open a page. The first time the agent goes to a site, Chrome asks you what to allow there.

The extension asks for access to all sites, the debugger, and native messaging. What it does with them is decided by your rules; the reasons are under [Writing](#writing) and [What it stops, and what it does not](#what-it-stops-and-what-it-does-not).

**Update:** `git pull`, `npm install`, `npm run setup`, then press the reload button on the extension's card and start a new Claude Code session. Run `npm run setup` again after switching Node versions too.

**Remove:** remove the extension in `chrome://extensions`, run `claude mcp remove --scope user web-hands`, and delete `~/.web-hands` and `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/com.web_hands.host.json`.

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
| `write` | Also click, type and upload. Before the first action Chrome asks you: refuse, allow once, allow for 15 minutes on that site, or always allow. |
| `auto` | Click and type without asking. "Always allow" in that window sets it for the one site; written into the file by hand, it needs your approval like any raise. Uploads are still asked about. |

- `*.example.org` covers every subdomain of example.org, but not example.org itself.
- `default` applies to sites that are not listed. It can be `block`, `ask` or `read`.
- The agent can edit this file, and you can ask it to. A change that gives more permission anywhere does nothing until you approve it in a window Chrome opens. The window appears the next time the agent uses a web-hands tool, not at the moment the file is saved. A change that takes permission away applies immediately.
- A file that is not valid is ignored whole, and the rules that were in force stay. `npm run doctor` says what is wrong with it.
- Only `http` and `https` pages can ever be used. Local files, `chrome://` pages and the Chrome Web Store are blocked whatever the rules say.

## More than one Chrome profile

If you keep separate Chrome profiles (personal, work), load the extension in each one you want the agent to reach. Each connects on its own.

- **Names.** Every profile has a name, shown at the top of the page the web-hands toolbar icon opens, where you can change it (lowercase letters, digits and `-`). Until you do, it is a made-up one like `profile-7f3a`.
- **Choosing.** With one profile connected, nothing changes. With more, the agent has to say which profile a new tab opens in, and is told to ask you if you did not say. So say it: "open it in my work profile".
- **Rules.** Every profile reads `rules.json`, unless a file named after the profile exists (`rules.work.json`): then that profile uses that file and nothing else. To keep the agent out of a profile altogether, give it `{"default": "block", "sites": {}}`.
- **Approval is per profile.** What you approved in one profile is not approved in another: a profile that shares `rules.json` asks you, in its own window, before any of the file's permissions apply there. The other side of sharing a file: an answer you give in one profile shows up as a change to approve in the other, and a block applies in both at once.
- **Activity.** The activity page shows what was done in that profile only. The log files record the profile name on every line.

The agent picks the profile it asks for; what it may do there is decided by that profile's rules, as everywhere else.

## Writing

- **You confirm.** On a `write` site the window names the site and the action ("Click: button \"Send\"", "Type 12 characters in: textbox \"Title\""). What is typed is not shown, only how much. "Allow for 15 minutes" covers that one site; it ends when the browser closes, when the rule is lowered, or when you press Cancel on Chrome's debugging bar. "Always allow" saves the site as `auto` in the rules file.
- **Uploads are asked about separately**, on every site and at every level, with the file's real path shown (symbolic links followed) and a warning for hidden files. That path is the file that is sent. You can allow the file only, or its folder for that site, for 15 minutes or always: files directly in that folder then go to that site without a question. Folders inside it, other sites, and hidden files and folders are still asked about, every time. The allowed folders are kept in the extension, per Chrome profile, not in a file the agent can edit.
- **Stop.** Cancel on Chrome's debugging bar, or "Withdraw all" on the activity page, ends every 15-minute allowance, and makes `auto` sites and always-allowed folders ask again until you allow each one again or restart Chrome.
- **Several lines in one call.** Line breaks in typed text are pressed as Enter, so a whole text goes in at once. In a one-line field, where Enter sends the form, such text is refused.
- **Closing a tab with unsaved work.** If the page asks whether it may be left, the tab stays open and the agent is told; leaving counts as a write.
- **Frames.** To act on an element inside a frame, writing must be allowed on the frame's site and on the site of the page around it.
- **Real input.** Clicks and keys are sent as real input events through Chrome's debugger, which is why Chrome shows a "started debugging this browser" bar while the agent writes. It goes away about 20 seconds after the last action. web-hands sends the debugger a short fixed list of commands (mouse, keys, text, screenshot, set a file, answer a dialog) and none that run script in a page.
- **A click goes to whatever is at that spot.** If another element covers the target, the click is refused. Text is typed only after the cursor is confirmed to be in the field.
- **Editors that draw their own text.** Plain text can be clicked like a control, and the outline marks the field that holds the cursor as `focused`, even when that field is hidden. So the agent can click an editor's title or body and then type into the unseen field the editor takes its keys from. What is typed arrives as plain characters.
- **Dialogs.** When a page opens an alert, confirm or prompt, the agent is told what it says and the page's other tools wait. Dismissing it needs no confirmation; accepting it counts as a write.
- **Screenshots** are refused on pages that embed frames your rules do not allow reading, because the picture would show them.
- Not supported: uploading into a file field inside a frame from another site; keyboard shortcuts with modifier keys; pasting, including formatted text; drag and drop.

## Seeing what it did

Click the web-hands icon in Chrome's toolbar. The page that opens shows:

- what the agent may do without asking: sites and upload folders allowed for 15 minutes or always, with a button to undo each lasting one and one that withdraws everything;
- the rules in force (which can differ from `rules.json` while a change waits for your approval);
- recent activity, newest first: every tool call, every refusal, every question you were asked and what you answered. Tick "refused only" to see just what was stopped.

The same record is kept as text in `~/.web-hands/log/`, one file per day. Nothing is sent anywhere. `~/.web-hands/config.json` has two settings:

```json
{ "keepDays": 30, "logText": false }
```

`keepDays` is how many days of log files to keep. With `logText` off, the log records how many characters were typed, not what; turn it on to record the text as well, which includes anything typed into password fields. Page content and screenshots are never logged.

## What it stops, and what it does not

**It stops**

- an agent that was fooled by instructions hidden in a page from opening or operating a site you did not allow;
- writing or uploading that you did not allow: each is confirmed, unless you allowed that site or that folder beforehand;
- opening files on your Mac in the browser to read them;
- the agent editing the rules file to give itself more permission.

**It does not stop**

- **What you allowed for good.** On a site you set to always allow, and for a folder you always allow uploads from, there is no question. An agent fooled by a page acts on that site, or sends a file from that folder to that site, without one. Give these only where you would accept that. The folder is a boundary only against an agent that cannot write files: one that can (Claude Code can) is able to copy any file into an allowed folder first, under any name.
- **Other programs on your account.** An agent with terminal access, or any program running as you, can touch web-hands' code or its socket directly. An extension loaded from a folder can have its files changed. An install from the Chrome Web Store, where Chrome protects the files, is planned.
- **Information moving between sites you allowed.** If the agent reads something on site A and types it into site B where writing is allowed, the rules cannot tell. The confirmation before writing is the defence.
- **Leaks through the address.** Opening or navigating to a URL can carry content in the address, and on a site you allowed for reading it happens without a question. That site's server receives it. A site the agent has not been to asks first, so the defence is not to allow reading broadly on sites you do not trust. The log keeps the full address of every move.
- **Chrome connecting to a blocked site.** `block` stops the agent from opening and reading a site. A page on an allowed site can still redirect to a blocked one or embed it, and Chrome will load it. web-hands does not read it, and does not report the title of a tab that ended up there.
- **The agent erasing the activity log.** The agent can edit `config.json`, and an agent with file access can delete the log files. The log is for you to look back on, not evidence that is protected from the agent.
- **Prompt injection itself.** There is no complete defence. Fixed rules only limit how far the damage can go.

To report a security problem, see [SECURITY.md](SECURITY.md).

## What it will not do

No detection evasion (pretending to be human, solving CAPTCHAs, dodging rate limits) and no bulk scraping or crawling features.

## Your responsibility

Keeping to the terms of use of each site you use this on is your responsibility. Many sites restrict automated access.

## Development

```sh
npm test         # builds first, then runs the tests
npm run e2e      # checks the tools in your real Chrome
```

`npm run e2e` runs against the practice pages in `test/pages`, served from localhost. It opens background tabs and closes them. It needs you at the keyboard: Chrome asks about a few local addresses, about writing, and about uploading a small sample file, and the script tells you what to answer each time.

Some tests run only on macOS.

## License

[Apache-2.0](LICENSE). Third-party code is listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

This project is not affiliated with Google, Anthropic, or any website.
