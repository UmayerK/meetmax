# Meetmax MCP server

Meetmax keeps the meeting: it records, transcribes and remembers what was said. This server lets a
coding agent (Claude Code, Codex, Hermes, or any MCP client) ask Meetmax about it, and read the
repositories and pull requests you have connected, without copy-pasting anything.

## What you need

1. **Meetmax running**, with **Settings → Agents** turned on. That starts a local bridge and writes
   `~/.meetmax/bridge.json` (URL and token).
2. **This server**: `node /abs/path/to/mcp/server.mjs`. Plain Node 20+, no dependencies, no install step.
3. **An MCP client** configured to launch the server (below).

The server can start before Meetmax does. It re-reads the bridge file on every call, so it recovers
when Meetmax is opened later or the token is regenerated.

## Connect a client

Replace `/abs/path` with the absolute path to this repository.

**Claude Code**

```sh
claude mcp add meetmax -- node /abs/path/mcp/server.mjs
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
{
  "mcpServers": {
    "meetmax": {
      "command": "node",
      "args": ["/abs/path/mcp/server.mjs"]
    }
  }
}
```

## Tools

Meeting
- `meetmax_meeting_context` — the live (or last) meeting: transcript, notes, instructions and recent answers.
- `meetmax_meeting_search` — find past meetings by words in their title or transcript.
- `meetmax_meeting_save` — write the meeting into an agent's memory file.
- `meetmax_meeting_push_all` — push the meeting to every agent that has auto-share on.
- `meetmax_requests` — the running tally of what the boss or counterpart asked the user to do, with deadlines and a per-meeting trail.
- `meetmax_request_status` — mark a request done, open again or dropped, so the tally stays honest.

Projects
- `meetmax_projects_list` — every project (one long-lived memory per thread of work): id, name, which is
  active, open asks, meetings, last meeting, attached repositories. Bridge: `GET /projects`.
- `meetmax_project_memory` — one project's memory, `{ project?: name or id, meetings?: 1-30 }`, the active
  project by default. Bridge: `GET /projects/memory?project=&meetings=`, which answers
  `{ memory: { id, name, active, state, repos[{path,name,branch,lastCommit}], stats, asks[{id,text,status,due,timesAsked,firstAt,lastAt}],
  decisions[{id,text,at,status:"live"|"superseded",supersededBy?,supersededByText?,supersededAt?}], topics[{label,weight,lastAt}],
  meetings[{meetingId,title,at}], totals } }`. Bounded: at most 40 open + 10 closed asks, 30 live + 15 overturned
  decisions, 20 topics and 30 meetings (10 by default); `totals` says how many there are in all.
  A decision a later meeting reversed ("we're not shipping Tuesday") is kept with `status: "superseded"` and
  is never presented as current. Privacy: the memory is only what the project stored after each digested
  meeting. Meetings kept on this computer (`localOnly`) are never digested, so they add nothing, and a
  meeting switched to local-only later drops out of the meeting list. No transcript and no voice profile
  is ever returned.

Agents
- `meetmax_agent_list` — the agents connected in Meetmax.
- `meetmax_agent_ask` — ask a connected agent a question and return its answer.
- `meetmax_agent_share_note` — hand a note to a connected agent's memory.

Repositories and pull requests
- `meetmax_repo_list` — list a directory in a connected repository.
- `meetmax_repo_read` — read a file, optionally a line range.
- `meetmax_repo_search` — search file contents.
- `meetmax_repo_git_log` — recent commits, optionally for one path.
- `meetmax_repo_git_blame` — who last changed each line.
- `meetmax_repo_status` — branch and working-tree summary.
- `meetmax_repo_digest` — branch, last commits, tracked files, manifest and README start, in one call.
- `meetmax_pr_list` — list pull requests.
- `meetmax_pr_show` — one pull request in detail.
- `meetmax_pr_author` — a plain answer to "who wrote this change?".

Tools are discovered at startup from `mcp/tools/*.mjs`; a file that fails to load is reported on stderr
and skipped. Point `MEETMAX_MCP_TOOLS_DIR` at another directory to load a different set.

## Configuration

| Variable | Purpose |
|---|---|
| `MEETMAX_BRIDGE_FILE` | Use this discovery file instead of `~/.meetmax/bridge.json`. |
| `MEETMAX_BRIDGE_URL`, `MEETMAX_BRIDGE_TOKEN` | Override the URL and/or token from the file. |
| `MEETMAX_MCP_TOOLS_DIR` | Load tools from this directory instead of `mcp/tools/`. |
| `MEETMAX_REPOS` | Comma-separated repository paths to use when there is no `repos.json`. |
| `MEETMAX_REPO` | The repository a repo or PR tool uses when the call names none. |
| `GITHUB_TOKEN`, `GH_TOKEN` | Read pull requests over the REST API when `gh` is missing or not logged in. |

### Repositories

The repo and PR tools read only the repositories you list in `~/.meetmax/repos.json`:

```json
{ "repos": [{ "name": "meetmax", "path": "/home/you/code/meetmax" }], "default": "meetmax" }
```

A call that names no repository uses `default`, then `MEETMAX_REPO`, then the only entry, then the git
work tree around the server's working directory. Absolute paths are accepted only when they are one of
those repositories. `.git`, `.env` and other secret files are never returned.

## Agents in the app

**Settings → Agents** in the panel has three things: the bridge switch (on by default, and nothing is
readable until you connect a client), the list of agents, and **Copy MCP config**, which pastes the right
snippet for Claude Code, Codex, Hermes or a plain JSON client.

An agent is a name, a kind (`claude-code`, `codex`, `hermes` or `command`), the command to run, and an
optional memory file. A memory file is a markdown file the meeting is appended to — that is how an agent
"remembers" the last meeting without being asked. `Send` pushes the current (or last) meeting to one
agent; auto-share pushes every finished meeting to that agent, so the next one starts with context.
An agent added without a memory file defaults to `~/.meetmax/memory/<name>.md`. `Check` runs
`command --version` so a wrong path is caught before a meeting.

Agent commands run in your home directory, not in the app bundle: `meetmax_agent_ask` takes an optional
`cwd` so a question about a repository is answered with that repository in front of the agent, and
`MEETMAX_AGENT_CWD` sets the default when no `cwd` is given.

`meetmax_agent_ask` also takes `mode`: `quick` (two sentences, for a live moment), `detailed` (the full
explanation with files and functions) or `both` (quick answer first, detail below). Leave it out and your
question is sent exactly as written.


### Asking a slow agent without waiting

`meetmax_agent_ask` waits for the answer, which is right for a short question and wrong for a big one.
The pair below hands the waiting to the client instead, so the conversation keeps moving:

1. `meetmax_agent_submit` starts the question and returns a `jobId` straight away.
2. While it runs, call the instant tools — `meetmax_pr_author`, `meetmax_repo_search`,
   `meetmax_repo_git_blame`, `meetmax_repo_read` — and answer what you can from them.
3. `meetmax_agent_result` with the `jobId` waits up to `waitMs` (default 20000) and returns the answer, or
   says it is still running so you can call again later.

One question per agent runs at a time; a second one queues rather than starting a second CLI. Finished
answers stay readable for 10 minutes, and the Meetmax panel shows a live timer while an agent is working.

**Windows.** npm installs agent CLIs such as `claude` and `codex` as `.cmd` shims. Meetmax finds them with
PATHEXT and starts them through `cmd.exe` with every argument checked first, and your prompt always goes in
on stdin, never the command line. Paths with spaces and backslashes are quoted in the copied config. A real
`.exe` is started directly. Node 20 or newer must be on your PATH for the MCP server.

## Security

- The bridge listens on `127.0.0.1` only; nothing is reachable from the network.
- Every request carries a bearer token stored in `~/.meetmax/bridge.json` (mode 0600). Regenerate it in
  Settings → Agents if it leaks. The server never logs the token.
- Repository access is read-only. Tools write only under `~/.meetmax/` and the memory files you
  configured in Settings → Agents.
- Nothing leaves your machine except what the agent itself does with the answers it receives.

## Development

```sh
cd mcp
node --test
```

The server speaks MCP over stdio: one JSON-RPC message per line on stdin, one per line on stdout.
Stdout carries JSON-RPC only; diagnostics go to stderr.

The app side is in `app/`: `electron/services/bridge.ts` is the loopback server,
`electron/services/agents.ts` the agent registry, and `shared/bridge.ts` the types both sides use.
`cd app && node scripts/bridge-smoke.mjs` boots the real app headless, waits for the bridge file, then
drives it over HTTP and through this server — the end-to-end check for the whole feature.
