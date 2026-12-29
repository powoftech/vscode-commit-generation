import { agentPermissions, type FileChange, prepareDiff, type Prepared } from "./diff"
import { CommitMessageError } from "./errors"
import { buildPrompt, buildRetryPrompt, clean, LOOK_PROMPT, validate } from "./message"
import { abortable, type Activity, type Backend, type Conversation, type ModelRef } from "./opencode"

/** What a run is doing right now, for the progress toast. */
export type Step = "reading" | "confirming" | "connecting" | "writing" | "exploring" | "retrying"

/** An agent decides for itself how much to read, so this only ends runs that got stuck. */
const TIMEOUT = 5 * 60_000

export interface Request {
  model: ModelRef
  /** The repository, where the agent works. */
  directory: string
  instructions: string
  language: string
  exclude: string[]
  readChanges(signal: AbortSignal): Promise<FileChange[]>
  /** Asks whether to send text that looks like it contains secrets. */
  confirmSecrets(secrets: Prepared["secrets"]): Promise<boolean>
  /** Keeps the session that wrote the message, titled with its first line. */
  keepSession: boolean
  /** `activity` comes with "exploring" only. */
  onStep(step: Step, activity?: Activity): void
  log(line: string): void
  timeout?: number
}

/** Returns a valid message, or undefined when the user chose not to send possible secrets. */
export async function generate(backend: Backend, request: Request, signal: AbortSignal): Promise<string | undefined> {
  const started = performance.now()
  // Getting a session ready takes about as long as reading the diff, so do both at once.
  const sessions: ReturnType<Backend["open"]>[] = []
  const workspace = { directory: request.directory, permissions: agentPermissions(request.exclude) }
  let keep: { conversation: Conversation; title: string } | undefined
  const open = () => {
    const opening = backend.open(request.model, workspace, signal)
    opening.catch(() => {})
    sessions.push(opening)
    return opening
  }
  const opening = open()
  try {
    request.onStep("reading")
    const changes = await request.readChanges(signal)
    if (changes.length === 0) throw new CommitMessageError("nothing-staged")
    const { files, diff, secrets } = prepareDiff(changes, request.exclude)
    request.log(`Read ${changes.length} staged files in ${Math.round(performance.now() - started)} ms`)
    if (secrets.length > 0) {
      request.onStep("confirming")
      if (!(await abortable(request.confirmSecrets(secrets), signal))) return undefined
    }
    request.onStep("connecting")

    const timeout = AbortSignal.timeout(request.timeout ?? TIMEOUT)
    const limit = AbortSignal.any([signal, timeout])
    const { instructions, language } = request
    const prompt = buildPrompt({ files, diff, instructions, language })
    const onActivity = (activity: Activity | undefined) => activity ? request.onStep("exploring", activity) : request.onStep("writing")
    const ask = async (opening: ReturnType<Backend["open"]>, step: Step) => {
      const conversation = await abortable(opening, limit)
      request.log(`Ready to send after ${Math.round(performance.now() - started)} ms`)
      request.onStep(step)
      return { conversation, reply: await abortable(conversation.ask(prompt, onActivity), limit) }
    }
    try {
      let { conversation, reply } = await ask(opening, "writing").catch(error => {
        if (!(error instanceof CommitMessageError && error.transient)) throw error
        request.log(`Trying again after a temporary problem: ${error.detail}`)
        request.onStep("retrying")
        return ask(open(), "retrying")
      })
      if (reply.toolCalls === 0 && diff) {
        request.log("Asking again, the agent did not look at the code")
        reply = await abortable(conversation.ask(LOOK_PROMPT, onActivity), limit)
      }
      let message = clean(reply.text)
      let errors = validate(message)
      if (errors.length > 0) {
        request.log(`Retrying, the reply was not valid: ${errors.join(" ")}`)
        request.onStep("retrying")
        message = clean((await abortable(conversation.ask(buildRetryPrompt(errors), onActivity), limit)).text)
        errors = validate(message)
      }
      if (errors.length > 0) throw new CommitMessageError("invalid-message", errors.join(" "))
      if (request.keepSession) keep = { conversation, title: message.split("\n")[0]! }
      return message
    } catch (error) {
      if (timeout.aborted && !signal.aborted) throw new CommitMessageError("timeout")
      throw error
    }
  } finally {
    // In the background, so the message appears without waiting for the cleanup.
    for (const session of sessions) void session.then(conversation => conversation.close(conversation === keep?.conversation ? keep.title : undefined), () => {})
  }
}
