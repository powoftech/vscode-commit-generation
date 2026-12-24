import { describe, expect, test } from "bun:test"
import type { FileChange } from "../../src/diff"
import { CommitMessageError } from "../../src/errors"
import { generate, type Request } from "../../src/generate"
import type { Backend } from "../../src/opencode"

const file = (patch = "+x"): FileChange => ({ path: "a.ts", added: 1, deleted: 0, binary: false, patch })

function setup(replies: (string | Error | "hang")[], request: Partial<Request> = {}) {
  const asked: string[] = []
  const state = { asked, closed: 0 }
  const backend: Backend = {
    async open() {
      return {
        async ask(text) {
          asked.push(text)
          const reply = replies.shift()
          if (reply instanceof Error) throw reply
          return reply === "hang" || reply === undefined ? new Promise<string>(() => {}) : reply
        },
        async close() { state.closed++ },
      }
    },
    async watchModels() {},
  }
  const run = (signal = new AbortController().signal) => generate(backend, {
    model: { providerID: "p", id: "m" }, instructions: "", language: "English", exclude: [], log() {},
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
  test("passes model errors through", async () => {
    expect(await problem(setup([new CommitMessageError("free-limit")]).run())).toBe("free-limit")
  })
})
