# Microsoft Store submission notes

Use these notes when you fill in the Partner Center submission for localagent.
The text is written to match the Microsoft Store Policies (v7.20). Check the
policy page again before you submit, because the policies change.

## Before you start

1. Make a Partner Center developer account (individual accounts are free).
2. Reserve the app name "localagent".
3. Set these repository variables: `APPX_IDENTITY_NAME`, `APPX_PUBLISHER`,
   `APPX_PUBLISHER_DISPLAY_NAME`. Copy the values from the Partner Center
   "Product identity" page.
4. Run the workflow "Windows Store package". Download the `.appx` file.
5. Upload the `.appx` file in the submission. The Store signs the package. You
   do not need a code-signing certificate.

## Listing text

**Description (first lines).** Policy 10.2.4 says to tell the user about
dependencies that the app does not install. Put this at the start:

> localagent is an AI coding agent that runs on your computer. Some tools need
> software that you install yourself: Node.js (for `npx`-based MCP servers) and
> Git (for the /commit, /review and /worktree commands). The app works without
> them, but those features stay off.

**Short description.** An AI coding agent that works in your project folder.
You choose the model: a local model that runs on your computer, or a cloud
model with your own API key.

**Features (keep each one true and short).**

- Reads, edits and searches the files in a folder that you choose.
- Runs commands only after you approve them.
- Works with local models. Local models need no account and no API key.
- Works with Claude, OpenAI, Gemini or a custom server, with your own key.
- Slash commands, skills, hooks, git worktrees and background commands.

Do not list a feature in the Store text that the Store build does not have.

## Generative AI disclosure (policy 11.16)

- In the Partner Center questionnaire, say that the app uses generative AI.
- In the description, add: "localagent uses generative AI models. Their answers
  can be wrong."
- The app has a way to report inappropriate AI output: About panel, "Report an
  inappropriate AI response", or hello@localagentapp.com.
- When a report arrives, read it, answer it, and write the fix in the
  repository if the cause is in the app.

## Privacy (policies 10.5.1 and 10.5.2)

- Privacy policy URL: https://localagentapp.com/#privacy
- The app shows a notice under the model picker when a task will leave the
  computer (cloud model, router or custom server). Local models show no notice.
- Data that leaves the computer only goes to the destination the user chose.
  The policy page lists each case.

## Notes for certification

Put this text in "Notes for certification":

> localagent is a desktop AI coding agent. It uses the `runFullTrust`
> capability because it must read and write files in the folder that the user
> chooses, run shell commands that the user approves, and start git and MCP
> server processes. Every command and every network request shows an approval
> prompt first (the user can choose a mode that auto-approves read-only
> actions).
>
> You can test the app without an account or API key: choose a local
> model in the model picker. The app downloads it one time
> from Hugging Face. To test a cloud model you need your own API key.
>
> The app does not download or run code that changes what the listing
> describes. Skills and MCP servers are added by the user.
>
> The Microsoft Store build does not update itself. The Store delivers updates.

Policy 10.2.2 (no code that changes the described functionality) is the main
risk. The agent runs commands and tools that the user approves. Say this
plainly in the certification notes, as above. If the reviewers reject the
build for this reason, answer with the same text and offer a test video.

## Age rating (policies 11.1 and 11.11)

Answer the IARC questionnaire honestly. These answers are the starting point:

- Violence, sexual content, drugs, gambling: none in the app itself.
- User-generated or AI-generated content: yes, the AI can write text on
  request. Answer the "user interaction" and "online content" questions to
  match this.
- Shares location or personal information: no.

## Account type and keys (policy 10.8.3)

An individual account cannot make the main function depend on financial
information. A cloud API key can count as this. Local models work with no key,
so the main function works for an individual account. Keep it that way: do not
make a cloud key a required step on first start.

If you later add a paid tier inside the app, you need a company account
(policy 10.14) and the Store payment rules.

## Known limits of the Store build

- The Store package version is made from the beta number: `0.1.0-beta.N` becomes `1.0.N.0`
  (see `scripts/store-version.cjs`). The Store needs a first part that is not 0 and a higher
  version for each submission. Before the first stable release, change that rule.
  The version shown in the app is the same number in the Store build.

- "Check for updates" in the About panel shows "You're on the latest version"
  because the Store updates the app. This is not exact. A later change can
  hide the button in the Store build.
- The `.appx` file was built in CI. Nobody has installed it on Windows yet.
  Install it on a Windows computer before you submit.
