# End-of-meeting notes: old vs new (measured 2026-12-11, re-run 2026-12-12)

Rubric: [`notes-rubric.md`](notes-rubric.md), committed before any model call. Raw judge outputs
(scores, picks, abstract rationales, token usage, cost; no transcript text, no generated notes):
[`notes-quality-raw.json`](notes-quality-raw.json). Scripts: `app/scripts/research/`.

## Result

**NEW clearly wins** by the pre-registered rule: 5 wins, 0 ties, 0 losses over the 5 test
transcripts (NEW picked in both orders on every one, position consistency 1.0), and NEW's weighted
score is 4.94 vs 3.85 for OLD. It also wins the supplementary whole-meeting item. The prompt half of
NEW also wins **on the current default model**, so the new prompt is now in
`app/electron/services/reports.ts`.

Re-run on 2026-12-12 after two more real meetings were recorded in QA (the 5 h signup/plan flows and
the Projects memory checks): the earlier run had 4 transcripts, this one has 5 and no verdict flipped.

**The sample is still small and uneven.** 5 non-overlapping transcripts — the 5 that were asked for —
but two of them (M1 14 words, M2 17 words) are one or two lines of speech-to-text noise, and the
re-run's two new items are 4.0 and 0.8 minutes of speech. Only M3 (13 min, two speakers) is a real
work conversation. Treat this as a direction, not a benchmark.

| comparison (vs OLD) | win | tie | loss | judge's pick the same in both orders | clear win? |
| --- | --- | --- | --- | --- | --- |
| **NEW** (new prompt + Sonnet 5.5) | **4** | 0 | 0 | 4/4 | yes |
| PROMPT_ONLY (new prompt + gpt-oss-120b) | 3 | 1 | 0 | 4/4 | yes |
| MODEL_ONLY (old prompt + Sonnet 5.5) | 4 | 0 | 0 | 4/4 | yes |
| NEW on M3-FULL (whole meeting, overlaps the halves, not counted above) | win | | | 1/1 | |

Per-criterion means, 1-5, over 8 judgements per side (4 transcripts × 2 orders). OLD is scored
again in each comparison, so its numbers differ slightly between rows:

| arm | C1 action items | C2 owners | C3 dates | C4 decisions | C5 faithful (×3) | C6 concise | weighted |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **NEW** | 5.00 | 5.00 | 5.00 | 4.88 | **5.00** | 5.00 | **4.98** |
| OLD (in NEW comparison) | 3.50 | 3.50 | 4.63 | 3.75 | 2.38 | 2.25 | 3.09 |
| PROMPT_ONLY | 4.63 | 4.25 | 4.25 | 4.75 | 3.50 | 4.38 | 4.09 |
| OLD (in PROMPT_ONLY comparison) | 3.75 | 3.75 | 4.88 | 4.00 | 2.75 | 2.50 | 3.39 |
| MODEL_ONLY | 4.75 | 5.00 | 5.00 | 4.50 | 4.25 | 2.75 | 4.34 |
| OLD (in MODEL_ONLY comparison) | 3.50 | 3.75 | 5.00 | 4.00 | 2.50 | 2.75 | 3.31 |

What the ablations show:
- **The prompt mostly fixes concision and padding.** PROMPT_ONLY scores 4.38 on C6, against 2.75
  for MODEL_ONLY.
- **The model mostly fixes faithfulness and owners.** MODEL_ONLY scores 4.25 on C5, against 3.50
  for PROMPT_ONLY.
- **Each half helps, and the two together score best.**
- **PROMPT_ONLY was worse on dates.** On M3-H1 it dropped a stated duration and gave a reminder
  to the wrong person, so that meeting is a tie (3.5 against 4.88 for OLD on C3).

## Models and prices

Prices are from the OpenRouter `/models` catalogue, read 2026-12-11, in USD per 1M tokens.

| role | model id | input | output | why |
| --- | --- | --- | --- | --- |
| OLD | `openai/gpt-oss-120b` | 0.09 | 0.36 | the user's configured model |
| NEW | `anthropic/claude-sonnet-5.5` | 2.00 | 10.00 | Accurate mid-tier model with a 1M-token context. Below the flagships (Opus 5.5 at $4/$20, GPT-6.x Astra at $8/$40), above the "fast" tiers. |
| judge | `google/gemini-4-neon` | 3.00 | 15.00 | A third vendor, so it is neither the OLD nor the NEW family. Run with reasoning effort low and temperature 0. |

Measured cost per meeting of notes generation:

| arm | M1 | M2 | M3-H1 | M3-H2 | M3-FULL (41.7 min, 13.4 min of speech) |
| --- | --- | --- | --- | --- | --- |
| OLD | $0.00032 | $0.00026 | $0.00065 | $0.00051 | $0.00088 |
| NEW | $0.00311 | $0.00331 | $0.01307 | $0.00884 | $0.01717 |

NEW costs about 20× OLD, which is still under 2 cents for the longest real meeting. Scaling
linearly from M3-FULL (4,405 prompt and 836 completion tokens), a one-hour meeting with dense
speech would be about 15k prompt tokens, or roughly $0.04 per set of notes. That figure is an
estimate, not a measurement. Which model runs the notes is set by the 1.12 notes-model contract,
not by `reports.ts`. This research only recommends `anthropic/claude-sonnet-5.5` for it.

## Test set

- **3 distinct real meetings.** Meetmax's store holds 3. The `.txt` transcripts in
  Documents\Meetmax are the same 3 sessions, with the same start minutes, so they add nothing.
- **M1:** 2 lines, 14 words, other side only. One request with an owner and a deadline.
- **M2:** 1 line, 17 words, other side only, cut off mid-sentence. No action items.
- **M3:** 41.7 min on the clock, 13.4 min of speech, 1,977 words (1,109 from the user's
  microphone). It is an informal call. Because there were fewer than 5 meetings, M3 was split at
  segment 108 into **M3-H1** (6.6 min of speech) and **M3-H2** (6.7 min). Both halves clear the
  3-minute minimum. The whole meeting was also judged as **M3-FULL**, reported separately because
  it overlaps the halves.
- **Shortfall: 4 non-overlapping transcripts, not 5,** and only 2 of them are substantive. More
  live recordings are needed before this result means much.
- Older app-data folders on this machine (`%APPDATA%\Meetingly`, `%APPDATA%\Meetify`) hold 11 more
  real meetings with transcripts. They were **not used**: they are outside the scope this run was
  given, and some look like work meetings. With the user's approval they would push the set well
  past 5.

## Method

- **Generation.** Every arm sends the request the app sends:
  - system message `You are an expert meeting analyst. Respond in English.`;
  - user message from the prompt under test;
  - `max_tokens` from the app's own `maxTokensFor("report", model)`, which is 1400 for all three
    models;
  - `reasoningFor(model)`, which adds nothing for these models;
  - OpenRouter `provider: { sort: "latency" }`.
  
  The OLD prompt is the app's own `buildReportPrompt`, bundled from the source, not copied.
- **What the judge sees.** Each reply goes through the app's `parseReport` and is rendered back
  into sections, because the parsed notes are what the user sees. Parser damage therefore counts
  against an arm.
- **Blind pairwise judging.**
  - The judge gets the full transcript and two sets of notes labelled only A and B.
  - Which arm sits in slot A first comes from a seeded shuffle, and the second run swaps the two.
  - The judge scores C1-C6 against the rubric text, which is read from `notes-rubric.md`, and
    returns A, B or tie.
  - A pick whose weighted totals are closer than 0.25 counts as a tie.
  - A transcript is a win only when both orders pick the same arm.

## Prompts

OLD was the previous `buildReportPrompt`:

```
Analyze this meeting transcript (${minutes} min, ${date}).

TRANSCRIPT:
"""
${transcript}
"""

Reply using exactly these section headers, each on its own line, in this order. Use "- " bullets inside list sections. Leave a section empty if nothing applies.

**TITLE:**
(one line, a descriptive title)

**OVERVIEW:**
(2-3 sentences)

**KEY POINTS:**
**DECISIONS:**
**ACTION ITEMS:**
**NEXT STEPS:**
**FOLLOW-UP QUESTIONS:**
**TOPICS:**
```

NEW is now `buildReportPrompt`. It is byte-identical to the judged version, which
`check-reports.cjs` confirms for all 5 items:

```
Write the notes for this meeting (${minutes} min, ${date}). The transcript is automatic speech-to-text, so some words are misheard. "You:" lines are the user, from their microphone; "Them:" lines are everyone else on the call.

TRANSCRIPT:
"""
${transcript}
"""

Rules:
- Use only what the transcript says. Never invent people, tasks, owners, dates, numbers or decisions. If something is unclear, leave it out.
- Keep it proportionate: a short meeting gets short notes. An empty section is better than a padded one, and nothing is repeated across sections.
- Action items: one bullet per commitment or request, written as "Owner: task (deadline)". Owner is You, Them, or a name said in the transcript. Give the deadline only if one was said.
- Decisions: only what the participants actually agreed or settled, not ideas or wishes.
- Next steps: only steps that were said and are not already action items.
- Follow-up questions: questions left open in the meeting, not new questions of your own.

Reply using exactly these section headers, copied character for character, each on its own line, in this order. Use "- " bullets inside list sections. Leave a section empty if nothing applies.

**TITLE:** … (same headers and order as OLD; overview "(1-3 sentences)")
```

### Weaknesses in the OLD prompt that the changes target

These were seen in the real OLD replies:

1. **No owners.** It never said who "You" and "Them" are, so action items came out without an
   owner. Owner means were 3.50 for OLD and 5.00 for NEW.
2. **Padding.** Nothing forbade it, so next steps restated the action items ("Review for
   accuracy") and follow-up questions were invented: three on a 17-word fragment.
3. **Ideas recorded as decisions.** Nothing limited the Decisions section to what was agreed.
4. **Mangled headers.** gpt-oss-120b wrote `FOLLOW‑UP` with a non-breaking hyphen (U+2011) in 3
   of the 5 OLD replies.

## Parser fixes shipped with the prompt (also in `reports.ts`)

`parseReport` had three bugs that showed up in the real replies the judge read as "parser debris".
`check-reports.cjs` re-parses all 20 stored replies with the old and the new parser, offline:
debris went from **6 bullets to 0**, and 12 fields changed, all toward the right content. The fixes:

- **Section names inside prose.** The first case-insensitive occurrence of a section name was
  taken as its header, wherever it appeared. "No formal decisions were recorded." in the overview
  became the Decisions bullet `were recorded.`. On M3-FULL this swallowed every action item and
  topic: the app showed 1 action item ("and follow‑up topics emerged."). Headers now count only at
  the start of a line and must be followed by a colon, bold markers or the line end.
- **Non-ASCII hyphens.** `FOLLOW‑UP QUESTIONS` (U+2011) did not match, so its questions landed in
  Next steps behind a `FOLLOW‑UP QUESTIONS:**` bullet. U+2010-U+2015 are now accepted.
- **A header on the last line.** A header with nothing after it did not end the section before
  it, so an empty Follow-up section showed the bullet `TOPICS:**`. It now ends the section, while a
  plain last line ("roadmap") is still content.
- **Markdown inside bullets.** `**You:** send …` and `*None.*` are now unwrapped.

The judge saw the OLD parser's output for every arm, so the parser fixes are not part of the
measured win. They only make the shipped notes cleaner.

## Spend

The first full research run (notes and voice) cost **$1.3014** across 229 calls; the 2026-12-12
notes re-run brought the total to **$1.6040 across 247 calls** (`spend` in
`notes-quality-raw.json`; the key's OpenRouter usage moved $16.0718 → $17.3732). Every call reported its cost in `usage.cost`. As a cross-check, the key's OpenRouter usage
went from $16.0718 to $17.3732, a delta of $1.3014.

The notes part cost $0.8029:
- generation: $0.1144 for 4 arms × 5 items;
- judging: $0.6885 for 26 judge calls.

## Limits

- **Few, unrepresentative transcripts.** 5 transcripts: two trivial fragments, one 13-minute
  informal call with a real decision and a real reversal, and two short QA meetings (4.0 and 0.8
  minutes of speech). None is a formal work meeting with several owners and dates.
- **One judge model.** Position bias is controlled; it never flipped a verdict here. Self-
  preference toward a vendor is avoided by using a third vendor, but the judge's leniency is not:
  NEW scoring 5.00 on almost every criterion suggests a ceiling effect.
- **No human ratings.** No human rated these notes.
