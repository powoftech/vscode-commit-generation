// Runs suite.ts inside a real VS Code with a throwaway profile and temporary repositories.
// Set VSCODE_PATH if VS Code is not in the usual place.
import { execFileSync, spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"

const candidates = [
  process.env.VSCODE_PATH,
  join(process.env.LOCALAPPDATA ?? "", "Programs/Microsoft VS Code/Code.exe"),
  join(process.env.ProgramFiles ?? "", "Microsoft VS Code/Code.exe"),
  "/Applications/Visual Studio Code.app/Contents/MacOS/Electron",
  "/usr/share/code/code",
]
const code = candidates.find(path => path && existsSync(path))
if (!code) throw new Error("VS Code not found. Set VSCODE_PATH to its executable.")

const root = mkdtempSync(join(tmpdir(), "occm-vscode-"))
const workspace = join(root, "workspace"), user = join(root, "profile"), report = join(root, "report.txt")
for (const name of ["one", "two"]) {
  const cwd = join(workspace, name)
  mkdirSync(cwd, { recursive: true })
  const git = (...args: string[]) => execFileSync("git", args, { cwd, stdio: "ignore" })
  git("init"); git("config", "user.email", "test@example.com"); git("config", "user.name", "Test"); git("config", "commit.gpgsign", "false")
  writeFileSync(join(cwd, "a.txt"), "a\n")
  git("add", "."); git("commit", "-m", "chore: init")
}
mkdirSync(join(user, "User"), { recursive: true })
writeFileSync(join(user, "User/settings.json"), JSON.stringify({
  "telemetry.telemetryLevel": "off", "update.mode": "none", "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false,
  "workbench.startupEditor": "none", "workbench.enableExperiments": false, "git.autofetch": false,
}))

// Pass a folder to test an unpacked .vsix rather than the working folder.
const extension = resolve(process.argv[2] ?? ".")
execFileSync(process.execPath, ["build", "test/vscode/suite.ts", "--target=node", "--format=cjs", "--external", "vscode", "--outfile", "dist/suite.js"], { stdio: "ignore" })
const env: NodeJS.ProcessEnv = { ...process.env, OCCM_REPORT: report }
for (const key of Object.keys(env)) if (/^(ELECTRON_RUN_AS_NODE|VSCODE_(?!PATH))/.test(key)) delete env[key]
const child = spawn(code, [
  workspace, `--extensionDevelopmentPath=${extension}`, `--extensionTestsPath=${resolve("dist/suite.js")}`,
  `--user-data-dir=${user}`, `--extensions-dir=${join(root, "extensions")}`,
  "--disable-workspace-trust", "--skip-welcome", "--skip-release-notes", "--disable-gpu", "--no-sandbox",
], { env, stdio: "ignore" })
const timer = setTimeout(() => child.kill(), 90_000)
const exit = await new Promise(done => child.on("exit", done))
clearTimeout(timer)
const text = existsSync(report) ? readFileSync(report, "utf8") : ""
console.log(text || "No report was written.")
await new Promise(done => setTimeout(done, 1000))
try { rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }) } catch { console.log(`Left behind: ${root}`) }
process.exit(exit === 0 && text.includes("ALL PASSED") ? 0 : 1)
