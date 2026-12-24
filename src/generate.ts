import { type FileChange, prepareDiff, type Prepared } from "./diff"
import { CommitMessageError } from "./errors"
import { buildPrompt, buildRetryPrompt, clean, validate } from "./message"
import { abortable, type Backend, type ModelRef } from "./opencode"

export interface Request {
  model: ModelRef
  instructions: string
  language: string
  exclude: string[]
  readChanges(signal: AbortSignal): Promise<FileChange[]>
  /** Asks whether to send text that looks like it contains secrets. */
  confirmSecrets(secrets: Prepared["secrets"]): Promise<boolean>
  log(line: string): void
  timeout?: number
}

/** Returns a valid message, or undefined when the user chose not to send possible secrets. */
export async function generate(backend: Backend, request: Request, signal: AbortSignal): Promise<string | undefined> {
  const started = performance.now()
  // Getting a session ready takes about as long as reading the diff, so do both at once.
  const sessions: ReturnType<Backend["open"]>[] = []
  const open = () => {
    const opening = backend.open(request.model, signal)
    opening.catch(() => {})
    sessions.push(opening)
    return opening
  }
  const opening = open()
  try {
    const changes = await request.readChanges(signal)
    if (changes.length === 0) throw new CommitMessageError("nothing-staged")
    const { files, diff, secrets } = prepareDiff(changes, request.exclude)
    request.log(`Read ${changes.length} staged files in ${Math.round(performance.now() - started)} ms`)
    if (secrets.length > 0 && !(await abortable(request.confirmSecrets(secrets), signal))) return undefined

    const timeout = AbortSignal.timeout(request.timeout ?? 60_000)
    const limit = AbortSignal.any([signal, timeout])
    const { instructions, language } = request
    const prompt = buildPrompt({ files, diff, instructions, language })
    const ask = async (opening: ReturnType<Backend["open"]>) => {
      const conversation = await abortable(opening, limit)
      request.log(`Ready to send after ${Math.round(performance.now() - started)} ms`)
      return { conversation, reply: await abortable(conversation.ask(prompt), limit) }
    }
    try {
      const { conversation, reply } = await ask(opening).catch(error => {
        if (!(error instanceof CommitMessageError && error.transient)) throw error
        request.log(`Trying again after a temporary problem: ${error.detail}`)
        return ask(open())
      })
      let message = clean(reply)
      let errors = validate(message)
      if (errors.length > 0) {
        request.log(`Retrying, the reply was not valid: ${errors.join(" ")}`)
        message = clean(await abortable(conversation.ask(buildRetryPrompt(errors)), limit))
        errors = validate(message)
      }
      if (errors.length > 0) throw new CommitMessageError("invalid-message", errors.join(" "))
      return message
    } catch (error) {
      if (timeout.aborted && !signal.aborted) throw new CommitMessageError("timeout")
      throw error
    }
  } finally {
    // In the background, so the message appears without waiting for the cleanup.
    for (const session of sessions) void session.then(conversation => conversation.close(), () => {})
  }
}
