export type Problem =
  | "no-repo" | "nothing-staged" | "conflicts"
  | "no-opencode" | "old-opencode" | "no-model" | "no-effort" | "free-limit" | "auth" | "rate-limit"
  | "timeout" | "invalid-message" | "failed"

export type Action = "stageAll" | "installGuide" | "setupGuide" | "chooseModel" | "retry" | "showLog"

/** A failure the user can do something about. `detail` goes to the log only. */
export class CommitMessageError extends Error {
  /** `transient` means the same request may well work if sent again at once. */
  constructor(readonly problem: Problem, readonly detail = "", readonly transient = false) {
    super(problem)
    this.name = "CommitMessageError"
  }
}

export const ACTION_LABELS: Record<Action, string> = {
  stageAll: "Stage All",
  installGuide: "Open Install Guide",
  setupGuide: "Open Setup Guide",
  chooseModel: "Choose Model",
  retry: "Retry",
  showLog: "Show Log",
}

const PROBLEMS: Record<Problem, { text: string; actions: Action[] }> = {
  "no-repo": { text: "No Git repository is open.", actions: [] },
  "nothing-staged": { text: "Nothing is staged.", actions: ["stageAll"] },
  "conflicts": { text: "Resolve the merge conflicts first.", actions: [] },
  "no-opencode": { text: "OpenCode is not installed, or VS Code cannot find it. If you just installed it, restart VS Code.", actions: ["installGuide", "retry"] },
  "old-opencode": { text: "OpenCode 2 or later is required.", actions: ["installGuide", "retry"] },
  "no-model": { text: "The chosen model is not available in OpenCode.", actions: ["chooseModel", "setupGuide"] },
  "no-effort": { text: "The chosen reasoning effort is not available for this model.", actions: ["chooseModel"] },
  "free-limit": { text: "This free model only works inside OpenCode. Choose another model.", actions: ["chooseModel"] },
  "auth": { text: "The model provider rejected your sign-in. Connect it again in OpenCode.", actions: ["setupGuide", "chooseModel", "showLog"] },
  "rate-limit": { text: "The model provider's usage limit was reached.", actions: ["retry", "chooseModel", "showLog"] },
  "timeout": { text: "The model took too long to answer.", actions: ["retry", "chooseModel", "showLog"] },
  "invalid-message": { text: "The model did not return a valid Conventional Commits message.", actions: ["retry", "chooseModel"] },
  "failed": { text: "Could not generate a commit message.", actions: ["retry", "showLog"] },
}

export const describeProblem = (problem: Problem) => PROBLEMS[problem]

/** Sorts an error reported by OpenCode for a model request. */
export function fromModelError(error: { type?: string; message?: string; status?: number }): CommitMessageError {
  const type = error.type ?? "", message = error.message ?? ""
  const detail = [type, error.status, message].filter(Boolean).join(" ")
  const problem: Problem =
    /variant unavailable|auto tier .* is not enabled/i.test(message) ? "no-effort"
    : /free-limit/.test(type) || /free usage limit/i.test(message) ? "free-limit"
    : error.status === 401 || error.status === 403 || /auth/i.test(type) ? "auth"
    : error.status === 429 || /rate|quota/i.test(type) ? "rate-limit"
    : /model.*(?:not[ -]?(?:found|supported|available)|unavailable)|unsupported.?model/i.test(`${type} ${message}`) ? "no-model"
    : "failed"
  // The model was in OpenCode's list, so "unknown model" is usually Copilot's Auto routing timing out.
  // With a reasoning effort, OpenCode reports the same timeout as "could not select tier".
  return new CommitMessageError(problem, detail, problem === "no-model" || /auto could not select/i.test(message))
}
