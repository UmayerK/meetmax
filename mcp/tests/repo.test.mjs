import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  defaultExec,
  repoGitBlame,
  repoGitLog,
  repoList,
  repoRead,
  repoSearch,
  repoStatus,
  resolveRepo,
  safeJoin
} from "../tools/repo.mjs"

const ALICE = { name: "Alice Writer", email: "alice@example.com" }
const BOB = { name: "Bob Editor", email: "bob@example.com" }

let tmp
let repo
let outside
const noConfig = async () => {
  throw Object.assign(new Error("no config"), { code: "ENOENT" })
}

function git(args, who, date) {
  const env = {
    PATH: process.env.PATH,
    HOME: tmp,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1"
  }
  if (who) {
    Object.assign(env, {
      GIT_AUTHOR_NAME: who.name,
      GIT_AUTHOR_EMAIL: who.email,
      GIT_COMMITTER_NAME: who.name,
      GIT_COMMITTER_EMAIL: who.email,
      GIT_AUTHOR_DATE: date,
      GIT_COMMITTER_DATE: date
    })
  }
  return execFileSync("git", args, { cwd: repo, env, encoding: "utf8" })
}

function ctxFor(extra = {}) {
  return { env: { HOME: tmp }, cwd: repo, readFile: noConfig, ...extra }
}

before(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "meetmax-repo-test-")))
  repo = path.join(tmp, "work")
  outside = path.join(tmp, "outside")
  mkdirSync(repo)
  mkdirSync(outside)
  writeFileSync(path.join(outside, "secret.txt"), "outside the repo\n")

  git(["init", "-q", "-b", "main"])
  mkdirSync(path.join(repo, "src"))
  mkdirSync(path.join(repo, "node_modules"))
  writeFileSync(path.join(repo, "src/relay.ts"), "export function timeout() {\n  return 5000\n}\n")
  writeFileSync(path.join(repo, "README.md"), "# Relay\nThe relay timeout lives in src.\n")
  writeFileSync(path.join(repo, ".env"), "TOKEN=hunter2 relay timeout\n")
  writeFileSync(path.join(repo, "blob.bin"), Buffer.from([0x50, 0x4b, 0x00, 0x01, 0x02]))
  writeFileSync(path.join(repo, "node_modules/dep.js"), "relay timeout in a dependency\n")
  git(["add", "-f", "."])
  git(["commit", "-q", "-m", "Add the relay"], ALICE, "2026-11-01T10:00:00+00:00")

  writeFileSync(path.join(repo, "src/relay.ts"), "export function timeout() {\n  return 15000\n}\n")
  git(["commit", "-q", "-am", "Raise the relay timeout"], BOB, "2026-11-02T10:00:00+00:00")

  writeFileSync(path.join(repo, "README.md"), "# Relay\nThe relay timeout lives in src.\nDirty line\n")
  writeFileSync(path.join(repo, "scratch.txt"), "untracked\n")
  symlinkSync(outside, path.join(repo, "escape"))
})

after(() => rmSync(tmp, { recursive: true, force: true }))

describe("safeJoin", () => {
  test("joins paths inside the root", () => {
    assert.equal(safeJoin(repo, "src/relay.ts"), path.join(repo, "src/relay.ts"))
    assert.equal(safeJoin(repo, ""), repo)
    assert.equal(safeJoin(repo, "src/new-file-that-does-not-exist.ts"), path.join(repo, "src/new-file-that-does-not-exist.ts"))
  })

  test("rejects .. and absolute escapes", () => {
    assert.throws(() => safeJoin(repo, "../x"), /Path is outside the repository/)
    assert.throws(() => safeJoin(repo, "src/../../x"), /Path is outside the repository/)
    assert.throws(() => safeJoin(repo, "/etc/passwd"), /Path is outside the repository/)
  })

  test("rejects a symlink that leaves the root", () => {
    assert.throws(() => safeJoin(repo, "escape"), /Path is outside the repository/)
    assert.throws(() => safeJoin(repo, "escape/secret.txt"), /Path is outside the repository/)
  })
})

describe("resolveRepo", () => {
  const a = () => mkdtempSync(path.join(tmp, "cfg-"))
  const config = (obj) => async () => JSON.stringify(obj)

  test("explicit argument beats the default", async () => {
    const one = a()
    const two = a()
    const readFile = config({ repos: [{ name: "one", path: one }, { name: "two", path: two }], default: "one" })
    const got = await resolveRepo("two", { env: { HOME: tmp }, cwd: repo, readFile })
    assert.equal(got.name, "two")
    assert.equal(got.root, realpathSync(two))
  })

  test("default beats the single entry and cwd", async () => {
    const one = a()
    const two = a()
    const readFile = config({ repos: [{ name: "one", path: one }, { name: "two", path: two }], default: "two" })
    assert.equal((await resolveRepo(undefined, { env: { HOME: tmp }, cwd: repo, readFile })).name, "two")
  })

  test("a single entry is used when there is no default", async () => {
    const one = a()
    const got = await resolveRepo(undefined, { env: { HOME: tmp }, cwd: repo, readFile: config({ repos: [{ name: "only", path: one }] }) })
    assert.equal(got.name, "only")
  })

  test("falls back to the git work tree around cwd", async () => {
    const got = await resolveRepo(undefined, { env: { HOME: tmp }, cwd: path.join(repo, "src"), readFile: noConfig })
    assert.equal(got.root, repo)
    assert.equal(got.name, "work")
  })

  test("MEETMAX_REPOS and MEETMAX_REPO feed the config", async () => {
    const one = a()
    const two = a()
    const env = { HOME: tmp, MEETMAX_REPOS: `${one},${two}`, MEETMAX_REPO: two }
    assert.equal((await resolveRepo(undefined, { env, cwd: tmp, readFile: noConfig })).root, realpathSync(two))
    assert.equal((await resolveRepo(path.basename(one), { env, cwd: tmp, readFile: noConfig })).root, realpathSync(one))
  })

  test("an owner/name argument is rejected as not local", async () => {
    await assert.rejects(resolveRepo("acme/relay", { env: { HOME: tmp }, cwd: repo, readFile: noConfig }), /GitHub repository.*not a local one/)
  })

  test("an unconnected absolute path is rejected", async () => {
    await assert.rejects(resolveRepo(outside, { env: { HOME: tmp }, cwd: repo, readFile: noConfig }), /not a connected repository/)
  })

  test("explains how to configure when nothing resolves", async () => {
    await assert.rejects(
      resolveRepo(undefined, { env: { HOME: tmp }, cwd: tmp, readFile: noConfig }),
      /No repository is configured.*repos\.json.*MEETMAX_REPOS/s
    )
  })

  test("asks for a choice when several are connected and none is the default", async () => {
    const readFile = config({ repos: [{ name: "one", path: a() }, { name: "two", path: a() }] })
    await assert.rejects(resolveRepo(undefined, { env: { HOME: tmp }, cwd: tmp, readFile }), /Several repositories are connected \(one, two\)/)
  })
})

describe("meetmax_repo_list", () => {
  test("lists directories first, skips ignored dirs, hides escaping links", async () => {
    const { text } = await repoList.handler({}, ctxFor())
    const lines = text.split("\n")
    assert.equal(lines[0], "work:src/  (dir)")
    assert.ok(lines.includes(`work:README.md  (file, ${statSync(path.join(repo, "README.md")).size} B)`), text)
    assert.ok(!text.includes("node_modules"))
    assert.ok(!text.includes(".git/"))
    assert.ok(!text.includes("escape"))
  })

  test("lists a subdirectory and respects limit", async () => {
    const sub = await repoList.handler({ path: "src" }, ctxFor())
    assert.match(sub.text, /^work:src\/relay\.ts {2}\(file, \d+ B\)$/)
    const limited = await repoList.handler({ limit: 1 }, ctxFor())
    assert.match(limited.text, /\[truncated: showing 1 of \d+ entries/)
  })

  test("refuses to leave the repository", async () => {
    await assert.rejects(repoList.handler({ path: "escape" }, ctxFor()), /outside the repository/)
  })
})

describe("meetmax_repo_read", () => {
  test("returns numbered lines for the whole file", async () => {
    const { text } = await repoRead.handler({ path: "src/relay.ts" }, ctxFor())
    assert.equal(text, "src/relay.ts  L1-L3\n1  export function timeout() {\n2    return 15000\n3  }")
  })

  test("honours a line range", async () => {
    const { text } = await repoRead.handler({ path: "src/relay.ts", startLine: 2, endLine: 3 }, ctxFor())
    assert.equal(text, "src/relay.ts  L2-L3\n2    return 15000\n3  }")
  })

  test("rejects a range past the end and a reversed range", async () => {
    await assert.rejects(repoRead.handler({ path: "src/relay.ts", startLine: 9 }, ctxFor()), /has only 3 lines/)
    await assert.rejects(repoRead.handler({ path: "src/relay.ts", startLine: 3, endLine: 2 }, ctxFor()), /must not be after/)
  })

  test("refuses binary files", async () => {
    await assert.rejects(repoRead.handler({ path: "blob.bin" }, ctxFor()), /binary file/)
  })

  test("refuses files that may hold secrets", async () => {
    await assert.rejects(repoRead.handler({ path: ".env" }, ctxFor()), /^Error: Refusing to read a file that may hold secrets: \.env$/)
    writeFileSync(path.join(repo, "server.pem"), "-----BEGIN-----\n")
    writeFileSync(path.join(repo, "credentials.json"), "{}\n")
    symlinkSync(path.join(repo, ".env"), path.join(repo, "innocent.txt"))
    for (const name of ["server.pem", "credentials.json", "innocent.txt"]) {
      await assert.rejects(repoRead.handler({ path: name }, ctxFor()), /may hold secrets/, name)
    }
  })

  test("refuses .git internals, escapes and directories", async () => {
    await assert.rejects(repoRead.handler({ path: ".git/config" }, ctxFor()), /inside \.git/)
    await assert.rejects(repoRead.handler({ path: "../outside/secret.txt" }, ctxFor()), /outside the repository/)
    await assert.rejects(repoRead.handler({ path: "escape/secret.txt" }, ctxFor()), /outside the repository/)
    await assert.rejects(repoRead.handler({ path: "src" }, ctxFor()), /is a directory/)
    await assert.rejects(repoRead.handler({ path: "nope.txt" }, ctxFor()), /No such file/)
  })

  test("refuses a link that leads into .git", async () => {
    // .git/config can hold a remote URL with a token in it, so a link named something innocent must not reach it.
    writeFileSync(path.join(repo, ".git", "config"), "[remote \"origin\"]\n\turl = https://user:secret@example.com/x.git\n")
    symlinkSync(path.join(repo, ".git"), path.join(repo, "cfg"))
    for (const given of ["cfg/config", "cfg/hooks", "cfg/HEAD"]) {
      await assert.rejects(repoRead.handler({ path: given }, ctxFor()), /inside \.git/, given)
    }
    await assert.rejects(repoList.handler({ path: "cfg" }, ctxFor()), /inside \.git/)
    const { text } = await repoList.handler({}, ctxFor())
    assert.ok(!text.includes("cfg"), `the link to .git is not listed: ${text}`)
  })

  test("truncates output at 200 KB and says how to continue", async () => {
    writeFileSync(path.join(repo, "big.txt"), `${"x".repeat(99)}\n`.repeat(4000))
    const { text } = await repoRead.handler({ path: "big.txt" }, ctxFor())
    assert.match(text, /\[truncated at 200 KB: big\.txt has 4000 lines; continue with startLine=\d+\]$/)
    assert.ok(Buffer.byteLength(text) < 210 * 1024)
  })
})

describe("meetmax_repo_search", () => {
  test("finds a term with git grep and never returns secret files", async () => {
    const { text } = await repoSearch.handler({ query: "RELAY TIMEOUT" }, ctxFor())
    const lines = text.split("\n")
    assert.ok(lines.includes("README.md:2: The relay timeout lives in src."), text)
    assert.ok(lines.includes("src/relay.ts:2: return 15000") === false, "only lines containing the term match")
    assert.ok(!text.includes(".env"))
    assert.ok(!text.includes("hunter2"))
  })

  test("applies a glob", async () => {
    const { text } = await repoSearch.handler({ query: "return", glob: "*.ts" }, ctxFor())
    assert.equal(text, "src/relay.ts:2: return 15000")
  })

  test("caps results and reports the total", async () => {
    const { text } = await repoSearch.handler({ query: "relay", maxResults: 1 }, ctxFor())
    assert.match(text, /\[showing 1 of \d+ matches\]$/)
  })

  test("reports no match", async () => {
    const { text } = await repoSearch.handler({ query: "zzz-not-there" }, ctxFor())
    assert.match(text, /^No matches for "zzz-not-there" in work/)
  })

  test("falls back to walking the tree when git grep fails", async () => {
    const exec = (cmd, args, opts) =>
      args.includes("grep") ? Promise.resolve({ stdout: "", stderr: "fatal: boom", code: 128 }) : defaultExec(cmd, args, opts)
    const { text } = await repoSearch.handler({ query: "relay timeout" }, ctxFor({ exec }))
    assert.ok(text.includes("README.md:2: The relay timeout lives in src."), text)
    assert.ok(!text.includes("node_modules"), "ignored dirs are skipped")
    assert.ok(!text.includes("hunter2"), "secret files are skipped")
    const globbed = await repoSearch.handler({ query: "return", glob: "src/*.ts" }, ctxFor({ exec }))
    assert.equal(globbed.text, "src/relay.ts:2: return 15000")
  })
})

describe("meetmax_repo_git_log", () => {
  test("parses the unit-separator format and shows authors", async () => {
    const { text } = await repoGitLog.handler({}, ctxFor())
    const [first, second] = text.split("\n")
    assert.match(first, /^[0-9a-f]{7} 2026-11-02 Bob Editor <bob@example\.com> — Raise the relay timeout$/)
    assert.match(second, /^[0-9a-f]{7} 2026-11-01 Alice Writer <alice@example\.com> — Add the relay$/)
  })

  test("filters by path, limit and since", async () => {
    assert.equal((await repoGitLog.handler({ limit: 1 }, ctxFor())).text.split("\n").length, 1)
    assert.equal((await repoGitLog.handler({ path: "README.md" }, ctxFor())).text.split("\n").length, 1)
    // a bare date means "that date at the current time of day" to git, so give the time explicitly
    const recent = await repoGitLog.handler({ since: "2026-11-02T00:00:00Z" }, ctxFor())
    assert.match(recent.text, /^[0-9a-f]{7} 2026-11-02 Bob Editor .*$/)
    assert.equal(recent.text.split("\n").length, 1)
    assert.equal((await repoGitLog.handler({ since: "2026-11-03T00:00:00Z" }, ctxFor())).text, "No commits found")
  })

  test("uses git with execFile-style args and no shell", async () => {
    const calls = []
    const exec = async (cmd, args, opts) => {
      calls.push({ cmd, args, opts })
      return { stdout: "", stderr: "", code: 0 }
    }
    await repoGitLog.handler({ since: "1 week ago; rm -rf /", path: "src" }, ctxFor({ exec }))
    assert.equal(calls[0].cmd, "git")
    assert.ok(calls[0].args.includes("--since=1 week ago; rm -rf /"))
    assert.deepEqual(calls[0].args.slice(-2), ["--", "src"])
    assert.equal(calls[0].opts.cwd, repo)
    assert.equal(calls[0].opts.timeout, 15000)
    assert.equal(calls[0].opts.maxBuffer, 8 * 1024 * 1024)
  })

  test("rejects a directory that is not a git repository", async () => {
    const plain = mkdtempSync(path.join(tmp, "plain-"))
    const readFile = async () => JSON.stringify({ repos: [{ name: "plain", path: plain }], default: "plain" })
    await assert.rejects(repoGitLog.handler({}, { env: { HOME: tmp, GIT_CEILING_DIRECTORIES: tmp }, cwd: tmp, readFile }), (err) => {
      assert.equal(err.message, `${plain} is not a git repository`)
      return true
    })
  })
})

describe("meetmax_repo_git_blame", () => {
  test("attributes each line to the right author", async () => {
    const { text } = await repoGitBlame.handler({ path: "src/relay.ts" }, ctxFor())
    const lines = text.split("\n")
    assert.equal(lines.length, 3)
    assert.match(lines[0], /^L1-L1 {2}Alice Writer 2026-11-01 [0-9a-f]{7}$/)
    assert.match(lines[1], /^L2-L2 {2}Bob Editor 2026-11-02 [0-9a-f]{7}$/)
    assert.match(lines[2], /^L3-L3 {2}Alice Writer 2026-11-01 [0-9a-f]{7}$/)
  })

  test("groups consecutive lines and honours a range", async () => {
    const all = await repoGitBlame.handler({ path: "README.md", endLine: 2 }, ctxFor())
    assert.match(all.text, /^L1-L2 {2}Alice Writer 2026-11-01 [0-9a-f]{7}$/)
    const one = await repoGitBlame.handler({ path: "src/relay.ts", startLine: 2, endLine: 2 }, ctxFor())
    assert.match(one.text, /^L2-L2 {2}Bob Editor /)
  })

  test("marks uncommitted lines", async () => {
    const { text } = await repoGitBlame.handler({ path: "README.md" }, ctxFor())
    assert.match(text.split("\n").pop(), /^L3-L3 {2}Not Committed Yet /)
  })

  test("rejects untracked files and escapes", async () => {
    await assert.rejects(repoGitBlame.handler({ path: "scratch.txt" }, ctxFor()), /git blame failed/)
    await assert.rejects(repoGitBlame.handler({ path: "../x" }, ctxFor()), /outside the repository/)
  })
})

describe("meetmax_repo_status", () => {
  test("shows branch, HEAD and the dirty count", async () => {
    const { text } = await repoStatus.handler({}, ctxFor())
    const lines = text.split("\n")
    assert.equal(lines[0], `Repository: work (${repo})`)
    assert.equal(lines[1], "Branch: main")
    assert.match(lines[2], /^HEAD: [0-9a-f]{7} Raise the relay timeout$/)
    assert.match(lines[3], /^Working tree: \d+ changed \(0 staged, 1 modified, \d+ untracked\)$/)
    assert.ok(lines.includes(" M README.md"), text)
    assert.ok(lines.includes("?? scratch.txt"), text)
  })

  test("lists at most 20 files", async () => {
    const porcelain = Array.from({ length: 30 }, (_, i) => `?? f${i}.txt`).join("\n")
    const exec = async (cmd, args) => ({ stdout: args.includes("status") ? porcelain : "", stderr: "", code: 0 })
    const { text } = await repoStatus.handler({}, ctxFor({ exec }))
    const lines = text.split("\n")
    assert.equal(lines[3], "Working tree: 30 changed (0 staged, 0 modified, 30 untracked)")
    assert.equal(lines.filter((l) => l.startsWith("?? ")).length, 20)
    assert.equal(lines.at(-1), "… and 10 more")
  })
})
