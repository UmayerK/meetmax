import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { EventEmitter } from "node:events"
import { RecordingSession, type TranscriptionSocket } from "../electron/services/session"
import { QuestionAssembler, QUESTION_GAP_MS } from "../electron/services/questionAssembler"
import { parseDeepgramMessage } from "../electron/services/deepgram"
import type { TranscriptEvent, Utterance } from "../shared/types"

class FakeSocket extends EventEmitter implements TranscriptionSocket {
  isOpen = true
  async connect() {}
  sendAudio() {}
  close() {}
  say(text: string, channel: "you" | "them" | null = "them", speechFinal = true) {
    const e: TranscriptEvent = { text, isFinal: true, speechFinal, confidence: 1, speaker: null, ...(channel ? { channel } : {}) }
    this.emit("transcript", e)
  }
}

const Q = ["can you give me a computer process", "that makes sense in terms", "of zeros and ones"]
const FULL = Q.join(" ")

async function setup() {
  const socket = new FakeSocket()
  const settings = { get: () => ({ audioLanguage: "en", transcriptionEngine: "cloud", keepMeetingsLocal: false, ownKey: null, cloud: true, audioSource: "system", audioDeviceId: null }), deviceId: () => "d" }
  const session = new RecordingSession({ settings, meetings: { save() {} }, reports: { generate: async () => {} }, createSocket: () => socket } as never)
  await session.start()
  const heard: Utterance[] = []
  session.on("utterance", (u: Utterance) => heard.push(u))
  return { socket, session, heard }
}

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

describe("question assembler", () => {
  it("reproduces the bug: without merging, a paused question is three utterances and the last is only the tail", () => {
    const old: Utterance[] = []
    // The pre-fix behaviour: every closed utterance goes straight out.
    const raw = new QuestionAssembler((u) => old.push(u), 0)
    for (const part of Q) { raw.add({ text: part, speaker: null, channel: "them" }); vi.advanceTimersByTime(900) }
    expect(old.map((u) => u.text)).toEqual(Q)
    expect(old[old.length - 1].text).toBe("of zeros and ones")
  })

  it("merges a question split over pauses of 0.4-1.5 s and fires once", async () => {
    const { socket, session, heard } = await setup()
    socket.say(Q[0]); vi.advanceTimersByTime(400)
    socket.say(Q[1]); vi.advanceTimersByTime(1400)
    expect(heard).toHaveLength(0)
    expect(session.getLastUtterance()?.text).toBe(Q[0] + " " + Q[1])
    socket.say(Q[2])
    expect(heard).toHaveLength(0) // no terminal pause yet: a fragment does not fire alone
    vi.advanceTimersByTime(QUESTION_GAP_MS)
    expect(heard).toHaveLength(1)
    expect(heard[0].text).toBe(FULL)
    expect(session.getLastUtterance()?.text).toBe(FULL) // the Answer button reads the same text
  })

  it("does not merge when the pause exceeds the gap", async () => {
    const { socket, heard } = await setup()
    socket.say(Q[0]); vi.advanceTimersByTime(QUESTION_GAP_MS + 100)
    socket.say(Q[1]); vi.advanceTimersByTime(QUESTION_GAP_MS + 100)
    expect(heard.map((u) => u.text)).toEqual([Q[0], Q[1]])
  })

  it("does not merge across channels", async () => {
    const { socket, heard, session } = await setup()
    socket.say("so what do you think", "them"); vi.advanceTimersByTime(300)
    socket.say("let me check", "you"); vi.advanceTimersByTime(QUESTION_GAP_MS)
    expect(heard.map((u) => [u.channel, u.text])).toEqual([["them", "so what do you think"], ["you", "let me check"]])
    expect(session.getLastUtterance()?.channel).toBe("you")
  })

  it("sends a short complete question at once (speechFinal + '?') but waits for one without", async () => {
    const { socket, heard } = await setup()
    socket.say("What is Kafka?")
    expect(heard.map((u) => u.text)).toEqual(["What is Kafka?"])
    socket.say("tell me about Kafka")
    expect(heard).toHaveLength(1)
    vi.advanceTimersByTime(QUESTION_GAP_MS)
    expect(heard).toHaveLength(2)
  })

  it("a question that continues after a '?' fragment adds only the new part to the next utterance, Answer reads it all", async () => {
    const { socket, heard, session } = await setup()
    socket.say("Can you explain it?"); vi.advanceTimersByTime(500)
    socket.say("and give an example"); vi.advanceTimersByTime(QUESTION_GAP_MS)
    expect(heard.map((u) => u.text)).toEqual(["Can you explain it?", "and give an example"])
    expect(session.getLastUtterance()?.text).toBe("Can you explain it? and give an example")
  })

  it("UtteranceEnd from Deepgram closes the open utterance", async () => {
    const { socket, heard } = await setup()
    socket.say(Q[0], null, false)
    socket.emit("transcript", parseDeepgramMessage(JSON.stringify({ type: "UtteranceEnd" })))
    vi.advanceTimersByTime(QUESTION_GAP_MS)
    expect(heard.map((u) => u.text)).toEqual([Q[0]])
  })
})

describe("auto-answer wiring", () => {
  it("answers once per merged question, never the 'you' channel", async () => {
    const { ChatService } = await import("../electron/services/chat")
    const { socket, session } = await setup()
    const calls: string[] = []
    const chat = new ChatService({
      session, settings: { get: () => ({ autoAnswer: "always" }) }, llm: {},
    } as never)
    ;(chat as unknown as { answerUtterance: (t: string) => Promise<void> }).answerUtterance = async (t) => { calls.push(t) }
    session.on("utterance", (u: Utterance) => void chat.autoAnswer(u))
    for (const part of Q) { socket.say(part); vi.advanceTimersByTime(700) }
    socket.say("me talking a lot here", "you"); vi.advanceTimersByTime(QUESTION_GAP_MS * 2)
    await vi.advanceTimersByTimeAsync(10)
    expect(calls).toEqual([FULL])
  })
})
