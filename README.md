# Meetmax

An AI assistant for live meetings and interviews. Meetmax listens to your call, transcribes it on your own
computer, and puts the answer on screen the moment a question is asked. It can also read your screen and
answer that, and it can hand the meeting to a coding agent (Claude Code, Codex, Hermes, anything that speaks
MCP) so the agent can read the transcript, your repositories and your pull requests while the call is running.

**[Download for Windows — `Meetmax-Setup-1.10.0.exe` (183 MB)](https://github.com/UmayerK/meetmax/releases/latest)**
· Apache-2.0 · Windows, macOS and Linux · 21 MCP tools for agents

---

# 1. Set up

Windows is the main target. macOS and Linux work too; differences are marked.

## Install the Windows app (the .exe)

1. Open **[Releases](https://github.com/UmayerK/meetmax/releases)** of this repository and download
   **`Meetmax-Setup-1.10.0.exe`** (183 MB).
2. Run it. Choose a folder (the default is `%LOCALAPPDATA%\Programs\Meetmax`), press **Install**, and leave
   **Start Meetmax and set it up** ticked on the last page. Keep the default folder: it needs no administrator
   rights, while a folder under `C:\Program Files` does, and the installer would fail there.
3. The installer puts Meetmax in the Start menu and on the desktop, then starts it. The speech library and the
   MCP server are already inside the app: nothing is fetched at install time and there is nothing to build.

The build is not code-signed, so the first time Windows SmartScreen says *"Windows protected your PC"*. Click
**More info → Run anyway**. Signing needs a paid certificate; it does not change anything else about the app.

Uninstall from **Settings → Apps → Meetmax**. Meetings in `Documents\Meetmax` and the settings in
`%APPDATA%\Meetmax` are kept, so reinstalling does not lose them.

## The setup window on first launch

Meetmax opens a four-step setup window (a normal window, in the taskbar — unlike the toolbar, it is not hidden):

1. **Answers** — connect the provider that answers: OpenAI, OpenRouter, Anthropic, Google, Groq, DeepSeek,
   Mistral, xAI, Together, Fireworks, Ollama or LM Studio, or any other OpenAI-compatible address. Paste a key,
   press **Load models**, pick a model. There is no Meetmax account and no subscription: you pay that provider
   directly, at its price.
2. **Listening** — system audio, microphone or both, and which microphone. Both is the default: Meetmax then
   labels who said what.
3. **Agents** — the MCP config for Claude Code, Codex or Hermes, ready to copy, and a field to add an agent that
   receives each finished meeting. The MCP server is a Node script, so `node` must be on `PATH`; the agents you
   are connecting are Node tools themselves, so it usually already is.
4. **Ready** — the shortcuts worth remembering.

**Skip setup** or closing the window keeps whatever you already chose. The window is shown once per Windows
user; reopen it any time from the tray icon → **Set up Meetmax…**. The key is encrypted by the main process with
the OS keychain and is never written by this window.

While this window is open the toolbar and the answer panel stay off screen — they float above every other window
and would otherwise take the dialog's clicks and repaint over its buttons — and each click moves one step only,
so a repeated click cannot run the highlight through the buttons. Closing the window brings the toolbar back.

## Run from source instead

Use this to develop, or on macOS/Linux. **What you need first:** [Node.js](https://nodejs.org) **22.12 or
newer** (the LTS installer is fine) and [Git](https://git-scm.com/download/win). After installing Node, open a
new terminal and check `node -v` prints `v22.12.0` or higher. About 10 minutes total.

### Step 1 — Clone the repository

```sh
git clone https://github.com/UmayerK/meetmax.git
cd meetmax/app
```

### Step 2 — Install the JavaScript dependencies (~3 minutes)

```sh
npm ci
```

`npm ci` installs from `package-lock.json`, so you get exactly the versions this was tested with. Use
`npm install` instead only if you are changing dependencies.

### Step 3 — Download the on-device speech library (one time, ~1 minute)

```sh
npm run fetch:asr
```

This downloads the `transcribe.cpp` native library for Windows, macOS and Linux into `vendor/transcribe/`.
Speech recognition runs locally, so this is what makes listening work. Run it once per checkout — the folder
is not in git because the binaries are large. Without it, `npm run dev` starts but Listen fails.

### Step 4 — Start it

Development mode:

```sh
npm run dev
```

Meetmax starts hidden in the tray, not as a big window: look for the Meetmax icon in the notification area and
click it, or press **Ctrl+Space**. The setup window above opens the first time.

### Build the Windows installer yourself

```sh
npm run dist:win
```

`npm run dist:win` does two things: electron-builder packages `app/release/win-unpacked`, then
[NSIS](https://nsis.sourceforge.io) compiles `app/build/installer.nsi` around that folder. The payload is the
app you just built — Electron, the speech library, the MCP server — and the output is
`app/release/Meetmax-Setup-1.10.0.exe` (~183 MB).

It needs `makensis` (`apt install nsis`, `brew install makensis`, or the Windows NSIS installer) but **not**
wine, so it also builds on an ARM machine, and it writes nothing outside `app/release`. The build is unsigned
and can only be *run* on Windows.

`npm run dist:win:builder` is electron-builder's own NSIS target instead. It needs wine on macOS/Linux (it runs
the installer once to create the uninstaller) and an x64 host, but it also writes the portable build,
`Meetmax 1.10.0.exe`. `npm run dist` builds for whichever platform you are on (macOS produces dmg/zip, Linux
AppImage/deb).

### The speech model on first start

The speech model downloads itself: about 534 MB once, in the background, on first start; the log shows
`asr: model download 10%`, `20%`, … It is kept in the app's `userData/models` folder and is not downloaded
again. Listening is ready when the log says `model ready`. This is the only download the app makes; the
installer already contains everything else.

Auto-updates are disabled in this build.

---

# 2. How to use it

### During a meeting

1. Join the call in Teams/Zoom/Meet/whatever you use. Meetmax does not join the call — it listens to your
   computer's audio.
2. Press **Ctrl+L** (or the ▶ button) to start listening. The live transcript appears.
3. When a question is asked, press **Answer** in the Answers panel. You get one line you can say out loud,
   then a few points to expand on.
4. Press the square button to **finish and save**: the transcript and a report are written to
   `Documents/Meetmax` as plain text.

### The toolbar

| Button | Shortcut | What it does |
|---|---|---|
| Eye-off | `Ctrl+B` | Hide or show all Meetmax windows (panic key) |
| ▶ | `Ctrl+L` | Start listening and show the transcript |
| Pause | — | Pause the current session |
| Play | — | Resume it |
| ■ | — | Finish and save the meeting |
| ✕ | — | Discard the session without saving |
| Chat bubble | `Ctrl+Shift+C` | Answers and chat panel |
| Screen | `Ctrl+Enter` | Analyze what is on screen (one click, no typing) |
| Gear | — | Settings |
| Power | — | Quit Meetmax |
| ↑ ↓ ← → | `Ctrl+Arrow` | Move the toolbar to that screen edge |

While Meetmax is running these keys are taken system-wide: `Ctrl+Space` brings the toolbar back to the
centre of the screen, and the others act wherever you are.

On macOS every `Ctrl` is `Cmd`. All of them can be changed in the settings file (`shortcuts`), which the app
reads at start.

### The panel

Four tabs at the top:

- **Answers** — the answer to whatever was asked, the recent answers, the suggestions, and one-click asks:
  **What should I say?**, **Questions to ask**, **Recap so far**. There is a chat box for typing your own
  question at any time.
- **Transcript** — the live transcript, with you and the other side separated. You can type a note into it.
- **Requests** — the running tally of what the other person in your meetings asked you to do. After each
  meeting, one more AI pass reads the transcript, adds new asks, notices repeats and changed deadlines, and
  marks what the meeting says is finished. Each item keeps the exact quote and the meeting it came from, and
  the "By meeting" section is the week-over-week view. Agents see the same list through the MCP tools
  `meetmax_requests` and `meetmax_request_status`. Turn it off with **Track requests** in Settings; meetings
  kept with **Keep meetings on this computer** never take the pass.
- **Settings** — described below.

### Settings worth knowing

| Setting | What it does |
|---|---|
| Meeting language | The language being spoken, for speech recognition |
| Answer language | The language answers and the report are written in |
| Audio source | **System audio** = the call, **Microphone** = you, or both. System audio is the call |
| Microphone | Which input device to record |
| Auto-answer | **Off**, **When a question is asked**, or **After every pause**. On by default once a provider is connected |
| Answer length | Short, medium, or automatic |
| Suggested questions | Off means only the transcript is produced, nothing is sent to the AI for suggestions |
| Keep meetings on this computer | Everything stays in local files: no report, no sync. Meetings kept this way are also never sent to a coding agent |
| Stealth mode | Hidden from screen sharing. On by default (see section 4) |

### Reading the screen

Press **Ctrl+Enter** (or the screen button) and Meetmax takes a screenshot and answers whatever is in it — a
slide, a task, a coding prompt, a question in a chat window. This needs a vision-capable model.

---

# 3. Connect a coding agent (MCP)

Meetmax ships an MCP server that lets a coding agent read the live meeting, search past meetings, read the
repositories you connect, and look up pull requests — including "who wrote this PR?" in the middle of a call.

### Turn the bridge on

**Settings → Agents** in the panel. The bridge is **on by default**. It listens on `127.0.0.1:47913` and
writes `~/.meetmax/bridge.json` (URL + bearer token, mode 0600). Nothing is readable without that token.

### Add an agent

In the same section, fill in:

- **Agent name** — anything, for example `Claude Code`.
- **Agent kind** — `claude-code`, `codex`, `hermes`, or `command`.
- **Command** — for `command`, the program to run. For the preset kinds the default command is used.
- **Arguments** — the flags that make the CLI answer one question and exit: `-p` for Claude Code, `exec`
  for Codex, `-z` for Hermes. Space separated, no quoting.
- **How the question is sent** — `stdin` for Claude Code and Codex, `argument` for Hermes. Hermes takes its
  question as part of `-z` and treats a piped prompt as empty, so the panel defaults to `argument` when you
  pick the Hermes kind. A question sent as an argument arrives on one line; line breaks become spaces.
- **Skip MCP servers** (Claude Code only, on by default) — Claude Code spends several seconds loading your
  MCP servers before it reads the first token. With this on it skips them for meeting questions: measured
  here at 2.8 s instead of 8.5–10.5 s for the same one-word answer. Turn it off if the answer needs a tool
  from one of your MCP servers.
- **Memory file** — optional. Defaults to `~/.meetmax/memory/<name>.md`.
- **Keep a live session** (on by default for every kind except `command`) — see below.

Codex also gets `--skip-git-repo-check` automatically, because Meetmax asks from whatever folder you are
in and Codex refuses to start outside a git repository.

### Repository context in one call

Agents can ask Meetmax for a repository summary — branch, last commits, the tracked file list, the package
manifest and the start of the README — with `meetmax_repo_digest`. It is one call instead of a list, a read and a
`git log`, it is cached for five minutes, and Meetmax builds it when a meeting starts so the first question about
your code does not wait for it. The app hosts the same thing at `GET /repo/digest?cwd=<dir>`.

### Live sessions (why follow-up questions are fast)

Starting a coding CLI costs more than answering a question. With a live session on, Meetmax keeps one
process per agent and sends each new question to it, so your second question of a meeting does not pay for
the start-up of the first.

| Kind | How it stays warm | Keeps the conversation |
| --- | --- | --- |
| Claude Code | one `claude -p` process speaking stream-json | yes, in-process |
| Codex | one `codex app-server` process, one thread per agent | yes, the same thread |
| Hermes | `--resume <session-id>`, the id read back from `--usage-file` | yes, the same session |

Measured on this machine, one-word answer, real CLIs, through Meetmax's own agent code path:

| Question | One-shot | Warm |
| --- | --- | --- |
| Claude Code, first question | 2.8 s | 4.3 s (loads once) |
| Claude Code, follow-up | 2.8 s each | **1.5–1.6 s each** |

The app also starts the process when a meeting begins, not when the first question arrives, which takes the
first answer from about 4.2 s to **3.0 s**. And the answer streams: on a warm follow-up the first words appear at
**1.0 s** and the sentence finishes at 1.5 s, so you are reading while the agent is still writing.

Hermes has no resident mode, so every question still starts its CLI (about 3 s here); what stays warm is
the session, and it answers follow-ups with the earlier questions in context.

The trade-offs, honestly: a live Claude process keeps growing its context, which costs tokens, so Meetmax
starts a fresh one once the conversation passes roughly 180k tokens. Processes idle for ten minutes are
closed, at most three stay open at once, and any error in a live session falls back to a normal one-shot run
so an answer is never lost. Turn it off per agent if you would rather every question start from nothing.

Then:

- **Check** runs the command so a wrong path is caught before a meeting.
- **Send this meeting now** pushes the current (or last) meeting into that agent's memory file.
- Turn on auto-share (the agent's row) and every finished meeting is appended to its memory automatically, so
  the next meeting starts with the last one in context. A meeting kept on this computer is never shared.

### Point your agent at the MCP server

**Copy MCP config** in Settings → Agents copies the right snippet for the kind you picked. By hand, with
`/abs/path` replaced by the absolute path to this repository:

**Claude Code**

```sh
claude mcp add meetmax -- node "/abs/path/mcp/server.mjs"
```

**Codex** — `~/.codex/config.toml`

```toml
[mcp_servers.meetmax]
command = "node"
args = ["/abs/path/mcp/server.mjs"]
```

**Hermes** — `~/.hermes/config.yaml`

```yaml
mcp_servers:
  meetmax:
    command: node
    args: ["/abs/path/mcp/server.mjs"]
```

**Any other client**

```json
{ "mcpServers": { "meetmax": { "command": "node", "args": ["/abs/path/mcp/server.mjs"] } } }
```

On Windows write the path with forward slashes (`C:/Users/you/meetmax/mcp/server.mjs`) or double the
backslashes inside JSON/TOML. The server needs **Node 20 or newer on PATH**; it has no dependencies.

There is a command-line helper for all of this:

```sh
cd mcp
node cli.mjs doctor              # check the bridge, tools, repos, git/gh and installed agents
node cli.mjs print-config codex  # print the snippet for one agent
node cli.mjs install claude-code # print the install command (add --run to execute it)
node cli.mjs tools               # list the 21 tools
```

### Connect your repositories

The repo and PR tools only read repositories you list in `~/.meetmax/repos.json`:

```json
{ "repos": [{ "name": "meetmax", "path": "/home/you/code/meetmax" }], "default": "meetmax" }
```

A call that names no repository uses `default`, then `MEETMAX_REPO`, then the only entry, then the git work
tree around the server's working directory. `.git`, `.env` and other secret files are never returned, and
paths are checked against the real path of the repository before any read.

For pull requests, either the GitHub CLI (`gh auth login`) or `GITHUB_TOKEN`/`GH_TOKEN` is needed.

### What the agent can do

21 tools: `meetmax_meeting_context`, `_search`, `_save`, `_push_all`; `meetmax_requests`, `meetmax_request_status`; `meetmax_agent_list`, `_ask`,
`_submit`, `_result`, `_share_note`; `meetmax_repo_list`, `_read`, `_search`, `_git_log`, `_git_blame`,
`_status`, `_digest`; `meetmax_pr_list`, `_show`, `_author`.

Two things worth knowing:

- **Fast questions** — "who wrote this PR?", "where is this function?", "what changed on this branch?" —
  are answered by git and the GitHub API in about a second, without starting an agent.
- **Slow questions** go to the agent with `meetmax_agent_submit`, which returns a job id immediately. The
  agent keeps talking while the CLI thinks, then `meetmax_agent_result` collects the answer. The Meetmax
  panel shows a live timer (`Claude Code is answering a question — 7s`) so you can see it working. One
  question per agent at a time; a second one queues; answers stay readable for 10 minutes.

`meetmax_agent_ask` also takes `mode`: `quick` (two sentences for a live moment), `detailed`, or `both`.
Full details, environment variables and security notes: [mcp/README.md](mcp/README.md).

---

# 4. Privacy and screen-share hiding

Stealth mode is **on by default** and it is the one thing this fork is careful not to break: the whole bridge
and MCP layer is wired so it never receives a window object, so agent code cannot touch window behaviour.

What that actually gives you:

- **Windows 10 version 2004 and newer** — the window is removed from capture entirely
  (`SetWindowDisplayAffinity` with `WDA_EXCLUDEFROMCAPTURE`): screen shares, recordings and screenshots
  show nothing where it is.
- **Older Windows** — the window is captured as a black rectangle.
- **macOS** — `NSWindowSharingNone`. Apps that use the newer ScreenCaptureKit API can still capture it.
- **Linux** — Electron offers no equivalent, so assume it is visible.

The window also stays on top and out of the taskbar. Protection takes effect on the next desktop
composition, so a capture started the same instant the window appears can still contain it. Test once with
your own conferencing app before you rely on it in an interview.

No bot joins your meeting: Meetmax listens to your computer's audio and speech recognition runs on this
computer, always — the audio is never uploaded. The bridge is local-only and token-gated; nothing is
reachable from the network.

---

# 5. If something does not work

| Symptom | Cause and fix |
|---|---|
| `npm run dev` opens nothing | Meetmax lives in the tray. Click the tray icon, or press `Ctrl+Space` |
| Listen fails immediately | `npm run fetch:asr` was not run, or the model is still downloading. Check the log for `model ready` |
| "no bridge file" from an agent | Meetmax is not running, or Settings → Agents is off. Start Meetmax, or press **New token** |
| An agent shows as not found | The CLI is not on PATH. On Windows npm installs `claude`/`codex` as `.cmd` files; Meetmax starts those through `cmd.exe` but Node must be on PATH |
| Answer never arrives | The agent CLI itself is slow or stuck (5–30 s is normal for a simple question, minutes for a hard one). Use `meetmax_agent_submit` so nothing blocks |
| Port 47913 already in use | Another copy of Meetmax is running. Quit the first one |
| Screen analysis gives a bad answer | The chosen model is not vision-capable. Pick one that is |
| `npm run dist:win` fails | Run `npm run fetch:asr` first (the installer bundles the speech library), and install NSIS so `makensis` is on PATH |

---

# 6. What has been tested

Build and tests, run on Linux with Node 24 against the current commit:

- TypeScript: **0 errors** across app and electron.
- App tests: **260 tests in 24 files pass** (`npm test`).
- UI harness (`node scripts/ui-surfaces.mjs`, real app over the DevTools protocol): **65/65 checks pass, plus one skip**,
  one skip (Pause/Resume needs an audio-capture library this machine does not have). One of the checks loads
  the audio module the capture path uses and asserts it reports **16 kHz and posts 2048-byte stereo PCM16
  chunks**, so the fast path is proven inside the app rather than assumed.
- MCP server: **149 tests pass, 0 fail** (`cd mcp && node --test`).
- Production build succeeds (`npm run build`).
- End-to-end bridge check (`node scripts/bridge-smoke.mjs`): **16/16 steps** — real app booted headless, bridge
  file written, HTTP calls made, MCP server spoken to over stdio, all 21 tools listed, a background submit and
  its result collected.
- **Real agent CLIs, through Meetmax's own agent code path** (throwaway test, deleted after the run):
  - Claude Code 2.1.337, one-shot: **2.8 s** with `--strict-mcp-config`; 8.5–10.5 s without it, which is the
    per-question cost of loading MCP servers.
  - Claude Code with a live session: **4.3 s** for the first question (the process starts once), then
    **1.50 s and 1.64 s** for the next two — and the third answer showed it still had the first question in
    context.
  - Hermes, question passed as the `-z` argument: **3.1 s and 3.8 s** for two questions in the same resumed
    session, the second answered from the earlier question's context.
  - Codex CLI 0.174.0 `app-server` completes the JSON-RPC handshake, opens a thread and accepts a turn on
    this machine; with no Codex login the turn ends `401 Unauthorized`, so a Codex answer could not be seen.
- **Latency measured against the local OpenAI-compatible gateway** (`http://127.0.0.1:20128/v1`): first token
  at **1007 ms ± 5 ms for every model tried** (`auto/best-fast`, `auto/fast`, `auto/cheap`, `auto/gemini`), so
  that gateway adds about a second of its own before any model starts. Warm keep-alive sockets saved nothing
  on loopback (no handshake to avoid) — they exist for remote providers, where each question would otherwise
  pay a fresh TCP+TLS handshake.

**Not tested, stated plainly:**

- **A Codex live session has never produced an answer here** — no login on this machine. The protocol
  handshake, thread creation and turn submission are proven; parsing of a completed turn is covered by unit
  tests against a fake app server, not by a real one.
- **The installer has not been run on Windows.** This machine is Linux/ARM with no wine, so the actual
  install, the Start-menu and desktop shortcuts, the uninstall entry, the SmartScreen prompt and a first
  launch from `%LOCALAPPDATA%\Programs\Meetmax` have not been seen. The script compiles and its payload is
  verified; the Windows execution is the step that needs your machine.
- **The Windows launch path** (`.cmd` shims through `cmd.exe`, argument validation, PATHEXT resolution) is
  covered by unit tests that inject `platform: "win32"`, not by a Windows machine. First Windows run may turn
  up path issues.
- **No real meeting audio was recorded.** The capture changes (audio-thread conversion in 32 ms batches,
  capture started as soon as the engine begins connecting, a 20-second pre-roll, no gain control on the mic)
  are covered by unit tests and by the in-app worklet check, but nobody has listened to a real mic or a real
  Windows loopback with this build. Whether the first word is now whole is your call to make on a real call.
- **No real Codex answer was seen** (no login on this machine). Claude Code and Hermes were both exercised
  end to end.
- The panel timer was checked against the real UI: a 25-second agent showed `Slow agent is answering a
  question — 0s`, then `— 3s` three seconds later, and the row disappeared once the answer arrived. The same
  test fails (exit 1) when the agent answers instantly, so it cannot pass vacuously.
- The setup window was driven over the DevTools protocol on a clean profile: it opens by itself on first
  launch, shows all four steps, prints the real bridge address and the real `claude mcp add meetmax …`
  command, and **Finish** hides it and writes `onboardingDone`. A second launch with the same profile shows
  the toolbar and not the wizard. Run with `LANG=zh_CN.UTF-8`, the same check passed 18/18: every visible
  string stayed English, `document.documentElement.lang` is `en`, and no Chinese characters appeared in the
  window or the panel. The same run also sends a burst of **25 clicks** on **Next** and asserts the wizard moved
  exactly one step, and that the toolbar is off screen while the wizard is open and back after **Finish**.
- The extracted `app.asar` contains **no CJK text** in its JavaScript, HTML or CSS, and the shipped language
  list uses English names only ("Chinese", never a native-script spelling).
- The Windows installer was built here (`npm run dist:win`, 183 MB) and unpacked again with 7-Zip: its 214
  payload files are byte-for-byte the files in `release/win-unpacked` (only NSIS's own `$PLUGINSDIR` helpers
  differ), so the installer really contains the app, the speech library and the MCP server.

---

# 7. License

Meetmax is released under the [Apache License 2.0](LICENSE) — see [NOTICE](NOTICE) as well. You can use,
modify and redistribute it, including commercially, as long as the license and notice files travel with it.
