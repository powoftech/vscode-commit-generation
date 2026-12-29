import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, readdir, rm, stat, writeFile } from "node:fs/promises"
import { delimiter, isAbsolute, join, relative } from "node:path"
import { OpenCode, type OpenCodeClient } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { PermissionRule } from "./diff"
import { CommitMessageError, fromModelError } from "./errors"

/** `variant` is OpenCode's name for a reasoning effort. Without one, the model's default applies. */
export interface ModelRef { providerID: string; id: string; variant?: string }
export interface Model { providerID: string; id: string; name: string; variants: string[] }

/** A tool the agent is using. */
export interface Activity { tool: string; input: Record<string, unknown> }
export interface Reply { text: string; toolCalls: number }

export interface Conversation {
  /** Reports each tool the agent uses, and undefined when the model goes on after one. */
  ask(text: string, onActivity?: (activity: Activity | undefined) => void): Promise<Reply>
  /** Stops any running request, then deletes the session, or keeps it under the given title. Never throws. */
  close(keepAs?: string): Promise<void>
}

/** Where the agent works and what it may do there. */
export interface Workspace { directory: string; permissions: PermissionRule[] }

export interface Backend {
  open(model: ModelRef, workspace: Workspace, signal: AbortSignal): Promise<Conversation>
  /** Reports the model list now and whenever it changes, until aborted. */
  watchModels(onModels: (models: Model[], settled: boolean) => void, signal: AbortSignal): Promise<void>
}

const TITLE = "One-Click Commit Message"
/** Named, so that a custom default agent cannot change the result. */
const AGENT = "build"
const LEFTOVER_AGE = 10 * 60_000
const MODEL_WAIT = 10_000
/** A service that has just started was seen to need 17 s before it listed Copilot's Auto model. */
const MODEL_WAIT_AFTER_START = 30_000
const EVENTS = [
  "session.step.started", "session.text.ended", "session.retry.scheduled",
  "session.execution.succeeded", "session.execution.failed", "session.execution.interrupted",
  "session.tool.input.started", "session.tool.called", "session.tool.failed", "permission.asked",
] as const

/** The form OpenCode uses too: `provider/model`, or `provider/model#variant`. */
export const formatModel = ({ providerID, id, variant }: ModelRef) => `${providerID}/${id}${variant ? `#${variant}` : ""}`

/** The same for people to read. */
export const describeModel = ({ providerID, id, variant }: ModelRef) => `${providerID}/${id}${variant ? ` · ${variant}` : ""}`

export function parseModel(value: string): ModelRef | undefined {
  const [, providerID, id, variant] = /^([^/]+)\/([^#]+)(?:#([^#]+))?$/.exec(value)?.map(part => part?.trim()) ?? []
  if (!providerID || !id || variant === "") return undefined
  return { providerID, id, ...(variant && { variant }) }
}

const MAX_TARGET = 60

/** What the agent is doing, for the progress toast. */
export function describeActivity({ tool, input }: Activity, directory: string): string {
  const text = (value: unknown) => typeof value === "string" ? value.replace(/\s+/g, " ").trim() : ""
  const short = (value: string) => value.length > MAX_TARGET ? `${value.slice(0, MAX_TARGET - 1)}…` : value
  if (tool === "read") {
    const raw = text(input.path)
    const inside = isAbsolute(raw) ? relative(directory, raw) : raw
    const path = inside.replaceAll("\\", "/")
    // The end of a path says more than its start.
    return path && path !== "." ? `Reading ${path.length > MAX_TARGET ? `…${path.slice(1 - MAX_TARGET)}` : path}...` : "Reading the project folder..."
  }
  const pattern = short(text(input.pattern))
  if (tool === "grep" && pattern) return `Searching for "${pattern}"...`
  if (tool === "glob" && pattern) return `Looking for ${pattern}...`
  return "Looking at the code..."
}

/** VS Code writes Windows drives in lowercase. OpenCode started in a terminal does not, and would see another folder. */
export const canonicalDirectory = (path: string) => path.replace(/^[a-z](?=:[\\/])/, drive => drive.toUpperCase())

interface Listed { providerID: string; id: string; enabled: boolean; variants: readonly { id: string }[] }

/** Why OpenCode cannot use this model right now, or undefined if it can. */
export function findProblem(listed: readonly Listed[], model: ModelRef): "no-model" | "no-effort" | undefined {
  const found = listed.find(item => item.enabled && item.id === model.id && item.providerID === model.providerID)
  if (!found) return "no-model"
  return model.variant && !found.variants.some(variant => variant.id === model.variant) ? "no-effort" : undefined
}

/** npm installs OpenCode on Windows as a .cmd file, which Node can only start through cmd.exe. */
export function cliCommand(env = process.env, platform = process.platform, exists: (path: string) => boolean = existsSync): string[] {
  if (platform !== "win32") return ["opencode"]
  const path = Object.entries(env).find(([key]) => key.toLowerCase() === "path")?.[1] ?? ""
  for (const dir of path.split(delimiter).filter(Boolean)) {
    if (exists(join(dir, "opencode.exe"))) return [join(dir, "opencode.exe")]
    if (exists(join(dir, "opencode.cmd"))) return ["cmd.exe", "/d", "/c", "opencode.cmd"]
  }
  return ["opencode"]
}

export class OpenCodeBackend implements Backend {
  /** An empty folder for listing models, so no project settings are loaded for that. */
  private readonly directory: string
  private readonly records: string
  private cleaned = false
  private startedAt = -Infinity
  /** Sessions this instance is done with but could not delete yet. */
  private readonly undeleted = new Set<string>()
  private readonly closing = new Set<Promise<void>>()

  /** `storage` is a folder only this extension uses. */
  constructor(storage: string, private readonly log: (line: string) => void) {
    this.directory = join(storage, "empty")
    this.records = join(storage, "sessions")
  }

  private async connect(): Promise<OpenCodeClient> {
    const started = performance.now()
    await Promise.all([mkdir(this.directory, { recursive: true }), mkdir(this.records, { recursive: true })])
    const command = cliCommand()
    try {
      // No `version`: asking for one could replace a service the user is running.
      const endpoint = await Service.ensure({
        command: [...command, "serve", "--service"],
        env: { NoDefaultCurrentDirectoryInExePath: "1" },
        onStart: () => { this.startedAt = Date.now() },
      })
      const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
      this.log(`Connected to OpenCode in ${Math.round(performance.now() - started)} ms`)
      if (!this.cleaned) {
        this.cleaned = true
        void this.removeLeftovers(client)
      }
      for (const sessionID of this.undeleted) void this.track(() => this.removeSession(client, sessionID))
      return client
    } catch (error) {
      throw await this.explainConnectFailure(command, error)
    }
  }

  private explainConnectFailure(command: string[], error: unknown): Promise<CommitMessageError> {
    const detail = describe(error)
    const [file, ...args] = command
    return new Promise(resolve => {
      execFile(file!, [...args, "--version"], { timeout: 5000, windowsHide: true }, (failure, stdout) => {
        if ((failure as NodeJS.ErrnoException | null)?.code === "ENOENT") return resolve(new CommitMessageError("no-opencode", detail))
        const major = /(\d+)\.\d+\.\d+/.exec(stdout)?.[1]
        resolve(new CommitMessageError(major && Number(major) < 2 ? "old-opencode" : "failed", detail))
      })
    })
  }

  /** Deletes sessions this extension created but could not delete, for example because VS Code was closed. */
  private async removeLeftovers(client: OpenCodeClient): Promise<void> {
    try {
      for (const sessionID of await readdir(this.records)) {
        // A recent one may still be in use by another VS Code window.
        const { mtimeMs } = await stat(join(this.records, sessionID))
        if (Date.now() - mtimeMs > LEFTOVER_AGE) await this.removeSession(client, sessionID)
      }
    } catch (error) {
      this.log(`Could not clean up old sessions: ${describe(error)}`)
    }
  }

  private async removeSession(client: OpenCodeClient, sessionID: string): Promise<void> {
    try {
      await client.session.remove({ sessionID }, { signal: AbortSignal.timeout(10_000) })
    } catch (error) {
      if ((error as { _tag?: string })?._tag !== "SessionNotFoundError") {
        this.undeleted.add(sessionID)
        this.log(`Could not delete session ${sessionID}, will try again later: ${describe(error)}`)
        return
      }
    }
    this.undeleted.delete(sessionID)
    await rm(join(this.records, sessionID), { force: true })
  }

  private modelDeadline(): number {
    return Math.max(Date.now() + MODEL_WAIT, this.startedAt + MODEL_WAIT_AFTER_START)
  }

  /** The list is empty or wrong for a moment after OpenCode starts, so one look is not enough. */
  private async waitForModel(client: OpenCodeClient, model: ModelRef, directory: string, signal: AbortSignal): Promise<void> {
    const deadline = this.modelDeadline()
    while (true) {
      const { data } = await client.model.list({ location: { directory } }, { signal })
      const problem = findProblem(data, model)
      if (!problem) return
      if (Date.now() > deadline) throw new CommitMessageError(problem, `${formatModel(model)} is not in OpenCode's model list`)
      await sleep(200, signal)
    }
  }

  async open(model: ModelRef, workspace: Workspace, signal: AbortSignal): Promise<Conversation> {
    const directory = canonicalDirectory(workspace.directory)
    const client = await this.connect()
    signal.throwIfAborted()
    await this.waitForModel(client, model, directory, signal)
    const { id: sessionID } = await client.session.create({
      title: TITLE,
      agent: AGENT,
      model: { id: model.id, providerID: model.providerID, ...(model.variant && { variant: model.variant }) },
      location: { directory },
      permissions: workspace.permissions,
    })
    const stream = new AbortController()
    let running = false
    let closing: Promise<void> | undefined
    const close = (keepAs?: string) => closing ??= this.track(async () => {
      stream.abort()
      if (running) await client.session.interrupt({ sessionID }, { signal: AbortSignal.timeout(5000) }).catch(error => this.log(`Could not stop the request: ${describe(error)}`))
      if (keepAs === undefined) return this.removeSession(client, sessionID)
      // Forget it first, so that no later cleanup can delete it.
      await rm(join(this.records, sessionID), { force: true })
      await client.session.update({ sessionID, title: keepAs }, { signal: AbortSignal.timeout(5000) })
    })

    try {
      await writeFile(join(this.records, sessionID), "")
      signal.throwIfAborted()
      const events = client.event.subscribe({ types: [...EVENTS], signal: stream.signal })[Symbol.asyncIterator]()
      // The server confirms the subscription first. Prompting earlier could miss events.
      await abortable(events.next(), signal)

      const ask: Conversation["ask"] = async (text, onActivity = () => {}) => {
        try {
          return await send(text, onActivity)
        } catch (error) {
          if (signal.aborted || error instanceof CommitMessageError) throw error
          throw new CommitMessageError("failed", `Lost the connection to OpenCode: ${describe(error)}`, true)
        }
      }
      const send = async (text: string, onActivity: (activity: Activity | undefined) => void): Promise<Reply> => {
        const started = performance.now()
        running = true
        await abortable(client.session.prompt({ sessionID, text }, { signal }), signal)
        let reply = "", steps = 0, toolCalls = 0
        const tools = new Map<string, string>()
        while (true) {
          const { value: event, done } = await abortable(events.next(), signal)
          if (done) throw new CommitMessageError("failed", "OpenCode closed the event stream", true)
          if ("sessionID" in event.data && event.data.sessionID !== sessionID) continue
          switch (event.type) {
            case "server.connected":
              // The stream dropped and came back, so the reply may have been missed.
              throw new CommitMessageError("failed", "The connection to OpenCode was interrupted", true)
            case "session.step.started":
              // Only the text of the last step is the answer. Earlier steps end in tool calls.
              reply = ""
              if (steps++ > 0) onActivity(undefined)
              this.log(`Model: ${formatModel(event.data.model)}`)
              break
            case "session.text.ended":
              reply += event.data.text
              break
            case "session.tool.input.started":
              tools.set(event.data.id, event.data.name)
              break
            case "session.tool.called": {
              const tool = tools.get(event.data.id) ?? "unknown"
              toolCalls++
              this.log(`Tool: ${tool}`)
              onActivity({ tool, input: event.data.input })
              break
            }
            case "session.tool.failed":
              // The agent sees this too and carries on. The message is left out, as it may quote code.
              this.log(`Tool ${tools.get(event.data.id) ?? "unknown"} failed: ${event.data.error.type}`)
              break
            case "permission.asked":
              // The rules leave nothing to ask, but a plugin could. Nobody would answer, so do not wait.
              this.log(`Refused permission: ${event.data.action}`)
              await client.permission.reply({ sessionID, requestID: event.data.id, decision: "reject" }, { signal })
              break
            case "session.retry.scheduled":
              this.log(`OpenCode is retrying: ${event.data.error.type} ${event.data.error.message}`)
              break
            case "session.execution.succeeded":
              running = false
              this.log(`Reply after ${Math.round(performance.now() - started)} ms, ${steps} steps, ${toolCalls} tool calls`)
              return { text: reply, toolCalls }
            case "session.execution.failed":
              running = false
              throw fromModelError(event.data.error)
            case "session.execution.interrupted":
              running = false
              throw new CommitMessageError("failed", `Interrupted: ${event.data.reason}`)
          }
        }
      }
      return { ask, close }
    } catch (error) {
      void close()
      throw error
    }
  }

  private track(work: () => Promise<void>): Promise<void> {
    const promise = work().catch(error => this.log(`Could not clean up: ${describe(error)}`)).finally(() => this.closing.delete(promise))
    this.closing.add(promise)
    return promise
  }

  async finishCleanup(): Promise<void> {
    // Lets a run that was just aborted reach its own cleanup first.
    await new Promise(resolve => setTimeout(resolve))
    await Promise.all(this.closing)
  }

  async watchModels(onModels: (models: Model[], settled: boolean) => void, signal: AbortSignal): Promise<void> {
    const client = await this.connect()
    const deadline = this.modelDeadline()
    let previous = ""
    while (!signal.aborted) {
      const { data } = await client.model.list({ location: { directory: this.directory } }, { signal })
      const models = data
        .filter(model => model.enabled && (model.type ?? "chat") === "chat" && model.status !== "deprecated" && !isFreeTier(model))
        .map(({ providerID, id, name, variants }) => ({ providerID, id, name, variants: variants.map(variant => variant.id) }))
      const settled = Date.now() > deadline
      const current = JSON.stringify([models, settled])
      if (current !== previous) onModels(models, settled)
      previous = current
      await sleep(settled ? 2000 : 300, signal)
    }
  }
}

interface Priced { providerID: string; cost: readonly { input: number; output: number }[] }

/** OpenCode's free models refuse requests from other programs. */
export const isFreeTier = (model: Priced) =>
  model.providerID === "opencode" && model.cost.length > 0 && model.cost.every(cost => cost.input === 0 && cost.output === 0)

function describe(error: unknown): string {
  if (!(error instanceof Error)) return String((error as { message?: string })?.message ?? error)
  return error.cause ? `${error.message}: ${describe(error.cause)}` : error.message
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return abortable(new Promise(resolve => setTimeout(resolve, ms)), signal)
}

/** Rejects as soon as the signal fires, without waiting for the work itself to notice. */
export function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    if (signal.aborted) stop()
    else signal.addEventListener("abort", stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop))
  })
}
