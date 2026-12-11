# Voice matching — research notes

What this file is: the published evidence behind the design in `PLAN.md`, with URLs, and an honest
account of what has **not** been measured. No model call was made while building this feature. No
numbers below are ours; every figure is quoted from the source that published it.

## Method

- A literature and documentation search only: style conditioning with in-context examples,
  few-shot conditioning versus fine-tuning, and prefix caching in hosted APIs.
- Sources were read for claims, not benchmarked here. Where a source reports numbers, they are
  attributed to it and not generalised to Meetmax.
- No API key was available to this task (the user's key is sealed with the OS keychain / DPAPI), so
  nothing in this repository contains measured latency, cost, cache-hit rate or quality results for
  Meetmax itself.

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

## Not yet run — requires the user's provider key

Nothing below has been executed. The API key on this machine is sealed with DPAPI and unavailable to
the build, so the experiment is specified rather than reported.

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
