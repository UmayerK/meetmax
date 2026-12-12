# Voice matching — design and decisions

Status: backend implemented on `feat/voice-match`. No UI, no agent tool, no sync.

## What it is

Meetmax already answers as the user ("in the first person as the user"). It answers in a generic
assistant voice. Voice matching teaches it *how this person talks* — word choice, sentence length,
formality, openers and closers — from what they actually said into the microphone in past meetings,
and appends that description to the system prompt.

It does not clone audio, does not generate speech, and does not learn facts about the user. The
profile is a short prose description of style, stored as one JSON file on this computer.

## The one rule that shapes everything

**No speed loss while answering.** An answer may not make an extra model call, network trip or file
scan because of this feature. So the feature is split in two halves:

```
finish meeting / user clicks Rebuild / user turns it on
        │
        ▼
VoiceProfileStore.rebuildFromMeetings()        background, one model call
  read recent meetings → keep "you" lines → cap → llm.chat(task "requests")
        │
        ▼
voice-profile.json  (atomic write)  →  in-memory block string
        │
        ▼
ChatService.reply()  →  deps.voiceBlock()  →  one string read, no I/O
```

`ChatService` never imports the builder and never calls it. The profile file is read once at
startup; `VoiceProfileStore.block()` then returns a prepared string, rewritten only when the profile
changes, and gated by a boolean read of `settings.voiceMatch`. If the profile is rebuilt mid-session
the block changes once, which is one prompt-cache miss — acceptable for an explicit action, and
impossible to trigger from an answer.

## Prompt placement and the cache

`composeSystemPrompt` assembles the system message in a fixed order:

1. the active prompt
2. background notes
3. **the voice block** ← new, static for the session
4. `ANSWER_FORMAT`
5. answer length
6. language instruction

`buildMessages` then appends history, and last the live transcript — the only part that changes per
question. Putting the voice block in the static head means every request in a session shares a
byte-identical prefix up to the transcript, which is exactly what OpenAI's and Anthropic's prefix
caches require (exact prefix match; static instructions first, variable content last). The block is
generated once per profile, from a pure function of the profile string, so two questions in a row
produce the same bytes. It is never inserted between history and transcript: that would move with
the conversation and break the prefix.

Size: `VOICE_BLOCK_MAX = 700` characters (header 201 + newline + up to 498 of profile). At roughly
four characters per token that is under 200 tokens, small next to the prompt itself and small enough
not to push a short prompt past a provider's minimum cacheable length in a way that matters.

## Data

`userData/voice-profile.json`, written with the house pattern (tmp file + rename):

```json
{
  "updatedAt": 1765000000000,
  "enabled": true,
  "profile": "They speak in short, direct sentences…",
  "samples": ["I think we should ship the billing fix on Friday."],
  "source": "meetings",
  "meetingsUsed": 3
}
```

- `profile` is the model's description, capped at 1200 characters in the file (the block slices
  further).
- `samples` are the lines the model read, already normalised and capped. They are kept so the panel
  can show the evidence and so a manual edit does not lose it — not so the answer path can read
  them. They never enter a prompt except through `buildProfilePrompt` during a build.
- `source` is `meetings` or `manual`; `enabled` only records what the profile was built for. The
  live switch is `settings.voiceMatch`.
- `normalizeVoiceProfile` tolerates junk: wrong types, unknown source, negative counts and samples
  over the caps are dropped or re-capped on read.

## Sampling rules

- Only meetings with `localOnly !== true` and `status === "completed"`, newest first, at most 12.
- Only the user's own speech: transcript segments with `channel === "you"`. Meetings saved before
  channels existed fall back to `You:` lines in `fullTranscriptText`.
- Lines are normalised: control characters and runs of whitespace collapsed; `um`, `uh`, `you know`
  peeled off both edges (repeatedly, with punctuation); lines under three words dropped. The inside
  of a sentence is untouched — "I mean you know it works" is how the person talks. Word counting is
  aware of scripts written without spaces (a CJK run counts by characters), so those meetings are
  not silently dropped.
- Up to 4 lines per meeting, taken round-robin across meetings, so one long call cannot decide the
  whole profile.
- The selector keeps at most 8 lines, each at most 200 characters, the joined set at most 600
  characters. A line that no longer fits is skipped, not truncated, so a long line cannot crowd out
  shorter ones after it.
- `meetingsUsed` counts meetings that contributed at least one usable line.

## Settings

Two new booleans, both default **false** and normalised with `=== true`, so existing settings files
(missing keys) keep the feature off:

- `voiceMatch` — use the profile in answers.
- `voiceSendToAgents` — allow agents over the local bridge to read it. This is separate on purpose:
  using the profile to answer is not the same as handing a description of how you talk to a coding
  agent, and the second one should be a separate decision.

`voiceMatch` is deliberately **not** in the renderer's `EDITABLE` settings whitelist. It changes
through `voice:set-enabled`, so the store can emit `voice:changed` and start a first build. The
privacy flag `voiceSendToAgents` is a plain toggle and is editable through `settings:update`.

## IPC

| channel | returns | notes |
| --- | --- | --- |
| `voice:get` | `VoiceView` | profile, enabled, block characters |
| `voice:set-enabled` | `VoiceView` | boolean validated; enabling with no profile starts a background build |
| `voice:rebuild` | `VoiceView \| null` | awaits one pass; null when nothing usable came back |
| `voice:set-manual` | `VoiceView \| null` | `{ text?, sample? }`; a sample alone is one model pass |
| `voice:update-text` | `VoiceView \| null` | user corrected the wording; samples kept |
| `voice:delete` | `VoiceView` | removes the file |

Event: `voice:changed` with the same `VoiceView`. Arguments are validated the way the neighbouring
handlers validate: type checks first, plain `Error` messages.

## Failure behaviour

- The model call is wrapped; any throw is logged and returns `null`. The previous profile and file
  are left exactly as they were.
- A reply shorter than 60 characters is treated as a refusal or a fragment, not a profile, and does
  not replace a good one.
- The file is written only after a usable description exists, so a crash mid-pass cannot leave a
  half profile. A corrupt file reads as "no profile".
- One build at a time: a second request joins the running promise instead of paying for another.

## Privacy

- `localOnly` meetings are never read, at any point, even if the setting is later turned off.
  Finishing one does not trigger a rebuild either, so it cannot even cause a network call.
- The profile file is local. It is not in the settings object that syncs to the account, and no
  code path uploads it.
- Answers send only the description (≤700 characters), never the samples and never transcripts.
- `agentText()` is the only sanctioned way to hand the profile to an agent and it returns `""`
  unless `voiceSendToAgents` is true. No bridge tool calls it yet, so today nothing reaches MCP.
- Deleting the profile removes the file; the next answer carries no block.

## Decisions

1. **A description, not few-shot examples in the prompt.** Examples would ride on every answer:
   more tokens on the hot path, and a real risk of the model reusing content from them. A short
   description is stable, cacheable, inspectable and editable. The cost is paid once per build.
2. **No fine-tuning.** It needs a dataset, a training job and a per-user model; the profile would
   no longer be a file the user can read and delete. Inference-time conditioning is the right size
   for this product, and the published comparison work finds few-shot conditioning competitive in
   the few-shot regime (see `RESEARCH.md`).
3. **A model writes the description.** Hand-written heuristics (average sentence length, contraction
   rate) read like a report and miss openers/closers. One small `requests`-task call produces prose
   the prompt can use directly, and `updateText` lets the user fix it.
4. **The block forbids content explicitly.** Without "not the content" the model starts answering
   with things the user said in old meetings. This is the most likely failure mode and the wording
   is a hard requirement, not decoration.
5. **English description.** The note is instruction text for the model, not UI copy; one language
   keeps the block stable whatever language the meeting was in, while the language instruction in
   the prompt still decides the answer language.
6. **Answer path reads a string.** Everything else follows from the no-speed-loss rule.

## Deliberately deferred

- **UI.** Another agent builds it. The IPC surface above is the contract.
- **Agent/MCP exposure.** `voiceSendToAgents` and `agentText()` exist and are enforced, but no bridge
  tool exposes the profile yet. Adding one is a bridge change with its own review.
- **Startup rebuild.** Nothing is built on launch. A rebuild happens after a meeting (when
  `voiceMatch` is on), when the user turns the feature on with no profile, or on explicit request.
- **Incremental builds.** Every rebuild re-reads the last 12 meetings. Fine at this scale; a
  per-meeting cache would be the next step if rebuilds become frequent.
- **Language-specific profiles.** One profile for all languages. Someone who switches languages may
  get a description dominated by the language they meet in most.
- **Evaluation harness.** No offline measurement of "does the answer sound more like the user" yet;
  see the experiment described in `RESEARCH.md`.
- **Per-project voices.** A profile is global, not per project or per audience.
- **Sync.** The profile never leaves the device by design; there is nothing to sync.
