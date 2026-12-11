import { execFileSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { MeetingStore } from "../electron/services/meetings"
import { ProjectStore, repoBlock } from "../electron/services/projects"
import { clearRepoDigestCache, formatDigest, prefetchRepoDigest, repoDigest } from "../electron/services/repo"

/**
 * Repo-per-project against a REAL git repository: `git init`, real commits, then the project store
 * reads it the way the app does. No fakes between the store and git.
 */

let dir: string
let repo: string
let meetings: MeetingStore
let store: ProjectStore

function git(args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "user.name=Meetmax Test", "-c", "user.email=test@meetmax.invalid", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=.git/no-hooks", ...args],
    { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true }
  )
}

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true })
  fs.writeFileSync(path.join(repo, file), text)
}

const llm = { languageInstruction: () => "", chat: async () => ({ text: "{}", tokens: 1 }) }

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-projects-repo-"))
  repo = path.join(dir, "ledger-service")
  fs.mkdirSync(repo)
  git(["-c", "init.defaultBranch=main", "init", "-q"])
  write("README.md", "# Ledger service\n\nInvoices and payouts for the billing team.\n")
  write("package.json", JSON.stringify({ name: "ledger-service", version: "0.3.0" }, null, 2))
  git(["add", "."])
  git(["commit", "-q", "-m", "Initial ledger service"])
  write("src/billing.ts", "export const fee = 0.029\n")
  git(["add", "."])
  git(["commit", "-q", "-m", "Add billing fee module"])
  clearRepoDigestCache()
  meetings = new MeetingStore(path.join(dir, "meetings.json"))
  store = new ProjectStore({ llm: llm as never, meetings, settings: {} as never, dir: path.join(dir, "data") })
})

afterEach(() => {
  clearRepoDigestCache()
  fs.rmSync(dir, { recursive: true, force: true })
})

describe("repo.ts against a real repository", () => {
  it("reads branch, commits newest first, tracked files, manifest and README", () => {
    const d = repoDigest(repo)
    const head = git(["rev-parse", "--short", "HEAD"]).trim()
    expect(d.git).toBe(true)
    expect(d.cwd).toBe(path.resolve(repo))
    expect(d.branch).toBe("main")
    expect(d.commits).toEqual([`${head} Add billing fee module`, expect.stringMatching(/^[0-9a-f]{7,} Initial ledger service$/)])
    expect(d.files).toEqual(["README.md", "package.json", "src/billing.ts"])
    expect(d.manifest).toContain('"name": "ledger-service"')
    expect(d.readme).toContain("Invoices and payouts")
    const text = formatDigest(d)
    expect(text).toContain("Git branch: main")
    expect(text).toContain(`  ${head} Add billing fee module`)
  })

  it("prefetchRepoDigest warms the cache, so the next read spawns nothing", () => {
    prefetchRepoDigest(repo)
    const warmed = repoDigest(repo)
    // A new commit is invisible until the cache expires: the read came from memory.
    write("NOTES.md", "x\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "Notes"])
    expect(repoDigest(repo)).toBe(warmed)
    expect(repoDigest(repo, warmed.builtAt + 5 * 60_000 + 1).commits?.[0]).toMatch(/ Notes$/)
  })
})

describe("a project with a real repository attached", () => {
  it("setRepos → the answer context carries branch, commits, layout and README, cut on line boundaries", async () => {
    const project = store.create("Billing")
    store.setRepos(project.id, [repo])
    await store.warmRepos(project.id)
    const head = git(["rev-parse", "--short", "HEAD"]).trim()

    const context = store.contextFor(project.id, "what changed in billing?")
    expect(context).toContain("REPOSITORY · ledger-service")
    expect(context).toContain("Branch: main")
    expect(context).toContain(`  ${head} Add billing fee module`)
    expect(context).toMatch(/ {2}[0-9a-f]{7,} Initial ledger service/)
    expect(context).toContain("Layout: README.md package.json src/")
    expect(context).toContain("README: Ledger service Invoices and payouts for the billing team.")
    // The absolute path stays on this computer; only the folder name is a heading.
    expect(context).not.toContain(repo)
    // A project with no meeting yet still gets its repository (the context used to be empty).
    expect(context.startsWith("What this app already knows")).toBe(true)
  })

  it("a project without repos and without meetings still adds nothing", () => {
    const project = store.create("Empty")
    expect(store.contextFor(project.id, "x")).toBe("")
  })

  it("never runs git on the answer path: a cold cache answers without the repo, then warms in the background", async () => {
    const project = store.create("Billing")
    store.setRepos(project.id, [repo])
    await store.warmRepos(project.id)
    // A fresh store (an app restart) has nothing built yet.
    const cold = new ProjectStore({ llm: llm as never, meetings, settings: {} as never, dir: path.join(dir, "data") })
    const started = Date.now()
    const first = cold.contextFor(project.id, "billing")
    expect(Date.now() - started).toBeLessThan(50)
    expect(first).not.toContain("REPOSITORY")
    // The refresh it scheduled lands before the next answer.
    await new Promise((resolve) => setImmediate(resolve))
    await cold.warmRepos(project.id)
    expect(cold.contextFor(project.id, "billing")).toContain("Add billing fee module")
  })

  it("picks up a new commit once the repository is read again", async () => {
    const project = store.create("Billing")
    store.setRepos(project.id, [repo])
    await store.warmRepos(project.id)
    write("src/payouts.ts", "export const payout = 1\n")
    git(["add", "."])
    git(["commit", "-q", "-m", "Add payouts"])
    clearRepoDigestCache()
    await store.warmRepos(project.id, true)
    const context = store.contextFor(project.id, "payouts")
    expect(context.indexOf("Add payouts")).toBeGreaterThan(-1)
    expect(context.indexOf("Add payouts")).toBeLessThan(context.indexOf("Add billing fee module"))
  })

  it("a path that moved or is not a git checkout adds nothing (it used to add 'Not a git repository.')", async () => {
    const plain = path.join(dir, "just-a-folder")
    fs.mkdirSync(plain)
    fs.writeFileSync(path.join(plain, "notes.txt"), "hello")
    const project = store.create("Billing")
    store.setRepos(project.id, [path.join(dir, "gone"), plain, repo])
    await store.warmRepos(project.id)
    const context = store.contextFor(project.id, "")
    expect(context).not.toContain("Not a git repository")
    expect(context).not.toContain("REPOSITORY · gone")
    expect(context).not.toContain("REPOSITORY · just-a-folder")
    expect(context).toContain("REPOSITORY · ledger-service")
  })

  it("the agent memory lists the repo with its branch and last commit", async () => {
    const project = store.create("Billing")
    store.setRepos(project.id, [repo, repo, "  "])
    await store.warmRepos(project.id)
    const head = git(["rev-parse", "--short", "HEAD"]).trim()
    const memory = store.memory(project.id)!
    expect(memory.repos).toEqual([{ path: repo, name: "ledger-service", branch: "main", lastCommit: `${head} Add billing fee module` }])
    expect(store.list()[0].repos).toEqual([repo])
  })

  it("repoBlock stays under its budget on a big history", () => {
    const digest = { ...repoDigest(repo), commits: Array.from({ length: 6 }, (_, i) => `abc${i} ${"long subject ".repeat(20)}`) }
    const block = repoBlock(digest)
    expect(block.body.length).toBeLessThanOrEqual(700)
    expect(block.body.split("\n").every((line) => line === "Branch: main" || line === "Recent commits:" || line.startsWith("  abc") || line.startsWith("Layout") || line.startsWith("README"))).toBe(true)
  })
})
