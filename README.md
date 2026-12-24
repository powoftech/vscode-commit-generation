# One-Click Commit Message

Click ✨ in VS Code's Source Control title bar to turn your staged changes into a [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/) message.

- Reads staged changes only, and never commits, stages or pushes by itself.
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

While a message is being generated, a notification shows the current step. Click **Cancel** there, or the Stop button in Source Control, to stop and keep your commit box as it was. Pressing `Esc` only hides the notification.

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
| `oneClickCommitMessage.exclude` | Extra files whose contents are not sent |

## What is sent

The names, line counts and staged diffs of your files go through OpenCode to the model provider you chose, and may count against your usage there.

- Only names and line counts are sent for `.env*` files, keys, certificates, lockfiles, generated files, binaries and files you exclude.
- You are asked first if other files seem to contain secrets. This check recognises common patterns and will miss some, so do not rely on it alone.
- Diffs over 60,000 characters are shortened.
- Each message uses a temporary OpenCode session with all tools denied, deleted afterwards. If VS Code closes midway, the session is deleted the next time you use the extension.
- The extension has no telemetry.

## Good to know

- Tested on Windows 11 with VS Code 1.151 and OpenCode 2.6.7 installed through Scoop. macOS, Linux and other ways of installing OpenCode are untested.
- With GitHub Copilot's Auto model, a message usually takes 2 to 4 seconds. The first one after OpenCode starts can take over 10 seconds.
- The extension starts OpenCode's background service if needed, and leaves it running.

## Develop

Requires [Bun](https://bun.sh/).

```sh
bun install
bun run typecheck
bun run test          # unit tests
bun run build
bun run test:vscode   # opens a temporary VS Code window
bun run test:live     # sends about 10 made-up requests to a real model
bun run test:live github-copilot/auto efforts   # compares its reasoning efforts, about 24 requests
bun run package       # creates the .vsix
```

To release, update the version in `package.json` and `CHANGELOG.md`, then push a matching tag such as `v0.1.0`.

## License

[MIT](https://opensource.org/license/mit). The package bundles OpenCode's client; see `THIRD_PARTY_NOTICES.txt`.
