import * as vscode from "vscode"
import type { Prepared } from "./diff"
import { ACTION_LABELS, type Action, CommitMessageError, describeProblem } from "./errors"
import { generate } from "./generate"
import { pickRepository, readStagedChanges, type Repository, stageAll } from "./git"
import { pickModel, readModel, saveModel } from "./models"
import { type Backend, OpenCodeBackend } from "./opencode"

const LINKS = {
  installGuide: "https://opencode.ai/docs/",
  setupGuide: "https://opencode.ai/docs/providers/",
}

/** Replaceable parts, so tests inside VS Code need no model and no clicks on dialogs. */
export interface Hooks {
  backend: Backend
  showProblem(text: string, actions: Action[]): Promise<Action | undefined>
  confirmSecrets(secrets: Prepared["secrets"]): Promise<boolean>
}

let running: AbortController | undefined
let backend: OpenCodeBackend | undefined

export function activate(context: vscode.ExtensionContext): { hooks: Hooks } | undefined {
  const output = vscode.window.createOutputChannel("One-Click Commit Message", { log: true })
  const log = (line: string) => output.info(line)
  backend = new OpenCodeBackend(context.globalStorageUri.fsPath, log)
  const hooks: Hooks = { backend, showProblem, confirmSecrets }

  const setRunning = (controller: AbortController | undefined) => {
    running = controller
    void vscode.commands.executeCommand("setContext", "oneClickCommitMessage.running", controller !== undefined)
  }

  const chooseModel = async () => {
    const model = await pickModel(hooks.backend, readModel().raw, () => open("setupGuide"))
    if (model) await saveModel(model)
    return model
  }

  /** Returns the problem to report, if any. */
  const attempt = async (repository: Repository): Promise<CommitMessageError | undefined> => {
    const controller = new AbortController()
    setRunning(controller)
    try {
      const { raw, model: saved } = readModel()
      if (raw && !saved) throw new CommitMessageError("no-model", `"${raw}" is not in the form provider/model`)
      const model = saved ?? await chooseModel()
      if (!model || controller.signal.aborted) return
      const settings = vscode.workspace.getConfiguration("oneClickCommitMessage", repository.rootUri)
      const message = await vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl }, () => generate(hooks.backend, {
        model,
        instructions: settings.get("instructions", ""),
        language: settings.get("language", "English"),
        exclude: settings.get<string[]>("exclude", []),
        readChanges: signal => readStagedChanges(repository, signal),
        confirmSecrets: secrets => hooks.confirmSecrets(secrets),
        log,
      }, controller.signal))
      if (message !== undefined && !controller.signal.aborted) repository.inputBox.value = message
    } catch (error) {
      if (controller.signal.aborted) return
      return error instanceof CommitMessageError ? error : new CommitMessageError("failed", String(error))
    } finally {
      setRunning(undefined)
    }
  }

  const run = async (clicked?: vscode.Uri) => {
    if (running) return
    let repository: Repository | undefined
    while (!running) {
      let error: CommitMessageError | undefined
      try {
        repository ??= await pickRepository(clicked)
        if (!repository || running) return
        error = await attempt(repository)
      } catch (failure) {
        error = failure instanceof CommitMessageError ? failure : new CommitMessageError("failed", String(failure))
      }
      if (!error) return
      output.warn(`${error.problem} ${error.detail.slice(0, 500)}`)
      const { text, actions } = describeProblem(error.problem)
      const action = await hooks.showProblem(text, actions)
      if (action === "stageAll") {
        const staged = await reportFailure(async () => { await stageAll(repository!); return true })
        if (!staged) return
      } else if (action === "chooseModel") {
        if (!(await reportFailure(chooseModel))) return
      }
      else if (action !== "retry") return perform(action)
    }
  }

  const perform = (action: Action | undefined) => {
    if (action === "showLog") output.show()
    if (action === "installGuide" || action === "setupGuide") open(action)
  }

  /** For steps outside a run, where there is nothing to retry. */
  const reportFailure = async <T>(step: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await step()
    } catch (error) {
      const { problem, detail } = error instanceof CommitMessageError ? error : new CommitMessageError("failed", String(error))
      output.warn(`${problem} ${detail.slice(0, 500)}`)
      const { text, actions } = describeProblem(problem)
      perform(await hooks.showProblem(text, actions.filter(action => action !== "retry" && action !== "chooseModel")))
      return undefined
    }
  }

  context.subscriptions.push(
    output,
    vscode.commands.registerCommand("oneClickCommitMessage.generate", (source?: { rootUri?: vscode.Uri }) => run(source?.rootUri)),
    vscode.commands.registerCommand("oneClickCommitMessage.stop", () => running?.abort()),
    vscode.commands.registerCommand("oneClickCommitMessage.chooseModel", () => reportFailure(chooseModel)),
    vscode.commands.registerCommand("oneClickCommitMessage.showLog", () => output.show()),
  )
  return context.extensionMode === vscode.ExtensionMode.Test ? { hooks } : undefined
}

/** VS Code waits a few seconds for this, enough to stop the request and delete the session. */
export async function deactivate(): Promise<void> {
  running?.abort()
  await backend?.finishCleanup()
}

function open(link: keyof typeof LINKS): void {
  void vscode.env.openExternal(vscode.Uri.parse(LINKS[link]))
}

async function showProblem(text: string, actions: Action[]): Promise<Action | undefined> {
  const chosen = await vscode.window.showErrorMessage(text, ...actions.map(action => ACTION_LABELS[action]))
  return actions.find(action => ACTION_LABELS[action] === chosen)
}

async function confirmSecrets(secrets: Prepared["secrets"]): Promise<boolean> {
  const list = secrets.slice(0, 5).map(({ path, kind }) => `${path}: possible ${kind}`)
  if (secrets.length > 5) list.push(`and ${secrets.length - 5} more files`)
  // Listing Cancel first makes it the default button.
  const cancel: vscode.MessageItem = { title: "Cancel", isCloseAffordance: true }
  const send: vscode.MessageItem = { title: "Send Anyway" }
  const chosen = await vscode.window.showWarningMessage(
    "The staged changes may contain secrets. Send them to the model provider?",
    { modal: true, detail: list.join("\n") },
    cancel, send,
  )
  return chosen === send
}
