import path from "node:path"
import { defaultExec, resolveRepo } from "./repo.mjs"

const INSTALL_MSG = "Install the GitHub CLI (gh) or set GITHUB_TOKEN to read pull requests."
const SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const MAX_BUFFER = 8 * 1024 * 1024
const NET_TIMEOUT_MS = 30000
const STATES = ["open", "closed", "merged", "all"]
const LIST_FIELDS = "number,title,author,state,isDraft,reviewDecision,updatedAt,mergedAt,url"
const SHOW_FIELDS =
  "number,title,author,state,isDraft,headRefName,baseRefName,createdAt,updatedAt,mergedAt,closedAt,url,body,commits,files,reviews,reviewDecision"
const MINUS = "−"

// ---------------------------------------------------------------- slug

/** "owner/name" from a github.com remote URL (scp-like, https or ssh), else null. */
export function parseRemoteSlug(url) {
  const s = String(url ?? "").trim()
  const m =
    /^(?:[\w.-]+@)?github\.com:([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(s) ??
    /^(?:https?|ssh|git):\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/.exec(s)
  return m ? `${m[1]}/${m[2]}` : null
}

function looksLikeSlug(value) {
  if (path.isAbsolute(value) || !SLUG_RE.test(value)) return false
  return value.split("/").every((part) => !/^\.+$/.test(part))
}

export async function resolveSlug(args, ctx) {
  const arg = typeof args?.repo === "string" ? args.repo.trim() : ""
  if (arg && looksLikeSlug(arg)) return arg

  let repo
  try {
    repo = await resolveRepo(arg || undefined, {
      env: ctx.env ?? process.env,
      cwd: ctx.cwd ?? process.cwd(),
      readFile: ctx.readFile
    })
  } catch (err) {
    if (arg) throw err
    throw new Error(
      'No repository specified. Pass repo as "owner/name" for a GitHub repository, or connect a local repository ' +
        "(~/.meetmax/repos.json, MEETMAX_REPO, or run the server from inside a git work tree)."
    )
  }

  const exec = ctx.exec ?? defaultExec
  const res = await exec("git", ["-C", repo.root, "remote", "get-url", "origin"], { cwd: repo.root, timeout: 15000, maxBuffer: MAX_BUFFER })
  const slug = res.code === 0 ? parseRemoteSlug(res.stdout) : null
  if (!slug) {
    // never echo the remote URL: it can embed a token
    throw new Error(`Could not work out the GitHub repository of "${repo.name}" from its origin remote. Pass repo as "owner/name".`)
  }
  return slug
}

// ---------------------------------------------------------------- normalizers

const loginOf = (user) => user?.login || user?.name || null
const day = (iso) => (iso ? String(iso).slice(0, 10) : null)
const num = (value) => (Number.isFinite(value) ? value : null)

export function normalizeCommit(raw) {
  const first = Array.isArray(raw?.authors) ? raw.authors[0] : null
  return {
    sha: String(raw?.oid ?? raw?.sha ?? ""),
    author: first?.login || first?.name || raw?.author?.login || raw?.commit?.author?.name || "unknown",
    subject: String(raw?.messageHeadline ?? raw?.commit?.message ?? raw?.message ?? "").split("\n")[0]
  }
}

export function normalizeFile(raw) {
  return { path: String(raw?.path ?? raw?.filename ?? ""), additions: num(raw?.additions), deletions: num(raw?.deletions) }
}

export function normalizeReview(raw) {
  return { author: loginOf(raw?.author ?? raw?.user) || "unknown", state: String(raw?.state ?? "").toLowerCase() }
}

/** One shape for both `gh --json` output and the REST API. */
export function normalizePr(raw) {
  const mergedAt = raw?.mergedAt ?? raw?.merged_at ?? raw?.pull_request?.merged_at ?? null
  let state = String(raw?.state ?? "").toLowerCase()
  if (mergedAt || state === "merged") state = "merged"
  else if (state !== "closed") state = "open"
  const decision = String(raw?.reviewDecision ?? "").toLowerCase().replace(/_/g, " ")

  return {
    number: raw?.number,
    title: String(raw?.title ?? ""),
    author: loginOf(raw?.author) || loginOf(raw?.user) || "unknown",
    state,
    draft: Boolean(raw?.isDraft ?? raw?.draft),
    branch: raw?.headRefName ?? raw?.head?.ref ?? null,
    base: raw?.baseRefName ?? raw?.base?.ref ?? null,
    createdAt: raw?.createdAt ?? raw?.created_at ?? null,
    updatedAt: raw?.updatedAt ?? raw?.updated_at ?? null,
    mergedAt,
    closedAt: raw?.closedAt ?? raw?.closed_at ?? null,
    url: raw?.html_url ?? raw?.url ?? "",
    body: String(raw?.body ?? ""),
    reviewDecision: decision || null,
    commits: Array.isArray(raw?.commits) ? raw.commits.map(normalizeCommit) : [],
    files: Array.isArray(raw?.files) ? raw.files.map(normalizeFile) : [],
    reviews: Array.isArray(raw?.reviews) ? raw.reviews.map(normalizeReview).filter((r) => r.state !== "pending") : []
  }
}

const DECISIVE = new Set(["approved", "changes_requested", "dismissed"])

/** One state per reviewer: their latest decisive review, else their latest review. */
function reviewSummary(reviews) {
  const byAuthor = new Map()
  for (const r of reviews) {
    const prev = byAuthor.get(r.author)
    if (!prev || DECISIVE.has(r.state) || !DECISIVE.has(prev.state)) byAuthor.set(r.author, r)
  }
  return [...byAuthor.values()].map((r) => ({ author: r.author, state: r.state.replace(/_/g, " ") }))
}

// ---------------------------------------------------------------- formatting

function formatListLine(pr) {
  const tag =
    pr.state === "merged" ? "(merged)" : pr.state === "closed" ? "(closed)" : pr.draft ? "(draft)" : pr.reviewDecision ? `(review: ${pr.reviewDecision})` : null
  const parts = [`#${pr.number}`, pr.title, `— @${pr.author}`]
  if (tag) parts.push(tag)
  if (pr.updatedAt) parts.push(`updated ${day(pr.updatedAt)}`)
  if (pr.url) parts.push(pr.url)
  return parts.join("  ")
}

const counts = (f) => (f.additions === null && f.deletions === null ? "" : `+${f.additions ?? 0}/${MINUS}${f.deletions ?? 0}`)

function stateLabel(pr) {
  return pr.state === "open" && pr.draft ? "open (draft)" : pr.state
}

export function formatShow(pr) {
  const dates = []
  if (pr.createdAt) dates.push(`opened ${day(pr.createdAt)}`)
  if (pr.mergedAt) dates.push(`merged ${day(pr.mergedAt)}`)
  else if (pr.state === "closed" && pr.closedAt) dates.push(`closed ${day(pr.closedAt)}`)
  if (pr.updatedAt) dates.push(`updated ${day(pr.updatedAt)}`)

  const lines = [`PR #${pr.number}  ${pr.title}`, `Author: @${pr.author}`, `State: ${stateLabel(pr)}`]
  if (pr.branch) lines.push(`Branch: ${pr.branch}${pr.base ? ` → ${pr.base}` : ""}`)
  if (dates.length) lines.push(`Dates: ${dates.join(", ")}`)
  if (pr.url) lines.push(`URL: ${pr.url}`)

  const body = pr.body.trim()
  lines.push("", "Description:", body ? (body.length > 2000 ? `${body.slice(0, 2000)}… [truncated]` : body) : "(none)")

  const commits = pr.commits.slice(0, 20)
  lines.push("", pr.commits.length > 20 ? `Commits (first 20 of ${pr.commits.length}):` : `Commits (${pr.commits.length}):`)
  for (const c of commits) lines.push(`  ${c.sha.slice(0, 7)}  ${c.author}  ${c.subject}`)

  const files = pr.files.slice(0, 30)
  lines.push("", pr.files.length > 30 ? `Files changed (first 30 of ${pr.files.length}):` : `Files changed (${pr.files.length}):`)
  for (const f of files) lines.push(`  ${f.path}${counts(f) ? `  ${counts(f)}` : ""}`)

  const reviews = reviewSummary(pr.reviews)
  lines.push("", reviews.length ? "Reviews:" : "Reviews: none")
  for (const r of reviews) lines.push(`  @${r.author}  ${r.state}`)
  return lines.join("\n")
}

function joinAnd(items) {
  return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`
}

export function formatAuthor(pr) {
  let opened = `PR #${pr.number} "${pr.title}" was opened by @${pr.author}`
  if (pr.createdAt) opened += ` on ${day(pr.createdAt)}`
  if (pr.state === "merged") opened += pr.mergedAt ? ` and merged ${day(pr.mergedAt)}.` : " and merged."
  else if (pr.state === "closed") opened += pr.closedAt ? ` and closed ${day(pr.closedAt)} without merging.` : " and closed without merging."
  else opened += pr.draft ? " and is still open as a draft." : " and is still open."

  const sentences = [opened]

  const tally = new Map()
  for (const c of pr.commits) tally.set(c.author, (tally.get(c.author) ?? 0) + 1)
  if (tally.size) {
    const ranked = [...tally.entries()].sort((a, b) => b[1] - a[1])
    sentences.push(`Commits: ${ranked.map(([name, n]) => `${name} (${n})`).join(", ")}.`)
  }

  const reviews = reviewSummary(pr.reviews)
  sentences.push(reviews.length ? `Reviewed by ${joinAnd(reviews.map((r) => `@${r.author} (${r.state})`))}.` : "No reviews yet.")

  if (pr.files.length) {
    const describe = (f) => (counts(f) ? `${f.path} (${counts(f)})` : f.path)
    if (pr.files.length <= 3) sentences.push(`Touches ${joinAnd(pr.files.map(describe))}.`)
    else {
      const add = pr.files.reduce((sum, f) => sum + (f.additions ?? 0), 0)
      const del = pr.files.reduce((sum, f) => sum + (f.deletions ?? 0), 0)
      sentences.push(`Touches ${pr.files.length} files (+${add}/${MINUS}${del}), including ${pr.files.slice(0, 3).map((f) => f.path).join(", ")}.`)
    }
  }
  return sentences.join(" ")
}

// ---------------------------------------------------------------- transport

function isMissing(res) {
  return res.code === 127 || res.code === "ENOENT" || /command not found|ENOENT/i.test(res.stderr ?? "")
}

function tokenOf(ctx) {
  const env = ctx.env ?? process.env
  return env.GITHUB_TOKEN || env.GH_TOKEN || ""
}

async function httpError(res, what) {
  let detail = ""
  try {
    detail = (await res.json())?.message ?? ""
  } catch {
    // body was not JSON
  }
  if (res.status === 404) return new Error(`GitHub could not find ${what}. Check the name, and that your token can see the repository.`)
  if (res.status === 401) return new Error("GitHub rejected the token (401). Check GITHUB_TOKEN.")
  return new Error(`GitHub request failed (${res.status})${detail ? `: ${detail}` : ""}`)
}

async function restGet(ctx, token, apiPath, what) {
  const base = (ctx.env ?? process.env).GITHUB_API_URL || "https://api.github.com"
  const doFetch = ctx.fetch ?? globalThis.fetch
  const res = await doFetch(`${base}${apiPath}`, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "meetmax-mcp"
    }
  })
  if (!res.ok) throw await httpError(res, what)
  return res.json()
}

/** Tries `gh` first, then the REST API when a token is set. `rest(token)` must return the same data as gh. */
async function fetchData(ctx, ghArgs, rest) {
  const exec = ctx.exec ?? defaultExec
  const res = await exec("gh", ghArgs, {
    timeout: NET_TIMEOUT_MS,
    maxBuffer: MAX_BUFFER,
    env: { ...(ctx.env ?? process.env), GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }
  })
  const missing = isMissing(res)
  if (!missing && res.code === 0) {
    try {
      return JSON.parse(res.stdout)
    } catch {
      // fall through to REST / error
    }
  }
  const token = tokenOf(ctx)
  if (token) return rest(token)
  if (missing) throw new Error(INSTALL_MSG)
  const reason = String(res.stderr ?? "").trim().split("\n")[0] || "unexpected output"
  throw new Error(`The GitHub CLI failed: ${reason}. Run "gh auth login" or set GITHUB_TOKEN.`)
}

function requireNumber(value) {
  const n = Number(value)
  if (!Number.isInteger(n) || n < 1) throw new Error("number must be a positive integer")
  return n
}

async function loadPr(args, ctx) {
  const slug = await resolveSlug(args, ctx)
  const number = requireNumber(args?.number)
  const raw = await fetchData(ctx, ["pr", "view", String(number), "-R", slug, "--json", SHOW_FIELDS], async (token) => {
    const base = `/repos/${slug}/pulls/${number}`
    const what = `pull request #${number} in ${slug}`
    const [pull, commits, files, reviews] = await Promise.all([
      restGet(ctx, token, base, what),
      restGet(ctx, token, `${base}/commits?per_page=100`, what),
      restGet(ctx, token, `${base}/files?per_page=100`, what),
      restGet(ctx, token, `${base}/reviews?per_page=100`, what)
    ])
    return { ...pull, commits, files, reviews }
  })
  return normalizePr(raw)
}

// ---------------------------------------------------------------- tools

const repoProp = {
  type: "string",
  description: 'GitHub repository as "owner/name", or the name of a connected local repository. Omit for the default repository.'
}

export const prList = {
  name: "meetmax_pr_list",
  title: "List GitHub pull requests",
  description:
    "Lists pull requests of a GitHub repository (open by default), one per line with number, title, author, draft or " +
    "review state, last update and URL. Filter by state, author or search text.",
  inputSchema: {
    type: "object",
    properties: {
      repo: repoProp,
      state: { type: "string", enum: STATES, description: "open (default), closed, merged or all." },
      limit: { type: "integer", description: "Maximum pull requests (default 10)." },
      author: { type: "string", description: "Only pull requests by this GitHub login." },
      search: { type: "string", description: "Only pull requests matching this text." }
    },
    additionalProperties: false
  },
  async handler(args, ctx) {
    const slug = await resolveSlug(args, ctx)
    const state = args?.state ?? "open"
    if (!STATES.includes(state)) throw new Error(`state must be one of ${STATES.join(", ")}`)
    const limitRaw = args?.limit === undefined ? 10 : Number(args.limit)
    if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 100) throw new Error("limit must be an integer between 1 and 100")
    const limit = limitRaw
    const author = typeof args?.author === "string" ? args.author.trim().replace(/^@/, "") : ""
    const search = typeof args?.search === "string" ? args.search.trim() : ""
    if (author && !/^[\w.-]+(\[bot\])?$|^app\/[\w.-]+$/.test(author)) throw new Error("author must be a GitHub login")

    const ghArgs = ["pr", "list", "-R", slug, "--state", state, "--limit", String(limit), "--json", LIST_FIELDS]
    if (author) ghArgs.push(`--author=${author}`)
    if (search) ghArgs.push(`--search=${search}`)

    const raw = await fetchData(ctx, ghArgs, async (token) => {
      const what = `pull requests in ${slug}`
      if (author || search) {
        const q = [`repo:${slug}`, "is:pr"]
        if (state !== "all") q.push(`is:${state}`)
        if (author) q.push(`author:${author.replace(/^app\//, "")}`)
        if (search) q.push(search)
        const found = await restGet(ctx, token, `/search/issues?q=${encodeURIComponent(q.join(" "))}&per_page=${limit}&sort=updated&order=desc`, what)
        return found.items ?? []
      }
      const restState = state === "merged" ? "closed" : state
      const perPage = state === "merged" ? 100 : limit
      const pulls = await restGet(ctx, token, `/repos/${slug}/pulls?state=${restState}&per_page=${perPage}&sort=updated&direction=desc`, what)
      return state === "merged" ? pulls.filter((p) => p.merged_at).slice(0, limit) : pulls
    })

    const prs = (Array.isArray(raw) ? raw : []).map(normalizePr)
    if (prs.length === 0) return { text: `No ${state === "all" ? "" : `${state} `}pull requests found in ${slug}.` }
    return { text: [`${slug}: ${prs.length} ${state === "all" ? "" : `${state} `}pull request${prs.length === 1 ? "" : "s"}`, ...prs.map(formatListLine)].join("\n") }
  }
}

export const prShow = {
  name: "meetmax_pr_show",
  title: "Show a GitHub pull request",
  description:
    "Details of one GitHub pull request: title, author, state, branch, dates, URL, description, commits, files changed " +
    "with line counts, and reviews.",
  inputSchema: {
    type: "object",
    properties: {
      repo: repoProp,
      number: { type: "integer", description: "Pull request number." }
    },
    required: ["number"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    return { text: formatShow(await loadPr(args, ctx)) }
  }
}

export const prAuthor = {
  name: "meetmax_pr_author",
  title: "Who wrote a GitHub pull request",
  description:
    "Answers 'who wrote this pull request' in one paragraph: who opened it and when, whether it was merged, who authored " +
    "the commits, who reviewed it and what it touches. Use this for questions about a PR's author.",
  inputSchema: {
    type: "object",
    properties: {
      repo: repoProp,
      number: { type: "integer", description: "Pull request number." }
    },
    required: ["number"],
    additionalProperties: false
  },
  async handler(args, ctx) {
    return { text: formatAuthor(await loadPr(args, ctx)) }
  }
}
