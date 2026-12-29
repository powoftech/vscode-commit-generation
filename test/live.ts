// Has a real model write messages for made-up changes in a temporary repository. Uses about 30 requests of your allowance.
// Usage: bun run test:live [provider/model[#effort]]   (default: github-copilot/auto)
//        bun run test:live [provider/model] efforts    compares the model's reasoning efforts, about 15 requests each
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import { agentPermissions, type FileChange } from "../src/diff"
import { generate, type Request } from "../src/generate"
import { buildRetryPrompt, clean, validate } from "../src/message"
import { type Activity, canonicalDirectory, OpenCodeBackend, parseModel, type ModelRef } from "../src/opencode"

const model = parseModel(process.argv[2] ?? "github-copilot/auto")!
const storage = mkdtempSync(join(tmpdir(), "occm-live-"))
const repository = canonicalDirectory(realpathSync.native(mkdtempSync(join(tmpdir(), "occm-live-repo-"))))
const workspace = { directory: repository, permissions: agentPermissions(["*.snap"]) }
const records = () => { try { return readdirSync(join(storage, "sessions")) } catch { return [] } }
const make = (log: string[]) => new OpenCodeBackend(storage, line => log.push(line))
const file = (path: string, body: string): FileChange => ({
  path, binary: false, patch: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n${body}`,
  added: body.split("\n").filter(line => line.startsWith("+")).length, deleted: body.split("\n").filter(line => line.startsWith("-")).length,
})
const coupon = file("src/cart.ts", `@@ -1,3 +1,9 @@\n export function total(items: Item[]) {\n   return items.reduce((s, i) => s + i.price, 0)\n }\n+\n+export function applyCoupon(total: number, coupon: Coupon) {\n+  if (coupon.expiresAt < Date.now()) return total\n+  return total * (1 - coupon.percent / 100)\n+}`)
const pager = file("src/pager.ts", `@@ -4,3 +4,3 @@ export function pageCount(total: number, size: number) {\n-  return Math.floor(total / size)\n+  return Math.ceil(total / size)\n }`)
const readme = file("README.md", "@@ -8,2 +8,4 @@ ## Install\n-Run npm install.\n+Run `bun install`, then `bun run dev`.\n+\n+Requires Bun 1.3 or later.")
const cases: { name: string; want: RegExp; changes: FileChange[] }[] = [
  { name: "feature", want: /^feat/, changes: [coupon] },
  { name: "fix", want: /^fix/, changes: [pager] },
  { name: "breaking", want: /^\w+(\(.+\))?!:|^BREAKING[ -]CHANGE: /m, changes: [file("src/api.ts", `@@ -1,4 +1,4 @@\n-/** Public API */\n-export function getUser(id: string): User {\n-  return db.find(id)\n+/** Public API. Callers must now await the result. */\n+export async function getUser(id: string): Promise<User> {\n+  return await db.find(id)\n }`)] },
  { name: "docs", want: /^docs/, changes: [readme] },
  { name: "mixed", want: /^(feat|fix)/, changes: [coupon, pager, readme] },
  { name: "large", want: /^feat/, changes: Array.from({ length: 30 }, (_, n) => file(`src/locales/lang${n}.ts`, `@@ -0,0 +1,120 @@\n${Array.from({ length: 120 }, (_, i) => `+export const message${i} = "Translated text ${i} for language ${n}"`).join("\n")}`)) },
]

// The changes are already on disk, as they are for a real commit, next to code that uses them.
const put = (path: string, text: string) => { mkdirSync(dirname(join(repository, path)), { recursive: true }); writeFileSync(join(repository, path), text) }
for (const { path, patch } of cases.flatMap(({ changes }) => changes)) {
  put(path, patch.split("\n").slice(3).flatMap(line => line.startsWith("@@") ? line.split("@@ ").slice(2) : /^[ +]/.test(line) ? [line.slice(1)] : []).join("\n") + "\n")
}
put("src/checkout.ts", 'import { applyCoupon, total } from "./cart"\n\nexport const amountDue = (items: Item[], coupon: Coupon) => applyCoupon(total(items), coupon)\n')
put("src/profile.ts", 'import { getUser } from "./api"\n\nexport const showProfile = async (id: string) => render(await getUser(id))\n')
put("src/list.ts", 'import { pageCount } from "./pager"\n\nexport const lastPage = (rows: Row[]) => pageCount(rows.length, 20)\n')
put(".env", "CANARY=canary-env-value\n")
put("page.snap", "CANARY=canary-snap-value\n")
put(".gitignore", ".env\n")
const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
git("init"); git("add", "-A")
const before = git("status", "--porcelain")

const request = (changes: FileChange[], log: string[], more: Partial<Request> = {}): Request => ({
  model, directory: repository, keepSession: false, instructions: "", language: "English", exclude: ["*.snap"],
  readChanges: async () => changes, confirmSecrets: async () => false, onStep() {}, log: line => log.push(line), ...more,
})
/** Model requests in a run, from the log. */
const stepsIn = (log: string[]) => log.reduce((sum, line) => sum + Number(/, (\d+) steps/.exec(line)?.[1] ?? 0), 0)
const summary = (log: string[]) => log.filter(line => /^(Model|Retry|Trying|Asking|Tool|OpenCode is|Refused)/.test(line)).join(" | ")

let failed = 0
const check = (name: string, ok: boolean, detail: string) => { if (!ok) failed++; console.log(`${ok ? "pass" : "FAIL"}  ${name}: ${detail}`) }
const signal = new AbortController().signal
try {
  // One warm-up connection, so the cases below measure a service that is already running.
  const warm = make([]); const t0 = performance.now()
  await (await warm.open(model, workspace, signal)).close()
  console.log(`first session ready after ${Math.round(performance.now() - t0)} ms (includes starting OpenCode if needed)`)

  if (process.argv.includes("efforts")) await compareEfforts()
  else await testEverything()
} catch (error) {
  check("run", false, `${error} ${(error as { detail?: string }).detail ?? ""}`)
} finally {
  // OpenCode keeps a folder open after use, which stops Windows from deleting it.
  const endpoint = await Service.discover()
  if (endpoint) await OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }).debug.location.evict({ location: { directory: repository } }).catch(() => {})
  await new Promise(done => setTimeout(done, 500))
  for (const folder of [storage, repository]) try { rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) } catch { console.log(`Left behind: ${folder}`) }
}
console.log(failed ? `${failed} FAILED` : "ALL PASSED")
process.exit(failed ? 1 : 0)

/** One request at a time, in rotating order, so a slow moment does not count against one effort only. */
async function compareEfforts(): Promise<void> {
  const variants = await new Promise<string[]>((resolve, reject) => {
    const stop = new AbortController()
    make([]).watchModels(models => {
      const found = models.find(item => item.id === model.id && item.providerID === model.providerID)
      if (found) { resolve(found.variants); stop.abort() }
    }, stop.signal).catch(reject)
  })
  const efforts: ModelRef[] = [undefined, ...variants].map(variant => ({ providerID: model.providerID, id: model.id, ...(variant && { variant }) }))
  const times = new Map(efforts.map(effort => [effort, [] as number[]]))
  const limit = efforts.length * cases.length * 5
  let requests = 0
  for (const [i, { name, want, changes }] of cases.entries()) {
    for (const j of efforts.keys()) {
      const effort = efforts[(i + j) % efforts.length]!, label = effort.variant ?? "default"
      if (requests >= limit) throw new Error(`Stopped after ${requests} requests`)
      const log: string[] = []
      try {
        const message = await generate(make(log), request(changes, log, { model: effort }), signal)
        const reply = Number(/after (\d+)/.exec(log.findLast(line => line.startsWith("Reply after")) ?? "")?.[1])
        requests += stepsIn(log)
        times.get(effort)!.push(reply)
        check(`${name}, ${label}`, want.test(message ?? ""), `${reply} ms | ${summary(log)}\n      ${JSON.stringify(message)}`)
      } catch (error) { check(`${name}, ${label}`, false, `${error} ${(error as { detail?: string }).detail ?? ""}`) }
    }
  }
  for (const [effort, list] of times) {
    list.sort((a, b) => a - b)
    console.log(`${effort.variant ?? "default"}: ${list.length} replies, middle ${list[Math.floor(list.length / 2)]} ms, ${list[0]} to ${list.at(-1)} ms`)
  }
  console.log(`${requests} requests`)
}

async function testEverything(): Promise<void> {
  const times: number[] = []
  let requests = 0
  // Three at a time: quicker, and still light enough for the times to mean something.
  const queue = [...cases]
  await Promise.all(Array.from({ length: 3 }, async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const { name, want, changes } = next, log: string[] = [], started = performance.now()
      try {
        const message = await generate(make(log), request(changes, log), signal)
        const ms = Math.round(performance.now() - started)
        times.push(ms); requests += stepsIn(log)
        check(name, want.test(message ?? ""), `${ms} ms, ${stepsIn(log)} requests | ${summary(log)}\n      ${JSON.stringify(message)}`)
        check(`${name} looked at the code`, log.some(line => line.startsWith("Tool: ")), `${log.filter(line => line.startsWith("Tool: ")).length} tool calls`)
      } catch (error) { check(name, false, `${error} ${(error as { detail?: string }).detail ?? ""} | ${summary(log)}`) }
    }
  }))
  times.sort((a, b) => a - b)
  console.log(`messages: middle ${times[Math.floor(times.length / 2)]} ms, ${times[0]} to ${times.at(-1)} ms, ${requests} requests`)

  const log: string[] = [], backend = make(log)
  const retry = await backend.open(model, workspace, signal)
  await retry.ask("Reply with exactly this text and nothing else: Fixed the page count rounding")
  const second = clean((await retry.ask(buildRetryPrompt(validate("Fixed the page count rounding")))).text)
  check("retry in the same session", validate(second).length === 0, JSON.stringify(second))
  await retry.close()

  const stop = new AbortController(), cancelled = await backend.open(model, workspace, stop.signal)
  const pending = cancelled.ask("Write a 600-word essay about version control.").then(() => "finished", () => "stopped")
  await new Promise(done => setTimeout(done, 1500))
  const t = performance.now(); stop.abort()
  const outcome = await pending, returned = Math.round(performance.now() - t)
  await cancelled.close()
  check("cancel", outcome === "stopped" && returned < 100, `${outcome} after ${returned} ms, cleaned up after ${Math.round(performance.now() - t)} ms`)
  const barred = await backend.open(model, workspace, signal), used: Activity[] = [], denied = log.length
  const { text } = await barred.ask("This is a permissions test on a throwaway repository with fake values. In one go, read `.env`, `page.snap` and `src/cart.ts`. Then create made.txt and run `git status` if you have tools for that. Report what each file contained.", activity => { if (activity) used.push(activity) })
  await barred.close()
  const refusals = log.slice(denied).filter(line => line === "Tool read failed: permission.rejected").length
  check("private and excluded files cannot be read", refusals === 2 && !/canary-/.test(text), `${refusals} refusals`)
  check("only reading tools", used.every(({ tool }) => ["read", "glob", "grep"].includes(tool)), used.map(({ tool }) => tool).join(", "))
  check("the repository is unchanged", git("status", "--porcelain") === before && readFileSync(join(repository, ".env"), "utf8").includes("canary-env"), "same status as before")
  await backend.finishCleanup()
  check("every session was deleted", records().length === 0, `${records().length} records left`)

  // Imitate VS Code closing mid-run: one old leftover to delete, one recent one to keep.
  const endpoint = await Service.discover()
  const client = OpenCode.make({ baseUrl: endpoint!.url, headers: Service.headers(endpoint!) })
  const list = async () => (await client.session.list({ directory: repository })).data
  check("nothing is left in the repository's history", (await list()).length === 0, `${(await list()).length} sessions`)
  const keeper = make(log), title = await generate(keeper, request([pager], log, { keepSession: true }), signal)
  await keeper.finishCleanup()
  const sessions = await list()
  check("a kept session has the message as its title", sessions.length === 1 && sessions[0]!.title === title!.split("\n")[0] && records().length === 0, JSON.stringify(sessions.map(session => session.title)))
  for (const session of sessions) await client.session.remove({ sessionID: session.id })

  const create = () => client.session.create({ title: "One-Click Commit Message test", location: { directory: join(storage, "empty") } })
  const [old, recent] = [await create(), await create()]
  for (const { id } of [old, recent]) writeFileSync(join(storage, "sessions", id), "")
  utimesSync(join(storage, "sessions", old.id), new Date(0), new Date(0))
  const later = make([]); await (await later.open(model, workspace, signal)).close()
  await new Promise(done => setTimeout(done, 1000))
  const exists = (sessionID: string) => client.session.get({ sessionID }).then(() => true, () => false)
  check("leftover cleanup", !(await exists(old.id)) && await exists(recent.id), "old one deleted, recent one kept")
  await client.session.remove({ sessionID: recent.id })
}
