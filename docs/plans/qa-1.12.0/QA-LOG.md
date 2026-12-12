# Meetmax 1.12.0 manual QA log (installed build, Windows 11)

Every line was observed by hand on the installed app through desktop automation.

| time | result | check | detail | evidence |
|---|---|---|---|---|
| 18:53 | PASS | Installer 1.12.0 welcome | GUI installer launched from release/Meetmax-Setup-1.12.0.exe | [001-installer-welcome.png](001-installer-welcome.png) |
| 18:53 | PASS | Installer location page shows 1.12.0 | per-user path, no admin | [002-installer-location.png](002-installer-location.png) |
| 18:53 | FAIL | Installer finish text | last sentence cut off by the checkbox ('...show the toolbar,'). Fixed in build/installer.nsi; re-verify on rebuild | [003-installer-finish-cut.png](003-installer-finish-cut.png) |
| 18:53 | PASS | Upgrade 1.11.0 -> 1.12.0 keeps data | settings identical (0 diffs), own key sealed + same model, 3 meetings, both ASR models, 1 project; registry DisplayVersion 1.12.0; log 'starting 1.12.0' | |
| 18:53 | PASS | Billing off by default: zero billing traffic | no billing.json/usage-queue.json created; only outbound socket is openrouter.ai (104.18.2.115) for own-key prewarm; no Plan section in Settings | [004-settings-no-plan-section.png](004-settings-no-plan-section.png) |
| 18:53 | PASS | Stealth on: window invisible to capture | capture of toolbar returned the window behind it while the AX tree listed all 7 toolbar buttons | [005-stealth-on-invisible.png](005-stealth-on-invisible.png) |
| 18:53 | PASS | Stealth toggle | Settings switch -> log '[settings] changed {...stealth:false}', window now capturable | [006-stealth-off-visible.png](006-stealth-off-visible.png) |
| 18:53 | PASS | Toolbar: Answers and chat button | opens panel on Answers tab; no plan banner with billing off | [007-toolbar-answers.png](007-toolbar-answers.png) |
| 18:53 | PASS | Chat end to end (own key, openrouter gpt-oss-120b) | typed question -> log user/text 40 chars at 23:53:28.789, assistant/text 236 chars at 23:53:29.912 (1.1 s) | [008-chat-e2e.png](008-chat-e2e.png) |
| 00:00 | PASS | Question rail: filter to one question | rail lists ALL 4 + 2 questions; clicking 'And what is Redis used for' shows only that Q and its answer (Kafka thread hidden) | [009-rail-filter-one.png](009-rail-filter-one.png) |
| 00:00 | PASS | Question rail: ALL restores every thread | clicking ALL 4 shows Kafka and Redis threads again | [010-rail-all.png](010-rail-all.png) |
| 00:00 | PASS | Answer Copy button | Copy on the Kafka answer put the full answer + 4 bullets on the clipboard (read back with Get-Clipboard) |  |
| 00:00 | PASS | Requests -> General migration | Projects tab: 'General' (In use) holds the pre-1.11 Requests ledger: 2 open asks from Dec 10 incl. 'Send summary to Sarah, due Friday', 3 meetings, state line | [011-projects-general-migrated.png](011-projects-general-migrated.png) |
| 00:01 | PASS | Projects: create | +New -> name 'Meetmax QA' -> Create: project listed (no meetings), opened with empty asks + Repositories field | [012-project-create.png](012-project-create.png) |
| 00:01 | PASS | Projects: add repo | path C:\...\meetmax entered + Add: listed under Repositories with Remove; projects.json repos=[...meetmax] | [013-project-add-repo.png](013-project-add-repo.png) |
| 00:01 | FAIL | Projects: set active (Use for meetings) | click saved activeId=prj_ab23346db4 to projects.json, but the tab kept the dot on General and the button on 'Use for meetings': setActive saves quietly (no projects:changed) and ProjectsTab.act() never re-read projects:active. Bug also in released 1.11.0. Fixed in src/windows/ProjectsTab.tsx; re-verify on rebuild | [014-project-set-active-stale.png](014-project-set-active-stale.png) |
| 00:03 | PASS | Voice: off by default, switch on builds from meetings | settings.json voiceMatch:false before; clicking 'Match my voice' -> voiceMatch:true and the profile was built at once from the 1 meeting with mic speech ('Learned from 1 meeting - updated 12:03 AM'), voice-profile.json written | [015-voice-on-built.png](015-voice-on-built.png) |
| 00:04 | PASS | Voice: edit + Save | replaced profile text via the editor, Save -> voice-profile.json source=manual with the new text; label 'Written by you' | [016-voice-edit-save.png](016-voice-edit-save.png) |
| 00:04 | FAIL | Voice: profile label grammar | label read 'Written by you - 1 meetings read'. Fixed in src/windows/VoiceSection.tsx (singular form); re-verify on rebuild |  |
| 00:04 | PASS | Voice: delete (with confirm) | trash icon -> 'Delete it? A rebuild can learn it again.' Keep/Delete; Delete -> back to the first-use screen ('Nothing learned yet', How I talk / Something I said); voice-profile.json removed | [017-voice-deleted.png](017-voice-deleted.png) |
| 00:05 | PASS | Voice: first use, paste a sample -> Build | after delete, 'Something I said' + pasted 3 sentences Umayer wrote + Build -> real model call wrote a profile ('informal, almost no capitalization, opens bluntly, closes with a direct command...'), source=manual | [018-voice-built-from-sample.png](018-voice-built-from-sample.png) |
