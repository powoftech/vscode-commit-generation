import * as vscode from "vscode"
import { type Backend, formatModel, type Model, type ModelRef, parseModel } from "./opencode"

interface Item extends vscode.QuickPickItem { model?: Model; effort?: { variant?: string }; setup?: boolean }

const isSame = (a: ModelRef | undefined, b: ModelRef | undefined) => a?.providerID === b?.providerID && a?.id === b?.id

/**
 * Shows the picker at once and fills it as OpenCode reports models. Models that offer reasoning
 * efforts get a second step. Undefined means dismissed.
 */
export function pickModel(backend: Backend, current: ModelRef | undefined, onSetup: () => void): Promise<ModelRef | undefined> {
  return new Promise((resolve, reject) => {
    const picker = vscode.window.createQuickPick<Item>()
    const stop = new AbortController()
    let result: ModelRef | undefined
    let models: Model[] = [], settled = false
    /** The model whose effort is being chosen, in the second step. */
    let chosen: Model | undefined
    picker.matchOnDescription = true

    const showModels = (active: ModelRef | undefined) => {
      const items: Item[] = [...models]
        .sort((a, b) => Number(isSame(b, current)) - Number(isSame(a, current)) || formatModel(a).localeCompare(formatModel(b)))
        .map(model => ({ label: model.name, description: formatModel({ providerID: model.providerID, id: model.id }), model, ...(isSame(model, current) && { detail: "Current model" }) }))
      if (settled && items.length === 0) items.push({ label: "No supported models found", detail: "Connect a provider in OpenCode. Its free models only work inside OpenCode.", setup: true })
      picker.title = "Choose a model for commit messages"
      picker.placeholder = settled ? "Select a model" : items.length ? "Select a model (still loading the list)" : "Loading models from OpenCode..."
      picker.buttons = []
      picker.busy = !settled
      picker.items = items
      // Keep the highlighted row when the list refreshes underneath the user.
      const same = active && items.find(item => isSame(item.model, active))
      if (same) picker.activeItems = [same]
    }
    const showEfforts = (model: Model) => {
      const saved = isSame(model, current) ? { variant: current?.variant } : undefined
      const items = [undefined, ...model.variants].map((variant): Item => ({
        label: variant ?? "Default",
        ...(!variant && { description: "Use the model's own default" }),
        ...(saved && saved.variant === variant && { detail: "Current effort" }),
        effort: { variant },
      }))
      picker.title = `Choose a reasoning effort for ${model.name}`
      picker.placeholder = "Select a reasoning effort"
      picker.buttons = [vscode.QuickInputButtons.Back]
      picker.busy = false
      picker.value = ""
      picker.items = items
      picker.activeItems = [items.find(item => item.detail) ?? items[0]!]
    }

    picker.onDidAccept(() => {
      const [item] = picker.selectedItems
      if (!item) return
      if (item.model?.variants.length) {
        chosen = item.model
        return showEfforts(chosen)
      }
      if (item.setup) onSetup()
      const model = item.model ?? chosen
      if (model) result = { providerID: model.providerID, id: model.id, ...(item.effort?.variant && { variant: item.effort.variant }) }
      picker.hide()
    })
    picker.onDidTriggerButton(() => {
      const model = chosen
      chosen = undefined
      picker.value = ""
      showModels(model)
    })
    picker.onDidHide(() => {
      stop.abort()
      picker.dispose()
      resolve(result)
    })
    showModels(undefined)
    picker.show()

    backend.watchModels((...latest) => {
      [models, settled] = latest
      if (!chosen) showModels(picker.activeItems[0]?.model)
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
