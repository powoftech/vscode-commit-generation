import { describe, expect, test } from "bun:test"
import type { FileChange } from "../../src/diff"
import { CommitMessageError } from "../../src/errors"
import { generate, type Request, type Step } from "../../src/generate"
import type { Activity, Backend, Reply, Workspace } from "../../src/opencode"

const file = (patch = "+x"): FileChange => ({ path: "a.ts", added: 1, deleted: 0, binary: false, patch })

/** Plain text stands for a reply written after using a tool. */
function setup(replies: (string | Reply | Error | "hang")[], request: Partial<Request> = {}) {
  const asked: string[] = []
  const steps: Step[] = []
  const state = { asked, steps, closed: 0, kept: [] as string[], workspaces: [] as Workspace[], activities: [] as (Activity | undefined)[] }
  const backend: Backend = {
    async open(_model, workspace) {
      state.workspaces.push(workspace)
      return {
        async ask(text, onActivity) {
          asked.push(text)
          const reply = replies.shift()
          if (reply instanceof Error) throw reply
          if (reply === "hang" || reply === undefined) return new Promise<Reply>(() => {})
          for (const activity of state.activities) onActivity?.(activity)
          return typeof reply === "string" ? { text: reply, toolCalls: 1 } : reply
        },
        async close(keepAs) { state.closed++; if (keepAs !== undefined) state.kept.push(keepAs) },
      }
    },
    async watchModels() {},
  }
  const run = (signal = new AbortController().signal) => generate(backend, {
    model: { providerID: "p", id: "m" }, directory: "/repo", keepSession: false, instructions: "", language: "English", exclude: [], log() {}, onStep: step => steps.push(step),
    readChanges: async () => [file()], confirmSecrets: async () => false, ...request,
  }, signal)
  return { state, run }
}
const problem = (promise: Promise<unknown>) => promise.then(() => "none", error => error instanceof CommitMessageError ? error.problem : String(error))
const settle = () => new Promise(resolve => setTimeout(resolve, 5))

describe("generate", () => {
  test("returns a valid message and closes the session", async () => {
    const { state, run } = setup(["```\nfeat: add x\n```"])
    expect(await run()).toBe("feat: add x")
    await settle()
    expect(state).toMatchObject({ closed: 1 })
    expect(state.asked).toHaveLength(1)
  })
  test("retries once with the exact errors", async () => {
    const { state, run } = setup(["Added x", "feat: add x"])
    expect(await run()).toBe("feat: add x")
    expect(state.asked[1]).toContain("lowercase type")
  })
  test("gives up after the second invalid reply", async () => {
    const { state, run } = setup(["Added x", "Added x", "feat: add x"])
    expect(await problem(run())).toBe("invalid-message")
    expect(state.asked).toHaveLength(2)
  })
  test("sends nothing when nothing is staged", async () => {
    const { state, run } = setup(["feat: x"], { readChanges: async () => [] })
    expect(await problem(run())).toBe("nothing-staged")
    await settle()
    expect(state).toMatchObject({ asked: [], closed: 1 })
  })
  test("sends possible secrets only after confirmation", async () => {
    const readChanges = async () => [file(`+AKIA${"A".repeat(16)}`)]
    const refused = setup(["feat: x"], { readChanges })
    expect(await refused.run()).toBeUndefined()
    expect(refused.state.asked).toEqual([])
    expect(await setup(["feat: x"], { readChanges, confirmSecrets: async () => true }).run()).toBe("feat: x")
  })
  test("times out", async () => {
    const { state, run } = setup(["hang"], { timeout: 20 })
    expect(await problem(run())).toBe("timeout")
    await settle()
    expect(state.closed).toBe(1)
  })
  test("stops at once when cancelled", async () => {
    const { state, run } = setup(["hang"])
    const controller = new AbortController()
    setTimeout(() => controller.abort(new Error("stop")), 10)
    expect(await problem(run(controller.signal))).toBe("Error: stop")
    await settle()
    expect(state.closed).toBe(1)
  })
  test("tries a temporary problem once more in a new session", async () => {
    const lost = () => new CommitMessageError("failed", "lost", true)
    const once = setup([lost(), "feat: add x"])
    expect(await once.run()).toBe("feat: add x")
    await settle()
    expect(once.state.closed).toBe(2)
    const twice = setup([lost(), lost(), "feat: add x"])
    expect(await problem(twice.run())).toBe("failed")
    expect(twice.state.asked).toHaveLength(2)
  })
  test("reports each step in order", async () => {
    const steps = async (replies: (string | Error)[], request?: Partial<Request>) => {
      const { state, run } = setup(replies, request)
      await run()
      return state.steps.join(" ")
    }
    const secret = async () => [file(`+AKIA${"A".repeat(16)}`)]
    expect(await steps(["feat: x"])).toBe("reading connecting writing")
    expect(await steps(["Added x", "feat: x"])).toBe("reading connecting writing retrying")
    expect(await steps([new CommitMessageError("failed", "lost", true), "feat: x"])).toBe("reading connecting writing retrying retrying")
    expect(await steps(["feat: x"], { readChanges: secret, confirmSecrets: async () => true })).toBe("reading confirming connecting writing")
    expect(await steps([], { readChanges: secret })).toBe("reading confirming")
  })
  test("works in the repository, with excluded files closed to the agent", async () => {
    const { state, run } = setup(["feat: x"], { exclude: ["*.snap"] })
    await run()
    expect(state.workspaces[0]!.directory).toBe("/repo")
    expect(state.workspaces[0]!.permissions[0]).toEqual({ action: "*", resource: "*", effect: "deny" })
    expect(state.workspaces[0]!.permissions).toContainEqual({ action: "read", resource: "*.snap", effect: "deny" })
  })
  test("asks once more when the agent did not look at the code", async () => {
    const lazy = (text: string): Reply => ({ text, toolCalls: 0 })
    const once = setup([lazy("feat: guess"), "feat: add x"])
    expect(await once.run()).toBe("feat: add x")
    expect(once.state.asked[1]).toContain("not looked at the code")
    const twice = setup([lazy("feat: guess"), lazy("feat: still a guess")])
    expect(await twice.run()).toBe("feat: still a guess")
    expect(twice.state.asked).toHaveLength(2)
    const nothingShown = setup([lazy("chore: update logo")], { readChanges: async () => [{ ...file(), binary: true }] })
    expect(await nothingShown.run()).toBe("chore: update logo")
    expect(nothingShown.state.asked).toHaveLength(1)
  })
  test("reports what the agent is doing", async () => {
    const seen: unknown[] = []
    const { state, run } = setup(["feat: x"], { onStep: (step, activity) => seen.push(activity ? [step, activity.tool] : step) })
    state.activities = [{ tool: "read", input: { path: "a.ts" } }, undefined]
    await run()
    expect(seen).toEqual(["reading", "connecting", "writing", ["exploring", "read"], "writing"])
  })
  test("keeps only the session that wrote the message, and only when asked to", async () => {
    const lost = () => new CommitMessageError("failed", "lost", true)
    const kept = async (replies: (string | Error)[], keepSession = true) => {
      const { state, run } = setup(replies, { keepSession })
      await run().catch(() => {})
      await settle()
      return [state.closed, state.kept]
    }
    expect(await kept(["feat: x\n\nWhy."], false)).toEqual([1, []])
    expect(await kept(["feat: x\n\nWhy."])).toEqual([1, ["feat: x"]])
    expect(await kept([lost(), "feat: x"])).toEqual([2, ["feat: x"]])
    expect(await kept(["nope", "nope"])).toEqual([1, []])
  })
  test("passes model errors through", async () => {
    expect(await problem(setup([new CommitMessageError("free-limit")]).run())).toBe("free-limit")
  })
})
