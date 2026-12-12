import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { EventEmitter } from "node:events"
import { afterEach, describe, expect, it } from "vitest"
import { Recorder, parseRange, recordsIn, validId, wavHeader, BYTES_PER_SECOND, HEADER_BYTES } from "../electron/services/recorder"
import { RecordingSession, type TranscriptionSocket } from "../electron/services/session"
import { SettingsStore } from "../electron/services/settings"
import { MeetingStore } from "../electron/services/meetings"
import type { ReportGenerator } from "../electron/services/reports"

const dirs: string[] = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "mtx-rec-"))
  dirs.push(d)
  return d
}
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

/** 1 s of stereo 16 kHz PCM16, filled with a marker byte. */
const second = (fill = 1) => new Uint8Array(BYTES_PER_SECOND).fill(fill).buffer

function parse(file: string) {
  const b = fs.readFileSync(file)
  return {
    size: b.length,
    riff: b.toString("ascii", 0, 4),
    riffSize: b.readUInt32LE(4),
    wave: b.toString("ascii", 8, 12),
    channels: b.readUInt16LE(22),
    rate: b.readUInt32LE(24),
    byteRate: b.readUInt32LE(28),
    bits: b.readUInt16LE(34),
    dataTag: b.toString("ascii", 36, 40),
    dataSize: b.readUInt32LE(40),
    payload: b.subarray(HEADER_BYTES)
  }
}

describe("wav header", () => {
  it("describes 16 kHz stereo PCM16", () => {
    const h = parse(writeTmp(wavHeader(64000)))
    expect([h.riff, h.wave, h.dataTag]).toEqual(["RIFF", "WAVE", "data"])
    expect([h.channels, h.rate, h.bits, h.byteRate]).toEqual([2, 16000, 16, 64000])
    expect(h.dataSize).toBe(64000)
    expect(h.riffSize).toBe(36 + 64000)
  })
  function writeTmp(buf: Buffer) {
    const f = path.join(tmp(), "h.wav")
    fs.writeFileSync(f, buf)
    return f
  }
})

describe("Recorder", () => {
  it("writes nothing while keepAudio is off", () => {
    const dir = path.join(tmp(), "recordings")
    const r = new Recorder(dir, { enabled: () => false })
    r.write(second())
    r.flush()
    expect(r.finalize("meeting_1")).toBeUndefined()
    expect(fs.existsSync(dir)).toBe(false)
  })

  it("does not touch the disk on the hot path: write() only queues", () => {
    const dir = path.join(tmp(), "recordings")
    const r = new Recorder(dir, { enabled: () => true, flushMs: 60000 })
    const out = r.write(second())
    expect(out).toBeUndefined() // nothing to await
    expect(fs.existsSync(dir)).toBe(false) // no folder, no file: no I/O yet
    expect(r.bytes).toBe(BYTES_PER_SECOND)
    // 10 minutes of 100 ms chunks queue in well under a second.
    const chunk = new Uint8Array(6400).buffer
    const t0 = performance.now()
    for (let i = 0; i < 6000; i++) r.write(chunk)
    expect(performance.now() - t0).toBeLessThan(500)
    r.discard()
  })

  it("patches sizes on close and renames to the meeting id", () => {
    const dir = path.join(tmp(), "recordings")
    const r = new Recorder(dir, { enabled: () => true })
    r.write(second(1))
    r.write(second(2))
    const name = r.finalize("meeting_123_abc")
    expect(name).toBe("meeting_123_abc.wav")
    expect(fs.readdirSync(dir)).toEqual(["meeting_123_abc.wav"])
    const w = parse(path.join(dir, name!))
    expect(w.dataSize).toBe(2 * BYTES_PER_SECOND)
    expect(w.riffSize).toBe(36 + 2 * BYTES_PER_SECOND)
    expect(w.size).toBe(HEADER_BYTES + 2 * BYTES_PER_SECOND)
    expect(w.payload[0]).toBe(1)
    expect(w.payload[BYTES_PER_SECOND]).toBe(2)
  })

  it("leaves a playable partial file when the process dies mid-recording", () => {
    const dir = path.join(tmp(), "recordings")
    const r = new Recorder(dir, { enabled: () => true, patchMs: 0 })
    r.write(second())
    r.flush() // the periodic flush+patch; no close follows (a crash)
    const [file] = fs.readdirSync(dir)
    expect(file).toMatch(/^rec-\d+\.wav$/)
    const w = parse(path.join(dir, file))
    expect(w.dataSize).toBe(BYTES_PER_SECOND)
    expect(w.size).toBe(HEADER_BYTES + w.dataSize)
    r.discard()
  })

  it("pause/resume: only chunks fed while recording are kept", () => {
    const dir = path.join(tmp(), "recordings")
    const r = new Recorder(dir, { enabled: () => true })
    for (const [status, fill] of [["connecting", 1], ["recording", 2], ["paused", 3], ["recording", 4], ["idle", 5]] as const) {
      if (recordsIn(status)) r.write(second(fill))
    }
    const w = parse(path.join(dir, r.finalize("m1")!))
    expect(Array.from(w.payload.subarray(0, 4 * BYTES_PER_SECOND).filter((_, i) => i % BYTES_PER_SECOND === 0))).toEqual([1, 2, 4])
    expect(w.dataSize).toBe(3 * BYTES_PER_SECOND)
  })

  it("discard deletes the file, and a second meeting starts a fresh one", () => {
    const dir = path.join(tmp(), "recordings")
    let now = 1000
    const r = new Recorder(dir, { enabled: () => true, now: () => now++ })
    r.write(second())
    r.flush()
    expect(fs.readdirSync(dir)).toHaveLength(1)
    r.discard()
    expect(fs.readdirSync(dir)).toHaveLength(0)
    r.write(second())
    expect(r.finalize("m2")).toBe("m2.wav")
    expect(fs.readdirSync(dir)).toEqual(["m2.wav"])
  })

  it("an empty session leaves no file; remove() deletes a saved one", () => {
    const dir = path.join(tmp(), "recordings")
    const r = new Recorder(dir, { enabled: () => true })
    expect(r.finalize("none")).toBeUndefined()
    r.write(second())
    r.finalize("m3")
    expect(r.resolve("m3")).toBeTruthy()
    r.remove("m3")
    expect(r.resolve("m3")).toBeNull()
  })

  it("rejects ids that could leave the folder", () => {
    const root = tmp()
    const dir = path.join(root, "recordings")
    fs.mkdirSync(dir)
    fs.writeFileSync(path.join(root, "secret.wav"), "x")
    fs.writeFileSync(path.join(dir, "ok_1.wav"), "x")
    const r = new Recorder(dir, { enabled: () => true })
    for (const bad of ["../secret", "..\\secret", "a/b", "a.b", "", "%2e%2e%2fsecret", "ok_1.wav", "x\0y", null, 5]) {
      expect(r.resolve(bad), String(bad)).toBeNull()
    }
    expect(r.resolve("ok_1")).toBe(path.join(dir, "ok_1.wav"))
    expect(validId("meeting_17_ab-c")).toBe(true)
    expect(r.finalize("../escape")).toBeUndefined()
    r.remove("../secret")
    expect(fs.existsSync(path.join(root, "secret.wav"))).toBe(true)
  })

  it("sweeps stale temp files of a crash, not recent ones or saved recordings", () => {
    const dir = tmp()
    const old = path.join(dir, "rec-1.wav")
    fs.writeFileSync(old, "x")
    fs.utimesSync(old, new Date(2020, 1, 1), new Date(2020, 1, 1))
    fs.writeFileSync(path.join(dir, "rec-2.wav"), "x")
    fs.writeFileSync(path.join(dir, "m1.wav"), "x")
    expect(new Recorder(dir, { enabled: () => true }).sweepOrphans()).toBe(1)
    expect(fs.readdirSync(dir).sort()).toEqual(["m1.wav", "rec-2.wav"])
  })
})

describe("parseRange", () => {
  it("serves seeks", () => {
    expect(parseRange(null, 100)).toBeNull()
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 })
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 })
    expect(parseRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 })
    expect(parseRange("bytes=100-", 100)).toBe("invalid")
    expect(parseRange("bytes=9-3", 100)).toBe("invalid")
  })
})

class FakeSocket extends EventEmitter implements TranscriptionSocket {
  isOpen = true
  stereo = true
  connect() {
    return Promise.resolve()
  }
  sendAudio() {}
  close() {}
}

describe("recording through a session", () => {
  function setup(keep: boolean) {
    const dir = tmp()
    const settings = new SettingsStore(path.join(dir, "settings.json"))
    settings.update({ keepAudio: keep })
    const meetings = new MeetingStore(path.join(dir, "meetings.json"))
    const recorder = new Recorder(path.join(dir, "recordings"), { enabled: () => settings.get().keepAudio })
    meetings.on("deleted", (id: string) => recorder.remove(id))
    let socket!: FakeSocket
    const session = new RecordingSession({
      settings,
      meetings,
      reports: { generate: async () => null } as unknown as ReportGenerator,
      createSocket: () => (socket = new FakeSocket()),
      sealRecording: (id) => recorder.finalize(id),
      onDiscarded: () => recorder.discard()
    })
    const feed = () => {
      if (recordsIn(session.state().status)) recorder.write(second())
      session.sendAudio(second())
    }
    const say = () => socket.emit("transcript", { text: "Hello.", isFinal: true, speechFinal: true, confidence: 1, speaker: null, channel: "them" })
    return { session, recorder, meetings, feed, say, dir: path.join(dir, "recordings") }
  }

  it("finish sets Meeting.audioFile; deleting the meeting deletes the file", async () => {
    const { session, meetings, feed, say, dir } = setup(true)
    await session.start()
    feed()
    session.pause()
    feed()
    session.resume()
    feed()
    say()
    const meeting = await session.finish()
    expect(meeting?.audioFile).toBe(`${meeting!.id}.wav`)
    expect(parse(path.join(dir, meeting!.audioFile!)).dataSize).toBe(2 * BYTES_PER_SECOND)
    expect(meetings.get(meeting!.id)?.audioFile).toBe(meeting!.audioFile)
    meetings.delete(meeting!.id)
    expect(fs.readdirSync(dir)).toEqual([])
  })

  it("discard deletes the recording; keepAudio off records nothing", async () => {
    const a = setup(true)
    await a.session.start()
    a.feed()
    a.recorder.flush()
    expect(fs.readdirSync(a.dir)).toHaveLength(1)
    a.session.cancel()
    expect(fs.readdirSync(a.dir)).toHaveLength(0)

    const b = setup(false)
    await b.session.start()
    b.feed()
    b.say()
    const meeting = await b.session.finish()
    expect(meeting?.audioFile).toBeUndefined()
    expect(fs.existsSync(b.dir)).toBe(false)
  })

  it("finishing without a transcript removes the file", async () => {
    const { session, feed, dir } = setup(true)
    await session.start()
    feed()
    expect(await session.finish()).toBeNull()
    expect(fs.readdirSync(dir)).toEqual([])
  })
})

describe("recordings never leave this computer", () => {
  it("no sync, bridge, agent, report or chat code reads audioFile or the recordings folder", () => {
    const root = path.join(import.meta.dirname, "..", "electron", "services")
    for (const f of ["cloud.ts", "bridge.ts", "agents.ts", "reports.ts", "chat.ts", "llm.ts", "transport.ts", "relayAuth.ts", "suggestions.ts", "requests.ts", "projects.ts", "voiceProfile.ts"]) {
      const src = fs.readFileSync(path.join(root, f), "utf8")
      expect(src, f).not.toMatch(/audioFile|meetmax-audio|services.recorder|"recordings"/)
    }
  })
})
