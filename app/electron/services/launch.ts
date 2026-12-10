import fs from "node:fs"
import path from "node:path"

/** How to start a program: the file to run, its arguments, and whether Node must leave the quoting alone. */
export interface Launch {
  file: string
  args: string[]
  verbatim: boolean
}

export interface LaunchEnv {
  platform: NodeJS.Platform
  env: NodeJS.ProcessEnv
  exists: (file: string) => boolean
}

const REAL: LaunchEnv = {
  platform: process.platform,
  env: process.env,
  exists: (file) => {
    try {
      return fs.statSync(file).isFile()
    } catch {
      return false
    }
  }
}

/** What Windows tries when PATHEXT is unset. */
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD"
/** The two extensions that are batch files, and so the only ones cmd.exe has to run. */
const BATCH = new Set([".cmd", ".bat"])
/**
 * PATHEXT lists these as well, but Windows cannot start them without a host program (PowerShell, Windows
 * Script Host, the .NET launcher), so they must not be wrapped in cmd.exe either: say so instead.
 */
const HOSTED = new Set([".ps1", ".js", ".jse", ".vbs", ".vbe", ".wsf", ".wsh", ".msc"])

export class LaunchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LaunchError"
  }
}

/**
 * A failure in the words of the thing the user typed. Node's own message for this is "spawn claude ENOENT",
 * which tells nobody which command to install; the code is kept so callers can still branch on it.
 */
export function launchFailure(command: string, err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code
  if (code === "ENOENT") return `the command "${command}" was not found`
  if (code === "EACCES" || code === "EPERM") return `the command "${command}" is not executable`
  return err instanceof Error ? err.message : String(err)
}

/**
 * cmd.exe expands %VAR% even inside double quotes and has no escape for a quote, so a text that reaches a
 * .cmd launcher cannot carry those. `!` is kept out as well: a shim may turn on delayed expansion, which eats it.
 * Everything else — spaces, &, |, <, >, ^, (), unicode — is neutralised by quoting, as the tests show.
 */
const UNSAFE_IN_CMD = /["%\0\r\n]|!/

/**
 * Quotes one token for a cmd.exe command line. Backslashes are literal to cmd.exe, but the program on the far
 * side parses the line the C way: a run of backslashes before the closing quote is halved, so it has to be
 * doubled or `"C:\my dir\" --flag` arrives as the single argument `C:\my dir" --flag`.
 */
function quoteForCmd(part: string): string {
  return `"${part.replace(/(\\+)$/, "$1$1")}"`
}

/** The file Windows would start for a name, in PATHEXT order, per PATH directory — what cmd.exe itself does. */
function findOnPath(cmd: string, env: LaunchEnv): string | null {
  const win = path.win32
  const exts = (env.env.PATHEXT ?? DEFAULT_PATHEXT)
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean)
  const typed = win.extname(cmd).toLowerCase()
  // A name that already ends in a PATHEXT extension is used as typed; otherwise each extension is tried and
  // the bare name last, which is the order cmd.exe searches in.
  const names = exts.includes(typed) ? [cmd] : [...exts.map((e) => cmd + e), cmd]
  // A name with a separator is a path, used as given: Windows resolves it against the child's own cwd.
  const dirs = /[\\/]/.test(cmd) ? [""] : (env.env.PATH ?? env.env.Path ?? "").split(";").filter(Boolean)

  for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? win.join(dir, name) : name
      if (env.exists(candidate)) return candidate
    }
  }
  return null
}

/**
 * Windows does not apply PATHEXT when it starts a program, and npm installs CLIs such as `claude` and `codex`
 * as `.cmd` shims that cannot be started without cmd.exe. This finds the real file, and for a shim runs it
 * through cmd.exe with every argument quoted. Prompts never come through here: they go to stdin.
 */
export function resolveLaunch(cmd: string, args: string[], env: LaunchEnv = REAL): Launch {
  if (env.platform !== "win32") return { file: cmd, args, verbatim: false }

  const found = findOnPath(cmd, env)
  // Not found: hand the name to Node unchanged. Windows also searches the child's cwd, which this cannot see,
  // and launchFailure turns the resulting ENOENT into a sentence naming the command.
  if (!found) return { file: cmd, args, verbatim: false }

  const ext = path.win32.extname(found).toLowerCase()
  if (!BATCH.has(ext)) {
    if (HOSTED.has(ext)) {
      throw new LaunchError(
        `"${found}" is a Windows script, not a program Windows can start directly; point the agent at the .cmd shim or the .exe next to it`
      )
    }
    return { file: found, args, verbatim: false }
  }

  for (const part of [found, ...args]) {
    if (UNSAFE_IN_CMD.test(part)) {
      throw new LaunchError(
        `"${part}" cannot be passed to a .cmd launcher: cmd.exe expands %VAR% and ! even inside quotes. Use the .exe, or drop those characters from the agent's arguments`
      )
    }
  }
  // Every token is quoted and the whole line is wrapped again: `/s` makes cmd.exe strip that outer pair and
  // take the rest literally, so the shim path keeps its spaces and its (x86).
  const line = [found, ...args].map(quoteForCmd).join(" ")
  return {
    file: env.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true
  }
}
