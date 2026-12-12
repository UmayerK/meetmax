# 1.13.0 default model research (speed AND quality, thinking off)

Raw numbers: `model-research-raw.json` (no secrets). Harness: `app/scripts/research/stage-live.cjs`
(`node scripts/research/run.mjs live gen 5 | judge | report`), run through the user's own OpenRouter key.

## Method
- 28 configurations (model x thinking switch), 12 live-call questions (short facts, "explain in zeros and ones",
  two project-memory questions with a ~600-token context block, behavioural, technical, one 60-word question),
  **N = 5 runs per question = 60 streamed calls per configuration** (1,680 calls, plus judging).
- Requests mirror `llm.ts`: streaming chat completions, `max_tokens` 900, `stream_options.include_usage`,
  `provider: {sort: "latency", allow_fallbacks: true}` (except the `-nosort` rows). TTFT = first non-empty content delta
  (the first word the user can read); total = last chunk. Three configurations ran in parallel, each sequentially within itself, from one Windows machine
  on one residential connection, so absolute ms include that network path; compare rows to each other.
- "Reasoning" = provider-reported `reasoning_tokens` or any reasoning delta seen on the stream.
- Quality: blind LLM judge `google/gemini-4-neon` (reasoning low, temperature 0), listwise: for each question all answers
  (2 per configuration, runs 0 and 1) shuffled under opaque labels, scored 1-5 on correctness (against the memory block when given),
  directness for speaking aloud, brevity. Two passes with different shuffles. **Agreement between passes: Pearson 0.95, 100% of 312 per-question means within 1 point.**
  Each configuration has 48 ratings per criterion (2 answers x 12 questions x 2 passes); scores are compressed near the top (4.6-5.0), so differences under ~0.1 are within noise.
- Spend: about $1.1 of the key (limit remaining was $4.24 before; hard budget $2.5).

## Results (sorted by median first-word time)
| config | model + thinking-off param | TTFT med / p90 ms | total med / p90 ms | reasoning (runs / mean tok) | judge mean (correct/direct/brief) | $ per 1k answers |
|---|---|---|---|---|---|---|
| q3-next-80b | qwen/qwen3-next-80b-a3b-instruct `{}` | 169 / 244 | 428 / 578 | 0% / 0 | **4.89** (4.75/4.92/5.00) | $0.059 |
| mistral-small-3.2 | mistralai/mistral-small-3.2-24b-instruct `{}` | 190 / 394 | 821 / 1628 | 0% / 0 | **4.76** (4.46/4.94/4.90) | $0.028 |
| oss20-low | openai/gpt-oss-20b `{"reasoning":{"effort":"low"}}` | 193 / 244 | 364 / 468 | 100% / 10 | **4.72** (4.56/4.71/4.88) | $0.016 |
| gem25-lite-off | google/gemini-2.5-flash-lite `{"reasoning":{"max_tokens":0}}` | 218 / 261 | 374 / 469 | 0% / 0 | **4.75** (4.48/4.94/4.83) | $0.028 |
| oss120-low | openai/gpt-oss-120b `{"reasoning":{"effort":"low"}}` | 219 / 294 | 356 / 513 | 100% / 15 | **4.61** (4.42/4.81/4.60) | $0.053 |
| q36-35b-off | qwen/qwen3.6-35b-a3b `{"reasoning":{"enabled":false}}` | 221 / 254 | 503 / 579 | 0% / 0 | **4.88** (4.83/4.92/4.90) | $0.057 |
| q3-235b | qwen/qwen3-235b-a22b-2507 `{}` | 224 / 575 | 2415 / 4715 | 0% / 0 | **4.92** (4.90/4.92/4.96) | $0.038 |
| gem25-lite-default | google/gemini-2.5-flash-lite `{}` | 231 / 279 | 395 / 509 | 0% / 0 | **4.74** (4.44/4.96/4.83) | $0.028 |
| llama4-mav | meta-llama/llama-4-maverick `{}` | 238 / 321 | 644 / 897 | 0% / 0 | **4.81** (4.77/4.75/4.90) | $0.071 |
| q3-30b-inst | qwen/qwen3-30b-a3b-instruct-2507 `{}` | 292 / 359 | 708 / 1566 | 0% / 0 | **4.97** (4.90/5.00/5.00) | $0.027 |
| q3-235b-nosort | qwen/qwen3-235b-a22b-2507 `{} (no provider sort)` | 307 / 777 | 2336 / 4666 | 0% / 0 | **4.86** (4.88/4.77/4.94) | $0.043 |
| deepseek-chat | deepseek/deepseek-chat `{}` | 320 / 528 | 1067 / 1464 | 0% / 0 | **4.70** (4.65/4.71/4.75) | $0.066 |
| oss120-low-nosort | openai/gpt-oss-120b `{"reasoning":{"effort":"low"}} (no provider sort)` | 338 / 570 | 553 / 1161 | 100% / 16 | **4.68** (4.56/4.79/4.69) | $0.032 |
| dsv32-off | deepseek/deepseek-v3.2 `{"reasoning":{"enabled":false}}` | 357 / 491 | 1629 / 3092 | 0% / 0 | **4.72** (4.48/4.88/4.79) | $0.040 |
| mistral-small-2603 | mistralai/mistral-small-2603 `{}` | 362 / 492 | 662 / 888 | 0% / 0 | **4.69** (4.48/4.71/4.88) | $0.033 |
| haiku55 | anthropic/claude-haiku-5.5 `{}` | 394 / 1343 | 855 / 1867 | 17% / 36 | **4.87** (5.00/4.75/4.85) | $0.077 |
| gpt54-nano-none | openai/gpt-5.4-nano `{"reasoning":{"effort":"none"}}` | 476 / 538 | 720 / 944 | 0% / 0 | **4.85** (4.88/4.77/4.90) | $0.092 |
| gem31-lite-default | google/gemini-3.1-flash-lite `{}` | 488 / 639 | 671 / 823 | 0% / 0 | **4.88** (4.77/5.00/4.85) | $0.109 |
| gem31-lite-off | google/gemini-3.1-flash-lite `{"reasoning":{"effort":"none"}}` | 494 / 632 | 648 / 845 | 0% / 0 | **4.90** (4.83/5.00/4.88) | $0.110 |
| gpt41-mini | openai/gpt-4.1-mini `{}` | 555 / 714 | 1216 / 1625 | 0% / 0 | **4.91** (4.73/5.00/5.00) | $0.119 |
| q37-flash-off | qwen/qwen3.7-flash `{"reasoning":{"enabled":false}}` | 586 / 659 | 1122 / 1421 | 0% / 0 | **4.84** (4.54/5.00/4.98) | $0.010 |
| oss120-default | openai/gpt-oss-120b `{}` | 619 / 791 | 745 / 931 | 100% / 136 | **4.81** (4.67/4.83/4.92) | $0.112 |
| gpt5-mini-min | openai/gpt-5-mini `{"reasoning":{"effort":"minimal"}}` | 755 / 905 | 1246 / 1544 | 0% / 0 | **4.60** (4.85/4.52/4.44) | $0.183 |
| q38-flash-off | qwen/qwen3.8-flash `{"reasoning":{"enabled":false}}` | 1327 / 1724 | 2202 / 3052 | 0% / 0 | **4.66** (4.48/4.69/4.81) | $0.041 |
| q38-flash-default | qwen/qwen3.8-flash `{}` | 4734 / 14309 | 6391 / 21323 | 100% / 311 | **4.44** (4.42/4.46/4.44) | $0.198 |
| q37-flash-default | qwen/qwen3.7-flash `{}` | 6180 / 9036 | 7977 / 10242 | 100% / 660 | **3.46** (3.46/3.50/3.42) | $0.095 |

## Findings
- **Today's request is the slow part.** `openai/gpt-oss-120b` with no field (what the app sent: `reasoningFor` only handled gpt-5/o-series) thinks 136 tokens on average and has a **619 ms** median first word. `reasoning.effort: low` gives **219 ms** (15 reasoning tokens) at a similar judged quality. gpt-oss cannot be turned off (`reasoning: {enabled:false}` -> 400 "Reasoning is mandatory"), so `low` is its floor.
- **Provider sort `latency` helps and is already in `llm.ts`:** gpt-oss-120b low 219 ms vs 338 ms without it (p90 294 vs 570); Qwen3-235B 224 vs 307 ms. Keep it. It is only sent to openrouter.ai.
- **Thinking switches verified (reasoning tokens really 0):** Qwen3.6/3.7/3.8 `reasoning.enabled:false` (default leaves them thinking: qwen3.7-flash 6.2 s and qwen3.8-flash 4.7 s median first word, up to 16 empty answers of 60 when the 900-token cap is eaten by thinking); Gemini 2.5 Flash Lite `reasoning.max_tokens:0` (already off by default); Gemini 3.1 Flash Lite `effort:none`; gpt-5-mini `minimal` and gpt-5.4-nano `none`; DeepSeek v3.2 `enabled:false`. Claude Haiku 5.5 with no field still emitted reasoning in 17% of runs (36 tokens mean) and had a 1.3 s p90 first word; no off switch was tested for it.
- Qwen3-235B-A22B-2507 and Qwen3-30B-A3B-Instruct-2507 are non-thinking by design (0 reasoning tokens) and score highest on quality, but the 235B has a 2.4 s median total (long tail, p90 4.7 s) and the 30B is 70% slower to first word.

## Decision
Rule: highest quality among models whose median first word is within ~15% of the fastest acceptable model; a model faster AND at least as good as gpt-oss-120b wins; thinking must be off.
- Fastest acceptable: `qwen/qwen3-next-80b-a3b-instruct`, 169 ms median first word (p90 244), 428 ms median total, 0 reasoning tokens.
- Inside the 15% window (<= 194 ms): mistral-small-3.2 (quality 4.76) and gpt-oss-20b low (4.72). Qwen3-Next scores **4.89**, the best of the three.
- vs the baseline: faster than gpt-oss-120b (169 vs 619 ms today, vs 219 ms with low) and judged higher than both (4.89 vs 4.81 / 4.61), at $0.059 vs $0.112 per 1k answers (today's reasoning tokens included).

**Winner (default): `qwen/qwen3-next-80b-a3b-instruct` (no thinking, nothing to switch).**
**Runner-up: `qwen/qwen3.6-35b-a3b` with `reasoning: {enabled: false}`** (221 ms, p90 254, quality 4.88).
Highest raw quality if a user prefers it over speed: `qwen/qwen3-30b-a3b-instruct-2507` (4.97, 292 ms, $0.027/1k).

## Caveats
- Judge is one model (Gemini 4 Neon) and its scores sit near the ceiling; the ordering of anything within ~0.1 is not reliable. The memory questions are the only ones with ground truth.
- 12 questions, 5 runs, one machine, one afternoon: provider load changes. Qwen3-Next was served by a single provider (DeepInfra) in these runs; `allow_fallbacks` is on, but a second provider was not measured.
- Not measured: `google/gemini-2.5-flash` (not in the catalogue today), `qwen3-coder` (irrelevant), `gpt-5-nano` (upstream 429 rate limit during the run, no data), `llama-4-maverick` ran after one 429 (60 calls, fine). Mistral Medium and gpt-oss-safeguard were skipped for cost.
- Streaming TTFT counts the first non-empty content delta. A model that only emits whitespace first is not credited early.
- The relay (`meetmax-fast` / `meetmax-accurate`) maps model names server-side; its upstream is not in this repo, so the relay's model was not changed. Whoever owns the relay should point `meetmax-fast` at the winner with thinking off.
- Not tested against a real Ollama / LM Studio / OpenAI-direct endpoint: only a local mock server that rejects unknown fields (tests/llm-route.test.ts).

## What shipped
- `ownKey.ts` `reasoningFor(model, baseUrl)`: table-driven; OpenRouter gets the unified `reasoning` object, other hosts only `reasoning_effort` for gpt-5/o/gpt-oss.
- `llm.ts`: passes the host; on a 400/422 about unknown fields retries once without `reasoning`/`reasoning_effort`/`provider` (and `include_obfuscation`) and remembers the model for the session.
- `RECOMMENDED_OPENROUTER_MODEL` in `shared/plans.ts`, pre-filled in the first-run wizard and Settings > Provider when the model field is empty on OpenRouter (never replaces a saved or typed choice), with a "Recommended: ..." line and a "Use" link (`src/windows/ModelHint.tsx`).
