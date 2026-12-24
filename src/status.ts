import * as vscode from "vscode"
import { watchRepositories } from "./git"
import { readModel } from "./models"
import { describeModel } from "./opencode"

/** Shows the chosen model in windows with a Git repository. Reads only the setting, so it never starts OpenCode. */
export function createStatus(subscriptions: vscode.Disposable[]): vscode.StatusBarItem {
  const item = vscode.window.createStatusBarItem("model", vscode.StatusBarAlignment.Right)
  item.name = "Commit Message Model"
  item.command = "oneClickCommitMessage.chooseModel"
  const update = () => {
    const { model } = readModel()
    item.text = `$(sparkle) ${model ? describeModel(model) : "Choose model"}`
    item.tooltip = model ? `Commit messages: ${describeModel(model)}\nClick to change` : "Choose a model for commit messages"
  }
  update()
  subscriptions.push(
    item,
    vscode.workspace.onDidChangeConfiguration(event => { if (event.affectsConfiguration("oneClickCommitMessage.model")) update() }),
    watchRepositories(any => any ? item.show() : item.hide()),
  )
  return item
}
