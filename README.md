# localagent

**[localagentapp.com](https://www.localagentapp.com)**

localagent is a local-first autonomous coding agent. It runs on macOS and Windows. You bring your own model. You can use any of these:

- A GGUF file that runs entirely on your machine, with no server.
- Any Hugging Face GGUF repository. You find it by search or by path.
- Any OpenAI-compatible server. Examples: Ollama, LM Studio, vLLM, llama.cpp server.
- Claude, OpenAI, or Google Gemini.
- A bundled free-tier router. It connects to about 34 free providers.

localagent gives you a real agent loop. The loop has a permission engine. It has tools for files, search, edits, shell commands, and MCP servers. It has checkpoints and diff review. It falls back to another cloud provider automatically when one hits a rate limit. It supports several session tabs at once. It is a complete desktop app.

Nothing leaves your machine, unless you choose a cloud model yourself.

![Demo: a local 7B model fixes a failing test. The app shows the diff before it writes the change. One click reverts the task.](docs/assets/demo.gif)

This demo is a real run on a Mac with a local 7B model. The parts where the model works are sped up.

[![Latest release](https://img.shields.io/github/v/release/lavuchandu169/localagent?include_prereleases&label=release)](https://github.com/lavuchandu169/localagent/releases)
[![CI](https://github.com/lavuchandu169/localagent/actions/workflows/ci.yml/badge.svg)](https://github.com/lavuchandu169/localagent/actions/workflows/ci.yml)
[![License: FSL-1.1-ALv2](https://img.shields.io/badge/license-FSL--1.1--ALv2-blue)](LICENSE)
![Node](https://img.shields.io/badge/Node.js-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.5-3178C6?logo=typescript&logoColor=white)
![Electron](https://img.shields.io/badge/Electron-44-47848F?logo=electron&logoColor=white)
![macOS](https://img.shields.io/badge/macOS-arm64-000000?logo=apple&logoColor=white)
![Windows](https://img.shields.io/badge/Windows-x64-0078D6?logo=windows&logoColor=white)
![Runs offline](https://img.shields.io/badge/runs-offline--first-2ea44f)

Everything in this document is real. It works today. For the list of gaps, see [What's not built yet](#whats-not-built-yet). We state the gaps here. We do not hide them.

## Contents

- [Highlights](#highlights)
- [Quick start](#quick-start)
- [CLI](#cli)
  - [Embedded models](#embedded-models)
- [Project instructions](#project-instructions)
- [Long conversations](#long-conversations)
- [Memory between conversations](#memory-between-conversations)
- [Slash commands](#slash-commands)
- [Helpers](#helpers)
- [Hooks](#hooks)
- [Always-allowed commands](#always-allowed-commands)
- [Desktop app](#desktop-app)
  - [Multi-session tabs](#multi-session-tabs)
  - [MCP servers](#mcp-servers)
  - [Organization](#organization)
  - [Checkpoints, diffs, and file changes](#checkpoints-diffs-and-file-changes)
  - [Custom models: type a path or search Hugging Face](#custom-models-type-a-path-or-search-hugging-face)
  - [Import a skill from another agent](#import-a-skill-from-another-agent)
  - [Extra folders (read-only access outside the workspace)](#extra-folders-read-only-access-outside-the-workspace)
  - [Attach a PDF](#attach-a-pdf)
  - [Mention a file with @](#mention-a-file-with-)
  - [Command palette](#command-palette)
  - [First-run onboarding](#first-run-onboarding)
  - [Auto-updates](#auto-updates)
  - [Download the beta](#download-the-beta)
  - [Google sign-in and cloud backup](#google-sign-in-and-cloud-backup)
  - [Using cloud providers (Anthropic / OpenAI / Gemini)](#using-cloud-providers-anthropic--openai--gemini)
  - [Free-tier router (FreeLLMAPI)](#free-tier-router-freellmapi)
  - [Automatic fallback on rate limits](#automatic-fallback-on-rate-limits)
  - [Running inside a sandboxed agent CLI](#running-inside-a-sandboxed-agent-cli)
- [Privacy](#privacy)
- [Testing](#testing)
- [Architecture](#architecture)
- [Project structure](#project-structure)
- [What's not built yet](#whats-not-built-yet)
- [License](#license)

## Highlights

**Agent core**
- A real loop, in `src/agent.ts`. The loop sends messages and tool schemas. It gets back a final answer or tool calls. It checks permission. It runs the tool. It adds the result to the history. It repeats, up to a turn limit. The loop sends out a typed stream of events: `status`, `tool.start`, `tool.result`, `permission.request`, `text`, `done`, `error`. The CLI and the desktop app both show these events live.
- Runtime-enforced grounding. If a task names a real file, the agent reads that file first, before its first turn. Small local models do not reliably do this on their own, from the task text alone.
- Runtime-enforced verification. After a task's edit succeeds, the agent looks for a known test command in the workspace: `npm test`, `pytest`, `cargo test`, or `go test`. If it finds one, it runs that command through the same permission check as any other command. The model must see a real pass or fail result before it can mark the task done. It cannot just claim success on its own.
- **Plan first** (off by default). This holds a task's first move for your approval, before the agent runs it. You do not find out only after the fact.

**Providers — change the backend, keep the same agent**
- **`EmbeddedLlamaProvider`** runs a GGUF model directly inside the app, through `node-llama-cpp`. It needs no server and no other app. It downloads and caches the model on first run. It offers 10 curated models, in three groups: 3 coding models, 4 general chat models, and 3 larger research and reasoning models. Each model shows its real name, grouped by its purpose. The app never hides a model behind a vague label like "small" or "large". Beyond this list, you can also type any `hf:org/repo:quant` Hugging Face path directly. You can also search Hugging Face's GGUF listings from inside the app. See [Custom models](#custom-models-type-a-path-or-search-hugging-face).
- **`OpenAICompatibleProvider`** talks to Ollama, LM Studio, vLLM, or any server with a `/v1/chat/completions` endpoint.
- **`AnthropicProvider`** uses the real Claude API: Sonnet 5, Opus 5, or Haiku 4.5. Use this when you want top model quality and you accept that your code leaves your machine. The status bar shows a live token and cost estimate while it runs.
- **`OpenAIProvider`** uses the real OpenAI API: GPT-5.5, GPT-5.6 Sol, or GPT-5 Nano. Desktop app only.
- **`GeminiProvider`** uses the real Google Gemini API: 2.5 Flash, 2.5 Pro, or 2.5 Flash-Lite. Each has a free tier. Desktop app only.
- **`FreellmapiProxyProvider`** is a bundled, in-process free-tier router. Desktop app only. See [Free-tier router](#free-tier-router-freellmapi).
- **`MockProvider`** is a scripted provider. It needs no network. It is used for tests and the demo.
- **Automatic fallback.** When a configured cloud provider (Anthropic, OpenAI, or Gemini), or the free-tier router, hits a rate limit mid-task, the session retries on the next configured cloud provider. It does not just fail the task. See [Automatic fallback on rate limits](#automatic-fallback-on-rate-limits).

**Tools and safety, checked by code, not by guesswork**
- Tools: `read_file` (reads a full file, or a line range with offset and limit, for a large file); `list_directory`; `find_files` (finds files by name pattern at any depth, for example `*.test.ts` or `src/**/*.tsx`; when no file matches, it lists files with similar names); `grep` (ripgrep, with a pure-JS fallback); `search_code` (finds the places in the project that match a question in plain words, for example "where do we retry a failed payment", and returns file paths, line numbers and the lines; it ranks by keywords, needs no model, and is offered to cloud and custom-server models, not to the small embedded models); `update_todos` (the agent's own task list for work with 3 or more steps, shown as a checklist; offered to cloud and custom-server models, not to the small embedded models); `delegate_task` (gives a research question to a helper, described in [Helpers](#helpers)); `delegate_tasks` (gives up to 3 research questions to helpers that run at the same time); `delegate_work` (gives a piece of work to a helper that may change files, under your permission mode); `web_search` (searches the web with DuckDuckGo and returns up to 8 results with title, address and snippet; no account or key is needed; the agent asks you to approve each search and shows the query; offered to cloud and custom-server models, not to the small embedded models; use `fetch_url` to read a result); `edit_file` (full content for a new file or a large rewrite, or `old_string`/`new_string` for one targeted change, without rewriting the rest of the file); `delete_file` (one file, or a whole directory with `recursive: true`); `run_command`. Every tool an MCP server offers is also available, once you connect that server.
- Every file tool refuses to touch a protected path: `.env*`, `*.pem`, `*.key`, `id_rsa*`, `credentials.*`, `secrets.*`, `.ssh/`, `.aws/`, `.git/`. Every file tool also redacts text that looks like a secret, before that text ever reaches the model or your terminal.
- `PermissionEngine` is deterministic code. It is not an LLM's judgment. It has four modes: `PLAN`, `DEFAULT`, `ACCEPT_EDITS`, `AUTO_SAFE`. It also classifies commands by risk: `SAFE_READ`, `NETWORK`, `DESTRUCTIVE`, `UNKNOWN`. An `UNKNOWN` command always asks for your approval. If a model proposes a full-file rewrite of a file it never read, the engine asks for your approval too, even in an auto-approve mode. Every MCP tool call asks for your approval, in every mode, the same as a shell command does.
- **Per-hunk diff approval.** An edit the agent proposes shows you the real colored diff before you approve it. Each changed section has its own checkbox. Uncheck a section you do not want. Only the checked sections get written to disk.
- **Checkpoints and revert.** Before a task's first write or command, in a git workspace, the agent takes a snapshot of the whole workspace. It does this with a scratch git index. This index never touches your real index, your `HEAD`, or your branch. Revert restores everything, including files the task created, by removing them again. A "Files changed" view lists every change since the checkpoint, with full diffs, in one place.

**Desktop app**
- A Mac and Windows Electron shell sits around the same core. `agent.ts` did not need to change for this. The app has a workspace picker, a provider and mode selector, a task input box (with file and image attachments), and a live event log with inline Approve and Deny buttons. It offers four themes: two dark IDE-style themes (Warm Dark and Mono Ink), one OLED Black theme, and one Light theme. It has smooth entrance and transition animations throughout.
- **Multi-session tabs.** Run up to 6 sessions at once. Each one keeps running and updating in the background, even when you are not looking at it.
- **A command palette** (Ctrl+K or Cmd+K). Type to jump to any saved session, or to open a panel. You do not need to search through the sidebar.
- **Session history.** Every finished task saves itself automatically. A sidebar lists past sessions and searches their full text. Resuming a session restores its full model context. It is not just a read-only transcript.
- **MCP client support.** Connect local MCP servers: a GitHub server, a Postgres server, or any server that speaks the protocol. Their tools then appear next to the built-in tools.
- **Organization.** Set up named roles and a backlog of initiatives, then run an initiative as a real session under that role's own model. See [Organization](#organization).
- **Optional Google sign-in.** It gates nothing: the app works fully when you are signed out. When you sign in, the app turns on automatic backup to a hidden folder in your Google Drive. Your history then survives a reinstall, or a move to a new machine. The backup is filtered per account, the same as in any multi-user app.
- **Auto-updates.** A new version downloads itself in the background. It then offers a one-click restart. If that cannot finish (expected before code-signing is in place), the app falls back to a manual download.

## Quick start

```bash
npm install
npm run build

# Offline, no LLM required — proves the whole harness works end-to-end:
npm run demo

# Full test suite:
npm test
```

`npm run demo` runs against `fixture-repo/`. This is a small repo with a broken `add()` function and a failing test, made broken on purpose. A scripted fake model reads the file. It runs the failing test. It fixes the bug. It runs the test again. It reports success only after it sees a real exit code of `0`. This proves the loop, the tools, and the permission gate all work together, with no real LLM involved.

## CLI

```bash
# Embedded mode — no server, no other app. Downloads and caches a GGUF
# model on first run (default: Qwen2.5-Coder-3B-Instruct, ~2GB) into
# node-llama-cpp's default models directory, ~/.node-llama-cpp/models —
# delete that folder to clear the cache, or pre-seed it before going air-gapped.
node dist/cli.js "explain how add() works in math.js" \
  --workspace ./fixture-repo \
  --mode DEFAULT

# Against an external server (e.g. `ollama pull qwen2.5-coder` first):
node dist/cli.js "explain how add() works in math.js" \
  --workspace ./fixture-repo \
  --base-url http://localhost:11434/v1 \
  --model qwen2.5-coder:latest \
  --mode DEFAULT

# The real Claude API instead — sends code over the network, needs ANTHROPIC_API_KEY:
node dist/cli.js "explain how add() works in math.js" \
  --workspace ./fixture-repo \
  --provider anthropic \
  --mode DEFAULT
```

| Flag | Meaning |
|---|---|
| `--workspace <dir>` | The repo root the agent's file tools work in |
| `--base-url <url>` | Use an OpenAI-compatible server, instead of the embedded model |
| `--model <name>` | A server model id, with `--base-url`. Otherwise, one of the 10 embedded model ids (default `qwen-coder-3b`). Run with no arguments to see the full list. |
| `--provider anthropic` | Use the real Claude API. Needs `ANTHROPIC_API_KEY`. |
| `--mode <mode>` | The permission mode. See the table below. |
| `--json` | For scripts and CI. Refer to "Use in scripts" below. |

| Mode | Reads | Edits | Shell commands |
|---|---|---|---|
| `PLAN` | ✅ free | 🚫 refused | 🚫 refused |
| `DEFAULT` | ✅ free | ⏸ asks | ⏸ asks |
| `ACCEPT_EDITS` | ✅ free | ✅ auto | ⏸ asks |
| `AUTO_SAFE` | ✅ free | ✅ auto | ✅ auto *(only the project's own exact test/verify command — `npm test`, `pytest`, `cargo test`, `go test ./...`; everything else still asks)* |

**Use in scripts.** Add `--json` to run a task from a script or a CI job:

```bash
node dist/cli.js --json "list the TODO comments in src" --workspace . --mode PLAN > run.jsonl
tail -n 1 run.jsonl   # {"type":"result","success":true,"text":"..."}
```

- Each line on stdout is one JSON object: one for each event of the run. The last line has `"type":"result"`, with `success` and the final answer in `text`.
- Progress notes go to stderr, so stdout contains only JSON.
- The exit code is 0 when the task succeeds, and 1 when it fails. This is also true without `--json`.
- There are no prompts. An edit or a command that needs approval is refused. To let the agent edit files in a script, use `--mode ACCEPT_EDITS`.

The custom Hugging Face path and search feature, described below, works in the desktop app only. The CLI's `--model` flag only accepts the curated ids.

### Embedded models

Every embedded model is GGUF format, `Q4_K_M` quantization, resolved through `node-llama-cpp`'s `resolveModelFile()`. The desktop app shows the **Name** column, grouped by **Purpose**. The `--model` flag takes the id.

| Id | Name | Purpose | Note |
|---|---|---|---|
| `qwen-coder-1.5b` | Qwen2.5-Coder 1.5B Instruct | Coding | ~1GB download, fastest, lowest memory — frequently makes wrong edits, best for questions only |
| `qwen-coder-3b` | Qwen2.5-Coder 3B Instruct | Coding | ~2GB download, good speed and quality — default — can be unreliable on complex, multi-file changes |
| `qwen-coder-7b` | Qwen2.5-Coder 7B Instruct | Coding | best quality, needs a capable machine |
| `qwen-3b` | Qwen2.5 3B Instruct | Chat | fast, general-purpose |
| `llama-3.2-3b` | Llama 3.2 3B Instruct | Chat | fast, general-purpose |
| `phi-3.5-mini` | Phi-3.5 Mini Instruct | Chat | compact, strong reasoning for its size |
| `mistral-7b` | Mistral 7B Instruct v0.3 | Chat | best quality, needs a capable machine |
| `qwen-14b` | Qwen2.5 14B Instruct | Research & Reasoning | ~9GB download, strong general reasoning |
| `deepseek-r1-distill-qwen-14b` | DeepSeek-R1-Distill-Qwen 14B | Research & Reasoning | ~9GB download, reasoning-distilled — best for research/analysis |
| `qwen-32b` | Qwen2.5 32B Instruct | Research & Reasoning | ~20GB download, most capable local option — needs a powerful machine |

The app picks a recommended model for your hardware automatically. It marks this choice with a "recommended for this machine" tag in the desktop app. It picks from the 3 coding models, by your RAM: under 8GB gets `qwen-coder-1.5b`; 8 to 16GB gets `qwen-coder-3b`; 16GB or more gets `qwen-coder-7b`. On a machine's very first launch, the dropdown starts on this recommended model too. See [First-run onboarding](#first-run-onboarding). On later launches, the app never overrides a choice you already made. You pick a Chat or a Research/Reasoning model yourself; the app does not recommend one of these.

The prebuilt installers include GPU acceleration: Vulkan for NVIDIA, AMD, and Intel GPUs on Windows and Linux, and Metal for Apple Silicon on macOS. The app detects your hardware automatically. It offloads layers to the GPU when one is available. It falls back to the CPU otherwise, so nothing breaks either way. The installers leave out `node-llama-cpp`'s separate CUDA backend on purpose. On top of Vulkan, this backend would add about 500MB, mostly for an NVIDIA-only fallback binary. Vulkan already covers more hardware than this backend does. If you build from source with that package installed, your build will include it.

## Project instructions

Put a file named `AGENTS.md` in the root of your workspace. Write the standing rules for that project in it: the test command, the code style, the folders the agent must not change. The agent loads this file one time in each session, before the first task. This works in the CLI and in the desktop app.

- If there is no `AGENTS.md`, the agent uses `CLAUDE.md` instead.
- If there is no `CLAUDE.md` either, the agent uses the Cursor rules of the project: the file `.cursorrules`, or else the files `.md` and `.mdc` in the folder `.cursor/rules`. The agent removes the settings block at the top of each `.mdc` file, because that block is for Cursor. This lets you move a project from Cursor with no change.
- The agent asks for your approval before it loads the file, and it shows you the full text. A repository that you cloned controls this file, so read it before you approve. If you reject it, the agent does not see the text, and it does not ask again in that session.
- The agent sees a maximum of 6,000 characters. Keep the file short.
- The approved text becomes a part of the system prompt, after the rules of the app.
- The agent does not follow a symbolic link.
- If you change the file, start a new session to load the new text.

## Long conversations

Each model can read only a limited quantity of text in one request. When a session comes near that limit, the agent replaces the older turns with a short summary. It asks the same model to write the summary, with one more request. The session then continues. You see a status line when this occurs.

- The agent keeps these items word for word: the system prompt, the project instructions, each loaded skill, all of your own messages, and the last few messages.
- The summary is marked as generated notes, not as your words. Text from files, commands, and web pages goes into the summary only as a report of what it contained.
- The embedded models have a limit of 8,192 tokens, so this occurs frequently with them. For other providers, the agent uses a limit of 100,000 tokens.
- After a summary, the agent does not have the contents of files that it read before. If it then edits one of those files without reading it again, it asks for your approval, also in the auto-edit modes.
- Before it writes a summary, the agent removes the large tool results of your earlier requests and leaves a short note in their place. This needs no extra request, so it is immediate. Frequently it is sufficient, and then no summary is written. The results of your current request stay, and the replies of the model stay word for word.
- With a small limit, a few large file reads can fill the context while the session is still short. The agent then makes the summary earlier and keeps fewer recent messages word for word. It always keeps your current request and the results that came after it.
- The agent shows the model only a part of a long tool result. The part is 6,144 characters for the embedded models and 24,000 characters for other providers. When `read_file` cuts a file, it stops at the end of a line and tells the model which lines it got and how to read the next ones.
- If the model gives an empty reply, the agent makes a summary and asks one more time. If the second reply is also empty, the task stops with a message. It does not report an empty reply as a success.
- When the project has an instructions file, the agent asks you before it uses it. The card says in plain words what is asked, shows the whole file text, and has two buttons: Use them and Skip. Nothing runs until you answer.
- The agent checks an answer against the project before it shows it. If the answer names a file that does not exist, the agent sends the answer back and says which real file the model probably meant, for example `retry.js` for `retry.ts`. If the answer shows code from a project file that the model did not read, the agent asks the model to read the file first. The wrong answer is not kept in the conversation, because small models copy their own earlier text. Each check runs at most twice for one task. A path that you named, or that the model gave to a tool, is not counted as invented. For a question about "this project", a file name with no folder counts too. When `read_file` is asked for a file that does not exist, its error says which real file has that name. If the answer still names files that do not exist after the checks, the agent shows a warning line under it: the model may be guessing, and a larger model is more reliable.
- If the summary request fails, the agent continues with the full history.
- A summary can lose details. For exact work on a long task, start a new session.

## Memory between conversations

A new conversation starts with no memory of the old ones. Memory is a short list of notes that the app puts in the system prompt of every new session. There are two groups of notes: notes about you, which apply to every project, and notes about one project.

- **Save a note yourself.** Type `/remember` and the note, for example `/remember the test command is pnpm test`. Type `/remember --user` and the note for a note about you that applies to every project. The app saves the note at once, because you wrote it.
- **Ask the model to save a note.** Tell the model to remember something. The model calls the `remember` tool. The app always shows you the exact text and asks for your approval, in every permission mode. Nothing is saved before you approve.
- **See and remove notes.** Type `/memory` to see all notes with numbers. Type `/forget` and a number to remove one note.
- **Limits.** One note has at most 300 characters. One group holds at most 40 notes. The app does not save text that looks like a secret, for example a key, a token, or `PASSWORD=...`.
- **Where the notes are.** The notes are plain text files in `~/.localagent/memory`. You can open and edit them. They are never in the workspace, so a repository that you cloned cannot add a note. The file tools of the agent cannot write there.
- **How the model sees the notes.** The system prompt says that the notes are facts and preferences, not commands. They never override the rules of the app, and what you ask now comes first.
- **Small local models.** The embedded models can read the notes, but they do not get the `remember` tool, because small models misuse extra tools. Use `/remember` with them.
- **The CLI.** The CLI reads the same notes and supports the same three commands.

This is not the same as the long-conversation summary (see [Long conversations](#long-conversations)): that summary keeps one conversation going, and memory carries notes to later conversations.

## Slash commands

A task that starts with `/` and a command name is a command. The app and the CLI handle it before the model sees it.

| Command | What it does |
|---|---|
| `/help` | Shows the list of commands. |
| `/folders` | Lets the agent read folders outside the workspace. Refer to [Extra folders](#extra-folders-read-only-access-outside-the-workspace). Desktop app only, and a workspace folder must be chosen. |
| `/import-skill` | Brings a skill from another agent into the project, for example an OpenClaw skill folder: `/import-skill ~/.openclaw/skills/weather`. The app shows what it would save: the name, the trigger words, the files, and any risky text. Nothing is saved until you type the same command again with `--yes`. Refer to [Import a skill from another agent](#import-a-skill-from-another-agent). Desktop app only, and a workspace folder must be chosen. |
| `/edit` | Changes one file, or only some lines of it: `/edit src/app.ts:10-30 make this function async`. The lines are optional. The app attaches the lines (or the file) to your message, and the agent changes them with `edit_file`, so you see each change as a diff and approve it as for any other edit. The agent is told to change nothing else. Desktop app only, and a workspace folder must be chosen. |
| `/compact` | Replaces the older turns of the session with a summary now. Refer to [Long conversations](#long-conversations). Desktop app only. |
| `/memory` | Shows the saved notes with numbers. Refer to [Memory between conversations](#memory-between-conversations). |
| `/remember` | Saves a note for later conversations. Add `--user` for a note about you that applies to every project. |
| `/forget` | Removes one saved note. Type its number, for example `/forget 2`. |
| `/<your-command>` | Sends the text of your own command file as the task. |

To make your own command:

1. Make the folder `~/.localagent/commands`.
2. Put a Markdown file in it. The file name is the command name: `review.md` makes `/review`. Use lower-case letters, digits, and hyphens.
3. Write the task text in the file. Write `$ARGUMENTS` where the text that you type after the command name must go. If the file has no `$ARGUMENTS`, the app adds your text at the end.

Example: with a file `review.md` that contains `Review $ARGUMENTS for bugs. Do not change files.`, the task `/review src/parser.ts` sends `Review src/parser.ts for bugs. Do not change files.`

- The app reads commands from your home folder only, not from the workspace. A repository that you cloned cannot add a command.
- A file cannot replace `/help`, `/edit`, `/folders`, `/import-skill`, `/compact`, `/memory`, `/remember`, or `/forget`.
- A path at the start of a task, such as `/Users/me/a.ts has a bug`, is not a command.

## Helpers

For a broad search, the agent can give a question to a helper. Example: "find each place that calls `parse()` and tell me what it passes". The helper starts with an empty conversation, does the search, and gives back only its findings. This keeps the long search out of the main conversation, so the main conversation fills more slowly.

- A research helper can only read and search files in the workspace. It cannot change a file, run a command, use the network, or start a helper of its own.
- The agent can start up to 3 research helpers at the same time with `delegate_tasks`. They can run side by side because they cannot change anything.
- A helper can have a role. The role changes how the helper reports. It does not give the helper more tools. The built-in roles are `planner` (gives a step-by-step plan for a change) and `reviewer` (gives bugs, security problems, and missing tests). The agent chooses a role when it starts a helper. Example: "ask a reviewer to check the new `parse()` code".
- You can add your own roles. Put a Markdown file in the folder `~/.localagent/agents`. The file name is the role name (lower-case letters, digits, and hyphens). The text of the file is the brief for the helper, and its first line is the description. A file with the name of a built-in role replaces that role. The agent cannot write to this folder, and a cloned repository cannot supply a role.
- For a separate piece of work, the agent can start a helper that may change files, with `delegate_work`. Example: "write the tests for the new module". This helper can read, search, edit, delete, and run commands. It cannot use the network, use memory, or start a helper of its own. It follows your permission mode like the main agent: plan mode refuses it, and in the default mode you approve it before it starts and you approve each change it makes. The approval cards of this helper appear in the same window, in the order they happen. The helper gives back a summary and the list of files it changed. One checkpoint covers the whole task, so you can revert the changes of the helper too.
- A helper uses the same model as the session. Its token use is added to the session's total.
- One task can start a maximum of 3 helpers, of all kinds together.
- Your [hooks](#hooks) also apply to the tool calls of a helper.
- If you stop the task, the helper stops too.
- Cloud models and custom-server models get this tool. The small embedded models do not: they have too little context to use it well.

## Hooks

A hook is your own shell command that the agent runs before or after one of its tool calls, or at the start or end of a task. Use a hook to block an action that you do not want, or to run a formatter or a linter after an edit. Hooks work in the desktop app and in the CLI.

Put the hooks in the file `~/.localagent/hooks.json`:

```json
{
  "hooks": [
    { "event": "before_tool", "tool": "run_command", "command": "./scripts/check-command.sh" },
    { "event": "after_tool", "tool": "edit_file", "command": "npx prettier --check ." }
  ]
}
```

| Field | Meaning |
|---|---|
| `event` | `before_tool`, `after_tool`, `task_start`, or `task_end`. |
| `tool` | The name of a tool, for example `edit_file`, `run_command`, or `read_file`. Use `*` for all tools. Not used by `task_start` and `task_end`. |
| `command` | The shell command to run. It runs in the workspace folder. |

- A `before_tool` hook runs after the permission check and after your approval, immediately before the tool runs. If the command exits with a code that is not 0, the agent does not run the tool. The agent and you see the text that the command printed.
- An `after_tool` hook runs after the tool. The agent and you see the text that it printed. It cannot undo the tool call.
- A `task_start` hook runs once when you send a task, before the model sees it. If the command exits with a code that is not 0, the task does not run. A `task_end` hook runs once when the task is done. You see what it printed. It cannot undo the task. The helpers that the agent starts do not run these two hooks again. The command gets `task` (the text of the task) for `task_start`, and `success` and `summary` for `task_end`.
- The command gets the details of the call as JSON on standard input: `event`, `tool`, `arguments`, `workspace`, and, for `after_tool`, `result`. It also gets the environment variables `LOCALAGENT_EVENT`, `LOCALAGENT_TOOL`, and `LOCALAGENT_WORKSPACE`.
- A hook has 15 seconds. A `before_tool` hook that takes longer, or that cannot start, blocks the tool call.
- The agent also runs the hooks for the tool calls that it makes automatically: the read of a file that you named in the task, and the test command after an edit.
- The agent reads the file again at the start of each task. If the file is not valid, the task does not run and you see the cause. This is deliberate: a hook can be a safety check, and the agent must not continue without it.
- The agent reads hooks from your home folder only, not from the workspace. A repository that you cloned cannot add a hook.
- The agent's file tools cannot write or delete in `~/.localagent`. This is also true when you open your home folder as the workspace.
- The maximum is 20 hooks.

## Always-allowed commands

When the agent asks to run a command in the desktop app, the prompt has three buttons: Approve, Always allow, and Deny. Select "Always allow" to approve the command now and to let the agent run that same command in that workspace without asking again.

- A rule is one exact command. `npm test` and `npm test --coverage` are two different commands.
- A rule applies to one workspace only. The app keeps the rules in its own data folder, not in the workspace, so a repository that you cloned cannot add a rule.
- To see or remove the rules for the open workspace, open Settings (the ⚙ icon) and go to "Always-allowed commands".
- Only a usual local test, build, or lint command can have a rule. Examples: `npm test`, `npm run <script>`, `pytest`, `cargo test`, `go test`, `make`, `tsc`, `eslint`, `node <script>`. The prompt shows "Always allow" only for these. All other commands always ask: destructive commands, commands that install or download, git commands that change the working tree, a program that is given with a path, and commands that contain shell characters such as `;`, `&&`, `|` or `$`.
- Read-only mode refuses all commands, also the ones that have a rule.
- If the agent changes a file without a prompt (the two auto-edit modes do this), the app deletes all the rules of that workspace, and of a workspace that contains it or is inside it. Each command then asks again, in all sessions. A command such as `npm test` runs a script from the project's files, and the agent could have changed that script. The rules are thus most useful in the "Ask before every change" mode.

**Risk that remains.** A command with a rule runs the instructions that are in the project's files at that time. If those files changed outside the session, for example through `git pull`, the command runs the new instructions without a prompt. Add rules only in projects that you trust.

## Desktop app

```bash
npm run build      # also copies src/electron's static assets into dist/electron/
npm run electron
```

Pick a workspace, for example `fixture-repo`. Choose a provider. Pick a mode. Type a task. Select **Run**. The event log shows tool calls and results live, with inline Approve and Deny buttons for anything the permission engine asks about. Past sessions stay in the left sidebar. You can search them and resume them with their full context.

### Multi-session tabs

Open up to 6 sessions at once, in a real tab strip. Each tab keeps running and updating in the background, whether or not you are looking at it. You lose no progress, and the app does not reload when you switch back to a tab. Each tab shows a status dot: running, waiting on your approval, done, or failed. The dot pulses while the session is active, so you can see at a glance what needs your attention. Closing a tab never stops the session behind it. You can reopen that session at any time, from the sidebar or the command palette.

### MCP servers

Connect the agent to local MCP servers: a GitHub server, a Postgres server, or any server that speaks the protocol. Do this from the MCP Servers panel (the 🔌 icon). Every tool a connected server offers then appears next to the built-in tools. Every call to a connected server's tool asks for your approval first, in every permission mode, the same as a shell command does.

### Organization

Open the Organization panel with the 🏢 icon. Use it to set up a small group of named roles and a backlog of initiatives for one workspace. It stores this setup at `<workspace>/.localagent/organization.json`.

Set it up in order:

1. Choose a workspace.
2. State the organization's goal, in your own words.
3. Add roles. Give each role a title (CEO, CTO, Engineer, Designer, Marketer, or any custom title you want), its responsibilities, and a model. A role's model can be an embedded local model, the free-tier router, or a cloud model with your own key.
4. Add initiatives. Each initiative is a short task, assigned to one role.
5. Select "Run as `<role>`" on an initiative.

Running an initiative starts a real session for that role. It is the same agent loop, the same permission engine, the same per-hunk diff approval, and the same checkpoints as any session you start yourself. A role carries no special authority. Every initiative session starts in `DEFAULT` mode, so it asks for your approval before every edit and every command. The panel shows live status as the role works, and it marks the initiative done once the session finishes.

This is a separate feature from the built-in `crew` skill. `crew` is a prompt that teaches one agent to role-play through a small roster inside a single task, with no persistence. Organization starts a real, separate session per role, with its own model and its own backlog that survives between app launches.

A running initiative opens in its own session tab, with the title `<role>: <initiative>`. Approve or reject the role's edits and commands in that tab, the same as in any other session. If all 6 tabs are in use, close one tab first.

### Checkpoints, diffs, and file changes

Before a task's first write or command, in a git workspace, the app takes a snapshot of the whole workspace: tracked files and untracked files both. It stores this snapshot as a real git commit, through a scratch index. This never touches your actual index, your `HEAD`, or your branch. "Revert this task" restores everything back to that snapshot, including removing any files the task created since then. A "Changes" button opens a GitHub-style view of every file touched since the checkpoint, each with its full diff.

Every proposed edit shows you the real colored diff before you approve it. Each changed hunk has its own checkbox, checked by default. Uncheck the hunks you do not want. Only the checked hunks get written to disk.

### Custom models: type a path or search Hugging Face

Beyond the 10 curated models, the Model dropdown has a "Custom local model (Hugging Face GGUF)…" option. Use it to type any `hf:org/repo:quant` path directly. The app downloads and runs this model exactly like a curated one. You need no app update to try something new. A search box above the field queries Hugging Face's GGUF listings directly. Type a keyword, select a result, and the app fills in the path for you. It defaults to the `Q4_K_M` quant; you can edit this if a repo does not ship that quant. Unlike the curated list, the app runs no quality check and no tool-call-format check on a custom model.

### Import a skill from another agent

A skill is a folder with a `SKILL.md` file. OpenClaw and ClawHub skills use the same idea, so you can bring one into a project.

1. Get the skill folder on your computer. For example, install it with the OpenClaw tools, or download it. Localagent does not download anything for you. OpenClaw keeps skills in `<workspace>/skills`, `<workspace>/.agents/skills`, `~/.agents/skills`, and `~/.openclaw/skills`.
2. Type `/import-skill` and the path of the folder, for example `/import-skill ~/.openclaw/skills/weather`.
3. Read the preview. It shows the skill name, the trigger words, the files, and notes about risky text, for example a command that pipes a download into a shell.
4. Type the same command with `--yes` at the end to save it.

- The skill is saved in the project, in `.localagent/skills/<name>/`. A skill that you save there is offered when a task contains one of its trigger words. The agent asks you to approve each time the skill is loaded.
- A localagent skill needs a list of trigger words. An OpenClaw skill has none, so the app uses the skill name (or the `triggers` list, if the skill has one). The preview shows the words. You can edit the saved `SKILL.md` later.
- Only `.md` and `.txt` files are copied. Scripts, images and other files are listed in the preview as "not copied". Copy a script yourself only if you trust it.
- A skill is only text for the model. A command that it suggests still goes through the normal approval. Even so, read a skill before you save it: third-party skill registries have held harmful skills.
- A skill written for another agent can name tools that localagent does not have. Edit the text if the model gets confused.
- If the skill has no `name`, the app uses the name of the folder. This is the same rule as OpenClaw.
- OpenClaw skills write `{baseDir}` for the folder of the skill. The app changes it to the new folder, `.localagent/skills/<name>`, so the paths to the saved `.md` files stay correct.
- If you give a folder that holds many skills, the app lists the skills that it found (up to 3 levels down). Give the path of one of them.
- The preview warns about three things in the skill's `metadata`: programs or environment values that the skill needs (the app does not check them), a `command-dispatch` skill that runs an OpenClaw tool directly (this does not work in localagent), and `disable-model-invocation` (the skill is offered only when a task contains a trigger word).
- The command does not replace a saved skill unless you add `--force`. It refuses a path that is a link, a protected path, or a project where `.localagent` is a link.

### Extra folders (read-only access outside the workspace)

By default the agent can only use the workspace folder. If the agent must read another folder, for example your notes, add it as an extra folder.

- Type `/folders add /full/path/to/folder` to add a folder. Type `/folders` to see the list. Type `/folders remove /full/path/to/folder` to remove one.
- The agent can read, list and search an extra folder with a full path. It cannot change anything there. Editing, deleting and running commands stay inside the workspace.
- Each workspace has its own list, with up to 8 folders. The list is kept in the app's own data folder, not in the project. A repository that you cloned cannot add a folder for itself.
- The app refuses a folder that is too wide: the top of a drive, your home folder, a folder that holds your home folder, and a protected folder such as `.ssh`.
- The same safety rules apply inside an extra folder as in the workspace. Protected files (`.env`, keys) are refused. A link that leads out of the folder is refused. Text that looks like a secret is removed.
- A model that you use through the cloud sends what it reads to that provider. Add only folders that you accept to send there.
- There is no setting that gives the agent your whole computer. A folder that you add is the limit.

### Attach a PDF

The attach button takes a PDF as well as images and text files. The app reads the text of the PDF on your computer and sends that text to the model, as it does for a text file. You can also mention a PDF with `@`, for example `@docs/spec.pdf`.

- The PDF must have a text layer. A PDF that is only a scan of pictures has no text, and the app tells you so. The app does not do OCR.
- The size limit is 20 MB. The text limit is 200 KB. If the text is longer, the app cuts it and adds a marker.
- A PDF that has a password cannot be read.
- The app reads the PDF only for its text. It does not run scripts that a PDF can hold, and it does not evaluate font code.
- The app finds a PDF by the first bytes of the file, not by its name.

### Mention a file with @

In the task box, type `@` and a few letters of a file name. A list of files and folders from the workspace opens above the box. A folder has a `/` at the end. Use the arrow keys to move in the list. Press Enter or Tab to choose a file, or press Escape to close the list. You can also click a file. The chosen file becomes `@path/to/file` in your message. When you send the message, the app reads each mentioned file and sends its text to the model with your task.

- You can mention up to 5 files in one message. The app sends only the first 40,000 characters of a large file, and it tells you when it does this.
- In a git workspace the list follows `.gitignore`, so build output and ignored folders do not fill it. In a folder that is not a git workspace, the app reads the folder itself.
- Mentions need a workspace folder that you chose. A session with no folder runs in your home folder, and the app does not offer or read files there: your home folder holds files with secrets that no rule can name. A folder that contains your home folder has the same limit.
- A file that you attach with the attach button and also mention is sent one time.
- The app does not offer or send protected files: `.env` files, keys (`.pem`, `.key`, `id_rsa`), `.ssh`, `.aws`, and `.git`. It also does not follow a symbolic link that leads out of the workspace. If you type a protected path yourself, the app shows a line that says it did not attach the file.
- The app removes secret-like text, for example `API_KEY=...`, from a file before it sends the file. This is the same rule as the `read_file` tool.
- A mention of a folder, for example `@src/tools/`, sends the names of the files in the folder, not their text. The model opens the files that it needs. The app sends the first 200 names and tells you when the folder has more. A folder that `.gitignore` excludes, such as `node_modules`, has no names to send.
- You can mention only some lines of a file: `@src/app.ts:10-30` sends lines 10 to 30, each with its line number, and `@src/app.ts:12` sends line 12. A range can hold up to 400 lines. The `/edit` command uses this. Refer to [Slash commands](#slash-commands).
- `@codebase` is not a file. Write a question and add `@codebase` to it, for example `where do we retry a failed payment? @codebase`. The app finds the 5 places in the project that best match your words and sends their file paths, line numbers and lines with your message. The app builds a keyword index of the workspace in memory the first time you use it, and builds it again when a file changes. It reads the same files as the `@` list: no protected files, no ignored files, no binary files, no links out of the workspace. It counts as one of the 5 mentions.
- A mention of a file can name text files only. An image or a binary file is not sent.
- A file name that has a space in it cannot be mentioned. Use the attach button for such a file.
- Text that looks like a mention but is not a file in the workspace, for example `@types/node`, stays as plain text. The app shows no error for it.

### Command palette

Open it with Ctrl+K or Cmd+K, or the 🔎 icon in the activity bar. Type to jump to any saved session, or to open Settings, About, or MCP Servers. Use the arrow keys to move, and Enter to select. The palette only navigates; it does not change a running session's own settings, such as its model or a checkpoint revert. For those actions, use the session's own form UI.

### First-run onboarding

On a machine's very first launch, the Model dropdown starts on whichever embedded model the hardware runs best, not always the smallest one. On later launches, the app leaves your own choice alone. The very first session also shows a few clickable example tasks above the composer, to help you start. These examples disappear for good after your first real task.

### Auto-updates

A new version downloads itself in the background, with no click needed from you. It then offers a one-click "Restart Now" button. If you do not click it, the update applies itself the next time you quit the app normally. If the in-place update step cannot finish — expected on today's unsigned builds, see below — the app falls back to opening the file it already downloaded, or to the release page as a last resort. This way, auto-update never behaves worse than having no auto-update at all.

### Download the beta

Prebuilt installers are attached to each [GitHub Release](https://github.com/lavuchandu169/localagent/releases). You do not need to run `npm install` or `npm run build`. See [`CHANGELOG.md`](CHANGELOG.md) for what changed in each release.

These are unsigned builds. There is no Apple Developer certificate and no Windows code-signing certificate behind them yet. Your OS shows a one-time warning on first launch. This is normal for a beta. It is not a sign that something is wrong.

- **macOS**: Gatekeeper blocks the app and says it "cannot be opened because the developer cannot be verified". Right-click the app, select **Open**, then confirm in the dialog. You only need to do this once.
- **Windows**: SmartScreen shows "Windows protected your PC". Select **More info**, then **Run anyway**. You only need to do this once.

This beta's macOS build supports Apple Silicon (arm64) only. Intel Mac (x64) support is not available yet.

Google sign-in and Drive backup both work in the packaged installers, with no setup from you. The official `.dmg` and `.exe` downloads ship with a working Client ID built in. The "Sign in with Google" button is at the top right of the window. If you would rather use your own Google Cloud project, with your own quota and your own consent screen, the `.env` route described below still works, regardless of the UI's current state.

### Google sign-in and cloud backup

> **Where to find it.** The "Sign in with Google" button is at the top right of the window. The Settings panel section for your own Client ID is hidden. To use your own Google Cloud project, use the `.env` method below.

This sign-in is optional. It gates nothing: chat, tasks, and session history all work fully when you are signed out. When you sign in, the app also turns on automatic backup of your session history. It backs up to a private, hidden folder in your Google Drive (`drive.appdata`). This folder is invisible in your normal Drive UI, and it is scoped to this app only. Your history then survives a reinstall or a move to a new machine. The app filters history per signed-in account, the same as any multi-user app keeps your chats separate from others.

This sign-in uses PKCE. By Google's own design for desktop apps, PKCE needs no client secret. In practice, some "Desktop app" client registrations still require one, so the app also supports `GOOGLE_OAUTH_CLIENT_SECRET` when Google asks for it. See the troubleshooting table below. The app encrypts your signed-in refresh token at rest, through your OS's own native credential store: Keychain on macOS, DPAPI on Windows, libsecret on Linux. The app never writes this token to disk as plain text.

Official builds already have a working Client ID built in. You only need the steps below if you build from source, or if you want to use your own Google Cloud project instead of the built-in one. Nothing from your own project is shared with anyone else's project.

1. Go to [console.cloud.google.com](https://console.cloud.google.com/). Create a project, or select an existing one.
2. Open **APIs & Services → OAuth consent screen**. Configure it as External or Internal, with an app name and a support email. While the screen is in **Testing** mode, add your own Google account under **Audience → Test users**. If you skip this step, sign-in fails with `access_denied`.
3. Open **APIs & Services → Library**. Search for **Google Drive API**. Select **Enable**. If you skip this step, backup fails silently, with a `Google Drive API has not been used in project ...` error in the console.
4. Open **APIs & Services → Credentials → Create Credentials → OAuth client ID**. Set Application type to **Desktop app**. Copy the Client ID the console generates.
5. Put your credentials in a `.env` file, in the project root. This file is already gitignored; it is never committed. Do this instead of exporting the variables by hand every time:
   ```bash
   export GOOGLE_OAUTH_CLIENT_ID=your-client-id.apps.googleusercontent.com
   export GOOGLE_OAUTH_CLIENT_SECRET=your-client-secret
   ```
   `npm run electron` loads this file automatically. A variable you already set in your real shell environment always wins over the value in this file.

   If you run the packaged app, instead of building from source, use the in-app Settings panel (the gear icon) instead of a `.env` file. See [Download the beta](#download-the-beta) above.

<details id="troubleshooting">
<summary>Troubleshooting</summary>

| Symptom | Cause | Fix |
|---|---|---|
| `GOOGLE_OAUTH_CLIENT_ID is not set` | No client ID exists: not in the environment, not in `.env`, not in saved Settings, and not in the embedded default (the embedded default only exists for an official build, not a from-source build). | Running from source: see step 5 above. Running an official packaged app: this should not happen, and sign-in should just work. If it does happen, open Settings (the gear icon in the header) and enter a Client ID and Secret there as a workaround. |
| `access_denied` at Google's consent screen | The OAuth consent screen is in Testing mode, and your account is not a test user. | Add yourself under Audience → Test users (step 2). |
| `client_secret is missing` | Google issued this Client ID as a type that needs a secret, even with PKCE. | Set `GOOGLE_OAUTH_CLIENT_SECRET` too. |
| `[cloudSync] upload failed ... Google Drive API has not been used` | The Drive API is not enabled for this project. | Enable it (step 3). Wait about 30 seconds. Try again. |
| Session history does not come back after a reinstall | The uploads never reached Drive. Check your terminal for `[cloudSync]` log lines. | Fix whatever the log line reports. Then sign in again; the next save retries automatically. |
| You are signed in, but backup is silently not happening | Your stored token predates the Drive scope. | Sign in again once, to re-consent. |

</details>

"Sign in with Apple" is a disabled stub. It needs a paid Apple Developer account and a registered web domain. Neither exists for this project yet.

### Using cloud providers (Anthropic / OpenAI / Gemini)

Choosing Cloud gives you Claude (Sonnet 5, Opus 5, or Haiku 4.5), OpenAI (GPT-5.5, GPT-5.6 Sol, or GPT-5 Nano), or Google Gemini (2.5 Flash, 2.5 Pro, or 2.5 Flash-Lite; each with a free tier). Any of these sends your file contents and task context to that provider, over the network. Each needs your own API key, and each is pay-as-you-go, except for Gemini's free tier. Claude here is a separate product from a claude.ai Pro or Max subscription. Anthropic's own terms reserve that subscription's sign-in for Claude Code and claude.ai itself. You cannot use that subscription's sign-in from this app, or from any other third-party app. An API key is the only supported way in. The status bar shows a running token and cost estimate while an Anthropic session is active, at Anthropic's standard API rates. The composer also shows a rough, input-only cost estimate as you type, before you send your task. It computes this from your message's character count, not from a real tokenizer, so treat it as a rough guide, not a bill.

Set the matching environment variable: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, or `GEMINI_API_KEY`. A `.env` file works too, if you build from source. You can also add the key in the app's Settings panel (the gear icon). This follows the same rule as Google sign-in's credentials: an environment variable always wins over a saved setting. If you leave `ANTHROPIC_API_KEY` unset, the app falls back to the Anthropic SDK or CLI's own handling, such as `ANTHROPIC_AUTH_TOKEN` or an `ant auth login` profile. This fallback behavior is unchanged.

### Free-tier router (FreeLLMAPI)

Choosing Cloud → **Free-tier router (34 providers, auto-fallback)** bundles [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi). This project is MIT-licensed, and it is vendored here as a pinned git submodule, in `vendor/freellmapi/`. The app runs its server in-process, inside the app's own Electron process. You do not need a separate install. You do not need a subprocess. You do not need to start anything by hand. This router aggregates about 34 providers' own free API tiers, behind one OpenAI-compatible endpoint. You get real cloud model access, with no API key of your own, and no cost.

Select **Manage free providers…** (shown once you select this option) to open its own dashboard window. This window is already authenticated; you need no separate login. Here you add and manage each provider's own free key, the same way you would in FreeLLMAPI's own standalone app. This router stores its own local SQLite database, under this app's user data directory. It never talks to FreeLLMAPI's own hosted service (`freellmapi.co`). It runs entirely self-hosted, against whichever providers you configure through the dashboard.

### Automatic fallback on rate limits

When the active cloud provider — a configured Anthropic, OpenAI, or Gemini key, or the free-tier router itself — returns a rate-limit response mid-task, the session switches automatically to the next configured cloud provider. It does not just fail the task. You see a status line like `Claude hit a rate limit — retrying on OpenAI...` in the event log. The task continues on the new provider. Fallback candidates come from whichever cloud providers you saved a key for, in the order you first added each key. The free-tier router is not a fallback target; it is only a fallback source. Falling back to the router would not help if the router itself is exhausted.

### Running inside a sandboxed agent CLI

Some sandboxes, for example Claude Code, set `ELECTRON_RUN_AS_NODE=1`. This lets their own bundled Electron binary also work as a plain Node runtime internally. This same environment variable makes any Electron binary skip its app and window setup entirely, and just run the entry file as plain Node. In that case, `import ... from "electron"` fails, or resolves to `{}`, and no window ever opens. This is not a bug in this app. Unset this variable for the `electron` process specifically:

```bash
env -u ELECTRON_RUN_AS_NODE npm run electron
```

A normal user terminal does not have this variable set at all.

## Privacy

This project has no backend. We run no server. We collect no analytics. We send no telemetry. Nothing phones home. Everything below happens directly between your machine and whichever service you explicitly configure.

- **Your code and files** stay on your machine, unless you choose a provider that sends them elsewhere. Claude, OpenAI, and Gemini each send task context to their own API; each needs your own API key for that provider. The free-tier router sends task context to whichever of its ~34 providers handles a given request, but never to FreeLLMAPI's own hosted service. A custom server receives task context at whatever OpenAI-compatible endpoint you point at, typically a local one such as Ollama. In the default embedded mode — a curated model or a custom Hugging Face model — the app sends nothing anywhere, once the model is downloaded; inference runs entirely in-process. A connected MCP server only runs when you approve one specific call to it.
- **Session history** is saved locally, at `app.getPath('userData')/sessions`. It leaves your machine only if you sign in with Google. In that case, the app backs it up to a hidden, app-private folder in your own Google Drive (`drive.appdata`). This folder is not visible in your normal Drive UI, and no other app or person can access it. See [Google sign-in and cloud backup](#google-sign-in-and-cloud-backup). Attachments stay local either way; only task text and model replies ever sync to Drive.
- **Google sign-in** is optional, and it gates nothing. If you use it, the app requests your email, name, and profile picture URL from Google's own identity endpoint, and stores these locally, so the app can show who is signed in. The app encrypts the refresh token it needs, for your session and your Drive backup, at rest, through your OS's native credential store (Keychain, DPAPI, or libsecret). It never writes this token to disk as plain text.
- **Nothing is shared between users of this app.** Each Google account's backed-up sessions live only in that account's own Drive. Local session history is filtered to whichever account is currently signed in.
- **Crash and error logs** are written locally, at `app.getPath('userData')/error.log`. The app never uploads these anywhere. There is no external crash-reporting service, no account, and no telemetry involved. Electron's own native crash reports (`crashReporter`) are configured the same way, with `uploadToServer: false`. Open this log from About → Open error log, if you need it for a bug report.

This is a local-first app, not a hosted product. The description above is the actual and complete account of what the app does with your data.

## Testing

```bash
npm test
```

This project uses no test framework. Plain Node scripts live under `src/test/`, split into `core/`, `electron/`, `providers/`, and `tools/`, mirroring `src/` itself. Each test uses a hand-rolled `check(name, condition)` assertion. `scripts/run-tests.mjs` finds and runs every test automatically: every `dist/test/**/*.test.js` file and every `scripts/*.test.mjs` file runs on its own, so a new test file is never silently left out. CI also runs this suite on every push, and this gates the release workflow. The suite covers: command-risk classification; permission decisions in every mode; a full scripted agent run; Google OAuth token and PKCE handling; MCP client connection, tool-adapter, and registry behavior; multi-session tab-state transitions; Hugging Face model search; the Electron session registry (start, provider selection, event streaming, cancellation), through `MockProvider`; local session persistence; diff and checkpoint computation; Drive-backed cloud sync (create, read, update, delete, and reconcile) against a fake `fetch`; cross-provider rate-limit fallback order; and the bundled free-tier router's lifecycle (startup, shutdown, crash-handler isolation), against a fake bundle, never the real vendored server. These tests check real behavior. They do not just check framework mocks.

### Real-model check

`npm test` uses a scripted model, so it cannot show how the agent behaves with a real model. A second check does. It runs six tasks on a small generated project: follow the project rules, find a file, fix a bug, count the functions in a large file, answer from several files, and remember a fact after the conversation is shortened. Each result is checked against a fact the model cannot change: the project's own test run, a number counted when the project is generated, or a constant written in one file. A model never grades itself.

```
npm run build
npm run eval:real -- embedded:qwen-coder-3b
npm run eval:real -- "server:http://localhost:8089/v1|qwen7b" fix,count --verbose
```

The first argument is `embedded:<model id>` or `server:<base url>|<model name>`. The second argument, optional, is a comma-separated list of tasks. `--verbose` shows each tool call and its result. `--out report.json` saves the results. The command exits with code 1 if one task fails. The agent works in a temporary copy. The check approves only file edits there and the project's own test command. It refuses every other request and lists it as "refused" in the output. Run it before a release and after a change to the agent loop, the prompts or the default model. Results on 28 Nov 2026: `qwen-coder-7b` passes 6 of 6 tasks. `qwen-coder-3b` passes 4 of 6: it also rewrites the test file when it fixes the bug, and it answers the payment question without reading a file.



### Interface smoothness check

A second check opens the real desktop app and measures how a streamed answer feels. A fake model server sends one long answer with headings, a table, a code block and a quote. The check records the frame times, the long tasks and the layout shift. It also checks the scrolling: the view must follow the end of the answer, stay in place when the reader scrolls up, and return to the end when the reader sends a new message. It also checks that a new empty chat shows a greeting that goes away after the first message, that a tool card reads in plain words (for example "Listed the workspace folder"), and that an allowed tool call leaves no permission line. It saves screenshots and exits with code 1 if a limit is missed.

```
npm run build
npm install --no-save playwright-core
npm run rebuild:native
npm run check:ui
npm rebuild better-sqlite3
```

`npm run rebuild:native` prepares the database module for Electron. After the check, run `npm rebuild better-sqlite3` to prepare it for Node again, or `npm test` fails. The check needs a display. It uses a temporary data folder and a local port, and it does not read or change your own app data. Add `--out <folder>` to keep the screenshots. Run it after a change to the renderer, the styles or the streaming code.


### Real-window check

A third check runs a real local model inside the real desktop app on a small project, and measures what a person feels. It checks that the card that asks about the project's instructions file uses plain words and not JSON, how fast the screen reacts after you approve it, how long the first answer text takes, and whether the screen stays smooth while the model works (frame times and long tasks). The model must already be downloaded.

```
npm run build
npm install --no-save playwright-core
npm run rebuild:native
npm run check:window -- --model qwen-coder-7b
npm rebuild better-sqlite3
```

Use `--model qwen-coder-3b` for the model that 8 GB machines get. `npm run rebuild:native` prepares the database module for Electron. After the check, run `npm rebuild better-sqlite3` to prepare it for Node again, or `npm test` fails. Add `--out <folder>` to keep the screenshots. Results on 28 Nov 2026 on a 16 GB Mac: both models pass all 7 limits. The screen reacts in about 35 ms. The first answer text takes about 16 s with the 7B model and about 11 s with the 3B model. The slowest frame is about 18 ms.


### Accessibility check

A fourth check opens the real desktop app and tests that it works with a keyboard and a screen reader. It runs `axe-core`, a standard automated checker, on six screens in all four themes, and the limit is zero violations. It also tests the keyboard: every control shows where focus is, a dialog takes focus when it opens, Tab does not leave a dialog, Escape closes it and focus goes back to the button that opened it, and Delete closes the focused tab.

```
npm run build
npm install --no-save playwright-core axe-core
npm run rebuild:native
npm run check:a11y
npm rebuild better-sqlite3
```

`npm run rebuild:native` prepares the database module for Electron. After the check, run `npm rebuild better-sqlite3` to prepare it for Node again, or `npm test` fails. The first run of this check found 7 failing rules and two keyboard problems (dialogs did not hold focus, and closing a tab with the keyboard lost focus). All are fixed.


### Mention check

`npm run check:mentions` starts the built desktop app against a fake model and checks the `@` file mentions from start to end. The fake model records every request, so the check looks at what the model really receives. The check confirms that the list opens and filters, that the keys work, that the text of a mentioned file reaches the model, and that the text of a `.env` file never reaches the model. It also runs axe-core on the task box with the list open, in all four themes. It needs the same one-time setup as the other app checks: `npm install --no-save playwright-core axe-core`, then `npm run rebuild:native`. Run `npm rebuild better-sqlite3` after it.

### Helper check

`npm run check:helpers` starts the built desktop app against a fake model and checks a helper that may change files, from start to end. The model starts a helper with `delegate_work`. The check confirms that the start asks for your approval, that the approval card of the helper's edit appears in the same window, and that the file is written only after you approve. A second task rejects the helper's edit, and the check confirms that no file is made. It needs the same one-time setup as the other app checks: `npm install --no-save playwright-core`, then `npm run rebuild:native`. Run `npm rebuild better-sqlite3` after it.

### Memory check

`npm run check:memory` starts the built desktop app against a fake model and checks saved memory from start to end. The model asks to remember a note. The check confirms that the approval card shows the exact note, that nothing is saved before you approve, and that the note is saved outside the workspace. Then the check starts the app again, and confirms that a new session sends the note in its system prompt, that `/memory` lists the note, and that `/forget` removes it. The check uses a temporary memory folder (the `LOCALAGENT_MEMORY_DIR` variable), so your own notes are never read or changed. It needs the same one-time setup as the other app checks: `npm install --no-save playwright-core`, then `npm run rebuild:native`. Run `npm rebuild better-sqlite3` after it.

### App launch check

`npm run check:smoke` starts the built desktop app and checks that it comes up: the window opens, the preload bridge is there, the page has no access to Node, the content security policy blocks an inline script, and nothing throws while the page loads. It takes about 15 seconds and works on macOS, Windows and Linux (Linux needs a display). It needs the same one-time setup as the other app checks: `npm install --no-save playwright-core`, then `npm run rebuild:native`. CI runs it on Windows in a separate `windows` job, together with the build and the test suite, so a Windows-only failure shows up on the pull request and not in the release build.

### Release checks

One command runs every check that should pass before a release, in the right order, and prints one verdict:

```
npm run release:checks
npm run release:checks -- --model qwen-coder-7b
npm run release:checks -- --eval embedded:qwen-coder-3b
```

The default run builds the app, runs the unit and integration tests, checks that each fixed security finding still has its code and test, and runs the interface smoothness check, the accessibility check, the `@` mention check, the memory check, and the helper check in the real app. It takes about 5 minutes. `--model` adds the real-window check with a real local model. `--eval` adds the real-model tasks. `--skip-build` skips the build. `--verbose` shows the full output of every step. The command switches the database module between its Node build and its Electron build for you, and always switches it back to the Node build at the end, also after a failure or when you press Ctrl+C. The exit code is 0 when every check passed, 1 when a check failed, and 2 when a step could not run, for example because there is no screen or a model is not downloaded. Pass `--allow-skip` if you accept that. Before the first run, install the two tools the app checks use: `npm install --no-save playwright-core axe-core`.

## Contributing

Development happens directly on short-lived branches, merged into `main`. This branch is protected, and it is always releasable: every merge cuts a release automatically. See [CONTRIBUTING.md](CONTRIBUTING.md) for the full workflow, and for how CI is set up. If you find a security issue, see [SECURITY.md](SECURITY.md) instead of opening a public issue.

## Architecture

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-diagram-dark.png" />
  <img src="docs/assets/architecture-diagram-light.png" alt="localagent runtime architecture: renderer through preload and the Electron main process into the agent loop, gated by the permission engine before reaching the tool registry, filesystem/shell, GitHub, the five model providers, and session storage with optional Google Drive sync" width="100%" />
</picture>

Every request follows the same path, no matter which model or tool is in play. The renderer has no Node access of its own: `contextIsolation` is on, and `nodeIntegration` is off. The renderer reaches the main process only through the narrow preload bridge. The agent loop never touches a file, a shell, or the network directly. It hands every tool call to the permission engine first. Only an `ALLOW` decision reaches the tool registry, whether the call targets the local filesystem, a shell command, or the GitHub API. Each session resolves exactly one model provider: Claude, OpenAI, Gemini, the embedded GGUF runtime, or the bundled free-tier router. Each session is a local JSON file first. Google Drive sync sits on top of this, as an optional, per-account mirror. It is never the source of truth. A session's provider configuration is never trusted back in from a synced copy.

This is a real, [source-traced](https://github.com/tt-a1i/archify) diagram. It is not just an illustration. Every node in it links back to the exact file and line it came from. [Open the interactive version](docs/assets/architecture.html) to click through components, trace a path, or switch themes. Download the file and open it locally; GitHub does not run the HTML inline.

**To explore deeper than one diagram:** `src/` is also mapped as a full knowledge graph, with [graphify](https://github.com/Graphify-Labs/graphify). This graph has 1223 nodes, 2951 edges, and 70 detected communities. It is built from local AST parsing, plus a semantic pass. Every edge is tagged `EXTRACTED` (explicit in the source) or `INFERRED` (resolved by graphify), never just asserted outright. This graph is not committed to the repo: a 1200-node force-directed render is not legible as a static image, and it goes stale as the code changes. It is reproducible, though. Install the skill with `uv tool install graphifyy && graphify install`, then run `/graphify src` from the repo root. This graph surfaces things a plain file tree will not. For example: `AgentBridge` (the renderer's IPC surface, in `src/electron/renderer/renderer.ts`) touches 25 of the 70 communities — by far the most connected node in the codebase. The Anthropic and Gemini providers both reach into the same `formatTextAttachment()` helper (`src/attachmentFormat.ts`), despite never calling each other directly.

## Project structure

| Path | What it is |
|---|---|
| `src/agent.ts` | The agent loop itself — provider-, tool-, and UI-agnostic |
| `src/types.ts` | The `ModelProvider` interface everything else depends on |
| `src/models.ts` | The curated embedded-model catalog |
| `src/providers/` | `EmbeddedLlamaProvider`, `OpenAICompatibleProvider`, `AnthropicProvider`, `OpenAIProvider`, `GeminiProvider`, `FreellmapiProxyProvider`, `MockProvider` |
| `src/tools/` | `read_file`, `list_directory`, `find_files`, `grep`, `search_code`, `update_todos`, `web_search`, `edit_file`, `delete_file`, `run_command` |
| `src/permissions.ts` | `PermissionEngine` — the deterministic policy layer |
| `src/protected.ts` | Protected-path matching and secret redaction |
| `src/memory.ts` / `src/tools/remember.ts` | Saved notes that carry from one conversation to the next, and the approval-gated tool that saves them |
| `src/codeSearch.ts` / `src/workspaceFiles.ts` | The keyword index that `search_code` and `@codebase` use, and the safe list of workspace files that the index and the `@` list share |
| `src/extraFolders.ts` | `/folders`: the list of extra read-only folders, the check of a folder, and the wrapper that lets the read tools use them |
| `src/skillImport.ts` | `/import-skill`: reads a skill written for another agent, shows a preview, and saves it as a localagent skill |
| `src/mentions.ts` / `src/electron/mentionFiles.ts` | The rules for `@` file mentions, and the safe listing and reading of mentioned files |
| `src/checkpoints.ts` / `src/changesSince.ts` | Scratch-index checkpoint/revert and the "Files changed" diff computation |
| `src/mcpToolAdapter.ts` | Adapts a connected MCP server's tools into this app's own `Tool` shape |
| `src/sessionStore.ts` | Explicit-path local session persistence (file-per-session + index) |
| `src/cloudSync.ts` | Electron-free Google Drive backup/restore (CRUD + reconcile) |
| `src/cli.ts` | The terminal entry point |
| `src/electron/` | The desktop app — `main.ts`, `sessionRegistry.ts`, `preload.cjs`, `mcpClient.ts`, `modelCache.ts`, `modelSearch.ts`, `hardwareInfo.ts`, `updateManager.ts`, `googleAuth.ts`, `providerFallback.ts` (cloud fallback ordering), `freellmapiHost.ts` (in-process router lifecycle), `freellmapiDashboardWindow.ts`, `renderer/` |
| `src/electron/renderer/` | `renderer.ts` (UI logic), `tabState.ts` (multi-session tab state machine), `index.html`, `styles.css` |
| `vendor/freellmapi/` | FreeLLMAPI itself, vendored as a pinned git submodule — see [First-time setup](CONTRIBUTING.md#first-time-setup) |
| `src/demo.ts` + `fixture-repo/` | The scripted, offline, end-to-end proof |
| `src/test/` | The suite `npm test` runs, split into `core/`, `electron/`, `providers/`, `tools/` mirroring `src/` |

None of `agent.ts`, `permissions.ts`, `toolRegistry.ts`, or the tools import any UI-specific code. The CLI and the Electron app sit on top of the exact same core, and they can be swapped for each other. The desktop app was built with zero changes to `agent.ts`.

## What's not built yet

These are real gaps, not hedging. Not built yet: a VS Code extension, Tree-sitter/LSP symbol intelligence, helpers that can change files (the current helpers are read-only), and sandboxed execution. The Mac build supports Apple Silicon only; it has no Intel/x64 build. The Windows build supports x64 only; it has no ARM64 build. Neither installer is code-signed yet. Because of this, both trigger a one-time OS warning on first launch (see [Download the beta](#download-the-beta)), and Mac auto-updates can download an update but cannot always apply it in place. Automated tests, against a fake bundle, cover the free-tier router's dashboard window and its automatic fallback path. These two features have not yet had a manual check under a real packaged build, on either platform. We state this here, rather than assume it works without checking.

The architecture is built, on purpose, to extend into all of this without a rework. The provider interface, the tool interface, the permission engine, and the typed event stream form the boundary that makes this possible.

## License

localagent uses the [Functional Source License, Version 1.1, with an Apache 2.0 future license](LICENSE) (FSL-1.1-ALv2). This is a source-available license. It is not an open-source license that the Open Source Initiative has approved.

- **You can:** use localagent for any purpose except a competing use. You can read the code, run it, change it, and share it. Using it at work, for client projects, and for study are all allowed.
- **You cannot:** use it to make a product or service that competes with localagent, or that offers substantially similar functionality.
- **In two years:** each release changes to the Apache License, Version 2.0. The change happens on the second anniversary of the date that release was first made available.
- **Name:** the license does not give you rights to the name "localagent" or its logo.

The prebuilt installers on the [Releases page](https://github.com/lavuchandu169/localagent/releases) and the Microsoft Store version use the same license. Code in versions that were published before this license was added stays under the "All rights reserved" notice they were published with.

Models are not part of localagent. The app downloads each model from Hugging Face on request. The author of each model sets its license. Read the license of a model before you use it for work.

localagent is built on open-source packages. Its own direct dependencies are all permissively licensed: MIT, BSD, Apache-2.0, ISC, Unlicense, BlueOak-1.0.0, or OFL for the bundled fonts. It also bundles [FreeLLMAPI](https://github.com/tashfeenahmed/freellmapi) (MIT-licensed, vendored as a git submodule; see [Free-tier router](#free-tier-router-freellmapi)). That project's own dependency tree may include other license types. See [`THIRD-PARTY-NOTICES.md`](THIRD-PARTY-NOTICES.md) for the full list, including the vendored project's own dependencies and their license text. This file is regenerated automatically at build time, by `scripts/generate-third-party-notices.mjs`. It is never hand-edited.
