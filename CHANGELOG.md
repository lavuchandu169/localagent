# Changelog

All notable changes to localagent are documented here, newest first. Every
entry corresponds to a tagged [GitHub Release](https://github.com/lavuchandu169/localagent/releases).

## v0.1.0-beta.252 — 2027-01-01

- Give the MCP server dialog a steady gap between its controls

## v0.1.0-beta.251 — 2027-01-01

- Restyle the app UI: Studio themes, cards, pill tabs, link buttons

## v0.1.0-beta.250 — 2026-12-31

- Add a Rate on Microsoft Store button to the About panel in the Store build

## v0.1.0-beta.249 — 2026-12-31

- README: add a short demo of a local model fixing a failing test

## v0.1.0-beta.248 — 2026-12-31

- License: switch to FSL-1.1-ALv2 (source-available)

## v0.1.0-beta.247 — 2026-12-26

- Show Sign in with Google again; embed the sign-in IDs in the Store build

## v0.1.0-beta.246 — 2026-12-19

- Downloaded models: real size on disk, and where models are stored

## v0.1.0-beta.245 — 2026-12-14

- Store build: hide Check for Updates, say the Store updates the app

## v0.1.0-beta.244 — 2026-12-14

- Store build: valid, rising package version from the beta number

## v0.1.0-beta.243 — 2026-12-14

- Add a Microsoft Store (appx) build

## v0.1.0-beta.242 — 2026-12-14

- Store review readiness: honest data-flow text, privacy and AI-report links

## v0.1.0-beta.241 — 2026-12-13

- Small models: refusals, scan questions, and the file wipe guard

## v0.1.0-beta.240 — 2026-12-13

- /worktree: ignore the project's .gitattributes during the checkout

## v0.1.0-beta.239 — 2026-12-13

- Show running background commands in the status bar

## v0.1.0-beta.238 — 2026-12-13

- Add task_start and task_end hooks

## v0.1.0-beta.237 — 2026-12-13

- Add /commit: message from the diff, then commit

## v0.1.0-beta.236 — 2026-12-13

- Add background commands (dev servers, long test runs)

## v0.1.0-beta.235 — 2026-12-13

- Add /review: review the uncommitted changes, read-only

## v0.1.0-beta.234 — 2026-12-13

- Add /init: write a first AGENTS.md from the files in the project

## v0.1.0-beta.233 — 2026-12-13

- Give the model a map of the code when it is asked what the project is

## v0.1.0-beta.232 — 2026-12-13

- Read the README and main file when asked what the project is

## v0.1.0-beta.231 — 2026-12-13

- Show a Sign out button while a saved Google sign-in exists

## v0.1.0-beta.230 — 2026-12-13

- Look for the Mac app in release/, where electron-builder writes it

## v0.1.0-beta.229 — 2026-12-13

- Import the Mac signing certificate in the workflow, not through electron-builder

## v0.1.0-beta.228 — 2026-12-13

- Keep unreadable settings files, and fail Mac releases that are not signed

## v0.1.0-beta.227 — 2026-12-13

- Recognize more ways to ask what is in the open folder

## v0.1.0-beta.226 — 2026-12-12

- Count the app's folder listing as seen, so the answer is not sent to read one file

## v0.1.0-beta.225 — 2026-12-12

- Close three permission gaps found by probing every tool in every mode

## v0.1.0-beta.224 — 2026-12-12

- List the folder before the first turn when asked what is in it

## v0.1.0-beta.223 — 2026-12-12

- Send the model back once when it says it cannot reach files before trying a tool

## v0.1.0-beta.222 — 2026-12-10

- Fix /folders for a folder behind a link; check PDF attach and /folders in the real window

## v0.1.0-beta.221 — 2026-12-10

- Attach a PDF: read its text instead of refusing it

## v0.1.0-beta.220 — 2026-12-10

- Add /folders: read-only access to folders outside the workspace

## v0.1.0-beta.219 — 2026-12-10

- Match OpenClaw's documented skill format in /import-skill

## v0.1.0-beta.218 — 2026-12-10

- Add /import-skill: bring a skill from another agent into the project

## v0.1.0-beta.217 — 2026-12-09

- Keep small models from wrecking big tasks

## v0.1.0-beta.216 — 2026-12-09

- Add code search: a search_code tool and @codebase

## v0.1.0-beta.215 — 2026-12-09

- Add /edit and line-range mentions: change part of a file

## v0.1.0-beta.214 — 2026-12-08

- Help small models finish multi-step edits

## v0.1.0-beta.213 — 2026-12-08

- Send a project question back when the answer names a file the model only listed

## v0.1.0-beta.212 — 2026-12-07

- Let @ mention a folder: the model gets the names of its files

## v0.1.0-beta.211 — 2026-12-07

- Split startSession: resolveFallbacks and modelIdFor (no behaviour change)

## v0.1.0-beta.210 — 2026-12-07

- Split renderEvent into smaller functions (no behaviour change)

## v0.1.0-beta.209 — 2026-12-06

- Tell the person to choose a folder when a task needs files and none is open

## v0.1.0-beta.208 — 2026-12-06

- Split AgentSession.run into smaller methods (no behaviour change)

## v0.1.0-beta.207 — 2026-12-06

- Run helpers in parallel and hand work to a helper that may change files

## v0.1.0-beta.206 — 2026-12-06

- Add named helper roles: planner, reviewer, and your own in ~/.localagent/agents

## v0.1.0-beta.205 — 2026-12-06

- Read Cursor rules, say missing-key errors in plain words, and stop checkpoint git running repo programs

## v0.1.0-beta.204 — 2026-12-06

- Add memory between conversations: saved notes every new session starts with

## v0.1.0-beta.203 — 2026-12-01

- Add @-mentions: type @ in the task box to send a file with the task

## v0.1.0-beta.202 — 2026-11-30

- Make the setup-race test pick a free port instead of guessing one

## v0.1.0-beta.201 — 2026-11-30

- Close the FreeLLMAPI setup-race finding: prove it is fixed upstream and keep it fixed

## v0.1.0-beta.200 — 2026-11-30

- Update Electron to 44.11.6 (8 advisories) and run the build, tests and a real app launch on Windows in CI

## v0.1.0-beta.199 — 2026-11-30

- Fold only ASCII letters in the Windows case-insensitive path check

## v0.1.0-beta.198 — 2026-11-30

- Explain 'Failed to load model' and retry on CPU

## v0.1.0-beta.197 — 2026-11-30

- Fix workspace path containment on case-insensitive filesystems (Windows)

## v0.1.0-beta.196 — 2026-11-30

- Fix missing taskbar icon on Windows

## v0.1.0-beta.195 — 2026-11-30

- Fix misaligned rows in Manage free providers

## v0.1.0-beta.194 — 2026-11-29

- Merge branch 'polish3'

## v0.1.0-beta.193 — 2026-11-28

- Show every field of a skill in its approval card, not only the file text

## v0.1.0-beta.192 — 2026-11-28

- Merge branch 'secaudit'

## v0.1.0-beta.191 — 2026-11-28

- Check an answer against the project: send back invented file names and code from unread files

## v0.1.0-beta.190 — 2026-11-28

- Merge branch 'approval-full'

## v0.1.0-beta.189 — 2026-11-28

- chore: bump version to 0.1.0-beta.188 for release

## v0.1.0-beta.188 — 2026-11-28

- Merge branch 'ui-polish2'

## v0.1.0-beta.187 — 2026-11-28

- Merge branch 'ui-polish'

## v0.1.0-beta.186 — 2026-11-28

- Keep protected folders protected when grep is given a file or folder path

## v0.1.0-beta.185 — 2026-11-17

- Merge branch 'web-search'

## v0.1.0-beta.184 — 2026-11-17

- Ask the model to continue when it ends with a tool call it did not run

## v0.1.0-beta.183 — 2026-11-17

- Show a failed session start in plain words

## v0.1.0-beta.182 — 2026-11-17

- Try a stopped model download again, and report it in plain words

## v0.1.0-beta.181 — 2026-11-17

- Frame project instructions as background, not as a task

## v0.1.0-beta.180 — 2026-11-15

- Merge branch 'subagents'

## v0.1.0-beta.179 — 2026-11-15

- Merge remote-tracking branch 'origin/main'

## v0.1.0-beta.178 — 2026-11-15

- Merge remote-tracking branch 'origin/main'

## v0.1.0-beta.177 — 2026-11-15

- Merge branch 'hooks'

## v0.1.0-beta.176 — 2026-11-14

- Merge remote-tracking branch 'origin/main'

## v0.1.0-beta.175 — 2026-11-14

- Merge branch 'slash-commands'

## v0.1.0-beta.174 — 2026-11-14

- Merge branch 'task-list'

## v0.1.0-beta.173 — 2026-11-14

- Merge branch 'find-files'

## v0.1.0-beta.172 — 2026-11-14

- Merge remote-tracking branch 'origin/main'

## v0.1.0-beta.171 — 2026-11-14

- Merge branch 'command-rules'

## v0.1.0-beta.170 — 2026-11-14

- Merge remote-tracking branch 'origin/main'

## v0.1.0-beta.169 — 2026-11-14

- Merge branch 'context-compaction'

## v0.1.0-beta.168 — 2026-11-14

- Load a workspace's AGENTS.md as standing instructions for every session

## v0.1.0-beta.167 — 2026-11-05

- Fix renderer breaking entirely by importing a Node-fs module

## v0.1.0-beta.166 — 2026-11-05

- Merge branch 'fix-organization-review-findings'

## v0.1.0-beta.165 — 2026-11-05

- Add the Organization renderer panel — the last piece for v1

## v0.1.0-beta.164 — 2026-11-05

- Add a built-in "crew" skill for multi-role AI-employee tasks

## v0.1.0-beta.163 — 2026-10-22

- Replace fetch_url's regex-based IP range checks with node:net's BlockList

## v0.1.0-beta.162 — 2026-10-22

- Rewrite README.md in Simplified Technical English (ASD-STE100 style)

## v0.1.0-beta.161 — 2026-10-17

- Stop a single bad edit_file/grep call from killing the whole task

## v0.1.0-beta.160 — 2026-10-17

- Fix supply-chain and command-injection findings in sign-windows.mjs

## v0.1.0-beta.159 — 2026-10-17

- Implement Windows code signing via SSL.com eSigner/CodeSignTool

## v0.1.0-beta.158 — 2026-10-17

- Update the GitHub Settings hint now that official builds embed a Client ID

## v0.1.0-beta.157 — 2026-10-17

- Rename the GitHub embed secret off the reserved GITHUB_ prefix

## v0.1.0-beta.156 — 2026-10-17

- Note that Google sign-in's UI is currently hidden

## v0.1.0-beta.155 — 2026-10-17

- Enable DRY repeat penalty to stop the embedded model's repetition loops

## v0.1.0-beta.154 — 2026-10-17

- Fix fail-open state drift in the no-workspace guard

## v0.1.0-beta.153 — 2026-10-17

- Refuse file edits and commands when no workspace is selected

## v0.1.0-beta.152 — 2026-10-15

- Add a real Settings UI for the GitHub Client ID, and wire its CI embed

## v0.1.0-beta.151 — 2026-10-14

- Add a persistent "new session" icon to the activity-bar

## v0.1.0-beta.150 — 2026-10-14

- Allow auto-update between beta releases, not just to a real stable cut

## v0.1.0-beta.149 — 2026-10-14

- Add a toggle to collapse/expand the existing sessions sidebar

## v0.1.0-beta.148 — 2026-10-14

- Don't nudge toward edit_file for a plain code request that never named a file

## v0.1.0-beta.147 — 2026-10-14

- Fall back to a direct merge when the release PR's auto-merge never fires

## v0.1.0-beta.146 — 2026-10-13

- Tell the model to flag a from-memory fallback, not present it as verified

## v0.1.0-beta.145 — 2026-10-13

- Register an inert load_skill tool to mitigate model imitation (M7)

## v0.1.0-beta.144 — 2026-10-12

- Fix push-URL validation differential and insecure temp-path in push auth

## v0.1.0-beta.143 — 2026-10-11

- Disable git hooks during authenticated push to stop token exfiltration

## v0.1.0-beta.142 — 2026-10-11

- Stop unrequested file creation for plain questions and homedir writes

## v0.1.0-beta.141 — 2026-10-11

- Add 6 more curated embedded models, extend hardware auto-recommend

## v0.1.0-beta.140 — 2026-10-11

- Tell the embedded model's GPU-layer auto-fit the real context size

## v0.1.0-beta.139 — 2026-10-11

- Surface a status line when a tool call is recovered from mis-flagged text

## v0.1.0-beta.138 — 2026-10-11

- Show live tokens/sec and context usage for the local embedded model

## v0.1.0-beta.137 — 2026-10-10

- Override simple-git to 4.0.2, closing the argv-parser CVE

## v0.1.0-beta.136 — 2026-10-10

- Add a real stable release channel, distinct from beta

## v0.1.0-beta.135 — 2026-10-10

- Stop repeating the model's answer in the success done line

## v0.1.0-beta.134 — 2026-10-10

- Point vendor/freellmapi at a patched fork (VULN-03 + dependency bump)

## v0.1.0-beta.133 — 2026-10-10

- Add test coverage for embeddedLlama.ts's fallback tool-call parsing

## v0.1.0-beta.132 — 2026-10-10

- Add test coverage for runCommand.ts's SIGKILL escalation path

## v0.1.0-beta.131 — 2026-10-09

- Add test coverage for onboarding.ts

## v0.1.0-beta.130 — 2026-10-09

- Add test coverage for changesPanel.ts

## v0.1.0-beta.129 — 2026-10-09

- Add test coverage for authPanel.ts

## v0.1.0-beta.128 — 2026-10-09

- Add test coverage for diffView.ts's renderDiff

## v0.1.0-beta.127 — 2026-10-09

- Add test coverage for attachmentFormat.ts and cli.ts's parseArgs

## v0.1.0-beta.126 — 2026-10-09

- Debounce the sidebar's live session-search input

## v0.1.0-beta.125 — 2026-10-09

- Make SessionEntry's task/revert mutual-exclusion lock type-explicit

## v0.1.0-beta.124 — 2026-10-09

- Escape sessionId before interpolating into a Drive API query literal

## v0.1.0-beta.123 — 2026-10-09

- Cap TabState.events to bound a long session's memory footprint

## v0.1.0-beta.122 — 2026-10-09

- Coalesce event-log auto-scroll to one reflow per animation frame

## v0.1.0-beta.121 — 2026-10-09

- Add test coverage for the session-ownership authorization decision

## v0.1.0-beta.120 — 2026-10-09

- Close flag-injection gap in PROJECT_SCRIPT approval memo

## v0.1.0-beta.119 — 2026-10-09

- Add defense-in-depth CSP and default-deny permission handler

## v0.1.0-beta.118 — 2026-10-09

- README: link to the marketing website

## v0.1.0-beta.117 — 2026-10-09

- Onboarding modal: visually separate the three model choices

## v0.1.0-beta.116 — 2026-10-09

- Settings panel: real section headings instead of a wall of text

## v0.1.0-beta.115 — 2026-10-09

- Sidebar: hide the per-session delete button until hover/focus

## v0.1.0-beta.114 — 2026-10-09

- Shift UI chrome to sans-serif, keep monospace for technical content

## v0.1.0-beta.113 — 2026-10-09

- Add jsdom test coverage for aboutPanel.ts (second renderer test slice)

## v0.1.0-beta.112 — 2026-10-09

- Fix critical proxy-addr vulnerability via a targeted override

## v0.1.0-beta.111 — 2026-10-09

- Add ARIA combobox/listbox pattern to the command palette

## v0.1.0-beta.110 — 2026-10-08

- Add jsdom-based test coverage for two renderer DOM-utility modules

## v0.1.0-beta.109 — 2026-10-08

- Accessibility pass: dialog semantics, keyboard reachability, live regions

## v0.1.0-beta.108 — 2026-10-08

- Show a rough pre-send input-cost estimate in the composer

## v0.1.0-beta.107 — 2026-10-08

- Add a "Test connection" button to the MCP add-server form

## v0.1.0-beta.106 — 2026-10-08

- Fix Drive delete-propagation: deleting while signed out no longer loses the delete

## v0.1.0-beta.105 — 2026-10-08

- Wire up AUTO_SAFE mode's promised safe-command auto-approval

## v0.1.0-beta.104 — 2026-10-07

- Upgrade @modelcontextprotocol/sdk to patched version, add npm audit to CI

## v0.1.0-beta.103 — 2026-10-07

- Let the user stop a running task, and queue a follow-up while one runs

## v0.1.0-beta.102 — 2026-10-07

- Gitignore local skill-tooling state (.agents/, skills-lock.json)

## v0.1.0-beta.101 — 2026-10-07

- Replace the hand-chained test script with an auto-discovering runner, and split src/test/ by domain

## v0.1.0-beta.100 — 2026-10-07

- Extract the update banner into its own module (renderer.ts split, part 7)

## v0.1.0-beta.99 — 2026-10-07

- Extract the account/auth panel into its own module (renderer.ts split, part 6)

## v0.1.0-beta.98 — 2026-10-07

- Extract the command palette into its own module (renderer.ts split, part 5)

## v0.1.0-beta.97 — 2026-10-07

- Extract the MCP servers panel into its own module (renderer.ts split, part 3)

## v0.1.0-beta.96 — 2026-10-07

- Extract the About panel into its own module (renderer.ts split, part 2)

## v0.1.0-beta.95 — 2026-10-07

- docs: replace the full-demo video with a narrated walkthrough

## v0.1.0-beta.94 — 2026-10-07

- Stop using innerHTML with unescaped external/computed data

## v0.1.0-beta.93 — 2026-10-07

- Add a request timeout to the Hugging Face model search

## v0.1.0-beta.92 — 2026-10-05

- Add tolerance to recommendModel's exact-GiB RAM thresholds

## v0.1.0-beta.91 — 2026-10-05

- Read changed files concurrently and stop swallowing diff read failures

## v0.1.0-beta.90 — 2026-10-05

- Stop list_directory from walking past its own 500-entry cap

## v0.1.0-beta.89 — 2026-10-05

- Deduplicate OpenAICompatibleProvider/OpenAIProvider's chat/chatStream

## v0.1.0-beta.88 — 2026-10-05

- Deduplicate the encrypted-JSON load/save boilerplate across settings files

## v0.1.0-beta.87 — 2026-10-05

- Deduplicate the Anthropic/OpenAI/Gemini API-key settings sections

## v0.1.0-beta.86 — 2026-10-05

- Extract onboarding/what's-new into their own module (renderer.ts split, part 1)

## v0.1.0-beta.85 — 2026-10-05

- Use the shared errorMessage() helper everywhere in renderer.ts

## v0.1.0-beta.84 — 2026-10-05

- Fix Gemini's in-band stream errors skipping rate-limit classification

## v0.1.0-beta.83 — 2026-10-05

- Wrap non-HTTP provider failures in ProviderChatError everywhere

## v0.1.0-beta.82 — 2026-10-05

- Refuse to read a file over 10MB instead of loading it whole

## v0.1.0-beta.81 — 2026-10-05

- Skip binary/oversized files and stop early in the JS grep fallback

## v0.1.0-beta.80 — 2026-10-05

- Cap searchSessions results and batch its record reads

## v0.1.0-beta.79 — 2026-10-05

- Cap reconcile concurrency and batch its index rewrites

## v0.1.0-beta.78 — 2026-10-05

- Fix tabDotState contradicting its own empty-events invariant

## v0.1.0-beta.77 — 2026-10-05

- Stop treating every MCP client onerror as a fatal disconnect

## v0.1.0-beta.76 — 2026-10-05

- docs: mention the graphify knowledge graph alongside the architecture diagram

## v0.1.0-beta.75 — 2026-10-05

- docs: add an interactive, source-traced architecture diagram

## v0.1.0-beta.74 — 2026-10-05

- chore: fix known vulnerabilities in transitive MCP SDK dependencies

## v0.1.0-beta.73 — 2026-10-04

- fix: kill the whole process tree, not just the direct shell child

## v0.1.0-beta.72 — 2026-10-04

- fix: redact secrets before truncating, not after, in readFile and runCommand

## v0.1.0-beta.71 — 2026-10-04

- fix: widen bare sk- key redaction pattern to cover real Anthropic/OpenAI key shapes

## v0.1.0-beta.70 — 2026-10-04

- fix: require session ownership before any session-mutating/controlling IPC call

## v0.1.0-beta.69 — 2026-10-04

- fix: strip code-signing/notarization/OAuth secrets before vendor/freellmapi's npm ci

## v0.1.0-beta.68 — 2026-10-04

- fix: claim the FreeLLMAPI dashboard session eagerly on server start

## v0.1.0-beta.67 — 2026-10-04

- fix: protect the FreeLLMAPI encryption key with safeStorage; re-check shell metacharacters before reusing project-script approval; drop colliding MCP tool names instead of letting schema and dispatch disagree

## v0.1.0-beta.66 — 2026-10-03

- Make Settings, About, MCP Servers, Manage free providers, and Routing full pages instead of small popups

## v0.1.0-beta.65 — 2026-10-03

- Add OLED Black and Light themes
- Reject image attachments up front for text-only embedded models, with a clear reason
- Tell the model plain conversation (greetings, small talk) doesn't imply a file lookup
- Disable Chromium's native-window-occlusion tracking on Windows for smoother rendering
- Fix release-automation guard bug and docs drift (tool list, theme list, release-process caveats)

## v0.1.0-beta.64 — 2026-10-03

- Claude-style chat UI, corrective-nudge retry, delete_file tool, read_file offset/limit, edit_file old_string/new_string targeted edits, and a fix to the release workflow's PR-creation step

## v0.1.0-beta.63 — 2026-10-03

- fix: functional-correctness audit fixes across agent core, providers, GitHub, FreeLLMAPI, MCP, and cloud sync

## v0.1.0-beta.62 — 2026-10-02

- fix: address final-review findings in provider streaming (SSE robustness, in-band stream errors, Gemini converter reuse, renderer tool-card cleanup, event persistence, embedded fallback-tool-call text)

## v0.1.0-beta.61 — 2026-10-01

- fix: update default Gemini model from 2.5-flash to 3.8-flash

## v0.1.0-beta.60 — 2026-10-01

- fix: clean up a timed-out release PR instead of leaving it to block the next run

## v0.1.0-beta.59 — 2026-09-30

- docs: update marketing site for the free-tier router and GitHub integration

## v0.1.0-beta.58 — 2026-09-30

- feat: GitHub account integration (OAuth Device Flow, push, repo/PR creation)

## v0.1.0-beta.57 — 2026-09-30

- feat: native Fallback (Routing) panel

## v0.1.0-beta.56 — 2026-09-29

- Native FreeLLMAPI Keys panel — replace the separate dashboard window

## v0.1.0-beta.55 — 2026-09-28

- docs: update README and package.json for OpenAI, Gemini, and the free-tier router

## v0.1.0-beta.54 — 2026-09-28

- fix: Windows entrypoint-detection bug breaking the FreeLLMAPI build

## v0.1.0-beta.53 — 2026-09-28

- fix: check out submodule in Cut Release workflow

## v0.1.0-beta.52 — 2026-09-28

- Add THIRD-PARTY-NOTICES.md and its auto-generator

## v0.1.0-beta.51 — 2026-09-28

- Verifies the full pipeline after simplifying to a single main branch and fixing release.yml so it actually builds (GitHub doesn't fire a tag-push trigger for a tag pushed via GITHUB_TOKEN).

## v0.1.0-beta.50 — 2026-09-27

- Simplify to a single main branch; fix release.yml never building

## v0.1.0-beta.49 — 2026-09-27

- Release: bring main up to date with develop (v0.1.0-beta.47)

## v0.1.0-beta.48 — 2026-09-27

- Release: bring main up to date with develop (v0.1.0-beta.47)

## v0.1.0-beta.47 — 2026-09-27

- Verified the full Cut Release pipeline end-to-end, including the fork-PR-workflow-approval fix (github-actions[bot]'s release PR no longer needs manual CI approval).

## v0.1.0-beta.46 — 2026-09-27

- Manual verification run: confirms the Cut Release automation completes end-to-end now that GitHub Actions is allowed to open pull requests.

## v0.1.0-beta.45 — 2026-09-15

- Honest messaging update, no behavior change: the onboarding modal and
  the two smallest coding models' labels now say plainly that they can
  be unreliable on complex, multi-file changes — sometimes describing
  an edit instead of actually making it — and that Claude is the more
  dependable choice for real work. First launch still defaults to the
  hardware-recommended embedded model either way; this only makes the
  real tradeoff visible instead of silent.

## v0.1.0-beta.44 — 2026-09-14

- New: auto-verify after an edit. Once a task's write actually succeeds,
  if the workspace has a recognizable test command (`npm test`'s real
  script, `pytest`, `cargo test`, or `go test`), it now runs
  automatically — through the exact same permission check as any other
  command, never bypassing PLAN/ASK/DENY — and the model sees the real
  result before the task is allowed to report done, instead of just its
  own claim. A workspace with no recognizable test setup is unaffected,
  same as before this existed.

## v0.1.0-beta.43 — 2026-09-14

- Fixed the event log not auto-scrolling when a diff, an approve/deny
  prompt, or a tool's result got appended to an already-visible tool
  card — every other kind of update already auto-scrolled, these two
  didn't, so a diff or a completed tool call could land below the
  visible area with nothing pulling it into view. Live progress (the
  "Turn N: thinking…" status lines and tool-call cards already existed
  — this was about them actually staying in view as they update.)

## v0.1.0-beta.42 — 2026-09-14

- Doubled the embedded provider's output token cap (2048 → 4096).
  `edit_file` needs the model to reproduce a file's whole new content
  as one argument, not a diff — 2048 was too tight for any real
  (non-trivial) file, and could cut a response off mid-generation on a
  turn where the model was genuinely trying to comply. Verified live
  against a real ~190-line file that was hitting exactly this.

## v0.1.0-beta.41 — 2026-09-13

- Three more gaps found in the "model describes code instead of writing
  it" safety net, via a deeper review after beta.40 plus a live retry
  that reproduced one live: (1) a multi-file task that wrote one file
  for real then described the rest in prose was never nudged for those
  — an earlier success no longer excuses later files going unwritten;
  (2) a task where the nudge fires but the model still never writes
  anything (verified live — it can just apologize in prose again) now
  correctly reports failure instead of a false "done"; (3) the verb
  whitelist gated the nudge on now also recognizes rewrite/patch/
  optimize/tweak/clean up, and fenced-code detection now also catches
  ~~~ fences, not just triple-backtick ones.

## v0.1.0-beta.40 — 2026-09-13

- Fixed a gap in beta.18's "model describes code instead of writing it"
  safety net: it only recognized literal creation wording ("create",
  "build", "add", ...), so a modification-phrased task ("change the X
  route from GET to POST") could still get answered entirely in prose
  with nothing written to disk, uncaught. Now also recognizes change/
  update/modify/fix/refactor/rename/edit/replace/convert/remove/delete
  — arguably the more common way to phrase a real task against
  existing code. Found from a real report, reproduced with a failing
  test before fixing it.

## v0.1.0-beta.39 — 2026-09-11

- Fixed beta.38: build-mac still failed — GitHub Actions defines a
  secret-backed env var as an empty string when the secret doesn't
  exist rather than omitting it, and electron-builder's `CSC_LINK`
  handling treats that empty string as a real (invalid) path instead of
  "no certificate," crashing instead of skipping signing. Reproduced
  and confirmed locally before pushing this time. The workflow now only
  ever defines these variables when the underlying secret is actually
  non-empty, for both platforms.

## v0.1.0-beta.38 — 2026-09-11

- Fixed beta.37: the Windows signing hook was at the wrong config path
  (`win.sign` instead of `win.signtoolOptions.sign`) for the pinned
  electron-builder version, which failed config validation and broke
  both platforms' builds outright — caught by beta.37's own CI run.
  Verified this time against the installed electron-builder's actual
  JSON schema, not a search result describing a different version.

## v0.1.0-beta.37 — 2026-09-11

- No user-visible change — this release exists to verify in CI that the
  code-signing/notarization groundwork below doesn't break the existing
  unsigned build. Mac packaging now has hardened-runtime entitlements and
  notarization wired up (inactive until real Apple credentials are added
  as repo secrets — `@electron/notarize` skips gracefully without them,
  it doesn't fail the build); Windows packaging has an SSL.com eSigner
  signing hook stubbed in (also inactive until real credentials exist).
  Both installers remain unsigned for now.

## v0.1.0-beta.36 — 2026-09-09

- First-run onboarding: on this machine's very first launch, the Model
  dropdown now starts on whichever embedded model your hardware can
  run best instead of always the smallest one (later launches leave
  your own choice alone). Your first-ever session also shows a few
  clickable example tasks above the composer ("Explain what this
  codebase does", etc.) — pick one to fill in the task box, edit it if
  you want, then hit Run. Shown once, never again after your first
  real task.

## v0.1.0-beta.35 — 2026-09-09

- Chat turns, status lines, and tool diagnostics now fade in as they
  arrive instead of popping in instantly; switching between tabs
  crossfades the chat log instead of swapping it instantly; a tab's
  status dot pulses while a task is running; the sidebar's active-session
  accent bar fades in smoothly instead of jumping into place; and
  Settings' "Saved." confirmations now fade in and auto-dismiss after a
  few seconds instead of sitting there until the panel closes.
- New: a command palette (Ctrl+K / ⌘K, or the 🔎 icon) — jump to any
  saved session, or open Settings/About/MCP Servers, by typing instead
  of hunting through the sidebar. Navigation only for now — it doesn't
  touch a running session's settings.

## v0.1.0-beta.34 — 2026-09-09

- Settings, About, and MCP Servers now have an obvious "×" in the
  top-right corner, and clicking the dimmed backdrop outside any of
  them closes it too — previously the only way to close Settings was
  a "Close" button buried mid-panel, easy to miss on a panel that
  long.

## v0.1.0-beta.33 — 2026-09-09

- Settings, About, and MCP Servers are real full-window modals now
  instead of panels pushed into the page — opening one closes any
  other that was already open (previously they could stack on top of
  each other), each fades and scales in smoothly on open, and links
  and buttons throughout the app now have proper hover/press styling
  instead of default/no feedback.

## v0.1.0-beta.32 — 2026-09-08

- "Health check failed" errors now show the real reason instead of that
  generic message — a download failure, a missing quantization, a
  network error, whatever actually went wrong. Every provider
  (embedded, custom server, Claude) surfaces its real failure message
  now instead of collapsing every error into a bare pass/fail.

## v0.1.0-beta.31 — 2026-09-06

- Fixed the Hugging Face search box (added in beta.30) squeezing itself
  down to almost nothing the moment results appeared — it was laid out
  as a horizontal flex sibling of the results list instead of stacking
  above it. Search box, results, and the path field now stack
  vertically, and results render as a proper scrollable list.

## v0.1.0-beta.30 — 2026-09-06

- The new "Custom local model" option (below) now has a search box:
  type a keyword to search Hugging Face's GGUF model listings, click a
  result to fill in its path automatically (defaulting to the Q4_K_M
  quant, editable if a repo doesn't ship it) — no need to already know
  the exact repo path.

## v0.1.0-beta.29 — 2026-09-06

- New "Custom local model (Hugging Face GGUF)…" option in the Model
  dropdown's Custom group: type any `hf:org/repo:quant` path and it
  downloads and runs in-process exactly like the curated embedded
  models, no app update needed to try a model that isn't on the
  curated list. No quality or tool-call-compatibility check is done
  for you, same as the existing custom-server option for remote models.

## v0.1.0-beta.28 — 2026-09-04

- Multi-session tabs: open several sessions at once in a real tab strip,
  up to 6 at a time. Each tab keeps running and updating in the
  background whether or not you're looking at it — no lost progress, no
  reload when you switch back — with a status dot on every tab so you
  can tell at a glance which ones are running, waiting on your approval,
  done, or failed. Closing a tab never stops the session running behind
  it; reopen it anytime from the sidebar.

## v0.1.0-beta.27 — 2026-09-04

- MCP client support: connect the agent to local MCP servers (e.g. a
  GitHub or Postgres MCP server) from a new "MCP Servers" panel. Every
  tool an MCP server offers shows up alongside the built-in tools, and
  every call to one always asks for your approval first, in every mode
  — the same as running a shell command.

## v0.1.0-beta.26 — 2026-09-03

- When an update downloads but can't finish installing automatically
  (e.g. on an unsigned Mac build, where Squirrel.Mac rejects the in-place
  apply step), the update banner now offers "Open downloaded update" —
  opening the file that already downloaded, instead of sending you back
  to the release page to download the same bytes again.

## v0.1.0-beta.25 — 2026-09-03

- Per-hunk diff approval: when the agent proposes an edit, each changed
  section of the diff now has its own checkbox (checked by default) —
  uncheck the ones you don't want before approving, and only the checked
  changes get written. A plain "Approve" with everything checked still
  behaves exactly as before.

## v0.1.0-beta.24 — 2026-09-03

- A "what's new" popup now shows once after updating to a new version,
  right in the app — no more digging through the GitHub release page to
  see what changed.
- When you're using a Claude model, the status bar now shows a running
  estimate of tokens used and cost so far this session, updated live as
  the task runs.

## v0.1.0-beta.23 — 2026-09-03

- Automatic updates: a new version now downloads itself in the background
  with no click required, then offers a one-click "Restart Now" to apply
  it — or it applies itself the next time the app quits normally. Every
  failure (offline, a blocked install, anything else) falls back to the
  same manual "here's the release page" banner as before, so this never
  behaves worse than today even before this app is code-signed. Mac
  releases now also publish a `.zip` alongside the `.dmg`, which the
  updater needs to actually apply an update.

## v0.1.0-beta.22 — 2026-09-03

- File attachments: attach text and image files from anywhere on disk to
  a task via the new paperclip button (up to 5 per task). Claude sees
  images directly; the custom-server option sends them in the standard
  OpenAI vision format; local embedded models honestly say they can't
  see an attached image rather than silently ignoring it. Text files
  fold into the task text; large ones (over 200KB) are truncated rather
  than rejected, images over 5MB are rejected with a clear message.
  Attachments stay local — only the task text and model replies sync to
  Drive, never the attachment content itself.

## v0.1.0-beta.21 — 2026-09-02

- New "Plan first" option (off by default): hold a task's very first
  move — the files it wants to read/write or the command it wants to
  run — for your approval before any of it executes, instead of only
  finding out after the fact. Approve and it proceeds exactly as
  proposed; reject and nothing runs, nothing changes.

## v0.1.0-beta.20 — 2026-09-02

- A new "Research & Reasoning" model group in the Model dropdown, with
  three bigger local models: Qwen2.5 14B Instruct, DeepSeek-R1-Distill-
  Qwen 14B (reasoning-distilled, best for research/analysis), and
  Qwen2.5 32B Instruct (the most capable local option, clearly labeled
  as needing a powerful machine).

## v0.1.0-beta.19 — 2026-09-01

- Two more Claude models in the Cloud group, alongside Sonnet 5: Claude
  Opus 5 (most capable, for the hardest/largest tasks) and Claude Haiku
  4.5 (fastest and cheapest, for quick/simple tasks). Same saved API
  key as before — just pick the model per session.

## v0.1.0-beta.18 — 2026-09-01

- Fixed a real reliability gap: asked to create/build/design something,
  the embedded model could answer entirely in prose (code shown in
  markdown, nothing ever written to disk) instead of actually calling
  edit_file. Now caught and corrected at runtime — verified live
  against the exact reported failure, which now writes real files.
- Along the way, fixed a related embedded-model quirk: when it falls
  back to writing a tool call as JSON text, one inconsistently-escaped
  quote could break recovery entirely; that JSON is now repaired
  best-effort instead of being discarded.

## v0.1.0-beta.17 — 2026-09-01

- New logo: a lambda mark on the dark IDE badge, replacing the old
  cream/terracotta ring-and-dot from the retired warm-paper theme —
  in the header and the packaged app icon.
- A GitHub-style "Files changed" view: a "Changes" button next to
  "Revert this task" opens a panel listing every file changed since
  the task's checkpoint (added/modified/deleted, +/- counts), each
  with its full diff — everything the task has done so far, in one
  place, instead of scattered across individual approval prompts.

## v0.1.0-beta.16 — 2026-09-01

- Redesigned the UI as a switchable dark IDE theme: an activity bar,
  an Explorer-style session sidebar, a tab for the open session, a
  status bar, chat turns with a colored gutter instead of bubbles,
  and tool calls as inline diagnostics. Two themes (Settings > Theme):
  Warm Dark (default) and Mono Ink.
- Chat-first: once a session starts, the setup form collapses out of
  the way and the chat fills the window, with the composer docked to
  the bottom. "Edit settings…" brings the form back.
- Fixed the Model dropdown overflowing past the window edge on its
  longest option label.

## v0.1.0-beta.15 — 2026-09-01

- A real diff viewer: before you approve an edit, see the actual colored
  +/- line-level diff, not just a filename. Computed before the tool
  ever runs and attached to the permission-request regardless of the
  decision, so you can see what a denied edit would have changed too.
- One-checkpoint-per-task revert for git workspaces: before a task's
  first write or command, the whole workspace (tracked and untracked
  files) is snapshotted into a real git commit via a scratch index —
  never touches your actual index, HEAD, or branch. A "Revert this
  task" button appears once a checkpoint exists; reverting restores
  everything to that point, including removing files the task created
  since. Not offered outside a git repo, and refuses while a task is
  actively running.

## v0.1.0-beta.14 — 2026-08-31

- This file — a running history of every release, instead of scanning
  individual tag descriptions.
- Local-only crash/error capture: Electron's native crash reporter and
  new JS-level exception/rejection handlers (main + renderer) all log
  to a local file only, never uploaded anywhere. "Open error log" link
  added to the About panel.

## v0.1.0-beta.13 — 2026-08-31

- First-run onboarding modal explaining the Model dropdown's Embedded /
  Claude / Custom-server choices, shown once.
- Accessibility pass: `aria-live` on the event log so screen readers
  announce agent activity live, `aria-label` on icon-only buttons, focus
  management for panels (opening moves focus in, closing returns it,
  Escape closes whichever's open).
- A "Report an issue" link in the About panel, pre-filled with app
  version, OS/platform, and hardware info.

## v0.1.0-beta.12 — 2026-08-31

- CI now runs the full test suite and blocks the entire release
  (including the empty release shell) if it fails — previously nothing
  in CI ran `npm test` at all.
- An in-app update-available banner: checks GitHub once per launch
  (packaged builds only) and links to the release page. Notify-only, not
  silent auto-install — that generally needs a signed app on macOS,
  which this isn't yet.

## v0.1.0-beta.11 — 2026-08-31

- Fixed confusing model selection: the setup screen had two competing
  controls — a visible Model dropdown and a separate collapsed
  "Advanced" section with radio buttons that silently overrode it.
  Collapsed into one dropdown grouped by Coding / Chat / Cloud (Claude
  Sonnet 5) / Custom server, so what's shown is always what actually runs.

## v0.1.0-beta.10 — 2026-08-31

- New: add your own Anthropic API key in the Settings panel to use
  Claude from the packaged installers, no terminal or `.env` needed.

## v0.1.0-beta.9 — 2026-08-31

- Fixed the root cause behind "changing the model isn't supported while
  a session is active": `EmbeddedLlamaProvider` never disposed the
  native Llama backend instance itself (only the model/context built on
  top of it), leaking it on every teardown and crashing the whole
  process when a second embedded model loaded shortly after. Switching
  embedded models mid-session now fully works.

## v0.1.0-beta.8 — 2026-08-31

- Fixed a real Windows performance regression from beta.5/6: the
  installer-size fix had accidentally removed GPU acceleration
  entirely, forcing CPU-only inference on every Windows machine. Vulkan
  restored (NVIDIA/AMD/Intel); CUDA stays excluded (NVIDIA-only, needs a
  363MB companion package).
- New: cancel an in-progress model download; delete a downloaded model
  to free disk space; edit an active session's workspace/mode without
  losing its conversation (model-switching mid-session was blocked in
  this release — fixed in beta.9).

## v0.1.0-beta.7 — 2026-08-31

- Fixed the Vulkan GPU backend being dropped alongside CUDA in beta.5's
  installer-size fix, which had silently forced all Windows users onto
  CPU-only inference.

## v0.1.0-beta.6 — 2026-08-30

- Further installer-size reduction: Electron's Chromium locale files
  pruned to English-only, and the unused win-arm64 node-llama-cpp
  backend excluded (this app only ships an x64 Windows build).

## v0.1.0-beta.5 — 2026-08-30

- Fixed the Windows installer's size: excluded node-llama-cpp's optional
  CUDA/CUDA-fallback/Vulkan GPU backend binaries from packaging (~500MB
  of dead weight for most machines). CPU inference unaffected via
  automatic fallback. (This release also silently regressed GPU
  acceleration on Windows — see beta.7/8.)

## v0.1.0-beta.4 — 2026-08-30

- Fixed the release CI's duplicate-release race condition: a
  `create-release` job now runs before `build-mac`/`build-win`, so the
  GitHub Release exists once before either build job publishes to it.

## v0.1.0-beta.3 — 2026-08-30

- Embeds a working Google OAuth Client ID/Secret into official release
  builds at CI time, so Google sign-in and Drive backup work
  immediately in the `.dmg`/`.exe` with no setup. The in-app Settings
  panel (beta.2) remains available for anyone who wants their own
  Google Cloud project instead.

## v0.1.0-beta.2 — 2026-08-30

- Adds an in-app Settings panel for configuring Google OAuth
  credentials, so Google sign-in and Drive backup work in the packaged
  `.dmg`/`.exe` without a terminal or `.env` file.

## v0.1.0-beta.1 — 2026-08-29

- First public beta: macOS (`.dmg`, arm64) and Windows (`.exe`, x64)
  installers, built and published via GitHub Actions.
