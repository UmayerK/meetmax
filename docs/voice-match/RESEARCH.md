# Voice matching — research notes

What this file is: the published evidence behind the design in `PLAN.md`, with URLs, and an honest
account of what has and has **not** been measured. Sections 1-5 are the literature review written
while building the feature; every figure in them is quoted from the source that published it. The
section **Measured results (2026-12-11)** below holds the only numbers that are ours, from real
model calls on the user's own meetings.

## Method

- A literature and documentation search only: style conditioning with in-context examples,
  few-shot conditioning versus fine-tuning, and prefix caching in hosted APIs.
- Sources were read for claims, not benchmarked here. Where a source reports numbers, they are
  attributed to it and not generalised to Meetmax.
- When the literature review was written, no API key was available to the build (the user's key
  is sealed with the OS keychain / DPAPI). The measured section was run later through
  `app/scripts/research/`, which opens the key inside Electron's `safeStorage`, in memory only.

## 1. Can a model imitate a person's style from a few samples?

The most directly relevant study is Wang et al., *Catch Me If You Can? Not Yet: LLMs Still Struggle
to Imitate the Implicit Writing Styles of Everyday Authors* (Findings of EMNLP 2025). They evaluated
several frontier and open models on imitating everyday authors from a handful of samples, across
news, email, forums and blogs, with over 40,000 generations per model and more than 400 authors.
Two findings matter here:

- Few-shot prompting consistently beat zero-shot prompting: giving prior samples helps.
- Models approximate style better in structured formats (news, email) and struggle with nuanced,
  informal writing (blogs, forums). The authors conclude that implicit personal style remains hard
  to reproduce from examples alone.

URL: https://aclanthology.org/2025.findings-emnlp.532.pdf

Implication for Meetmax: expect a real but partial effect. A style description can move word choice,
sentence length and formality; it will not make an answer indistinguishable from the user. The
product should present it as "closer to how you talk", not "sounds exactly like you". The study is
about **written** style; Meetmax learns from transcribed speech, where prosody is already gone and
only lexical/syntactic habits survive. That makes the realistic target narrower, not wider.

TinyStyler (2024) is the counterpoint on cost: a small (800M-parameter) model with pre-trained
authorship embeddings performs few-shot style transfer without a frontier model. It shows style
conditioning is not inherently a large-model problem, though it targets rewriting an existing text
rather than answering a new question.

URL: https://arxiv.org/abs/2406.15586

## 2. Few-shot conditioning or fine-tuning?

Mosbach et al., *Few-shot Fine-tuning vs. In-context Learning: A Fair Comparison and Evaluation*
(Findings of ACL 2023), controlled for model, number of examples and parameter count (125M–30B).
Their result: the two approaches generalise similarly in the few-shot regime, both improve with
model size, and both show high variance; fine-tuning benefits more from additional samples.

URL: https://aclanthology.org/2023.findings-acl.779/

Liu et al., *Few-Shot Parameter-Efficient Fine-Tuning is Better and Cheaper than In-Context
Learning* (2022), states the cost asymmetry plainly: in-context learning "incurs substantial
computational, memory, and storage costs because it involves processing all the training examples
every time a prediction is made", while parameter-efficient fine-tuning trains once.

URL: https://arxiv.org/abs/2205.05638

Implication for Meetmax: fine-tuning is the wrong tool for a desktop app that must work with
whatever OpenAI-compatible endpoint the user connected. It would require a training job, a dataset
of the user's speech and a per-user model, and the result would no longer be a file the user can
read and delete. Inference-time conditioning keeps the profile inspectable and removable, which is
also the privacy story. The published comparison supports "competitive in the few-shot regime", not
"equal in every setting".

One more data point on inference-time personalisation: *PersonalBench: Measuring the Authorship Gap
in LLM Personalization* (preprint, 2026) describes few-shot examples and style profiles as the
standard inference-time approaches and reports that they produce author-differentiated output
without closing the gap to real human writing. Treat it as a preprint, not settled evidence.

URL: https://arxiv.org/html/2608.19746v1

## 3. Prompt-cache behaviour (why the block is static and where it sits)

Both major hosted APIs cache a **prefix** and require it to match exactly.

OpenAI's prompt-caching guide: caching "reuses work when requests share the same prompt prefix";
"cache reuse requires the entire rendered prefix to match"; a prefix must meet the model's minimum
cacheable length (1,024 tokens for GPT-5.6 and later, varying by request settings for earlier
models). The cookbook puts the practical rule the same way: keep static instructions and examples at
the beginning, variable content such as user-specific information at the end, and avoid changing the
original prefix.

URLs:
- https://platform.openai.com/docs/guides/prompt-caching
- https://developers.openai.com/cookbook/examples/prompt_caching101

Anthropic's prompt caching: `cache_control` marks a breakpoint; the cache covers `tools`, `system`
and `messages` in that order up to the breakpoint; hits require 100% identical prompt segments;
the default lifetime is 5 minutes with a 1-hour option; and shorter prompts cannot be cached, with
the minimum length depending on the model.

URL: https://platform.claude.com/docs/en/build-with-claude/prompt-caching

What this means for the implementation:

- The voice block belongs in the system message, before history and before the live transcript. The
  transcript is the only part that changes per question, so everything before it is a stable prefix.
  Putting the block between history and transcript would move it every turn and defeat the cache.
- The block must be a pure function of the profile: same profile, same bytes. `voiceBlock()` is, and
  the tests assert it.
- A rebuild is a deliberate cache miss for one request. It happens after a meeting or on an explicit
  action, never inside an answer, so it cannot land in the middle of a rapid question sequence.
- The block is capped at 700 characters (header included) to keep the added prefix small. Note that
  a short prompt may not reach a provider's minimum cacheable length at all; the block does not
  change that either way, it only avoids making the static part expensive.

## 4. Cost shape (qualitative, no prices quoted)

Two shapes are possible:

- **Examples on every answer.** The style evidence rides in the prompt for every question. Cost and
  latency scale with the number of questions, and the model sees the user's old sentences each time.
- **One description, built once.** One extra model call per rebuild (after a meeting, or on demand),
  then a fixed ≤700-character string on every answer. Cost scales with rebuilds, not questions.

The design chose the second. This is a design argument from the sources above (ICL pays per
prediction; prefix caching rewards stable text), not a measured comparison in Meetmax. No prices or
per-token rates are quoted here because none were verified against a live account, and rates differ
by provider, model and plan.

## 5. Risks the sources point at

- **Content leakage.** Style imitation from examples can pull in content, which is why the prompt
  explicitly says "style only" and "do not repeat, summarise or mention what any line is about", and
  why a description is used instead of raw examples. This is a mitigation, not a guarantee.
- **Over-claiming.** The EMNLP 2025 result is the honest ceiling: better than zero-shot, still short
  of real personal style, especially informal. The UI copy should not promise a clone.
- **Transcription noise.** Fillers and mis-recognised words are normalised at the edges and short
  lines dropped, but STT errors inside a sentence remain and can be described as style. Sampling
  several meetings spreads the effect.
- **Language mixing.** A single profile built across languages may describe a blend. The store takes
  the most recent 12 meetings, which biases toward the language the user meets in most.

## Original experiment plan

This was written before a key was available. A reduced version was run on 2026-12-11; see
**Measured results** below. That run did not include the user's own blind preference, latency
p50/p95 or a session cache-hit rate.

**Goal.** Measure whether the voice block improves perceived style match, and what it costs in
latency and tokens, without changing answer correctness.

**Setup.**

1. Choose 4 meetings that are not in the profile's `samples` (hold-out), each with at least 5
   microphone lines. Build the profile from meetings *before* those.
2. From each hold-out meeting pick 5 questions the other side asked (25 questions total), plus 5
   typed questions about the user ("tell me about your last project").
3. For each question, run the same model twice with identical settings: once with
   `settings.voiceMatch = false`, once with `true`, same transcript and history. Randomise the order
   and hide which is which when presenting them.

**Metrics.**

- Blind preference: the user picks the answer that sounds more like them (or "no difference"), 
  reported as a win/tie/loss count. This is the primary outcome.
- Stylometry on the answer text: mean sentence length, contraction rate, type-token ratio, and the
  rate of the user's characteristic openers/closers (taken from the profile). Compare distributions,
  not single answers.
- Correctness guard: 10 of the questions have a verifiable factual answer; score them blind, so a
  style win cannot hide a content regression.
- Tokens: `usage.prompt_tokens` with and without the block, plus `usage.prompt_tokens_details.
  cached_tokens` on the second and later questions in a session. Report the cache-hit rate for the
  prefix before the transcript.
- Latency: time to first token and total, p50 and p95, same provider and model, at least 20 runs per
  arm. Report the delta, not a single sample.

**Acceptance (proposed, to be agreed before running).**

- Correctness: no factual-answer regression on the guarded set.
- Latency: p95 time-to-first-token increase consistent with ~200 extra prefix tokens, and no
  increase attributable to a per-question model call (there must be none).
- Style: blind preference favours the voice arm more often than the control, with ties allowed;
  publish the raw counts whatever they show.
- Cache: cached-token counts above zero from the second question in a session when the prompt is
  long enough for the provider's minimum.

**What would falsify the design.** If blind preference is at parity, or if stylometry shows no
shift, the description is too weak and the next experiment is few-shot examples in the prompt
(measured for the same latency and leakage risks). If correctness drops, the block's wording is too
strong and needs narrowing.

## Measured results (2026-12-11)

Real model calls on the user's own meetings, through the user's OpenRouter key. Every number here
comes from `research-raw.json`, which holds scores, ranks, token counts and costs, with no
transcript lines and no generated answers. Scripts: `app/scripts/research/` (`stage-voice.cjs`,
`stage-judge-voice.cjs`, `aggregate.mjs`).

### Setup

- **Data.** The only stored meeting with microphone speech (41.7 min on the clock, 13.4 min of
  speech, 100 microphone segments, 1,109 user words). The other two stored meetings have no
  microphone channel.
- **Training split.**
  - Style evidence comes only from the user's lines **before segment 92**.
  - Those lines go newest first through the app's own `selectSamples`, which gives 8 lines and 475
    characters.
  - That set is used both for the profile and for the few-shot arm, so the two arms see the same
    evidence.
- **Held out.** 10 moments after segment 92 where the other side addressed the user. They were
  picked by hand because the STT also captured background-music lyrics on the "them" channel.
  The user's real replies are the ground truth and are never shown to the answering model.
- **Answer path.** The app's own code, exactly as "Answer now" sends it:
  - `composeSystemPrompt(default prompt, auto length, "Respond in English.", block)`;
  - `buildMessages` with the transcript up to the question, last 800 characters;
  - the `answerUtterance` user message;
  - `maxTokensFor("answer")` and `reasoningFor`;
  - OpenRouter latency routing.
- **Arms**, all in the same static slot of the system prompt:

  | arm | style block |
  | --- | --- |
  | NONE | none |
  | PROFILE | what was built: `voiceBlock(profile)`, with the profile written by each model itself using the app's `buildProfilePrompt` |
  | SAMPLES | the 8 real lines under a style-only header (701 characters) |
  | BOTH | the profile block, then the same 8 lines (about 1,250 characters) |

- **Models.** `openai/gpt-oss-120b` (the user's default), `anthropic/claude-haiku-5.5` and
  `deepseek/deepseek-v4.1-flash`: 3 models × 4 arms × 10 questions = 120 answers.
- **Judge.** `google/gemini-4-hydrogen`, a vendor different from all three answering models.
  - For each (model, question) it saw the four answers labelled A-D, the recent transcript, the
    user's real reply, and the other held-out real replies.
  - It ranked the four by how much they sound like how this user actually talks, then scored each
    1-3 for correctness and 1-3 for brevity.
  - Every group was judged twice, in a seeded random order and then reversed: 60 judgements per arm.

### Results

Pooled over all three models (60 judgements per arm; for rank, 1 is best and 4 is worst):

| arm | mean rank | ranked 1st | correct (1-3) | brief (1-3) | mean prompt tokens | mean completion tokens |
| --- | --- | --- | --- | --- | --- | --- |
| NONE | 3.42 | 2 / 60 | 2.13 | 2.38 | 596 | 295 |
| PROFILE (built) | 2.15 | 24 / 60 | 2.12 | 2.55 | 769 | 324 |
| SAMPLES | 2.72 | 4 / 60 | 2.20 | 2.45 | 801 | 261 |
| **BOTH** | **1.72** | **30 / 60** | 2.23 | 2.62 | 920 | 316 |

Mean rank per model (20 judgements each):

| model | NONE | PROFILE | SAMPLES | BOTH | best |
| --- | --- | --- | --- | --- | --- |
| openai/gpt-oss-120b | 3.30 | **1.75** | 2.95 | 2.00 | PROFILE |
| anthropic/claude-haiku-5.5 | 3.45 | **1.55** | 3.05 | 1.95 | PROFILE |
| deepseek/deepseek-v4.1-flash | 3.50 | 3.15 | 2.15 | **1.20** | BOTH |

Head to head, counting each (model, question) group once on its mean rank over both orders, as
better / tie / worse:

| pair | all models (30 groups) | gpt-oss-120b | haiku-5.5 | deepseek-v4.1-flash |
| --- | --- | --- | --- | --- |
| PROFILE vs NONE | 22 / 5 / 3 | 9 / 0 / 1 | 8 / 2 / 0 | 5 / 3 / 2 |
| SAMPLES vs NONE | 19 / 2 / 9 | 5 / 1 / 4 | 6 / 0 / 4 | 8 / 1 / 1 |
| BOTH vs NONE | 27 / 0 / 3 | 8 / 0 / 2 | 9 / 0 / 1 | 10 / 0 / 0 |
| BOTH vs PROFILE | 17 / 0 / 13 | 4 / 0 / 6 | 3 / 0 / 7 | 10 / 0 / 0 |
| PROFILE vs SAMPLES | 17 / 2 / 11 | 7 / 1 / 2 | 9 / 0 / 1 | 1 / 1 / 8 |

Other measurements:

- **Tokens per answer**, added prompt tokens compared with NONE:

  | model | PROFILE | SAMPLES | BOTH |
  | --- | --- | --- | --- |
  | gpt-oss-120b | +149 | +177 | +244 |
  | haiku-5.5 | +224 | +255 | +435 |
  | deepseek-v4.1-flash | +145 | +182 | +293 |

  At gpt-oss-120b's $0.09 per 1M input tokens, the PROFILE block costs about **$0.000013 per
  answer**. A profile build is one call: 315-428 completion tokens, $0.00023-$0.00027.
- **Cost per answer** was $0.00014-$0.00028 in every arm. Completion length did not move
  consistently with the block.
- **Correctness did not drop** with any style block: pooled 2.12-2.23 against 2.13 for NONE. On
  gpt-oss-120b it rose from 1.50 (NONE) to 2.00 (PROFILE).
- **Content leak:** 0 of 120 answers share any 4-word sequence with the 8 sample lines, in any arm.
- **Position bias:** in 80% of groups the judge put the same arm first in both orders.
- **Two empty answers.** `deepseek/deepseek-v4.1-flash` returned an empty answer twice (NONE Q8,
  PROFILE Q2): reasoning used the whole `max_tokens` budget of 900 (`finish: length`). The judge
  ranked these last, which pulls DeepSeek's NONE and PROFILE ranks down. This is an app finding:
  `maxTokensFor` only lifts the cap for `gpt-5`/`o*` models, so other reasoning models can hit it.
- **Latency:** mean wall time was 1.2-2.4 s per answer in every arm, with no penalty visible from
  the block. This was not a latency study: 10 calls per cell, latency-sorted routing, no p95.

### Is the measured winner what was built?

- **Pooled, no.** BOTH ranks first (mean rank 1.72 against 2.15 for PROFILE), but it beats
  PROFILE head to head only 17-13.
- **Per model, the picture splits.** On the user's model, `gpt-oss-120b`, and on `claude-haiku-5.5`,
  the built design (**PROFILE**, the written style profile in the static system block) is the
  best arm, and it beats BOTH 6-4 and 7-3. BOTH's pooled lead comes entirely from DeepSeek (10-0),
  where PROFILE barely beats NONE and raw lines work better than the description.
- **What holds everywhere:** any style block beats none (PROFILE 22-3, BOTH 27-3 against NONE),
  and raw lines alone (SAMPLES) are the weakest style arm on the two models that read the
  description well.
- **Recommendation: keep what was built.** On the user's model PROFILE is the best arm. BOTH costs
  about 100-200 more prompt tokens per answer and would put the user's raw sentences into every
  answer request, which `PLAN.md` decided against (answers send only the description). Revisit
  if a user's chosen model behaves like DeepSeek here.

### Fine-tuning: ruled out

Training cost is not the obstacle; availability, per-answer price and data are:

- **Closed to new users.** OpenAI's pricing page says "Fine-tuning is closed to new users", and
  lists `gpt-4.1-mini` fine-tuning at $5.00 per 1M training tokens. Fine-tuned inference is
  **$0.80 / $3.20** per 1M input/output tokens, against $0.40 / $1.60 for base `gpt-4.1-mini`, so
  **2× on every answer** for the life of the model
  (https://developers.openai.com/api/docs/pricing, read 2026-12-11). The PROFILE block measured
  above costs about $0.000013 per answer.
- **Not enough data.** OpenAI's supervised fine-tuning guide requires at least 10 examples,
  reports improvements from 50-100, and recommends starting with 50
  (https://developers.openai.com/api/docs/guides/supervised-fine-tuning). This user has one
  meeting with microphone speech: 1,109 words and roughly 10-20 usable question → reply turns once the
  background-music noise is dropped, 10 of which were needed here as a held-out test.
- **Training itself would be trivial.** For scale: 50 examples × about 800 tokens × 3 epochs =
  120k training tokens, about $0.60 at $5/1M.
- **It does not fit how the app works.** Meetmax sends answers to whatever OpenAI-compatible model
  the user connected (here `openai/gpt-oss-120b` via OpenRouter). A per-user fine-tune would be a
  separate hosted model that is not that model, and the profile would no longer be a file the user
  can read, edit and delete.

### Spend and limits

- **Spend.** The voice part cost $0.4985: profiles $0.00075, answers $0.02736, judging $0.47035.
  The whole research run, voice plus notes, cost $1.3014 of a $1.50 budget, matching the key's
  OpenRouter usage delta exactly.
- **One speaker, one informal call, 10 questions.** The user's other meetings have no microphone
  channel. Judge rankings on 10 questions are noisy: the top arm agreed across orders in 80% of
  groups.
- **The judge is a model, not the user.** The primary outcome in the original plan, the user's own
  blind preference, has not been collected.
- **The answer layout limits style.** Answers must open with a bold sentence and then bullets
  (`ANSWER_FORMAT`), so only wording can move.

## References

- Wang, Tripto, Park, Li, Zhou. *Catch Me If You Can? Not Yet: LLMs Still Struggle to Imitate the
  Implicit Writing Styles of Everyday Authors.* Findings of EMNLP 2025.
  https://aclanthology.org/2025.findings-emnlp.532.pdf
- Horvitz et al. *TinyStyler: Efficient Few-Shot Text Style Transfer with Authorship Embeddings.*
  2024. https://arxiv.org/abs/2406.15586
- Mosbach, Pimentel, Ravfogel, Klakow, Elazar. *Few-shot Fine-tuning vs. In-context Learning: A Fair
  Comparison and Evaluation.* Findings of ACL 2023. https://aclanthology.org/2023.findings-acl.779/
- Liu et al. *Few-Shot Parameter-Efficient Fine-Tuning is Better and Cheaper than In-Context
  Learning.* 2022. https://arxiv.org/abs/2205.05638
- *PersonalBench: Measuring the Authorship Gap in LLM Personalization.* Preprint, 2026.
  https://arxiv.org/html/2608.19746v1
- OpenAI. *Prompt caching.* https://platform.openai.com/docs/guides/prompt-caching
- OpenAI Cookbook. *Prompt Caching 101.*
  https://developers.openai.com/cookbook/examples/prompt_caching101
- Anthropic. *Prompt caching.*
  https://platform.claude.com/docs/en/build-with-claude/prompt-caching
