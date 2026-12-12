# Research harness: notes quality and voice match

These scripts make real model calls with the user's own OpenRouter key and real meetings. Results
are written up in `docs/plans/notes-quality.md` and `docs/voice-match/RESEARCH.md`.

## How the key is handled

The key is sealed with Electron `safeStorage` (DPAPI plus the os_crypt key in Meetmax's
`Local State`), so plain Node cannot open it. `run.mjs` copies `Local State` into a scratch
`userData` folder and starts `electron.exe key-runner.cjs <stage>` with `windowsHide`. The key
runner:

- points `userData` at that copy, so the real profile is never written to and the running app's
  single-instance lock is not involved;
- opens the key the same way `secretBox.ts` does;
- passes the key to the stage in memory only. It is never printed, logged or written.

## Where things are written

All private output goes to `%LOCALAPPDATA%\hermes\cache\scratch\mm-research-out` (or
`MM_RESEARCH_OUT`):

- the generated notes and answers;
- the judge replies;
- `ledger.jsonl`, with the cost of every call.

`openrouter.cjs` stops before the budget is reached: `MM_RESEARCH_BUDGET`, default $1.50, with a
$0.04 margin.

## Steps

```sh
node scripts/research/build.mjs <scratch>/mm-research-build      # bundles the app's real prompt code
node scripts/research/run.mjs models                             # catalogue + key usage before
node scripts/research/run.mjs notes                              # OLD / NEW / PROMPT_ONLY / MODEL_ONLY
node scripts/research/run.mjs judge-notes NEW                    # blind, both orders
node scripts/research/run.mjs judge-notes PROMPT_ONLY 4
node scripts/research/run.mjs judge-notes MODEL_ONLY 4
node scripts/research/run.mjs voice                              # profiles + 120 answers
node scripts/research/run.mjs judge-voice                        # blind ranking, both orders
node scripts/research/run.mjs voicemeta                          # private inputs for local stats
node scripts/research/run.mjs key                                # key usage after
node scripts/research/aggregate.mjs <scratch>/mm-research-out <repo>   # committed JSON, no transcript text
node scripts/research/check-reports.cjs <old lib.cjs> <new lib.cjs> <scratch>/mm-research-out
```

Stages resume: anything already in the scratch files is skipped. To rerun with more meetings
recorded, delete the scratch outputs and run the steps again. `data.cjs` picks up every completed,
non-local meeting in `%APPDATA%\Meetmax\meetings.json`.
