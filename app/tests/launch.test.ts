import { describe, expect, it } from "vitest"
import { LaunchError, resolveLaunch, type LaunchEnv } from "../electron/services/launch"
import { modePrompt, splitAnswer } from "../electron/services/agents"
import { mcpConfigSnippet } from "../shared/bridge"

const win = (files: string[], env: Record<string, string> = {}): LaunchEnv => ({
  platform: "win32",
  env: { PATH: "C:\\Windows;C:\\Users\\me\\AppData\\Roaming\\npm", PATHEXT: ".COM;.EXE;.BAT;.CMD", ...env },
  exists: (f) => files.includes(f)
})

describe("resolveLaunch", () => {
  it("leaves everything alone off Windows", () => {
    expect(resolveLaunch("claude", ["-p"], { platform: "linux", env: {}, exists: () => false })).toEqual({ file: "claude", args: ["-p"], verbatim: false })
  })

  it("runs an npm .cmd shim through cmd.exe, found via PATHEXT", () => {
    const shim = "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd"
    const l = resolveLaunch("claude", ["-p"], win([shim], { ComSpec: "C:\\Windows\\System32\\cmd.exe" }))
    expect(l.file).toBe("C:\\Windows\\System32\\cmd.exe")
    expect(l.args).toEqual(["/d", "/s", "/c", `""${shim}" "-p""`])
    expect(l.verbatim).toBe(true)
  })

  it("quotes a shim path that contains spaces", () => {
    const shim = "C:\\Program Files\\nodejs\\codex.cmd"
    const l = resolveLaunch(shim, [], win([shim]))
    expect(l.args[3]).toBe(`""${shim}""`)
  })

  it("quotes a shim path under Program Files (x86), which used to be refused for its parentheses", () => {
    const shim = "C:\\Program Files (x86)\\nodejs\\claude.cmd"
    const l = resolveLaunch(shim, ["--file", "C:\\a b\\notes.txt"], win([shim]))
    expect(l.file.toLowerCase()).toMatch(/cmd\.exe$/)
    expect(l.args[3]).toBe(`""${shim}" "--file" "C:\\a b\\notes.txt""`)
  })

  it("doubles a trailing backslash so the next argument is not swallowed", () => {
    const shim = "C:\\npm\\claude.cmd"
    const l = resolveLaunch(shim, ["C:\\my dir\\", "--flag"], win([shim]))
    expect(l.args[3]).toBe(`""${shim}" "C:\\my dir\\\\" "--flag""`)
  })

  it("prefers a real .exe and starts it directly", () => {
    const exe = "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.exe"
    expect(resolveLaunch("claude", ["-p"], win([exe]))).toEqual({ file: exe, args: ["-p"], verbatim: false })
  })

  it("refuses what cmd.exe expands even inside quotes, so nothing can be injected", () => {
    const shim = "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd"
    for (const bad of ["%PATH%", "100%", "hi!", 'x"y', "a\r\nb"]) {
      expect(() => resolveLaunch("claude", [bad], win([shim]))).toThrow(LaunchError)
    }
    expect(() => resolveLaunch("C:\\100%\\claude.cmd", [], win(["C:\\100%\\claude.cmd"]))).toThrow(LaunchError)
  })

  it("leaves cmd metacharacters that quoting neutralises alone", () => {
    const shim = "C:\\npm\\claude.cmd"
    const l = resolveLaunch(shim, ["a & b", "a|b", "a^b", "(x)", "a<b>c"], win([shim]))
    expect(l.args[3]).toBe(`""${shim}" "a & b" "a|b" "a^b" "(x)" "a<b>c""`)
  })

  it("refuses a .ps1 or .js instead of wrapping a script Windows cannot start", () => {
    // A machine whose PATHEXT lists .JS can land the lookup on a file CreateProcess cannot run.
    expect(() => resolveLaunch("claude", [], win(["C:\\Windows\\claude.js"], { PATHEXT: ".COM;.EXE;.BAT;.CMD;.JS" }))).toThrow(/is a Windows script/)
    // A .ps1 is only found when it is typed out; wrapping it would be just as wrong.
    expect(() => resolveLaunch("C:\\tools\\claude.ps1", [], win(["C:\\tools\\claude.ps1"]))).toThrow(/is a Windows script/)
  })

  it("passes an unknown command through so the usual error names it", () => {
    expect(resolveLaunch("nope", [], win([]))).toEqual({ file: "nope", args: [], verbatim: false })
  })
})

describe("Windows config snippets", () => {
  it("escape backslashes in every format", () => {
    const p = "C:\\Users\\me\\app\\mcp\\server.mjs"
    expect(JSON.parse(mcpConfigSnippet(null, p)).mcpServers.meetmax.args[0]).toBe(p)
    // `claude mcp add` is typed into cmd or PowerShell, where a double-quoted path keeps its backslashes.
    expect(mcpConfigSnippet("claude-code", p)).toBe(`claude mcp add meetmax -- node "${p}"`)
    expect(mcpConfigSnippet("codex", p)).toContain(JSON.stringify(p))
    expect(mcpConfigSnippet("hermes", p)).toContain(JSON.stringify(p))
  })
})

describe("answer modes", () => {
  it("passes the question through untouched when no mode is given", () => {
    expect(modePrompt("why?")).toBe("why?")
    expect(modePrompt("why?", "both")).toContain("QUICK:")
    expect(modePrompt("why?", "both")).toContain("why?")
  })

  it("splits a quick + detailed reply", () => {
    expect(splitAnswer("QUICK: It is X.\nDETAILED: Because Y.\nSee a.ts.", "both")).toEqual({ quick: "It is X.", detailed: "Because Y.\nSee a.ts." })
  })

  it("still returns something usable when the agent ignored the format", () => {
    expect(splitAnswer("First para.\n\nSecond para.", "both")).toEqual({ quick: "First para.", detailed: "First para.\n\nSecond para." })
    expect(splitAnswer("Short.", "quick")).toEqual({ quick: "Short.", detailed: "" })
  })
})
