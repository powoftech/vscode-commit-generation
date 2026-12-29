# One-Click Commit Message

Click ✨ in VS Code's Source Control title bar and an [OpenCode](https://opencode.ai/) agent looks at your code, then turns your staged changes into a [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) message.

- The agent can read and search your repository to understand the change. It cannot edit files, run commands or use the web.
- Describes staged changes only, and never commits, stages or pushes by itself.
- Checks every message against the format. An invalid one is retried once and never reaches the commit box.
- Uses the model providers you already connected in [OpenCode](https://opencode.ai/).

This is an independent project, not affiliated with OpenCode.

## Set up

1. [Install OpenCode 2 or later](https://opencode.ai/docs/) and restart VS Code, so it can find the `opencode` command.
2. [Connect a model provider](https://opencode.ai/docs/providers/) in OpenCode. OpenCode's own free models do not work here: they only accept requests from OpenCode itself.
3. Download the `.vsix` file from this repository's Releases page. In VS Code, run **Extensions: Install from VSIX...** and select it. Updates are installed the same way.

## Use

1. Stage your changes.
2. Click ✨, or press `Ctrl+Alt+M` (`Cmd+Alt+M` on macOS). The first time, choose a model and, if it offers any, a reasoning effort.
3. Review the message and commit. Text already in the commit box is replaced; **Undo** in the "ready" notification puts it back.

The status bar shows the current model and reasoning effort. Click it to change them. To hide it, right-click the status bar.

While a message is being generated, a notification shows what the agent is doing, such as `Reading src/cart.ts...`. Click **Cancel** there, or the Stop button in Source Control, to stop and keep your commit box as it was. Pressing `Esc` only hides the notification.

| Command | Purpose |
|---|---|
| Generate Commit Message | Same as the ✨ button |
| Stop Generating Commit Message | Same as the Stop button |
| Choose Model | Change the model and its reasoning effort |
| Show Log | Timings and errors, without your code or messages |

| Setting | Purpose |
|---|---|
| `oneClickCommitMessage.model` | OpenCode model, as `provider/model`, or `provider/model#effort` |
| `oneClickCommitMessage.instructions` | Extra guidance. The format rules always apply |
| `oneClickCommitMessage.language` | Language of the description and body |
| `oneClickCommitMessage.exclude` | Extra files to leave out of the diff and that the agent may not open |
| `oneClickCommitMessage.keepSession` | Keep each message's session, so you can open it in OpenCode. Off by default |

## What is sent

The names, line counts and staged diffs of your files, and whatever the agent reads or finds in your repository, go through OpenCode to the model provider you chose, and may count against your usage there.

- For `.env*` files, keys, certificates and files you exclude, the diff has only names and line counts, and the agent may not open them.
- **The agent's text searches can still show matching lines from those files**, because OpenCode cannot limit searches by file. A search of the whole repository skips files in `.gitignore`, and the agent is told not to search private files, but neither is a guarantee. Keep secrets out of folders you use this in if that matters to you.
- Lockfiles, generated files and binaries are left out of the diff too, but the agent may open them.
- You are asked first if the diff seems to contain secrets. This check recognises common patterns and will miss some, and it does not cover what the agent reads.
- The agent reads files as they are on disk, so it can see edits you have not staged. It is told to describe only the staged ones.
- Diffs over 60,000 characters are shortened.
- Sessions run in your repository, so OpenCode loads its `AGENTS.md`, settings, plugins and MCP servers as usual. The agent cannot use MCP tools.
- Each session is deleted afterwards, unless you turn on `keepSession`. If VS Code closes midway, it is deleted the next time you use the extension.
- The extension has no telemetry.

## Good to know

- Tested on Windows 11 with VS Code 1.151 and OpenCode 2.6.7 installed through Scoop. macOS, Linux and other ways of installing OpenCode are untested.
- With GitHub Copilot's Auto model, a message usually took 5 to 12 seconds in a small test repository. If Copilot is slow to pick a model, which is most likely for the first message in a repository, it can take 15 to 20 seconds. Large repositories are not measured.
- The extension starts OpenCode's background service if needed, and leaves it running.

## Develop

Requires [Bun](https://bun.sh/).

```sh
bun install
bun run typecheck
bun run test          # unit tests
bun run build
bun run test:vscode   # opens a temporary VS Code window
bun run test:live     # uses a real model in a temporary repository, about 30 requests
bun run test:live github-copilot/auto efforts   # compares its reasoning efforts, about 60 requests
bun run package       # creates the .vsix
```

To release, update the version in `package.json` and `CHANGELOG.md`, then push a matching tag such as `v0.1.0`.

## License

[MIT](https://opensource.org/license/mit). The package bundles OpenCode's client; see `THIRD_PARTY_NOTICES.txt`.
