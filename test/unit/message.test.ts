import { describe, expect, test } from "bun:test"
import { buildPrompt, buildRetryPrompt, clean, validate } from "../../src/message"

describe("validate accepts", () => {
  test.each([
    "feat: add coupons",
    "fix(cart): round totals",
    "feat(api)!: make getUser async\n\nBREAKING CHANGE: callers must await it",
    "chore!: drop Node 18",
    "docs: explain setup\n\nThe old steps were out of date.\n\nReviewed-by: Z\nRefs: #123",
    "fix: handle retries\n\nFixes #12\nBREAKING-CHANGE: the default is now 3",
    "refactor: split parser\n\nThis is not a breaking change for callers.",
    "feat: thêm mã giảm giá",
    `feat: ${"a".repeat(66)}`,
  ])("%j", message => expect(validate(message)).toEqual([]))
})

describe("validate rejects", () => {
  test.each([
    ["", "first line must be"],
    ["Add coupons", "first line must be"],
    ["Feat: add coupons", "first line must be"],
    ["feature: add coupons", "first line must be"],
    ["feat:add coupons", "first line must be"],
    ["feat (cart): add coupons", "first line must be"],
    ["feat(): add coupons", "first line must be"],
    ["Here is the message:\n\nfeat: add coupons", "first line must be"],
    [`feat: ${"a".repeat(67)}`, "73 characters"],
    ["feat: add coupons.", "period"],
    ["feat: add coupons\nbody", "one blank line"],
    ["feat: add coupons\n\n\nbody", "one blank line"],
    ["feat!: x\n\nbreaking change: callers must await", "uppercase"],
    ["feat!: x\n\nBREAKING CHANGE:callers must await", "uppercase"],
    ["feat!: x\n\nBody text.\nBREAKING CHANGE: callers must await", "blank line before the BREAKING"],
  ])("%j", (message, reason) => expect(validate(message).join("\n")).toContain(reason))
})

test("clean removes code fences, CRLF and stray whitespace", () => {
  expect(clean("```text\r\nfeat: add x  \r\n\r\nBody\r\n```\r\n")).toBe("feat: add x\n\nBody")
  expect(clean("  fix: y\n")).toBe("fix: y")
  expect(clean("fix: y\n\nUse ``` in docs")).toBe("fix: y\n\nUse ``` in docs")
})

test("prompts carry the inputs", () => {
  const prompt = buildPrompt({ files: "a.ts (+1 -0)", diff: "+x", instructions: " Mention tickets ", language: "French" })
  for (const part of ["a.ts (+1 -0)", "+x", "Mention tickets", "in French"]) expect(prompt).toContain(part)
  expect(buildPrompt({ files: "", diff: "", instructions: " ", language: "" })).not.toContain("Extra guidance")
  expect(prompt).toContain("Always look before you write")
  expect(prompt).toContain("Only the diff shows what is being committed")
  expect(buildRetryPrompt(["Too long."])).toContain("- Too long.")
})
