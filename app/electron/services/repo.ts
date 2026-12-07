import fs from "node:fs"
import path from "node:path"
import { execFileSync } from "node:child_process"

/**
 * A compact description of a repository — what it is, what is in it, and what changed lately — so an agent can
 * answer a question about the code without spending its first seconds listing files.
 *
 * Built once per directory and cached, because the answer to "how does auth work" should not wait on a `git log`.
 */

export interface RepoDigest {
  cwd: string
  /** False when the directory is not inside a git work tree; the rest is then just files. */
  git: boolean
  branch?: string
  commits?: string[]
  files?: string[]
  readme?: string
  manifest?: string
  /** Absolute path of the file the digest describes, for a caller that wants more. */
  builtAt: number
}

const CACHE_MS = 5 * 60_000
const MAX_FILES = 80
const MAX_README = 1200
const MAX_MANIFEST = 800
const MAX_COMMITS = 6

const cache = new Map<string, RepoDigest>()

export function repoDigestPath(cwd: string): string {
  return path.resolve(cwd || process.cwd())
}

/** Synchronous on purpose: the bridge answers this on the request path, and it is cached after the first call. */
export function repoDigest(cwd: string, now = Date.now()): RepoDigest {
  const dir = repoDigestPath(cwd)
  const hit = cache.get(dir)
  if (hit && now - hit.builtAt < CACHE_MS) return hit
  const digest: RepoDigest = { cwd: dir, git: false, builtAt: now }
  try {
    const head = git(dir, ["rev-parse", "--show-toplevel"]).trim()
    if (head) {
      digest.git = true
      digest.branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]).trim() || undefined
      const log = git(dir, ["log", `-${MAX_COMMITS}`, "--pretty=%h %s"]).trim()
      if (log) digest.commits = log.split("\n")
      const files = git(dir, ["ls-files"]).trim()
      if (files) digest.files = files.split("\n").slice(0, MAX_FILES)
    }
  } catch {
    // Not a repository, or git is not installed: the file list below still helps.
  }
  if (!digest.files) digest.files = shallowList(dir)
  digest.readme = readHead(dir, ["README.md", "readme.md", "README.txt"], MAX_README)
  digest.manifest = readHead(dir, ["package.json", "pyproject.toml", "Cargo.toml", "go.mod"], MAX_MANIFEST)
  cache.set(dir, digest)
  return digest
}

/** Warms the cache so the first question about the repo does not build it. */
export function prefetchRepoDigest(cwd: string): void {
  try {
    repoDigest(cwd)
  } catch {
    // A digest is an optimisation; failing to build one must never stop a meeting.
  }
}

export function clearRepoDigestCache(): void {
  cache.clear()
}

/** The digest as the text an agent reads: short, plain, and clearly labelled. */
export function formatDigest(digest: RepoDigest): string {
  const lines: string[] = [`Repository: ${digest.cwd}`]
  if (digest.git) {
    lines.push(`Git branch: ${digest.branch ?? "(detached)"}`)
    if (digest.commits?.length) lines.push("", "Recent commits:", ...digest.commits.map((c) => `  ${c}`))
  } else {
    lines.push("Not a git repository.")
  }
  if (digest.files?.length) lines.push("", `Files (${digest.files.length} shown):`, ...digest.files.map((f) => `  ${f}`))
  if (digest.manifest) lines.push("", "Manifest:", digest.manifest)
  if (digest.readme) lines.push("", "README (start):", digest.readme)
  return lines.join("\n")
}

/** Small, bounded, synchronous git call; the digest is built at most once per five minutes per directory. */
function git(cwd: string, args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true
    })
  } catch {
    return ""
  }
}

function shallowList(dir: string): string[] {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    return entries
      .filter((e) => !e.name.startsWith(".") && e.name !== "node_modules" && e.name !== "dist")
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .slice(0, MAX_FILES)
  } catch {
    return []
  }
}

function readHead(dir: string, names: string[], limit: number): string | undefined {
  for (const name of names) {
    const file = path.join(dir, name)
    try {
      const stat = fs.statSync(file)
      if (!stat.isFile() || stat.size === 0) continue
      const head = fs.readFileSync(file, "utf8").slice(0, limit).trim()
      if (head) return head
    } catch {
      continue
    }
  }
  return undefined
}
