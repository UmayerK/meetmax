import { afterAll, beforeAll, describe, expect, it } from "vitest"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { defaultExec } from "../electron/services/agents"
import { defaultWarmSpawn } from "../electron/services/warm"
import { resolveLaunch } from "../electron/services/launch"

/**
 * The launcher, run against real .cmd shims on real Windows: `npm i -g` installs `claude` and `codex` that way,
 * and the only proof that quoting is right is what the far side of cmd.exe actually receives.
 */
const windows = process.platform === "win32"

/** Prints the arguments it was given, so a test can compare them with what it asked for. */
const RECORD_ARGV = "console.log(JSON.stringify(process.argv.slice(2)))\n"

function makeShim(dir: string, name = "fake-agent.cmd", code = RECORD_ARGV): string {
  const recorder = path.join(dir, `${name}.js`)
  fs.writeFileSync(recorder, code)
  const shim = path.join(dir, name)
  // The same shape as npm's claude.cmd: start node and forward everything with %*.
  fs.writeFileSync(shim, ["@ECHO off", `"${process.execPath}" "${recorder}" %*`, ""].join("\r\n"))
  return shim
}

const argvOf = (stdout: string): string[] => JSON.parse(stdout.trim())

describe.skipIf(!windows)("agent launch on Windows", () => {
  let dir = ""
  let cwd = ""
  const originalPath = process.env.PATH

  beforeAll(() => {
    // A space in the shim's own path, the way "C:\Program Files" has one.
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax shim "))
    makeShim(dir)
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax cwd-"))
    process.env.PATH = `${dir};${process.env.PATH}`
  })

  afterAll(() => {
    process.env.PATH = originalPath
    for (const d of [dir, cwd]) fs.rmSync(d, { recursive: true, force: true })
  })

  it("starts a .cmd shim found through PATHEXT, with Node on PATH", async () => {
    const result = await defaultExec("fake-agent", ["-p", "hello"], { timeout: 20_000, cwd })
    expect(result.code).toBe(0)
    expect(argvOf(result.stdout)).toEqual(["-p", "hello"])
  })

  it("keeps spaces, ampersands and parentheses in arguments intact", async () => {
    const args = ["--allowedTools", "Bash(git log:*)", "a & b", "C:\\a b\\c d.txt", "héllo wörld"]
    const result = await defaultExec("fake-agent", args, { timeout: 20_000, cwd })
    expect(argvOf(result.stdout)).toEqual(args)
  })

  it("never lets an argument run a second command", async () => {
    const result = await defaultExec("fake-agent", ["x & echo INJECTED"], { timeout: 20_000, cwd })
    expect(argvOf(result.stdout)).toEqual(["x & echo INJECTED"])
    expect(result.stdout).not.toContain("INJECTED\r\n")
  })

  it("keeps a trailing backslash from swallowing the argument after it", async () => {
    const result = await defaultExec("fake-agent", ["C:\\my dir\\", "--flag"], { timeout: 20_000, cwd })
    expect(argvOf(result.stdout)).toEqual(["C:\\my dir\\", "--flag"])
  })

  it("keeps an empty argument", async () => {
    const result = await defaultExec("fake-agent", ["", "x"], { timeout: 20_000, cwd })
    expect(argvOf(result.stdout)).toEqual(["", "x"])
  })

  it("runs a shim that lives under a path with spaces, parentheses and an ampersand", async () => {
    const odd = fs.mkdtempSync(path.join(os.tmpdir(), "meetmax (x86) & tools "))
    try {
      const shim = makeShim(odd)
      const result = await defaultExec(shim, ["--dir", "C:\\Program Files (x86)\\nodejs"], { timeout: 20_000, cwd })
      expect(argvOf(result.stdout)).toEqual(["--dir", "C:\\Program Files (x86)\\nodejs"])
    } finally {
      fs.rmSync(odd, { recursive: true, force: true })
    }
  })

  it("does not wrap a real .exe", async () => {
    const launch = resolveLaunch(process.execPath, ["-e", "1"])
    expect(launch).toEqual({ file: process.execPath, args: ["-e", "1"], verbatim: false })
    const result = await defaultExec(process.execPath, ["-e", "console.log('direct')"], { timeout: 20_000, cwd })
    expect(result.stdout.trim()).toBe("direct")
  })

  it("names a missing command in words instead of ENOENT noise", async () => {
    const error = await defaultExec("meetmax-no-such-cli-xyz", [], { timeout: 10_000 }).catch((e: Error) => e)
    expect((error as Error).message).toBe('the command "meetmax-no-such-cli-xyz" was not found')
    // Callers still branch on the errno, so it survives.
    expect((error as NodeJS.ErrnoException).code).toBe("ENOENT")
  })

  it("keeps a warm session's stdin and stdout flowing through cmd.exe", async () => {
    // The long-lived path (meetings ask again and again) runs the same shim, so the pipes have to survive cmd.exe.
    makeShim(dir, "warm-agent.cmd", "process.stdin.on('data', (d) => process.stdout.write('pong:' + String(d).trim()))\n")
    const child = defaultWarmSpawn("warm-agent", [], { cwd })
    try {
      const seen = await new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("no answer through the shim")), 10_000)
        child.stdout?.on("data", (chunk: Buffer | string) => {
          const text = String(chunk)
          if (text.includes("pong:ping")) {
            clearTimeout(timer)
            resolve(text)
          }
        })
        child.stdin?.write("ping\n")
      })
      expect(seen).toContain("pong:ping")
    } finally {
      child.kill()
    }
  }, 20_000)

  it("starts the real claude shim when it is installed", async () => {
    const launch = resolveLaunch("claude", ["--version"])
    if (launch.verbatim !== true) return // not installed here; the fixture tests above cover the path
    const result = await defaultExec("claude", ["--version"], { timeout: 60_000, cwd })
    expect(result.code).toBe(0)
    expect(result.stdout).toMatch(/\d+\.\d+\.\d+/)
  }, 70_000)
})
