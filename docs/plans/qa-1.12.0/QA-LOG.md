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
