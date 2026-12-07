import { execFile } from "node:child_process"
import { promises as fsp, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"

const IGNORED_DIRS = new Set([".git", "node_modules", ".venv", "dist", "build", "target", ".next"])
const MAX_READ_BYTES = 200 * 1024
const MAX_FILE_BYTES = 10 * 1024 * 1024
const MAX_BUFFER = 8 * 1024 * 1024
const GIT_TIMEOUT_MS = 15000
const WALK_MAX_FILES = 5000
const WALK_MAX_FILE_BYTES = 2 * 1024 * 1024
const BLAME_MAX_LINES = 200
const OUTSIDE = "Path is outside the repository"
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

const BLOCKED_NAME_PATTERNS = [
  /^\.env$/,
  /^\.env\..*/,
  /\.pem$/,
  /\.key$/,
  /\.p12$/,
  /\.pfx$/,
  /^id_rsa/,
  /^id_ed25519/,
  /^\.npmrc$/,
  /^\.netrc$/,
  /^credentials/,
  /^secrets/
]

export function isBlockedName(name) {
  const lower = String(name).toLowerCase()
  return BLOCKED_NAME_PATTERNS.some((re) => re.test(lower))
}

/** Runs a program without a shell. Never rejects: failures come back as a non-zero `code`. */
export function defaultExec(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(
      cmd,
      args,
      { timeout: GIT_TIMEOUT_MS, maxBuffer: MAX_BUFFER, ...opts, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err) return resolve({ stdout, stderr, code: 0 })
        if (err.code === "ENOENT") return resolve({ stdout: "", stderr: `${cmd}: command not found`, code: 127 })
        resolve({
          stdout: stdout ?? "",
          stderr: stderr || err.message,
          code: typeof err.code === "number" ? err.code : 1
        })
      }
    )
  })
}

function within(root, target) {
  return target === root || target.startsWith(root.endsWith(path.sep) ? root : root + path.sep)
}

function realOrResolve(p) {
  try {
    return realpathSync(p)
  } catch {
    return path.resolve(p)
  }
}

/** Joins relPath onto root, refusing `..`, absolute escapes and symlinks that leave the root. */
export function safeJoin(root, relPath) {
  const rel = String(relPath ?? "")
  if (rel.includes("\0")) throw new Error(OUTSIDE)
  const lexRoot = path.resolve(root)
  const abs = path.resolve(lexRoot, rel || ".")
  if (!within(lexRoot, abs)) throw new Error(OUTSIDE)

  // Resolve symlinks on the deepest part that exists, so a link inside the repo cannot lead out of it.
  const realRoot = realOrResolve(lexRoot)
  let probe = abs
  for (;;) {
    let real = null
    try {
      real = realpathSync(probe)
    } catch {
      // does not exist (yet): check its parent instead
    }
    if (real !== null) {
      if (!within(realRoot, real)) throw new Error(OUTSIDE)
      break
    }
    const parent = path.dirname(probe)
    if (parent === probe) break
    probe = parent
  }
  return abs
}

function toRel(root, abs) {
  return path.relative(root, abs).split(path.sep).join("/") || "."
}

async function gitRootFrom(dir) {
  let current = path.resolve(dir)
  for (;;) {
    try {
      await fsp.stat(path.join(current, ".git"))
      return current
    } catch {
      // keep walking up
    }
    const parent = path.dirname(current)
    if (parent === current) return null
    current = parent
  }
}

async function loadConfig(env, readFile) {
  const file = path.join(env.HOME || os.homedir(), ".meetmax", "repos.json")
  let raw
  try {
    raw = await readFile(file, "utf8")
  } catch (err) {
    if (err?.code === "ENOENT") raw = null
    else throw new Error(`Could not read ${file}: ${err?.message ?? err}`)
  }

  const entries = []
  let defaultKey = null
  if (raw !== null) {
    let json
    try {
      json = JSON.parse(raw)
    } catch {
      throw new Error(`${file} is not valid JSON`)
    }
    for (const item of Array.isArray(json?.repos) ? json.repos : []) {
      if (item && typeof item.path === "string" && item.path) {
        entries.push({ name: String(item.name || path.basename(item.path)), path: item.path })
      }
    }
    if (typeof json?.default === "string" && json.default) defaultKey = json.default
  }
  for (const p of String(env.MEETMAX_REPOS || "").split(",")) {
    const trimmed = p.trim()
    if (trimmed && !entries.some((e) => e.path === trimmed)) {
      entries.push({ name: path.basename(trimmed), path: trimmed })
    }
  }
  if (env.MEETMAX_REPO) defaultKey = env.MEETMAX_REPO
  return { file, entries, defaultKey }
}

function findEntry(entries, key) {
  const byName = entries.find((e) => e.name === key)
  if (byName) return byName
  if (!path.isAbsolute(key)) return null
  const target = realOrResolve(key)
  return entries.find((e) => realOrResolve(e.path) === target) ?? null
}

async function finish(entry) {
  let root
  try {
    root = await fsp.realpath(entry.path)
    if (!(await fsp.stat(root)).isDirectory()) throw new Error("not a directory")
  } catch {
    throw new Error(`Repository "${entry.name}" points to ${entry.path}, which is not an accessible directory`)
  }
  return { name: entry.name, path: entry.path, root }
}

function configHelp(file) {
  const shown = file.replace(os.homedir(), "~")
  return (
    `No repository is configured. Add one to ${shown} ` +
    `({"repos":[{"name":"myrepo","path":"/abs/path"}],"default":"myrepo"}), ` +
    `set MEETMAX_REPOS=/abs/path (or MEETMAX_REPO), or run the server from inside a git work tree.`
  )
}

/**
 * Picks the repository a tool should read. Precedence: explicit argument, configured default,
 * the only configured entry, then the git work tree around `cwd`.
 */
export async function resolveRepo(arg, { env = process.env, cwd = process.cwd(), readFile = fsp.readFile } = {}) {
  const cfg = await loadConfig(env, readFile)
  const names = cfg.entries.map((e) => e.name).join(", ") || "none"
  const key = typeof arg === "string" ? arg.trim() : ""

  if (key) {
    const hit = findEntry(cfg.entries, key)
    if (hit) return finish(hit)
    if (path.isAbsolute(key)) {
      const cwdRoot = await gitRootFrom(cwd)
      if (cwdRoot && realOrResolve(cwdRoot) === realOrResolve(key)) {
        return finish({ name: path.basename(cwdRoot), path: cwdRoot })
      }
      throw new Error(`${key} is not a connected repository. Connected: ${names}. Add it to ${cfg.file.replace(os.homedir(), "~")} or MEETMAX_REPOS.`)
    }
    if (SLUG_RE.test(key)) {
      throw new Error(
        `"${key}" looks like a GitHub repository (owner/name), not a local one. ` +
          `Use the pull request tools for GitHub repositories, or pass the name of a connected local repository (${names}).`
      )
    }
    throw new Error(`Unknown repository "${key}". Connected repositories: ${names}.`)
  }

  if (cfg.defaultKey) {
    const hit = findEntry(cfg.entries, cfg.defaultKey)
    if (hit) return finish(hit)
    if (path.isAbsolute(cfg.defaultKey)) return finish({ name: path.basename(cfg.defaultKey), path: cfg.defaultKey })
    throw new Error(`The default repository "${cfg.defaultKey}" is not in the connected list (${names}).`)
  }
  if (cfg.entries.length === 1) return finish(cfg.entries[0])

  const cwdRoot = await gitRootFrom(cwd)
  if (cwdRoot) return finish({ name: path.basename(cwdRoot), path: cwdRoot })

  if (cfg.entries.length > 1) {
    throw new Error(`Several repositories are connected (${names}) and none is the default. Pass \`repo\` or set a default.`)
  }
  throw new Error(configHelp(cfg.file))
}

function resolveFor(args, ctx) {
  return resolveRepo(args?.repo, { env: ctx.env ?? process.env, cwd: ctx.cwd ?? process.cwd(), readFile: ctx.readFile })
}

function git(ctx, root, args) {
  const exec = ctx.exec ?? defaultExec
  return exec("git", ["-C", root, "-c", "core.quotepath=off", ...args], {
    cwd: root,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    // read-only: stops `git status` from refreshing (writing) the index
    env: { ...(ctx.env ?? process.env), GIT_OPTIONAL_LOCKS: "0" }
  })
}

function firstLine(text) {
  return String(text ?? "").trim().split("\n")[0] || "unknown error"
}

function requireString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`)
  return value
}

function optInt(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (value === undefined || value === null) return undefined
  const n = Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name} must be an integer between ${min} and ${max}`)
  return n
}

function checkNotGit(repo, result) {
  if (result.code !== 0 && /not a git repository/i.test(result.stderr)) {
    throw new Error(`${repo.root} is not a git repository`)
  }
}

function hasGitSegment(rel) {
  // Case-insensitive: macOS and Windows resolve `.GIT/config` to `.git/config`, so the guard must too.
  return rel.split("/").some((part) => part.toLowerCase() === ".git")
}

/**
 * Resolves symlinks on `abs` and re-checks it against the repository root. `safeJoin` guards the path the caller
 * typed; this guards where it actually lands, so a link such as `cfg -> .git` cannot be used to read credentials
 * out of `.git/config`. Returns the real path.
 */
function resolvedInside(root, abs, what) {
  const realRoot = realOrResolve(root)
  const real = realOrResolve(abs)
  if (!within(realRoot, real)) throw new Error(OUTSIDE)
  const realRel = toRel(realRoot, real)
  if (hasGitSegment(realRel)) throw new Error(`Refusing to read inside .git: ${what}`)
  return real
}

function globToRegExp(glob) {
  let out = ""
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]
    if (c === "*") {
      if (glob[i + 1] === "*") {
        i++
        if (glob[i + 1] === "/") {
          i++
          out += "(?:.*/)?"
        } else out += ".*"
      } else out += "[^/]*"
    } else if (c === "?") out += "[^/]"
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  }
  return new RegExp(`^${out}$`)
}

async function isTextFile(abs) {
  let handle
  try {
    handle = await fsp.open(abs, "r")
    const buf = Buffer.alloc(8192)
    const { bytesRead } = await handle.read(buf, 0, 8192, 0)
    return !buf.subarray(0, bytesRead).includes(0)
  } catch {
    return false
  } finally {
    await handle?.close()
  }
}

// ---------------------------------------------------------------- list

export const repoList = {
  name: "meetmax_repo_list",
  title: "List a directory in a connected repository",
  description:
    "Lists the files and folders in a directory of one of the user's connected local repositories " +
    "(folders first, then name; skips .git, node_modules, build output). Use it to find your way around " +
    "before reading a file. Defaults to the repository root and the default repository.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "Connected repository name. Omit for the default repository." },
      path: { type: "string", description: "Directory relative to the repository root. Default: the root." },
      limit: { type: "integer", description: "Maximum entries to return (default 200)." }
    },
    additionalProperties: false
  },
  async handler(args, ctx) {
    const repo = await resolveFor(args, ctx)
    const limit = optInt(args?.limit, "limit", { max: 2000 }) ?? 200
    const abs = safeJoin(repo.root, args?.path ?? "")
    const rel = toRel(repo.root, abs)
    if (hasGitSegment(rel)) throw new Error("Refusing to list inside .git")
    resolvedInside(repo.root, abs, rel)

    let dirents
    try {
      dirents = await fsp.readdir(abs, { withFileTypes: true })
    } catch (err) {
      if (err.code === "ENOENT") throw new Error(`No such directory: ${rel}`)
      if (err.code === "ENOTDIR") throw new Error(`${rel} is a file; use meetmax_repo_read`)
      throw new Error(`Cannot list ${rel}: ${err.message}`)
    }

    const entries = []
    for (const d of dirents) {
      if (IGNORED_DIRS.has(d.name)) continue
      const full = path.join(abs, d.name)
      let stat
      try {
        if (d.isSymbolicLink()) {
          safeJoin(repo.root, toRel(repo.root, full))
          resolvedInside(repo.root, full, d.name) // hide links that lead out of the repo or into .git
        }
        stat = await fsp.stat(full)
      } catch {
        continue
      }
      entries.push({ name: d.name, isDir: stat.isDirectory(), size: stat.size })
    }
    entries.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))

    const shown = entries.slice(0, limit)
    const prefix = rel === "." ? "" : `${rel}/`
    const lines = shown.map((e) =>
      e.isDir ? `${repo.name}:${prefix}${e.name}/  (dir)` : `${repo.name}:${prefix}${e.name}  (file, ${e.size} B)`
    )
    if (lines.length === 0) return { text: `${repo.name}:${rel === "." ? "" : rel}  is empty` }
    if (entries.length > shown.length) {
      lines.push(`[truncated: showing ${shown.length} of ${entries.length} entries; raise limit or list a subdirectory]`)
    }
    return { text: lines.join("\n") }
  }
}

// ---------------------------------------------------------------- read

export const repoRead = {
  name: "meetmax_repo_read",
  title: "Read a file from a connected repository",
  description:
    "Reads a UTF-8 text file from one of the user's connected local repositories and returns it with line numbers. " +
    "Pass startLine/endLine (1-based, inclusive) to read just a range. Output is capped at 200 KB. " +
    "Binary files and files that may hold secrets (.env, keys, credentials) are refused.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "Connected repository name. Omit for the default repository." },
      path: { type: "string", description: "File path relative to the repository root." },
      startLine: { type: "integer", description: "First line to return (1-based)." },
      endLine: { type: "integer", description: "Last line to return (inclusive)." }
    },
    required: ["path"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    const repo = await resolveFor(args, ctx)
    const given = requireString(args?.path, "path")
    const startLine = optInt(args?.startLine, "startLine")
    const endLine = optInt(args?.endLine, "endLine")

    const abs = safeJoin(repo.root, given)
    const rel = toRel(repo.root, abs)
    if (hasGitSegment(rel)) throw new Error(`Refusing to read inside .git: ${given}`)

    let real
    let stat
    try {
      real = await fsp.realpath(abs)
      stat = await fsp.stat(real)
    } catch {
      throw new Error(`No such file: ${given}`)
    }
    resolvedInside(repo.root, real, given)
    if (isBlockedName(path.basename(abs)) || isBlockedName(path.basename(real))) {
      throw new Error(`Refusing to read a file that may hold secrets: ${given}`)
    }
    if (stat.isDirectory()) throw new Error(`${given} is a directory; use meetmax_repo_list`)
    if (stat.size > MAX_FILE_BYTES) throw new Error(`${given} is too large to read (${stat.size} bytes)`)

    const buf = await fsp.readFile(real)
    if (buf.subarray(0, 8192).includes(0)) throw new Error(`${given} looks like a binary file; refusing to read it as text`)

    const text = buf.toString("utf8")
    if (text === "") return { text: `${rel}  (empty file)` }
    const lines = text.split(/\r?\n/)
    if (lines[lines.length - 1] === "") lines.pop()

    const from = startLine ?? 1
    const to = Math.min(endLine ?? lines.length, lines.length)
    if (from > lines.length) throw new Error(`${given} has only ${lines.length} lines`)
    if (from > to) throw new Error("startLine must not be after endLine")

    const width = String(to).length
    const out = []
    let bytes = 0
    let last = from - 1
    for (let n = from; n <= to; n++) {
      const row = `${String(n).padStart(width)}  ${lines[n - 1]}`
      bytes += Buffer.byteLength(row) + 1
      if (bytes > MAX_READ_BYTES && out.length > 0) break
      out.push(row)
      last = n
    }
    let result = `${rel}  L${from}-L${last}\n${out.join("\n")}`
    if (last < to) {
      result += `\n[truncated at ${MAX_READ_BYTES / 1024} KB: ${rel} has ${lines.length} lines; continue with startLine=${last + 1}]`
    }
    return { text: result }
  }
}

// ---------------------------------------------------------------- search

async function walkSearch(root, needle, globRe, ctxLimit) {
  const matches = []
  let total = 0
  let scanned = 0
  let capped = false
  const lower = needle.toLowerCase()

  async function walk(dir) {
    let dirents
    try {
      dirents = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name))
    for (const d of dirents) {
      if (capped) return
      if (d.isSymbolicLink()) continue
      const full = path.join(dir, d.name)
      if (d.isDirectory()) {
        if (!IGNORED_DIRS.has(d.name)) await walk(full)
        continue
      }
      if (!d.isFile() || isBlockedName(d.name)) continue
      const rel = toRel(root, full)
      if (globRe && !globRe.test(rel.includes("/") && globRe.source.includes("/") ? rel : path.basename(rel))) continue
      if (scanned >= WALK_MAX_FILES) {
        capped = true
        return
      }
      scanned++
      try {
        if ((await fsp.stat(full)).size > WALK_MAX_FILE_BYTES) continue
      } catch {
        continue
      }
      if (!(await isTextFile(full))) continue
      let content
      try {
        content = await fsp.readFile(full, "utf8")
      } catch {
        continue
      }
      const rows = content.split(/\r?\n/)
      for (let i = 0; i < rows.length; i++) {
        if (rows[i].toLowerCase().includes(lower)) {
          total++
          if (matches.length < ctxLimit) matches.push({ path: rel, line: i + 1, text: rows[i] })
        }
      }
    }
  }

  await walk(root)
  return { matches, total, capped }
}

export const repoSearch = {
  name: "meetmax_repo_search",
  title: "Search text in a connected repository",
  description:
    "Case-insensitive literal text search across a connected local repository. Returns path:line: text lines " +
    "(capped). Use glob (for example *.ts or src/**/*.py) to narrow the files. Files that may hold secrets are never searched.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "Connected repository name. Omit for the default repository." },
      query: { type: "string", description: "Text to look for (literal, not a regular expression)." },
      glob: { type: "string", description: "Only search files matching this pattern." },
      maxResults: { type: "integer", description: "Maximum matching lines to return (default 50)." }
    },
    required: ["query"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    const repo = await resolveFor(args, ctx)
    const query = requireString(args?.query, "query")
    const maxResults = optInt(args?.maxResults, "maxResults", { max: 500 }) ?? 50
    const glob = typeof args?.glob === "string" && args.glob.trim() ? args.glob.trim() : null

    let matches = null
    let total = 0
    let note = ""

    const grepArgs = ["grep", "-n", "-I", "-i", "-F", "--no-color", "-e", query, "--"]
    if (glob) grepArgs.push(glob)
    const res = await git(ctx, repo.root, grepArgs)
    if (res.code === 0 || res.code === 1) {
      matches = []
      for (const row of res.stdout.split("\n")) {
        const m = /^(.*?):(\d+):(.*)$/.exec(row)
        if (!m || isBlockedName(path.basename(m[1]))) continue
        total++
        if (matches.length < maxResults) matches.push({ path: m[1], line: Number(m[2]), text: m[3] })
      }
    }

    if (matches === null) {
      const walked = await walkSearch(repo.root, query, glob ? globToRegExp(glob) : null, maxResults)
      matches = walked.matches
      total = walked.total
      if (walked.capped) note = ` (scanned the first ${WALK_MAX_FILES} files only)`
    }

    if (total === 0) return { text: `No matches for "${query}" in ${repo.name}${note}` }
    const lines = matches.map((m) => `${m.path}:${m.line}: ${m.text.trim().slice(0, 300)}`)
    if (total > matches.length) lines.push(`[showing ${matches.length} of ${total} matches${note}]`)
    else if (note) lines.push(`[${total} matches${note}]`)
    return { text: lines.join("\n") }
  }
}

// ---------------------------------------------------------------- git log

export const repoGitLog = {
  name: "meetmax_repo_git_log",
  title: "Show git history of a connected repository",
  description:
    "Recent commits of a connected local repository (optionally for one file or folder, or since a date), one per line: " +
    "short sha, date, author name and email, subject. Use it to find who changed something and when.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "Connected repository name. Omit for the default repository." },
      path: { type: "string", description: "Only commits touching this file or folder." },
      limit: { type: "integer", description: "Maximum commits (default 20)." },
      since: { type: "string", description: 'Only commits after this date, e.g. "2 weeks ago" or "2026-11-01".' }
    },
    additionalProperties: false
  },
  async handler(args, ctx) {
    const repo = await resolveFor(args, ctx)
    const limit = optInt(args?.limit, "limit", { max: 500 }) ?? 20
    const argv = ["log", `-n${limit}`, "--format=%H%x1f%an%x1f%ae%x1f%aI%x1f%s"]
    if (typeof args?.since === "string" && args.since.trim()) argv.push(`--since=${args.since.trim()}`)
    if (typeof args?.path === "string" && args.path.trim()) {
      argv.push("--", toRel(repo.root, safeJoin(repo.root, args.path)))
    }

    const res = await git(ctx, repo.root, argv)
    checkNotGit(repo, res)
    if (res.code !== 0) {
      if (/does not have any commits yet/i.test(res.stderr)) return { text: "No commits yet" }
      throw new Error(`git log failed: ${firstLine(res.stderr)}`)
    }

    const lines = []
    for (const row of res.stdout.split("\n")) {
      if (!row) continue
      const [sha, name, email, date, ...subject] = row.split("\x1f")
      lines.push(`${sha.slice(0, 7)} ${String(date).slice(0, 10)} ${name} <${email}> — ${subject.join("\x1f")}`)
    }
    return { text: lines.length ? lines.join("\n") : "No commits found" }
  }
}

// ---------------------------------------------------------------- git blame

function parseBlame(stdout) {
  const rows = []
  let cur = null
  for (const line of stdout.split("\n")) {
    if (line.startsWith("\t")) {
      if (cur) rows.push(cur)
      cur = null
      continue
    }
    const header = /^([0-9a-f]{40,64}) \d+ (\d+)/.exec(line)
    if (header && cur === null) {
      cur = { sha: header[1], line: Number(header[2]), author: "unknown", time: null }
    } else if (cur && line.startsWith("author ")) cur.author = line.slice(7)
    else if (cur && line.startsWith("author-time ")) cur.time = Number(line.slice(12))
  }
  return rows
}

export const repoGitBlame = {
  name: "meetmax_repo_git_blame",
  title: "Show who last changed each line of a file",
  description:
    "git blame for a file of a connected local repository: groups of lines with the author, date and commit that last " +
    "changed them. Use startLine/endLine to ask who wrote a specific line (at most 200 lines per call).",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "Connected repository name. Omit for the default repository." },
      path: { type: "string", description: "File path relative to the repository root." },
      startLine: { type: "integer", description: "First line (1-based). Default 1." },
      endLine: { type: "integer", description: "Last line (inclusive). Default startLine + 199." }
    },
    required: ["path"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    const repo = await resolveFor(args, ctx)
    const given = requireString(args?.path, "path")
    const start = optInt(args?.startLine, "startLine") ?? 1
    let end = optInt(args?.endLine, "endLine") ?? start + BLAME_MAX_LINES - 1
    if (end < start) throw new Error("startLine must not be after endLine")
    const limited = end - start + 1 > BLAME_MAX_LINES
    if (limited) end = start + BLAME_MAX_LINES - 1

    const rel = toRel(repo.root, safeJoin(repo.root, given))
    if (hasGitSegment(rel)) throw new Error(`Refusing to blame inside .git: ${given}`)

    const res = await git(ctx, repo.root, ["blame", "-L", `${start},${end}`, "--line-porcelain", "--", rel])
    checkNotGit(repo, res)
    if (res.code !== 0) throw new Error(`git blame failed: ${firstLine(res.stderr)}`)

    const groups = []
    for (const row of parseBlame(res.stdout)) {
      const last = groups[groups.length - 1]
      if (last && last.sha === row.sha && last.to + 1 === row.line) last.to = row.line
      else groups.push({ sha: row.sha, author: row.author, time: row.time, from: row.line, to: row.line })
    }
    if (groups.length === 0) return { text: "No lines to blame" }

    const lines = groups.map((g) => {
      const date = g.time === null ? "unknown-date" : new Date(g.time * 1000).toISOString().slice(0, 10)
      return `L${g.from}-L${g.to}  ${g.author} ${date} ${g.sha.slice(0, 7)}`
    })
    if (limited) lines.push(`[limited to ${BLAME_MAX_LINES} lines; pass startLine/endLine to see more]`)
    return { text: lines.join("\n") }
  }
}

// ---------------------------------------------------------------- status

export const repoStatus = {
  name: "meetmax_repo_status",
  title: "Show the working tree status of a connected repository",
  description:
    "Current branch, HEAD commit and a summary of uncommitted changes (counts and the first 20 files) for a connected " +
    "local repository. Read-only.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "Connected repository name. Omit for the default repository." }
    },
    additionalProperties: false
  },
  async handler(args, ctx) {
    const repo = await resolveFor(args, ctx)
    const status = await git(ctx, repo.root, ["status", "--porcelain=v1"])
    checkNotGit(repo, status)
    if (status.code !== 0) throw new Error(`git status failed: ${firstLine(status.stderr)}`)

    const branchRes = await git(ctx, repo.root, ["branch", "--show-current"])
    const branch = branchRes.code === 0 ? branchRes.stdout.trim() : ""
    const headRes = await git(ctx, repo.root, ["log", "-1", "--format=%H%x1f%s"])
    let head = "no commits yet"
    if (headRes.code === 0 && headRes.stdout.trim()) {
      const [sha, ...subject] = headRes.stdout.trim().split("\x1f")
      head = `${sha.slice(0, 7)} ${subject.join("\x1f")}`
    }

    const files = status.stdout.split("\n").filter(Boolean)
    let staged = 0
    let modified = 0
    let untracked = 0
    for (const row of files) {
      const x = row[0]
      const y = row[1]
      if (x === "?" && y === "?") untracked++
      else {
        if (x !== " " && x !== "?") staged++
        if (y !== " " && y !== "?") modified++
      }
    }

    const lines = [
      `Repository: ${repo.name} (${repo.root})`,
      `Branch: ${branch || "(detached HEAD)"}`,
      `HEAD: ${head}`,
      files.length === 0
        ? "Working tree: clean"
        : `Working tree: ${files.length} changed (${staged} staged, ${modified} modified, ${untracked} untracked)`,
      ...files.slice(0, 20)
    ]
    if (files.length > 20) lines.push(`… and ${files.length - 20} more`)
    return { text: lines.join("\n") }
  }
}

// ---------------------------------------------------------------- digest

const DIGEST_MAX_FILES = 80
const DIGEST_MAX_README = 1200
const DIGEST_MAX_MANIFEST = 800
const DIGEST_MAX_COMMITS = 6

/**
 * One call that answers "what is this repository" in a couple of milliseconds instead of a list/read/git-log
 * round trip per question. Cached per root for five minutes, because the answer rarely changes mid-meeting.
 */
const digestCache = new Map()

export const repoDigest = {
  name: "meetmax_repo_digest",
  title: "Summarise a connected repository in one read",
  description:
    "Branch, the last few commits, the tracked file list, package manifest and the start of the README for a " +
    "connected repository, in one call. Use it before asking detailed questions so you already know the layout. " +
    "Read-only and cached for five minutes.",
  inputSchema: {
    type: "object",
    properties: {
      repo: { type: "string", description: "Connected repository name. Omit for the default repository." },
      refresh: { type: "boolean", description: "Rebuild instead of using the cached digest." }
    },
    additionalProperties: false
  },
  async handler(args, ctx) {
    const repo = await resolveFor(args, ctx)
    const cached = digestCache.get(repo.root)
    if (args?.refresh !== true && cached && Date.now() - cached.at < 5 * 60_000) return { text: cached.text }

    const lines = [`Repository: ${repo.name} (${repo.root})`]
    const branch = await git(ctx, repo.root, ["rev-parse", "--abbrev-ref", "HEAD"])
    const tracked = await git(ctx, repo.root, ["ls-files"])
    const isRepo = !(branch.code !== 0 && /not a git repository/i.test(branch.stderr))
    if (isRepo) {
      lines.push(`Git branch: ${branch.code === 0 ? branch.stdout.trim() : "(unknown)"}`)
      const log = await git(ctx, repo.root, ["log", `-${DIGEST_MAX_COMMITS}`, "--pretty=%h %s"])
      const commits = log.code === 0 ? log.stdout.trim().split("\n").filter(Boolean) : []
      if (commits.length) lines.push("", "Recent commits:", ...commits.map((c) => `  ${c}`))
    } else {
      lines.push("Not a git repository.")
    }

    const files = tracked.code === 0 ? tracked.stdout.split("\n").filter(Boolean) : []
    if (files.length) {
      lines.push("", `Files (${Math.min(files.length, DIGEST_MAX_FILES)} of ${files.length}):`)
      lines.push(...files.slice(0, DIGEST_MAX_FILES).map((f) => `  ${f}`))
    }

    for (const [name, limit] of [
      ["package.json", DIGEST_MAX_MANIFEST],
      ["pyproject.toml", DIGEST_MAX_MANIFEST],
      ["Cargo.toml", DIGEST_MAX_MANIFEST],
      ["go.mod", DIGEST_MAX_MANIFEST]
    ]) {
      const head = await readHead(repo.root, name, limit, ctx)
      if (head) {
        lines.push("", `${name} (start):`, head)
        break
      }
    }
    for (const name of ["README.md", "readme.md", "README.txt"]) {
      const head = await readHead(repo.root, name, DIGEST_MAX_README, ctx)
      if (head) {
        lines.push("", "README (start):", head)
        break
      }
    }

    const text = lines.join("\n")
    digestCache.set(repo.root, { at: Date.now(), text })
    return { text }
  }
}

async function readHead(root, name, limit, ctx) {
  const abs = path.join(root, name)
  try {
    if (ctx.readFile) return String(await ctx.readFile(abs)).slice(0, limit).trim() || null
    const raw = await fsp.readFile(abs, "utf8")
    return raw.slice(0, limit).trim() || null
  } catch {
    return null
  }
}
