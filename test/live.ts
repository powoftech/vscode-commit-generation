// Sends made-up diffs to a real model through OpenCode. Uses about 10 requests of your allowance.
// Usage: bun run test:live [provider/model[#effort]]   (default: github-copilot/auto)
//        bun run test:live [provider/model] efforts    compares the model's reasoning efforts, 6 requests each
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OpenCode } from "@opencode/client"
import { Service } from "@opencode/client/service"
import type { FileChange } from "../src/diff"
import { generate } from "../src/generate"
import { buildRetryPrompt, clean, validate } from "../src/message"
import { OpenCodeBackend, parseModel, type ModelRef } from "../src/opencode"

const model = parseModel(process.argv[2] ?? "github-copilot/auto")!
const storage = mkdtempSync(join(tmpdir(), "occm-live-"))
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

let failed = 0
const check = (name: string, ok: boolean, detail: string) => { if (!ok) failed++; console.log(`${ok ? "pass" : "FAIL"}  ${name}: ${detail}`) }
const signal = new AbortController().signal
try {
  // One warm-up connection, so the cases below measure a service that is already running.
  const warm = make([]); const t0 = performance.now()
  await (await warm.open(model, signal)).close()
  console.log(`first session ready after ${Math.round(performance.now() - t0)} ms (includes starting OpenCode if needed)`)

  if (process.argv.includes("efforts")) await compareEfforts()
  else await testEverything()
} catch (error) {
  check("run", false, `${error} ${(error as { detail?: string }).detail ?? ""}`)
} finally {
  rmSync(storage, { recursive: true, force: true })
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
  const limit = efforts.length * cases.length + 6
  let requests = 0
  for (const [i, { name, want, changes }] of cases.entries()) {
    for (const j of efforts.keys()) {
      const effort = efforts[(i + j) % efforts.length]!, label = effort.variant ?? "default"
      if (requests >= limit) throw new Error(`Stopped after ${requests} requests`)
      const log: string[] = []
      try {
        const message = await generate(make(log), { model: effort, instructions: "", language: "English", exclude: [], readChanges: async () => changes, confirmSecrets: async () => false, onStep(step) { if (step === "writing" || step === "retrying") requests++ }, log: line => log.push(line) }, signal)
        const reply = Number(/after (\d+)/.exec(log.findLast(line => line.startsWith("Reply after")) ?? "")?.[1])
        times.get(effort)!.push(reply)
        check(`${name}, ${label}`, want.test(message ?? ""), `${reply} ms | ${log.filter(line => /^(Model|Retry|Trying)/.test(line)).join(" | ")}\n      ${JSON.stringify(message)}`)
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
  for (const { name, want, changes } of cases) {
    const log: string[] = [], started = performance.now()
    try {
      const message = await generate(make(log), { model, instructions: "", language: "English", exclude: [], readChanges: async () => changes, confirmSecrets: async () => false, onStep() {}, log: line => log.push(line) }, signal)
      const ms = Math.round(performance.now() - started)
      check(name, want.test(message ?? ""), `${ms} ms | ${log.filter(line => /^(Ready|Model|Retry|Trying|OpenCode is)/.test(line)).join(" | ")}\n      ${JSON.stringify(message)}`)
    } catch (error) { check(name, false, `${error} ${(error as { detail?: string }).detail ?? ""}`) }
  }

  const log: string[] = [], backend = make(log)
  const retry = await backend.open(model, signal)
  await retry.ask("Reply with exactly this text and nothing else: Fixed the page count rounding")
  const second = clean(await retry.ask(buildRetryPrompt(validate("Fixed the page count rounding"))))
  check("retry in the same session", validate(second).length === 0, JSON.stringify(second))
  await retry.close()

  const stop = new AbortController(), cancelled = await backend.open(model, stop.signal)
  const pending = cancelled.ask("Write a 600-word essay about version control.").then(() => "finished", () => "stopped")
  await new Promise(done => setTimeout(done, 1500))
  const t = performance.now(); stop.abort()
  const outcome = await pending, returned = Math.round(performance.now() - t)
  await cancelled.close()
  check("cancel", outcome === "stopped" && returned < 100, `${outcome} after ${returned} ms, cleaned up after ${Math.round(performance.now() - t)} ms`)
  await backend.finishCleanup()
  check("every session was deleted", records().length === 0, `${records().length} records left`)

  // Imitate VS Code closing mid-run: one old leftover to delete, one recent one to keep.
  const endpoint = await Service.discover()
  const client = OpenCode.make({ baseUrl: endpoint!.url, headers: Service.headers(endpoint!) })
  const create = () => client.session.create({ title: "One-Click Commit Message test", location: { directory: join(storage, "empty") } })
  const [old, recent] = [await create(), await create()]
  for (const { id } of [old, recent]) writeFileSync(join(storage, "sessions", id), "")
  utimesSync(join(storage, "sessions", old.id), new Date(0), new Date(0))
  const later = make([]); await (await later.open(model, signal)).close()
  await new Promise(done => setTimeout(done, 1000))
  const exists = (sessionID: string) => client.session.get({ sessionID }).then(() => true, () => false)
  check("leftover cleanup", !(await exists(old.id)) && await exists(recent.id), "old one deleted, recent one kept")
  await client.session.remove({ sessionID: recent.id })
}
