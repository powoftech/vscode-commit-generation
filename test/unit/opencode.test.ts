import { expect, test } from "bun:test"
import { join } from "node:path"
import { ACTION_LABELS, describeProblem, fromModelError, type Problem } from "../../src/errors"
import { cliCommand, formatModel, isFreeTier, parseModel } from "../../src/opencode"

test("model names", () => {
  expect(parseModel("github-copilot/auto")).toEqual({ providerID: "github-copilot", id: "auto" })
  expect(parseModel("router/org/model")).toEqual({ providerID: "router", id: "org/model" })
  for (const bad of ["", "auto", "/auto", "copilot/"]) expect(parseModel(bad)).toBeUndefined()
  expect(formatModel({ providerID: "a", id: "b/c" })).toBe("a/b/c")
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
  [{ type: "provider.overloaded", status: 529 }, "failed"],
  [{}, "failed"],
] as [object, Problem][])("maps %j to %s", (error, problem) => expect(fromModelError(error).problem).toBe(problem))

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
