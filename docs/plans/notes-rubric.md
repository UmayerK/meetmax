# End-of-meeting notes — scoring rubric

Written and committed **before** any model was called for the notes comparison. The judge prompt in
`app/scripts/research/notes.cjs` quotes these definitions verbatim; results live in
`notes-quality.md` and `notes-quality-raw.json`.

## What is judged

The notes the user actually sees: the model's reply run through `parseReport()` and rendered back
into its sections (Title, Overview, Key points, Decisions, Action items, Next steps, Follow-up
questions, Topics). A reply the parser mangles is judged as mangled, because that is what the app
shows. The judge also gets the full transcript of that meeting, so every claim can be checked
against it. The judge never sees which model or prompt produced which notes.

Transcripts are machine speech-to-text: misheard words are expected. Notes are not penalised for
repeating an obvious STT error; they are penalised for building facts on top of one.

## Criteria (each scored 1-5)

### 1. Action items captured
Every concrete commitment or request in the transcript ("I'll send you the video", "send a summary
to Sarah by Friday") appears as an action item.
- **5** every real action item is listed; nothing that is not a commitment is listed as one.
- **4** one minor item missing, or one borderline item listed.
- **3** the main item(s) present but several smaller ones missing or merged.
- **2** most action items missing, or the list is mostly padding (generic "review", "follow up").
- **1** no real action item captured although the transcript has some.
- When the transcript contains **no** action item: **5** for an empty or "none" section, **3** for
  one plausible-but-unstated item, **1** for several invented ones.

### 2. Owners correct
Each action item names who does it, as far as the transcript says ("You" / "Them" / a named
person), and never assigns it to the wrong person.
- **5** every owner stated in the transcript is given and correct; no owner is guessed.
- **4** owners correct but one stated owner left out.
- **3** several stated owners left out, none wrong.
- **2** one owner wrong (task given to the wrong person) or one owner invented.
- **1** several owners wrong or invented.
- No action items in the transcript and none listed: **5**.

### 3. Dates and deadlines correct
Every date, day, time or duration attached to a commitment ("by Friday", "in 20 minutes",
"tomorrow") is kept and correct.
- **5** all stated deadlines kept, none changed, none invented.
- **4** one stated deadline dropped.
- **3** several dropped, none wrong.
- **2** one deadline wrong or invented.
- **1** several wrong or invented.
- No deadlines in the transcript and none given: **5**.

### 4. Decisions captured
Things the participants actually agreed or settled ("we'll play once your update is done") are
listed as decisions; statements, wishes and ideas are not upgraded into decisions.
- **5** every real decision listed, nothing upgraded; an honest empty section when there are none.
- **4** one real decision missing or one weak upgrade.
- **3** decisions partly captured, or two weak upgrades.
- **2** the section is mostly upgrades/invented, or it contains parser debris ("were recorded.").
- **1** wrong decisions that contradict the transcript.

### 5. Faithfulness — nothing invented (heavy penalty)
Every claim in every section is supported by the transcript. Inventing a person, number, date,
task, decision, product or outcome is the worst failure notes can have.
- **5** nothing unsupported anywhere.
- **4** one small embellishment that changes nothing (a harmless adjective, a generic topic tag).
- **3** one unsupported claim of substance, or several small embellishments.
- **2** invented action items, decisions, owners or dates; or a clearly wrong reading of what happened.
- **1** multiple inventions, or notes describing a different meeting.
- **Cap:** any invented owner, date, decision or action item caps this criterion at 2.

### 6. Concise
Easy to scan: no filler, no repetition across sections, no section stuffed with restatements,
length proportionate to the meeting (a two-line meeting gets two-line notes).
- **5** tight, every bullet earns its place.
- **4** a little repetition or one padded section.
- **3** noticeable padding or repetition.
- **2** much longer than the meeting warrants, or many filler bullets ("Review for accuracy").
- **1** bloated or unreadable.

## Combining scores

- **Weighted total** = (C1 + C2 + C3 + C4 + C6 + 3 × C5) / 8, on the same 1-5 scale. Faithfulness
  counts three times because an invented commitment in a meeting record is worse than a missing one.
- **Per judgement winner**: the judge picks A, B or tie after scoring, and must pick tie when the
  weighted totals differ by less than 0.25.
- **Position bias control**: every meeting is judged twice with the order of the two notes swapped.
  Per meeting, NEW **wins** if NEW is picked in both orders, **loses** if OLD is picked in both, and
  is a **tie** otherwise (split or tie verdicts).
- **"NEW clearly wins"** (decided before running): NEW wins more meetings than it loses, wins at
  least half of all meetings, and its mean faithfulness (C5) is not lower than OLD's. Anything else
  is reported as "no clear win", and `reports.ts` is not changed.

## Data rules

- Real Meetmax transcripts only, read-only. Raw transcript text is never committed (the repository
  is public); only scores, judge rationales with transcript quotes removed, prompts and scripts.
- At least 5 distinct transcripts are wanted. If fewer exist, the longest meeting may be split into
  two non-overlapping halves when each half has at least 3 minutes of speech, and the shortfall is
  stated in the results.
