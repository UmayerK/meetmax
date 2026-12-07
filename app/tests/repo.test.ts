import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { execFileSync } from "node:child_process"
import { afterAll, describe, expect, it } from "vitest"
import { clearRepoDigestCache, formatDigest, prefetchRepoDigest, repoDigest } from "../electron/services/repo"

const dirs: string[] = []
afterAll(() => {
  for (const dir of dirs) fs.rmSync(dir, { recursive: true, force: true })
  clearRepoDigestCache()
})

function tempRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax-repo-"))
  dirs.push(dir)
  for (const [name, body] of Object.entries(files)) {
    const file = path.join(dir, name)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, body)
  }
  return dir
}

function gitInit(dir: string): void {
  const run = (args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "pipe" })
  run(["init", "-q"])
  run(["add", "-A"])
  run(["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "first commit"])
}

describe("repo digest", () => {
  it("describes a real repository: branch, commits, files, manifest and README", () => {
    const dir = tempRepo({
      "package.json": '{"name":"demo","version":"1.0.0"}',
      "README.md": "# Demo\nA thing that does things.",
      "src/app.ts": "export const x = 1",
      ".gitignore": "node_modules\n"
    })
    gitInit(dir)
    const digest = repoDigest(dir)
    expect(digest.git).toBe(true)
    expect(digest.branch).toBeTruthy()
    expect(digest.commits?.[0]).toContain("first commit")
    expect(digest.files).toContain("src/app.ts")
    expect(digest.manifest).toContain('"name":"demo"')
    expect(digest.readme).toContain("A thing that does things")
    const text = formatDigest(digest)
    expect(text).toContain("Repository:")
    expect(text).toContain("Files (")
    expect(text).toContain("README (start):")
  })

  it("still lists files for a directory that is not a repository", () => {
    const dir = tempRepo({ "notes.txt": "hello" })
    const digest = repoDigest(dir)
    expect(digest.git).toBe(false)
    expect(digest.files).toEqual(["notes.txt"])
    expect(formatDigest(digest)).toContain("Not a git repository.")
  })

  it("caches for five minutes and rebuilds after that", () => {
    const dir = tempRepo({ "package.json": "{}" })
    const first = repoDigest(dir, 1_000)
    expect(repoDigest(dir, 2_000)).toBe(first)
    fs.writeFileSync(path.join(dir, "later.txt"), "x")
    expect(repoDigest(dir, 1_000 + 5 * 60_000 + 1).files).toContain("later.txt")
  })

  it("can be warmed ahead of time without throwing on a missing directory", () => {
    const dir = tempRepo({ "README.md": "# Warm" })
    expect(() => prefetchRepoDigest(dir)).not.toThrow()
    expect(repoDigest(dir).readme).toContain("Warm")
    expect(() => prefetchRepoDigest("/definitely/not/here")).not.toThrow()
  })
})
