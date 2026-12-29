import { strict as assert } from "node:assert"
import { execFileSync } from "node:child_process"
import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import * as vscode from "vscode"
import type { Action } from "../../src/errors"
import type { Hooks } from "../../src/extension"
import type { Activity, Backend, Model, ModelRef, Reply, Workspace } from "../../src/opencode"

const report = (line: string) => appendFileSync(process.env.OCCM_REPORT!, `${line}\n`)
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const until = async (what: string, check: () => unknown) => {
  for (let i = 0; i < 200; i++) { if (await check()) return; await sleep(50) }
  throw new Error(`Timed out waiting for ${what}`)
}
const AUTO: Model = { providerID: "github-copilot", id: "auto", name: "Auto", variants: ["efficiency", "balance"] }
const PLAIN: Model = { providerID: "plain", id: "model", name: "Plain", variants: [] }

export async function run(): Promise<void> {
  const extension = vscode.extensions.getExtension<{ hooks: Hooks }>("powoftech.one-click-commit-message")!
  await until("activation after startup", () => extension.isActive)
  const api = (await vscode.extensions.getExtension("vscode.git")!.activate()).getAPI(1)
  const { hooks } = extension.exports
  await until("both repositories", () => api.repositories.length === 2)
  const [one, two] = ["one", "two"].map(name => api.repositories.find((repo: any) => repo.rootUri.path.endsWith(`/${name}`)))
  const settings = () => vscode.workspace.getConfiguration("oneClickCommitMessage")

  let opened: ModelRef[] = [], workspaces: Workspace[] = [], kept: string[] = [], activities: (Activity | undefined)[] = []
  let replies: (string | "hang")[] = [], asked: string[] = [], closed = 0, problems: { text: string; actions: Action[] }[] = []
  let answer: (actions: Action[]) => Action | undefined = () => undefined
  let models: Model[] = [AUTO]
  const backend: Backend = {
    async open(model, workspace) {
      opened.push(model); workspaces.push(workspace)
      return {
        async ask(text, onActivity) {
          asked.push(text)
          const reply = replies.shift() // Before any wait, so a cancelled run cannot take the next test's reply.
          for (const activity of activities) { onActivity?.(activity); await sleep(50) }
          return reply === undefined || reply === "hang" ? new Promise<Reply>(() => {}) : { text: reply, toolCalls: 1 }
        },
        async close(keepAs) { closed++; if (keepAs !== undefined) kept.push(keepAs) },
      }
    },
    async watchModels(onModels) { onModels([{ ...AUTO, id: "phantom", name: "Phantom" }], false); await sleep(150); onModels(models, true) },
  }
  const { directory } = hooks.backend as unknown as { directory: string }
  hooks.backend = backend
  hooks.showProblem = async (text, actions) => { problems.push({ text, actions }); return answer(actions) }
  let confirm = false
  hooks.confirmSecrets = async () => confirm

  // Wraps the real toasts, so they are still shown while the tests watch them.
  let steps: string[] = [], ready: string[] = [], cancelToast = () => {}, undo: (() => void) | undefined
  const { showProgress, showReady } = hooks
  hooks.showProgress = (cancel, task) => {
    cancelToast = cancel
    return showProgress(cancel, report => task(text => { steps.push(text); report(text) }))
  }
  hooks.showReady = action => { ready.push(one.inputBox.value); undo = action; return showReady(action) }

  const git = (repo: any, ...args: string[]) => execFileSync("git", args, { cwd: repo.rootUri.fsPath, encoding: "utf8" })
  const stage = (repo: any, file: string, text: string) => { writeFileSync(join(repo.rootUri.fsPath, file), text); git(repo, "add", file) }
  const click = (repo?: any) => vscode.commands.executeCommand("oneClickCommitMessage.generate", repo && { rootUri: repo.rootUri })

  const press = async (...commands: string[]) => {
    for (const command of commands) { await vscode.commands.executeCommand(`workbench.action.${command}`); await sleep(150) }
  }
  const [enter, down, back, escape] = ["acceptSelectedQuickOpenItem", "quickOpenSelectNext", "quickInputBack", "closeQuickOpen"] as const
  const chooseModel = async (...commands: string[]) => {
    const done = vscode.commands.executeCommand("oneClickCommitMessage.chooseModel")
    await sleep(700)
    await press(...commands)
    await done
    return settings().get("model")
  }

  const tests: [string, () => Promise<void>][] = [
    ["starting up shows the status bar item without contacting OpenCode", async () => {
      assert.equal(hooks.status.text, "$(sparkle) Choose model")
      assert.match(directory, /powoftech\.one-click-commit-message/)
      assert.equal(existsSync(directory), false, "connecting would create this folder first")
    }],
    ["first run shows the picker, remembers the choice and continues", async () => {
      stage(one, "a.txt", "a\nb\n")
      replies = ["feat: add b"]
      const done = click(one)
      await sleep(700)
      await press(enter, enter)
      await done
      assert.equal(settings().get("model"), "github-copilot/auto", "Default is highlighted first")
      assert.equal(one.inputBox.value, "feat: add b")
      assert.deepEqual(opened, [{ providerID: "github-copilot", id: "auto" }])
    }],
    ["a chosen reasoning effort is saved, highlighted next time and used", async () => {
      assert.equal(await chooseModel(enter, down, down, enter), "github-copilot/auto#balance")
      assert.equal(hooks.status.text, "$(sparkle) github-copilot/auto · balance")
      assert.equal(await chooseModel(enter, enter), "github-copilot/auto#balance")
      replies = ["feat: effort"]
      await click(one)
      assert.deepEqual(opened, [{ providerID: "github-copilot", id: "auto", variant: "balance" }])
      assert.equal(steps.at(-1), "Writing with github-copilot/auto · balance...")
      assert.equal(await chooseModel(enter, down, enter), "github-copilot/auto", "Default clears it, wrapping around from the last row")
    }],
    ["Back returns to the models, and Escape in the second step saves nothing", async () => {
      models = [AUTO, PLAIN]
      assert.equal(await chooseModel(enter, down, escape), "github-copilot/auto")
      assert.equal(await chooseModel(enter, back, down, enter), "plain/model", "a model without efforts has no second step")
      assert.equal(await chooseModel(down, enter, enter), "github-copilot/auto")
      models = [AUTO]
    }],
    ["replaces existing text and uses only the clicked repository", async () => {
      one.inputBox.value = "old text"; two.inputBox.value = "keep me"
      replies = ["fix: replace"]
      await click(one)
      assert.equal(one.inputBox.value, "fix: replace")
      assert.equal(two.inputBox.value, "keep me")
    }],
    ["never sends unstaged changes", async () => {
      writeFileSync(join(one.rootUri.fsPath, "a.txt"), "UNSTAGED-TEXT\n")
      replies = ["fix: x"]
      await click(one)
      assert.match(asked[0]!, /\+b/)
      assert.doesNotMatch(asked[0]!, /UNSTAGED-TEXT/)
    }],
    ["retries an invalid reply once", async () => {
      replies = ["Added a thing", "feat: second try"]
      await click(one)
      assert.equal(asked.length, 2)
      assert.equal(one.inputBox.value, "feat: second try")
    }],
    ["two invalid replies leave the box alone", async () => {
      one.inputBox.value = "mine"; replies = ["nope", "nope"]
      await click(one)
      assert.equal(one.inputBox.value, "mine")
      assert.match(problems[0]!.text, /valid Conventional Commits/)
      assert.deepEqual(ready, [])
    }],
    ["stop leaves the box alone and reports nothing", async () => {
      one.inputBox.value = "mine"; replies = ["hang"]
      const done = click(one)
      await until("the request", () => asked.length === 1)
      await click(one)
      assert.equal(asked.length, 1, "a second click must not start another run")
      const stopping = performance.now()
      await vscode.commands.executeCommand("oneClickCommitMessage.stop")
      await done
      assert.ok(performance.now() - stopping < 500)
      assert.equal(one.inputBox.value, "mine")
      assert.equal(problems.length, 0)
      await until("cleanup", () => closed === 1)
    }],
    ["toast follows the steps, then says the message is ready", async () => {
      one.inputBox.value = "old"; replies = ["feat: toast"]
      await click(one)
      assert.deepEqual(steps, ["Reading staged changes...", "Connecting to OpenCode...", "Writing with github-copilot/auto..."])
      assert.deepEqual(ready, ["feat: toast"], "shown once, after the box is filled")
    }],
    ["the agent works in the clicked repository and the toast shows what it does", async () => {
      activities = [{ tool: "read", input: { path: join(one.rootUri.fsPath, "a.txt") } }, { tool: "grep", input: { pattern: "total" } }, undefined]
      replies = ["feat: look first"]
      await click(one)
      assert.deepEqual(workspaces.map(workspace => workspace.directory), [one.rootUri.fsPath])
      assert.deepEqual(steps.slice(2), ["Writing with github-copilot/auto...", "Reading a.txt...", 'Searching for "total"...', "Writing with github-copilot/auto..."])
    }],
    ["cancelling while the agent reads leaves the box alone", async () => {
      one.inputBox.value = "mine"; replies = ["hang"]
      activities = [{ tool: "read", input: { path: "a.txt" } }]
      const done = click(one)
      await until("the agent to read", () => steps.at(-1) === "Reading a.txt...")
      cancelToast()
      await done
      assert.equal(one.inputBox.value, "mine")
      assert.deepEqual([ready, problems, kept], [[], [], []])
      await until("cleanup", () => closed === 1)
    }],
    ["the session is kept only when the setting says so", async () => {
      replies = ["feat: gone"]
      await click(one)
      await until("cleanup", () => closed === 1)
      assert.deepEqual(kept, [])
      await settings().update("keepSession", true, vscode.ConfigurationTarget.Global)
      replies = ["feat: stay"]
      await click(one)
      await until("cleanup", () => closed === 2)
      await settings().update("keepSession", undefined, vscode.ConfigurationTarget.Global)
      assert.deepEqual(kept, ["feat: stay"])
    }],
    ["the agent is told which staged files have unstaged edits", async () => {
      writeFileSync(join(one.rootUri.fsPath, "a.txt"), "UNSTAGED-TEXT\n")
      await until("Git to notice", async () => { await one.status(); return one.state.workingTreeChanges.length === 1 }) // It refreshes by itself only in a focused window.
      replies = ["fix: x"]
      await click(one)
      assert.match(/<files>[^]*<\/files>/.exec(asked[0]!)![0], /a\.txt \(\+\d+ -\d+, also has unstaged edits\)/)
    }],
    ["Undo puts the replaced text back, even after an edit", async () => {
      one.inputBox.value = "my draft\n\nwith a body"; replies = ["feat: first"]
      await click(one)
      one.inputBox.value += " edited"
      undo!()
      assert.equal(one.inputBox.value, "my draft\n\nwith a body")
    }],
    ["Undo is offered only when different text was replaced", async () => {
      for (const [before, offered] of [["", false], ["  \n", false], ["feat: same", false], ["feat: other", true]] as const) {
        one.inputBox.value = before; replies = ["feat: same"]
        await click(one)
        assert.equal(undo !== undefined, offered, JSON.stringify(before))
      }
    }],
    ["Cancel in the toast leaves the box alone and shows nothing else", async () => {
      one.inputBox.value = "mine"; replies = ["hang"]
      const done = click(one)
      await until("the request", () => asked.length === 1)
      cancelToast()
      await done
      assert.equal(one.inputBox.value, "mine")
      assert.deepEqual([ready, problems], [[], []])
      await until("cleanup", () => closed === 1)
    }],
    ["nothing staged offers Stage All, which stages and continues", async () => {
      writeFileSync(join(two.rootUri.fsPath, "new.txt"), "n\n")
      answer = () => "stageAll"; replies = ["feat: add new file"]
      await click(two)
      assert.deepEqual(problems.map(problem => problem.actions), [["stageAll"]])
      assert.match(git(two, "diff", "--cached", "--name-only"), /new\.txt/)
      assert.equal(two.inputBox.value, "feat: add new file")
    }],
    ["possible secrets are sent only after confirmation", async () => {
      stage(two, "config.txt", `AKIA${"A".repeat(16)}\n`)
      two.inputBox.value = "mine"
      await click(two)
      assert.equal(asked.length, 0)
      assert.equal(two.inputBox.value, "mine")
      confirm = true; replies = ["chore: add config"]
      await click(two)
      assert.equal(two.inputBox.value, "chore: add config")
    }],
    ["a badly written model setting offers Choose Model", async () => {
      await settings().update("model", "auto", vscode.ConfigurationTarget.Global)
      await click(one)
      assert.ok(problems[0]!.actions.includes("chooseModel"))
      assert.equal(hooks.status.text, "$(sparkle) Choose model")
      await settings().update("model", "github-copilot/auto", vscode.ConfigurationTarget.Global)
    }],
    ["without a clicked repository it asks which one", async () => {
      replies = ["docs: picked"]; one.inputBox.value = ""; two.inputBox.value = ""
      const done = vscode.commands.executeCommand("oneClickCommitMessage.generate")
      await sleep(500)
      await vscode.commands.executeCommand("workbench.action.acceptSelectedQuickOpenItem")
      await done
      assert.deepEqual([one.inputBox.value, two.inputBox.value].sort(), ["", "docs: picked"])
    }],
  ]
  let failed = 0
  for (const [name, body] of tests) {
    replies = []; asked = []; opened = []; workspaces = []; kept = []; activities = []; undo = undefined; steps = []; ready = []; problems = []; closed = 0; confirm = false; answer = () => undefined
    try {
      await Promise.race([body(), sleep(12_000).then(() => { throw new Error("test timed out") })])
      report(`pass  ${name}`)
    } catch (error) {
      failed++
      report(`FAIL  ${name}\n      ${error instanceof Error ? error.message : error}`)
      await vscode.commands.executeCommand("oneClickCommitMessage.stop")
      await vscode.commands.executeCommand("workbench.action.closeQuickOpen")
    }
  }
  const times: number[] = []
  for (let i = 0; i < 15; i++) {
    replies = ["feat: timing"]; asked = []
    await sleep(400) // Back-to-back clicks would also measure the previous run's toasts closing.
    const started = performance.now()
    const push = asked.push.bind(asked)
    asked.push = (...items) => { times.push(performance.now() - started); return push(...items) }
    await click(one)
  }
  times.sort((a, b) => a - b)
  report(`click to request: median ${times[7]?.toFixed(0)} ms, max ${times.at(-1)?.toFixed(0)} ms`)
  report(failed ? `${failed} FAILED` : "ALL PASSED")
  if (failed) throw new Error(`${failed} failed`)
}
