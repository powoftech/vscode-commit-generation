# One-click commit messages: spec

**One-Click Commit Message** (`one-click-commit-message`, MIT): a personal VS Code
extension, source in a public repo, distributed as `.vsix` files on GitHub Releases. One click has an
OpenCode agent look at the code and turn the staged changes into a Conventional Commits 1.0.0
message in the commit box.

## Stack

| Part | Choice |
|---|---|
| Tooling | Bun: packages, tests, bundling to one CommonJS file (`vscode` external) |
| Runtime | VS Code's Node extension host, so no `Bun.*` in shipped code |
| OpenCode | `@opencode/client` 2.x, pinned exactly; requires the OpenCode v2 CLI |
| Git | Built-in Git extension API for repos and the commit box; `git` for diffs |

`@opencode/sdk` is not used: it embeds the whole OpenCode server in-process.
`@opencode-ai/sdk` is not used: it is the v1 line.

## Flow

1. Click ✨ in the Source Control title bar, or use the shortcut.
2. Pick the repo: the clicked one, else the only one, else ask.
3. Read the staged diff. The diff never includes unstaged edits. Files that have some
   are marked in the file list, because the agent sees files as they are on disk.
4. Connect with `Service.ensure()`, which reuses or starts OpenCode's shared
   background service. Never pass a `version`, so the extension never replaces a
   service the user is running. Never stop the service.
5. Create a session in the repository with OpenCode's `build` agent and a fixed title
   (so OpenCode does not generate one). Send the prompt, which includes the diff, and
   use the text of the last step. The agent decides how many steps it takes. It must
   look at the code first: if it used no tool, ask once more in the same session.
   Delete the session afterwards, including after an error or cancel. With
   `keepSession`, the session that wrote the message is kept under its first line.
6. Validate the reply. If invalid, retry once in the same session with the
   specific errors.
   If the connection drops, or the provider rejects a model that OpenCode lists
   (Copilot's Auto routing does this when it times out), try once more in a new
   session. With a reasoning effort, the same timeout is reported as "could not
   select tier" and is handled the same way.
7. Replace the commit box text. On failure or cancel, leave it untouched.

The reply is buffered, not streamed into the commit box, so an invalid or
half-written message never reaches it. Stop interrupts the session.

If VS Code closes mid-run, the session can be left behind. The extension remembers
the IDs of the sessions it created and deletes leftovers on its next use. It never
deletes any other session.

## What the agent may do

Rules are set on the session, where they come after the agent's own, and the last match wins:

1. Deny everything. This covers editing, commands, the web, subagents, questions, MCP
   and plugin tools, and folders outside the repository.
2. Allow `read`, `glob` and `grep`.
3. Deny `read` for private files and for `exclude`.

Nothing is left at "ask", so a run never waits for permission. If a plugin asks anyway,
the extension refuses.

OpenCode checks `grep` against the text searched for, not the files searched, so rule 3
cannot cover it. Allowing `grep` anyway was a deliberate choice, for messages that know
who uses the changed code.

## Message rules

- Header: `type(scope)!: description`; scope and `!` are optional.
- `feat` for features and `fix` for bug fixes, as the standard requires. Other
  allowed types: build, chore, ci, docs, perf, refactor, revert, style, test.
- Body only when the header cannot explain the change; one blank line before it.
- Footers follow the standard's token format. Breaking changes use `!`, a
  `BREAKING CHANGE:` footer, or both.
- Extra house rules, not in the standard: lowercase type, header of 72
  characters or fewer, no trailing period.

A validator enforces the format. It cannot prove the model picked the right type.

## UI

- First use without a chosen model: show the picker, remember the choice, continue.
- Models that offer reasoning efforts (OpenCode calls them variants) get a second
  step. "Default" sends none and is highlighted, unless the model is the current
  one, whose effort is then highlighted. Back returns to the models; `Esc` saves
  nothing. An effort that is no longer offered is an error, never replaced silently.
- Shortcut: `Ctrl+Alt+M`, or `Cmd+Alt+M` on macOS. One run at a time per window.
- Button becomes Stop while running.
- The status bar shows the model and effort in windows with a Git repository. A
  click opens the picker. It reads only the setting and never starts OpenCode.
- A toast shows the current step, and each file read or search made, until the run ends. It has Cancel but no close
  button. VS Code still lets the user hide it with `Esc`; the run continues, and
  the progress bar in the Source Control view stays.
- A second toast says when the message is ready. If it replaced other text, Undo
  puts that text back, even after edits. Cancelling shows nothing more.
- Never commits, stages or pushes on its own.

| Problem | Message action |
|---|---|
| Nothing staged | Stage all |
| OpenCode missing or v1 | Open install guide |
| No provider or model | Choose model / open setup guide |
| Reasoning effort no longer offered | Choose model |
| Request failed or timed out | Retry, Show log |
| Possible secret in the diff | Cancel (default), Send anyway |

## Settings

- `model`: `provider/model`, or `provider/model#effort` as OpenCode writes it; empty means ask on first use. Set through a picker.
- `instructions`: extra guidance; cannot override the message rules.
- `language`: language of the description and body; default English.
- `exclude`: extra globs to leave out of the diff and that the agent may not open.
- `keepSession`: keep the session that wrote the message; default off.

## Performance

- Activate once VS Code has finished starting, because the status bar item needs it.
  Do not connect to OpenCode before first use.
- Read the diff and connect to OpenCode in parallel.
- Cap the diff at 60,000 characters, smallest files first. Send the file list with
  line counts, up to 20,000 characters; omit contents of lockfiles, generated files
  and binaries. Sending the diff up front saves the agent a step.
- Do not limit the agent's steps. Time out after 5 minutes, which only ends stuck runs.
- Ask for independent tool calls at once, so that one round is usually enough.
- Targets, to be measured: under 10 ms activation, under 100 ms from click to
  request with a running service and a normal diff. Model time comes on top.

## Privacy

- The diff and everything the agent reads or finds go to the model provider configured in OpenCode.
- Contents of `.env*`, keys and certificates are never in the diff, and the agent may not
  open them. Its searches can still show matching lines. The secret check covers the diff only.
- No telemetry. Logs name the tools used, but never contain diffs, paths, search texts,
  messages or service credentials.

## Agent results (2026-12-29, OpenCode 2.6.7, Windows, Copilot Auto)

Two runs of `bun run test:live`, 6 made-up changes each, three at a time, in a new small repository.

| Check | Result |
|---|---|
| Valid format and right type | 12 of 12 |
| Looked at the code without being asked twice | 12 of 12, 1 to 4 tool calls |
| Model requests per message | 2 or 3 |
| Time, no routing timeout | Middle 6.3 s, 5.1 to 11.8 s (8 messages) |
| Time, after a routing timeout and second try | 14.4 to 21.1 s (4 messages) |
| `read` of `.env` and of an excluded file | Refused, also with an absolute path |
| `grep` over the whole repository | Shows lines from excluded files, and from `.env` unless `.gitignore` lists it |
| `grep` pointed at `.env` | Shows its lines even if `.gitignore` lists it |
| Tools offered to the model | `read`, `glob` and `grep` only |
| Repository after the runs | Unchanged |
| Click to request | Median 99 to 100 ms with a stand-in for OpenCode |

All four routing timeouts came with the first three messages, sent together, in a new repository.
Large repositories were not measured.

The sections below describe version 0.1, which used sessions without tools.

## Test results (2026-12-24, OpenCode 2.6.7, Windows, Scoop install)

| Question | Result |
|---|---|
| Client bundles to CommonJS | Yes: 63 KB minified, loads in about 7 ms |
| Service startup | About 450 ms cold, 7 to 130 ms when already running |
| Model list after a cold start | Empty at first; took from 0.5 s to over 5 s |
| Free models, one-shot endpoint | Refused: all 9 models, 36 of 36 requests |
| Free models, session without tools | Refused: 3 models, 13 of 13 requests |
| Free models, `opencode run` | Worked twice: 2.5 s and 10.8 s |
| Copilot Auto, one-shot endpoint | Rejected: 6 of 6, "The requested model is not supported" |
| Copilot Auto, session without tools | Worked: 4 of 4 valid format, right type, no tool calls |
| Copilot Auto speed | 2.3 to 3.1 s in total; first text after 1.9 to 2.7 s |
| Copilot Auto cancelling | Session reported interrupted 99 ms after the request |
| npm install of OpenCode on Windows | Not tested |

The refusals say "Free usage limit reached", but `opencode run` still worked
afterwards, so the allowance was not used up. OpenCode's docs say free-tier chat
models require OpenCode and to use paid models or Go from other clients.

Consequences:

- Free OpenCode models are not supported in v1. The model picker leaves them out,
  and a `free-limit` error offers "Choose model".
- The model picker waits for the model list instead of showing it empty. A
  non-empty list is not enough: just after startup OpenCode listed 32 built-in
  Copilot models, then only the account's real one, `github-copilot/auto`. The
  picker must refresh when the list changes.
- Do not shape requests to get past the free-tier check.

Copilot Auto chose `mai-code-2-flash` for all five session requests. The sample is
four small made-up diffs, one run each: large or mixed diffs are not tested.
Cancelling ended OpenCode's step; whether Copilot stops computing or billing is
not visible from here.

The extension uses temporary sessions for every model, because Auto does not work
with the one-shot endpoint. One adapter file owns all OpenCode calls.

## Build results (2026-12-24, same machine)

| Check | Result |
|---|---|
| Live with Copilot Auto, final code | 6 of 6 diffs valid and right type, including mixed and large |
| Same-session retry, cancel, leftover cleanup | Work live |
| Speed | 2.3 to 3.5 s; 11.4 s for the first message in a new folder |
| Load and activation | About 13 ms; target of 10 ms missed. Only happens on first use |
| Click to request, service running | Median 105 ms; target of 100 ms missed. Starting `git` alone takes 75 to 96 ms here |

In both live runs the first request failed because Copilot's Auto routing timed out
after 5 s inside OpenCode. The automatic second try recovered. Once, OpenCode's
service disappeared mid-run; the cause was not found.

## Reasoning efforts with Copilot Auto (2026-12-24, 6 made-up diffs each)

| Effort | Middle time | Range | Valid, right type |
|---|---|---|---|
| Default | 3.3 s | 1.9 to 6.1 s | 6 of 6 |
| `efficiency` | 2.8 s | 1.7 to 3.8 s | 6 of 6 |
| `balance` | 3.1 s | 2.0 to 4.8 s | 6 of 6 |
| `intelligence` | 2.8 s | 2.3 to 4.0 s | 5 of 5, plus one routing timeout |

The ranges overlap, so this shows no reliable speed difference. Auto chose
`mai-code-2-flash` for 21 of the 23 answers, whatever the effort, and the messages
were nearly identical. Two of the 24 runs hit the routing timeout. The one with
`intelligence` failed because it was not retried yet; that is fixed and covered by
a unit test, but the timeout cannot be triggered on purpose.

Activation takes about 5 ms, measured with a stand-in for the VS Code API (4 ms
before the status bar item).

## Not included

Multiple suggestions, matching past commit style, ticket IDs, splitting commits,
chat or custom panels.
