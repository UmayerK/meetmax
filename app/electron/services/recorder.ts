import fs from "node:fs"
import path from "node:path"

/**
 * Optional meeting recording, kept on this computer only.
 *
 * Format: WAV, 2 channels (left = microphone/You, right = system audio/Them), 16 kHz, PCM16. That is
 * 16000 samples * 2 channels * 2 bytes = 64,000 bytes per second = 230.4 MB per hour (219.7 MiB), a
 * 30 minute call is about 115 MB. No compression: the capture already delivers exactly this.
 *
 * Nothing here is ever read by sync, the agent bridge or the LLM paths (tests/recorder.test.ts asserts it).
 *
 * The audio hot path calls {@link Recorder.write}, which only queues the chunk (no await, no I/O). A timer
 * writes the queue to disk in batches and re-patches the WAV sizes every few seconds, so a crash leaves a
 * playable file. While recording the file is `rec-<startedAt>.wav`; {@link Recorder.finalize} renames it to
 * `<meetingId>.wav` once the meeting exists, {@link Recorder.discard} deletes it.
 */

export const SAMPLE_RATE = 16000
export const CHANNELS = 2
export const BYTES_PER_SECOND = SAMPLE_RATE * CHANNELS * 2
export const HEADER_BYTES = 44
const ID_RE = /^[A-Za-z0-9_-]{1,128}$/

/** A canonical 44 byte WAV header for PCM16 with the given payload size (clamped to the 4 GB RIFF limit). */
export function wavHeader(dataBytes: number): Buffer {
  const h = Buffer.alloc(HEADER_BYTES)
  const size = Math.min(dataBytes, 0xffffffff - 36)
  h.write("RIFF", 0, "ascii")
  h.writeUInt32LE(36 + size, 4)
  h.write("WAVE", 8, "ascii")
  h.write("fmt ", 12, "ascii")
  h.writeUInt32LE(16, 16)
  h.writeUInt16LE(1, 20) // PCM
  h.writeUInt16LE(CHANNELS, 22)
  h.writeUInt32LE(SAMPLE_RATE, 24)
  h.writeUInt32LE(BYTES_PER_SECOND, 28)
  h.writeUInt16LE(CHANNELS * 2, 32)
  h.writeUInt16LE(16, 34)
  h.write("data", 36, "ascii")
  h.writeUInt32LE(size, 40)
  return h
}

/** Audio is kept while the engine opens (the first words) and while recording, never while paused or idle. */
export function recordsIn(status: string): boolean {
  return status === "recording" || status === "connecting"
}

export function validId(id: unknown): id is string {
  return typeof id === "string" && ID_RE.test(id)
}

/** The parsed `Range: bytes=a-b` header of a file of `size` bytes; null = whole file, "invalid" = 416. */
export function parseRange(header: string | null | undefined, size: number): { start: number; end: number } | null | "invalid" {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (m[1] === "" && m[2] === "")) return null
  let start: number
  let end: number
  if (m[1] === "") {
    const n = Number(m[2])
    start = Math.max(0, size - n)
    end = size - 1
  } else {
    start = Number(m[1])
    end = m[2] === "" ? size - 1 : Math.min(Number(m[2]), size - 1)
  }
  if (size === 0 || start >= size || start > end) return "invalid"
  return { start, end }
}

export interface RecorderOptions {
  /** Read on every chunk: recording is on only while this is true (Settings.keepAudio). */
  enabled: () => boolean
  /** Queue → disk interval. */
  flushMs?: number
  /** Header re-patch interval (crash safety). */
  patchMs?: number
  /** Names the temp file; injectable for tests. */
  now?: () => number
}

export class Recorder {
  private fd: number | null = null
  private tmpName: string | null = null
  private queue: Buffer[] = []
  private queued = 0
  private written = 0 // payload bytes on disk
  private flushTimer: NodeJS.Timeout | null = null
  private lastPatch = 0
  private failed = false

  constructor(
    readonly dir: string,
    private readonly opts: RecorderOptions
  ) {}

  /** The hot path: called for every chunk the capture sends. Queues only; never awaits or touches the disk. */
  write(pcm16: ArrayBuffer | Uint8Array): void {
    if (this.failed || !this.opts.enabled()) return
    const view = pcm16 instanceof Uint8Array ? pcm16 : new Uint8Array(pcm16)
    if (view.byteLength === 0) return
    // Copy: the caller may reuse its buffer, and the copy is what gets written later.
    this.queue.push(Buffer.from(view))
    this.queued += view.byteLength
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), this.opts.flushMs ?? 1000)
      this.flushTimer.unref?.()
    }
  }

  /** True while a file is open or chunks are waiting. */
  get active(): boolean {
    return this.fd !== null || this.queue.length > 0
  }

  /** Payload bytes accepted so far (written + queued). */
  get bytes(): number {
    return this.written + this.queued
  }

  private open(): boolean {
    if (this.fd !== null) return true
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      this.tmpName = `rec-${(this.opts.now ?? Date.now)()}.wav`
      this.fd = fs.openSync(path.join(this.dir, this.tmpName), "w")
      fs.writeSync(this.fd, wavHeader(0), 0, HEADER_BYTES, 0)
      this.written = 0
      this.lastPatch = Date.now()
      return true
    } catch (err) {
      console.warn("[recorder] cannot open the recording:", (err as Error).message)
      this.failed = true
      this.queue = []
      this.queued = 0
      return false
    }
  }

  /** Writes the queue and (periodically) the header. Runs from a timer, never from the audio path. */
  flush(forcePatch = false): void {
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    if (this.queue.length > 0 && this.open() && this.fd !== null) {
      const batch = Buffer.concat(this.queue)
      this.queue = []
      this.queued = 0
      try {
        fs.writeSync(this.fd, batch, 0, batch.length, HEADER_BYTES + this.written)
        this.written += batch.length
      } catch (err) {
        console.warn("[recorder] write failed:", (err as Error).message)
        this.failed = true
      }
    }
    if (this.fd !== null && (forcePatch || Date.now() - this.lastPatch >= (this.opts.patchMs ?? 5000))) this.patch()
  }

  private patch(): void {
    if (this.fd === null) return
    try {
      fs.writeSync(this.fd, wavHeader(this.written), 0, HEADER_BYTES, 0)
      this.lastPatch = Date.now()
    } catch {
      /* the next patch tries again */
    }
  }

  private close(): string | null {
    this.flush(true)
    const name = this.tmpName
    if (this.fd !== null) {
      try {
        fs.closeSync(this.fd)
      } catch {
        /* already closed */
      }
    }
    this.fd = null
    this.tmpName = null
    this.queue = []
    this.queued = 0
    const bytes = this.written
    this.written = 0
    this.failed = false
    return name && bytes > 0 ? name : name ? (this.rm(name), null) : null
  }

  /** The meeting was saved: seal the file as `<meetingId>.wav`. Returns the file name, or undefined when nothing was recorded. */
  finalize(meetingId: string | null): string | undefined {
    const tmp = this.close()
    if (!tmp) return undefined
    if (!meetingId || !validId(meetingId)) return void this.rm(tmp)
    const final = `${meetingId}.wav`
    try {
      fs.renameSync(path.join(this.dir, tmp), path.join(this.dir, final))
      return final
    } catch (err) {
      console.warn("[recorder] cannot name the recording:", (err as Error).message)
      this.rm(tmp)
      return undefined
    }
  }

  /** The user discarded the meeting: nothing is kept. */
  discard(): void {
    const tmp = this.close()
    if (tmp) this.rm(tmp)
  }

  /** The meeting was deleted from the store. */
  remove(meetingId: string): void {
    if (validId(meetingId)) this.rm(`${meetingId}.wav`)
  }

  /** The absolute path of a meeting's recording, or null (bad id, traversal, no file). Never leaves the folder. */
  resolve(meetingId: unknown): string | null {
    if (!validId(meetingId)) return null
    const root = path.resolve(this.dir)
    const file = path.resolve(root, `${meetingId}.wav`)
    if (path.dirname(file) !== root) return null
    try {
      return fs.statSync(file).isFile() ? file : null
    } catch {
      // Standard-scheme hosts are lower-cased by the URL parser: find the file case-insensitively.
      try {
        const hit = fs.readdirSync(root).find((f) => f.toLowerCase() === `${meetingId}.wav`.toLowerCase())
        return hit ? path.join(root, hit) : null
      } catch {
        return null
      }
    }
  }

  /** Startup: temp files left by a crash that no meeting claims are removed when older than a day. */
  sweepOrphans(maxAgeMs = 24 * 3600 * 1000): number {
    let removed = 0
    try {
      for (const f of fs.readdirSync(this.dir)) {
        if (!/^rec-\d+\.wav$/.test(f) || f === this.tmpName) continue
        const full = path.join(this.dir, f)
        if (Date.now() - fs.statSync(full).mtimeMs > maxAgeMs) {
          fs.rmSync(full, { force: true })
          removed++
        }
      }
    } catch {
      /* no folder yet */
    }
    return removed
  }

  /** Bytes of every recording on disk. */
  folderSize(): number {
    try {
      return fs.readdirSync(this.dir).reduce((n, f) => n + (fs.statSync(path.join(this.dir, f)).size || 0), 0)
    } catch {
      return 0
    }
  }

  private rm(name: string): void {
    try {
      fs.rmSync(path.join(this.dir, name), { force: true })
    } catch {
      /* gone already */
    }
  }
}
