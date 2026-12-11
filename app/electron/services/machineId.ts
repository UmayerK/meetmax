import os from "node:os"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"

let cached: string | null = null

/** The Windows MachineGuid (survives reinstalling Meetmax), or "" when it cannot be read. */
function windowsMachineGuid(): string {
  if (process.platform !== "win32") return ""
  try {
    const out = execFileSync("reg", ["query", "HKLM\\SOFTWARE\\Microsoft\\Cryptography", "/v", "MachineGuid", "/reg:64"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"]
    })
    return /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]{8,})/.exec(out)?.[1]?.toLowerCase() ?? ""
  } catch {
    return ""
  }
}

/**
 * Binds signup minutes to this computer (docs/plans/1.12.0-design.md, "Machine binding"): sha256 hex of
 * the MachineGuid (fallback: hostname + home directory) + ":meetmax". Only the hash ever leaves this
 * function; the raw id is never returned, stored or logged.
 */
export function machineHash(): string {
  if (cached) return cached
  const base = windowsMachineGuid() || `${os.hostname()}${os.homedir()}`
  cached = createHash("sha256").update(`${base}:meetmax`).digest("hex")
  return cached
}
