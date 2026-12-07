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

/** Anything cmd.exe would treat as syntax. A .cmd shim is run through cmd.exe, so none of it may reach the command line. */
const UNSAFE_FOR_CMD = /[&|<>^"%!()\r\n`]/

export class LaunchError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "LaunchError"
  }
}

/**
 * Windows does not apply PATHEXT when it starts a program, and npm installs CLIs such as `claude` and `codex`
 * as `.cmd` shims that cannot be started without cmd.exe. This finds the real file, and for a shim runs it
 * through cmd.exe with every argument checked first. Prompts never come through here: they go to stdin.
 */
export function resolveLaunch(cmd: string, args: string[], env: LaunchEnv = REAL): Launch {
  if (env.platform !== "win32") return { file: cmd, args, verbatim: false }

  const winPath = path.win32
  const exts = (env.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((e) => e.toLowerCase())
  const hasExt = exts.includes(winPath.extname(cmd).toLowerCase())
  const names = hasExt ? [cmd] : [...exts.map((e) => cmd + e), cmd]
  const dirs = /[\\/]/.test(cmd) ? [""] : (env.env.PATH ?? env.env.Path ?? "").split(";").filter(Boolean)

  let found: string | null = null
  search: for (const dir of dirs) {
    for (const name of names) {
      const candidate = dir ? winPath.join(dir, name) : name
      if (env.exists(candidate)) {
        found = candidate
        break search
      }
    }
  }
  // Not found: let the caller's normal "could not run" error name the command the user typed.
  if (!found) return { file: cmd, args, verbatim: false }

  const ext = winPath.extname(found).toLowerCase()
  if (ext !== ".cmd" && ext !== ".bat") return { file: found, args, verbatim: false }

  for (const part of [found, ...args]) {
    if (UNSAFE_FOR_CMD.test(part)) {
      throw new LaunchError(`"${part}" has characters that are not safe to pass to a .cmd launcher; use the .exe, or remove them from the agent's arguments`)
    }
  }
  const quote = (part: string) => (/[\s]/.test(part) ? `"${part}"` : part)
  const line = [found, ...args].map(quote).join(" ")
  return {
    file: env.env.ComSpec || "cmd.exe",
    args: ["/d", "/s", "/c", `"${line}"`],
    verbatim: true
  }
}
