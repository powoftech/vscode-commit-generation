# Changelog

## 0.2.0

**Breaking:** messages are now written by an OpenCode agent that works in your repository, instead of a model that sees only the diff.

- The agent reads and searches your code before it writes. It cannot edit files, run commands, use the web or call MCP tools.
- More is sent to your model provider: whatever the agent reads or finds. It may not open `.env*` files, keys, certificates or excluded files, but its searches can show matching lines from them. See "What is sent" in the README.
- Messages take longer and use at least two model requests each. The time limit is now 5 minutes instead of 1.
- The notification shows what the agent is doing.
- New setting `oneClickCommitMessage.keepSession` keeps each session, so you can open it in OpenCode.

## 0.1.0

- Generate a Conventional Commits message from staged changes with one click, through OpenCode.
- Show progress in a notification with a Cancel button, and say when the message is ready.
- Show the model and reasoning effort in the status bar. Click to change them.
- Undo puts back the text that a new message replaced.
- Choose a reasoning effort for models that offer one.
