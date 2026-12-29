import { spawn } from "node:child_process"
import * as vscode from "vscode"
import { DIFF_ARGS, type FileChange, parseDiff } from "./diff"
import { CommitMessageError } from "./errors"

/** The parts of VS Code's built-in Git extension API used here. */
interface GitApi {
  readonly state: "uninitialized" | "initialized"
  readonly onDidChangeState: vscode.Event<string>
  readonly git: { readonly path: string }
  readonly repositories: Repository[]
  readonly onDidOpenRepository: vscode.Event<Repository>
  readonly onDidCloseRepository: vscode.Event<Repository>
  getRepository(uri: vscode.Uri): Repository | null
}
export interface Repository {
  readonly rootUri: vscode.Uri
  readonly inputBox: { value: string }
  readonly state: { readonly mergeChanges: unknown[]; readonly workingTreeChanges: { readonly uri: vscode.Uri }[] }
  add(paths: string[]): Promise<void>
}

const OUTPUT_LIMIT = 32 * 1024 * 1024

async function gitApi(): Promise<GitApi> {
  const extension = vscode.extensions.getExtension<{ getAPI(version: 1): GitApi }>("vscode.git")
  let api: GitApi
  try {
    api = (await extension!.activate()).getAPI(1)
  } catch (error) {
    throw new CommitMessageError("no-repo", `The built-in Git extension is not available: ${error}`)
  }
  if (api.state !== "initialized") {
    await new Promise<void>(resolve => {
      const done = () => { clearTimeout(timer); listener.dispose(); resolve() }
      const timer = setTimeout(done, 5000)
      const listener = api.onDidChangeState(state => { if (state === "initialized") done() })
    })
  }
  return api
}

/** Reports whether any repository is open, now and whenever that may have changed. Reports nothing if Git is unavailable. */
export function watchRepositories(onChange: (any: boolean) => void): vscode.Disposable {
  const listeners: vscode.Disposable[] = []
  let disposed = false
  gitApi().then(api => {
    if (disposed) return
    const report = () => onChange(api.repositories.length > 0)
    listeners.push(api.onDidOpenRepository(report), api.onDidCloseRepository(report))
    report()
  }, () => {})
  return new vscode.Disposable(() => { disposed = true; for (const listener of listeners) listener.dispose() })
}

/** The clicked repository, else the only one, else asks. Undefined means the user dismissed the question. */
export async function pickRepository(clicked: vscode.Uri | undefined): Promise<Repository | undefined> {
  const api = await gitApi()
  const repository = clicked && api.getRepository(clicked)
  if (repository) return repository
  if (api.repositories.length === 0) throw new CommitMessageError("no-repo")
  if (api.repositories.length === 1) return api.repositories[0]
  const items = api.repositories.map(repository => ({
    label: repository.rootUri.path.split("/").at(-1) ?? "",
    description: repository.rootUri.fsPath,
    repository,
  }))
  return (await vscode.window.showQuickPick(items, { placeHolder: "Generate a commit message for which repository?" }))?.repository
}

export async function readStagedChanges(repository: Repository, signal: AbortSignal): Promise<FileChange[]> {
  if (repository.state.mergeChanges.length > 0) throw new CommitMessageError("conflicts")
  const { git } = await gitApi()
  const { output, truncated } = await run(git.path, DIFF_ARGS, repository.rootUri.fsPath, signal)
  try {
    const unstaged = new Set(repository.state.workingTreeChanges.map(change => change.uri.fsPath))
    return parseDiff(output, truncated).map(file =>
      unstaged.has(vscode.Uri.joinPath(repository.rootUri, file.path).fsPath) ? { ...file, unstaged: true } : file)
  } catch (error) {
    throw new CommitMessageError("failed", String(error))
  }
}

/** The Git extension treats an empty list as "everything"; passing the root folder fails. */
export const stageAll = (repository: Repository) => repository.add([])

function run(git: string, args: string[], cwd: string, signal: AbortSignal): Promise<{ output: string; truncated: boolean }> {
  return new Promise((resolve, reject) => {
    const child = spawn(git, args, { cwd, windowsHide: true, signal, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } })
    const chunks: Buffer[] = []
    let size = 0, truncated = false, stderr = ""
    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return
      chunks.push(chunk)
      size += chunk.length
      if (size > OUTPUT_LIMIT) {
        truncated = true
        child.kill()
      }
    })
    child.stderr.on("data", (chunk: Buffer) => { if (stderr.length < 500) stderr += chunk })
    child.on("error", error => reject(signal.aborted ? signal.reason : new CommitMessageError("failed", `git: ${error.message}`)))
    child.on("close", code => {
      if (code === 0 || truncated) resolve({ output: Buffer.concat(chunks).toString("utf8"), truncated })
      else reject(new CommitMessageError("failed", `git diff exited with ${code}: ${stderr.trim()}`))
    })
  })
}
