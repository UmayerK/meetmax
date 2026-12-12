import type { Utterance } from "../../shared/types"

/**
 * Silence that still counts as the same question. A speaker thinking mid-question pauses ~0.4-1.5 s; the engines
 * close an utterance at 0.3-0.8 s (Deepgram endpointing=300, on-device END_SILENCE_MS=800). 1.5 s sits above the
 * normal mid-sentence pause while an answer to a finished question starts a human-conversation beat later.
 * Sources: docs/plans/1.13.0/asr-research.md (AssemblyAI/Deepgram turn-detection guidance, 700-1000+ ms for LLM turns).
 */
export const QUESTION_GAP_MS = 1500
/** "Answer now" reads at most this much recent speech of a channel (a chain older than this is cut from the front). */
export const RECENT_SPEECH_MS = 30000

export interface Fragment {
  text: string
  speaker: number | null
  channel?: Utterance["channel"]
  /** The engine closed this fragment at a pause (speechFinal) rather than by a length cap. */
  speechFinal?: boolean
}

interface Chain {
  parts: { text: string; at: number }[]
  /** How many leading parts were already handed out as an utterance. */
  emitted: number
  speaker: number | null
  channel: Utterance["channel"]
  lastAt: number
  timer: ReturnType<typeof setTimeout> | null
}

/**
 * Joins consecutive finished fragments of one channel into one question. A fragment that ends in "?" after a real
 * pause is complete and goes out at once (first-word speed for short questions); anything else waits QUESTION_GAP_MS
 * for the speaker to continue, so a long question spoken with pauses is answered once, whole.
 */
export class QuestionAssembler {
  private chains = new Map<string, Chain>()

  constructor(
    private readonly emit: (u: Utterance) => void,
    private readonly gapMs: number = QUESTION_GAP_MS,
    private readonly now: () => number = Date.now
  ) {}

  add(f: Fragment): void {
    const text = f.text.trim()
    if (!text) return
    const key = f.channel ?? "all"
    const at = this.now()
    let chain = this.chains.get(key)
    if (chain && chain.timer) clearTimeout(chain.timer)
    if (!chain || at - chain.lastAt > this.gapMs) {
      chain = { parts: [], emitted: 0, speaker: f.speaker, channel: f.channel ?? null, lastAt: at, timer: null }
      this.chains.set(key, chain)
    }
    chain.parts.push({ text, at })
    chain.lastAt = at
    chain.speaker = f.speaker
    // Keep only the last RECENT_SPEECH_MS of a very long monologue.
    while (chain.parts.length > 1 && at - chain.parts[0].at > RECENT_SPEECH_MS) {
      chain.parts.shift()
      chain.emitted = Math.max(0, chain.emitted - 1)
    }
    chain.timer = null
    if (f.speechFinal !== false && /\?["')\]]*$/.test(text)) {
      this.flush(key)
    } else {
      chain.timer = setTimeout(() => this.flush(key), this.gapMs)
    }
  }

  /** Hand out what was heard since the last hand-out of this channel (all channels when no key). */
  flush(key?: string): void {
    for (const [k, chain] of this.chains) {
      if (key !== undefined && k !== key) continue
      if (chain.timer) clearTimeout(chain.timer)
      chain.timer = null
      const fresh = chain.parts.slice(chain.emitted)
      if (fresh.length === 0) continue
      chain.emitted = chain.parts.length
      this.emit({ text: fresh.map((p) => p.text).join(" "), speaker: chain.speaker, channel: chain.channel, timestamp: this.now() })
    }
  }

  /** The most recent speech as one text: the newest channel's chain, still-held fragments included. */
  latest(): Utterance | null {
    let best: Chain | null = null
    for (const c of this.chains.values()) if (!best || c.lastAt >= best.lastAt) best = c
    if (!best) return null
    const cutoff = this.now() - RECENT_SPEECH_MS
    const parts = best.parts.filter((p) => p.at >= cutoff)
    if (parts.length === 0) return null
    return { text: parts.map((p) => p.text).join(" "), speaker: best.speaker, channel: best.channel, timestamp: best.lastAt }
  }

  /** Drop everything unsent (cancel, language switch). */
  reset(): void {
    for (const c of this.chains.values()) if (c.timer) clearTimeout(c.timer)
    this.chains.clear()
  }
}
