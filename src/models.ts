import * as vscode from "vscode"
import { type Backend, formatModel, type ModelRef, parseModel } from "./opencode"

interface Item extends vscode.QuickPickItem { model?: ModelRef; setup?: boolean }

/** Shows the picker at once and fills it as OpenCode reports models. Undefined means dismissed. */
export function pickModel(backend: Backend, current: string, onSetup: () => void): Promise<ModelRef | undefined> {
  return new Promise((resolve, reject) => {
    const picker = vscode.window.createQuickPick<Item>()
    const stop = new AbortController()
    let result: ModelRef | undefined
    picker.title = "Choose a model for commit messages"
    picker.placeholder = "Loading models from OpenCode..."
    picker.matchOnDescription = true
    picker.busy = true
    picker.onDidAccept(() => {
      const [item] = picker.selectedItems
      if (!item) return
      if (item.setup) onSetup()
      result = item.model
      picker.hide()
    })
    picker.onDidHide(() => {
      stop.abort()
      picker.dispose()
      resolve(result)
    })
    picker.show()

    backend.watchModels((models, settled) => {
      const active = picker.activeItems[0]?.model
      const items: Item[] = models
        .map(model => ({ model, id: formatModel(model) }))
        .sort((a, b) => Number(b.id === current) - Number(a.id === current) || a.id.localeCompare(b.id))
        .map(({ model, id }) => ({ label: model.name, description: id, model, ...(id === current && { detail: "Current model" }) }))
      if (settled && items.length === 0) items.push({ label: "No supported models found", detail: "Connect a provider in OpenCode. Its free models only work inside OpenCode.", setup: true })
      picker.items = items
      picker.busy = !settled
      picker.placeholder = settled ? "Select a model" : "Select a model (still loading the list)"
      // Keep the highlighted row when the list refreshes underneath the user.
      const same = active && items.find(item => item.model && formatModel(item.model) === formatModel(active))
      if (same) picker.activeItems = [same]
    }, stop.signal).catch(error => {
      if (stop.signal.aborted) return
      reject(error)
      picker.hide()
    })
  })
}

export function readModel(): { raw: string; model: ModelRef | undefined } {
  const raw = vscode.workspace.getConfiguration("oneClickCommitMessage").get("model", "").trim()
  return { raw, model: parseModel(raw) }
}

export async function saveModel(model: ModelRef): Promise<void> {
  const settings = vscode.workspace.getConfiguration("oneClickCommitMessage")
  // A workspace value would keep winning over the user setting, so update the one in effect.
  const target = settings.inspect("model")?.workspaceValue === undefined ? vscode.ConfigurationTarget.Global : vscode.ConfigurationTarget.Workspace
  await settings.update("model", formatModel(model), target)
}
