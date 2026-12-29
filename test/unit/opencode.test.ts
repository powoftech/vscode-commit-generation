import { expect, test } from "bun:test"
import { join } from "node:path"
import { ACTION_LABELS, describeProblem, fromModelError, type Problem } from "../../src/errors"
import { canonicalDirectory, cliCommand, describeActivity, describeModel, findProblem, formatModel, isFreeTier, parseModel } from "../../src/opencode"

test("model names", () => {
  expect(parseModel("github-copilot/auto")).toEqual({ providerID: "github-copilot", id: "auto" })
  expect(parseModel("router/org/model")).toEqual({ providerID: "router", id: "org/model" })
  for (const bad of ["", "auto", "/auto", "copilot/"]) expect(parseModel(bad)).toBeUndefined()
  expect(formatModel({ providerID: "a", id: "b/c" })).toBe("a/b/c")
  expect(describeModel({ providerID: "a", id: "b/c" })).toBe("a/b/c")
})

test("model names with a reasoning effort", () => {
  const model = { providerID: "router", id: "org/model", variant: "low" }
  expect(parseModel("router/org/model#low")).toEqual(model)
  expect(parseModel(" router/org/model # low ")).toEqual(model)
  expect(formatModel(model)).toBe("router/org/model#low")
  expect(describeModel(model)).toBe("router/org/model · low")
  for (const bad of ["a/b#", "a/b# ", "a/#low", "a#low", "a/b#c#d"]) expect(parseModel(bad)).toBeUndefined()
})

test("a model and its effort must both be available", () => {
  const listed = [{ providerID: "p", id: "m", enabled: true, variants: [{ id: "low" }] }, { providerID: "p", id: "off", enabled: false, variants: [] }]
  expect(findProblem(listed, { providerID: "p", id: "m" })).toBeUndefined()
  expect(findProblem(listed, { providerID: "p", id: "m", variant: "low" })).toBeUndefined()
  expect(findProblem(listed, { providerID: "p", id: "m", variant: "max" })).toBe("no-effort")
  expect(findProblem(listed, { providerID: "p", id: "off" })).toBe("no-model")
  expect(findProblem(listed, { providerID: "other", id: "m", variant: "low" })).toBe("no-model")
})

test("only OpenCode's own zero-cost models count as free", () => {
  const free = [{ input: 0, output: 0 }]
  expect(isFreeTier({ providerID: "opencode", cost: free })).toBe(true)
  expect(isFreeTier({ providerID: "github-copilot", cost: free })).toBe(false)
  expect(isFreeTier({ providerID: "opencode", cost: [{ input: 1, output: 2 }] })).toBe(false)
  expect(isFreeTier({ providerID: "opencode", cost: [] })).toBe(false)
})

test.each([
  [{ type: "provider.free-limit", message: "Free usage limit reached", status: 429 }, "free-limit"],
  [{ type: "provider.authentication", message: "bad key" }, "auth"],
  [{ status: 401 }, "auth"],
  [{ status: 429 }, "rate-limit"],
  [{ type: "provider.invalid-request", message: "The requested model is not supported.", status: 400 }, "no-model"],
  [{ message: "Model not found: x" }, "no-model"],
  [{ message: "Variant unavailable for github-copilot/auto: max", status: 400 }, "no-effort"],
  [{ type: "unknown", message: "Copilot Auto tier 'balance' is not enabled for this account" }, "no-effort"],
  [{ type: "provider.overloaded", status: 529 }, "failed"],
  [{}, "failed"],
] as [object, Problem][])("maps %j to %s", (error, problem) => expect(fromModelError(error).problem).toBe(problem))

test("Copilot's Auto routing timing out is temporary, a missing effort is not", () => {
  expect(fromModelError({ type: "unknown", message: "Copilot Auto could not select tier 'intelligence'" }).transient).toBe(true)
  expect(fromModelError({ message: "The requested model is not supported.", status: 400 }).transient).toBe(true)
  expect(fromModelError({ message: "Variant unavailable for github-copilot/auto: max" }).transient).toBe(false)
  expect(fromModelError({ message: "Copilot Auto tier 'balance' is not enabled for this account" }).transient).toBe(false)
})

test("says what the agent is doing in a short line", () => {
  const root = process.platform === "win32" ? "e:\\repo" : "/repo"
  const say = (tool: string, input: Record<string, unknown>) => describeActivity({ tool, input }, root)
  expect(say("read", { path: "src/cart.ts" })).toBe("Reading src/cart.ts...")
  expect(say("read", { path: join(root, "src", "cart.ts") })).toBe("Reading src/cart.ts...")
  expect(say("read", { path: root })).toBe("Reading the project folder...")
  expect(say("read", { path: `${"deep/".repeat(30)}cart.ts` })).toMatch(/^Reading ….{59}\.\.\.$/)
  expect(say("read", { path: `${"deep/".repeat(30)}cart.ts` })).toEndWith("/cart.ts...")
  expect(say("grep", { pattern: "apply\n  Coupon" })).toBe('Searching for "apply Coupon"...')
  expect(say("grep", { pattern: "x".repeat(500) }).length).toBeLessThan(85)
  expect(say("glob", { pattern: "**/*.test.ts" })).toBe("Looking for **/*.test.ts...")
  for (const input of [{}, { pattern: 3 }]) expect(say("grep", input)).toBe("Looking at the code...")
})

test("Windows drives are written the way terminals write them", () => {
  expect(canonicalDirectory("e:\\repo")).toBe("E:\\repo")
  for (const path of ["E:\\repo", "/home/a", "\\\\server\\share"]) expect(canonicalDirectory(path)).toBe(path)
})

test("every action has a label", () => {
  for (const problem of ["no-opencode", "nothing-staged", "failed"] as const) {
    for (const action of describeProblem(problem).actions) expect(ACTION_LABELS[action]).toBeTruthy()
  }
})

test.if(process.platform === "win32")("finds the CLI however it was installed on Windows", () => {
  const env = { Path: "C:\\a;C:\\b" }
  const only = (file: string) => (path: string) => path === file
  expect(cliCommand(env, "win32", only(join("C:\\b", "opencode.exe")))).toEqual([join("C:\\b", "opencode.exe")])
  expect(cliCommand(env, "win32", only(join("C:\\a", "opencode.cmd")))).toEqual(["cmd.exe", "/d", "/c", "opencode.cmd"])
  expect(cliCommand(env, "win32", () => false)).toEqual(["opencode"])
})
