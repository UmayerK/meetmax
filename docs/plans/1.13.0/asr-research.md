# ASR end-of-utterance research (Task A: whole questions)

## Root cause (verified in code)
`session.ts closeUtterance()` closed an utterance on every `speechFinal` (Deepgram `endpointing=300`; on-device worker
`END_SILENCE_MS=800` / `END_AFTER_SENTENCE_MS=700`). A question with a pause became several utterances; `chat.autoAnswer`
answered each fragment and `session:last-utterance` (Answer button) returned only the last one. The chat message text was
never truncated (`heard` is the full text passed in); the thread list only visually clamps (`line-clamp-2`, `title=` tooltip).

## Findings
- Deepgram `endpointing` is VAD silence before `speech_final=true`; default 10 ms; docs examples use 300-500 ms.
  https://developers.deepgram.com/docs/endpointing
- `utterance_end_ms` (>=1000 ms, needs `interim_results=true`) sends an `UtteranceEnd` message from word timings, independent of
  endpointing; recommended handling: act on `speech_final`, or on `UtteranceEnd` when none preceded.
  https://developers.deepgram.com/docs/utterance-end , https://developers.deepgram.com/docs/understanding-end-of-speech-detection
- Silence-only endpointing trade-off: raising the threshold (400->800 ms) cuts premature cut-offs but adds dead air to every
  turn; semantic end-of-turn checks and "hold a grace window / cancel if more speech arrives" are the recommended answer.
  https://www.assemblyai.com/blog/turn-detection-endpointing-voice-agent , https://gradium.ai/content/semantic-vad-voice-agents-turn-detection-2026 ,
  https://www.assemblyai.com/blog/voice-agent-turn-detection
- NVIDIA streaming FastConformer/Nemotron: chunk size is the latency/accuracy lever (80/160/320/560/1120 ms); larger
  right context = better accuracy, higher latency; Nemotron-speech-streaming has no EOU token (turn ends fall back to VAD);
  `parakeet_realtime_eou` does but trades transcript quality.
  https://perspectives.nvidia.com/nemotron-speech/task/faq/how-do-i-trade-off-latency-versus-accuracy-when-configuring-chunk-size-for-a-str/ ,
  https://docs.nvidia.com/nemo/labs-voice-agent/about/core-concepts/speech-pipeline/speech-recognition

## Decisions
| Change | Value | Why |
|---|---|---|
| `questionAssembler.QUESTION_GAP_MS` (new) | 1500 ms | Above the 0.4-1.5 s mid-question pause, below a conversational turn; the "hold a grace window" pattern, done after the engine instead of lengthening the engine's silence (which would slow every utterance and the transcript). |
| Fast path | speechFinal + text ends `?` -> emit immediately | Short complete questions keep first-word speed. A "?" is added by the punctuation model only at a finished clause; a continuation after it is still merged for the Answer button and sent as its own follow-up. |
| `RECENT_SPEECH_MS` (new) | 30 s | Answer button reads at most this much recent speech of the newest channel. |
| Deepgram `utterance_end_ms` | 1000 (new) | Documented minimum; recovers utterances whose `speech_final` never arrives. `UtteranceEnd` handled in `parseDeepgramMessage`/session. |
| Deepgram `endpointing` | 300 (unchanged) | Short finals are cheap now that fragments are re-joined; raising it would delay every answer and changes nothing for accuracy. |
| On-device `END_SILENCE_MS` 800, `END_AFTER_SENTENCE_MS` 700, `ATT_CONTEXT_RIGHT` 6 | unchanged | The assembler absorbs the split; shrinking right context would cost accuracy, raising silence would add latency. No measurement showed a gain, so no change. |

## Not verified
- The relay (`MEETMAX_RELAY_URL`) must forward `utterance_end_ms`; not testable here (no relay/key).
- No live-audio measurement of the 1.5 s gap; the value comes from the sources above and the 0.4-1.5 s pauses in the task.
- On-device engine not run with real audio.
