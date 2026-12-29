import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentPermissions, DIFF_ARGS, type FileChange, globToRegExp, parseDiff, prepareDiff, toWildcards } from "../../src/diff"

const change = (path: string, patch = "+x", more: Partial<FileChange> = {}): FileChange =>
  ({ path, added: 1, deleted: 0, binary: false, patch, ...more })

describe("with real git output", () => {
  let dir = ""
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] })
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "occm-diff-"))
    git("init", "-q")
    for (const [key, value] of [["user.email", "test@example.com"], ["user.name", "Test"], ["commit.gpgsign", "false"],
      // Settings that would change the output if DIFF_ARGS did not override them.
      ["color.ui", "always"], ["diff.noprefix", "true"], ["diff.external", "false"]]) git("config", key!, value!)
    writeFileSync(join(dir, "a.txt"), "a\nb\nc\n")
    writeFileSync(join(dir, "old.txt"), "one\ntwo\nthree\nfour\n")
    writeFileSync(join(dir, "gone.txt"), "x\n")
    writeFileSync(join(dir, "kind"), "x\n")
    writeFileSync(join(dir, "bin"), new Uint8Array([0, 1]))
    writeFileSync(join(dir, "sp ace é.txt"), "x\n")
    git("add", "."); git("commit", "-qm", "init")
    git("mv", "old.txt", "new.txt"); git("rm", "-q", "gone.txt")
    writeFileSync(join(dir, "a.txt"), "a\nb\nc\n\rdiff --git a/fake b/fake\n")
    writeFileSync(join(dir, "bin"), new Uint8Array([0, 2]))
    writeFileSync(join(dir, "empty"), "")
    writeFileSync(join(dir, "sp ace é.txt"), "x\ny\n")
    writeFileSync(join(dir, ".env"), "KEY=hunter2\n")
    git("add", ".")
    const blob = git("rev-parse", ":a.txt").trim()
    git("update-index", "--cacheinfo", `120000,${blob},kind`)
    writeFileSync(join(dir, "a.txt"), "UNSTAGED\n")
  })
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  test("matches every file to its own patch", () => {
    const files = parseDiff(git(...DIFF_ARGS))
    const get = (path: string) => files.find(file => file.path === path)!
    expect(files.map(file => file.path).sort()).toEqual([".env", "a.txt", "bin", "empty", "gone.txt", "kind", "new.txt", "sp ace é.txt"])
    expect(get("a.txt").patch).toContain("+\rdiff --git a/fake b/fake")
    expect(get("a.txt").patch).not.toContain("UNSTAGED")
    expect(get("new.txt")).toMatchObject({ oldPath: "old.txt", added: 0, deleted: 0 })
    expect(get("bin").binary).toBe(true)
    expect(get("gone.txt").patch).toContain("deleted file")
    expect(get("kind").patch).toContain("new file mode 120000")
    expect(get("sp ace é.txt").patch).toContain("+y")
    expect(get("empty").patch).toContain("new file")
    const prepared = prepareDiff(files)
    expect(prepared.files).toContain(".env (+1 -0, private")
    expect(prepared.diff).not.toContain("hunter2")
  })
  test("drops a cut-off patch but keeps the list", () => {
    const output = git(...DIFF_ARGS)
    const files = parseDiff(output.slice(0, output.indexOf("diff --git") + 200), true)
    expect(files).toHaveLength(8)
    expect(files.at(-1)!.patch).toBe("")
  })
})

test("parseDiff handles nothing staged and refuses mismatches", () => {
  expect(parseDiff("")).toEqual([])
  expect(() => parseDiff("1\t0\ta\0\0")).toThrow("match")
  expect(() => parseDiff("1\t0\ta\0\0diff --git a/a b/a\n+x\ndiff --git a/b b/b\n+x")).toThrow("match")
})

describe("never sends private files", () => {
  test.each([".env", "app/.env.local", ".envrc", "certs/server.key", "a.PEM", "id_ed25519", "x/cert.crt", "k.p12"])("%s", path => {
    const result = prepareDiff([change(path, "+hunter2")])
    expect(result.diff).toBe("")
    expect(result.files).toContain("private")
  })
  test("also when renamed from a private file", () => {
    expect(prepareDiff([change("config.txt", "+hunter2", { oldPath: ".env" })]).diff).toBe("")
  })
  test("but sends similar names", () => {
    for (const path of ["src/environment.ts", "keyboard.ts", "docs/keys.md"]) expect(prepareDiff([change(path)]).diff).toBe("+x")
  })
})

test("omits lockfiles, generated files, binaries and excluded files", () => {
  const files = ["bun.lock", "web/package-lock.json", "Cargo.lock", "app.min.js", "node_modules/a/i.js", "t/a.snap"].map(path => change(path))
  const result = prepareDiff([...files, change("logo.png", "Binary", { binary: true }), change("src/a.ts")], ["*.snap"])
  expect(result.diff).toBe("+x")
  expect(result.files.split("\n")).toHaveLength(8)
})

describe("globs", () => {
  test.each([
    ["*.snap", "a/b.snap", true], ["src/*.ts", "src/a.ts", true], ["src/*.ts", "src/a/b.ts", false],
    ["src/**/*.ts", "src/a.ts", true], ["src/**/*.ts", "src/a/b/c.ts", true], ["**/x.txt", "x.txt", true],
    ["docs/", "docs/a/b.md", true], ["*.{a,b}", "x.b", true], ["*.{a,b}", "x.c", false], ["a+b.txt", "a+b.txt", true],
    ["a.ts", "abts", false], ["fixtures/**", "fixtures/a/b", true], ["*.{a", "x.a", true], ["a]b", "a]b", true],
  ] as const)("%s vs %s", (glob, path, expected) => expect(globToRegExp(glob).test(path)).toBe(expected))
})

/** How OpenCode 2.6.7 matches: `*` also covers slashes, case is ignored, and the last matching rule wins. */
const matches = (wildcard: string, text: string) =>
  new RegExp(`^${wildcard.replace(/[.+^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*").replaceAll("?", ".")}$`, "is").test(text)
const effect = (action: string, resource: string, exclude?: string[]) =>
  agentPermissions(exclude).findLast(rule => matches(rule.action, action) && matches(rule.resource, resource))?.effect

describe("the agent", () => {
  test.each(["read", "glob", "grep"])("may use %s", action => expect(effect(action, "src/a.ts")).toBe("allow"))
  test.each(["edit", "shell", "webfetch", "subagent", "question", "skill", "execute", "external_directory", "github_create_issue"])("may not use %s", action =>
    expect(effect(action, "anything")).toBe("deny"))
  test.each([".env", "app/.env.local", "certs/server.key", "a.PEM", "id_ed25519", "x/id_rsa.pub", "x/cert.crt", ".netrc"])("may not read %s", path =>
    expect(effect("read", path)).toBe("deny"))
  test("may not read excluded files, but may read the rest", () => {
    const exclude = ["*.snap", "fixtures/", "src/**/*.{gen,tmp}.ts", " "]
    for (const path of ["a.snap", "t/a.snap", "fixtures/a/b.json", "x/fixtures/a.json", "src/a.gen.ts", "src/b/c.tmp.ts"]) expect(effect("read", path, exclude)).toBe("deny")
    for (const path of ["src/a.ts", "snap.ts", "src/environment.ts", "keyboard.ts", "docs/keys.md"]) expect(effect("read", path, exclude)).toBe("allow")
  })
})

test.each(["*.snap", "src/*.ts", "src/**/*.ts", "**/x.txt", "docs/", "*.{a,b}", "a+b.txt", "fixtures/**", "*.{a", "a]b", "{x,y/z}.ts", "./src\\a.ts"])(
  "wildcards for %s cover everything the glob does", glob => {
    const paths = ["a.snap", "a/b.snap", "src/a.ts", "src/a/b.ts", "x.txt", "q/x.txt", "docs/a/b.md", "p/docs/a", "x.a", "d/x.b", "a+b.txt", "fixtures/a/b", "a]b", "x.ts", "y/z.ts"]
    const covered = paths.filter(path => globToRegExp(glob).test(path))
    expect(covered.length).toBeGreaterThan(0)
    for (const path of covered) expect(toWildcards(glob).some(wildcard => matches(wildcard, path))).toBe(true)
  })

test("the file list says which files have further unstaged edits", () => {
  const { files } = prepareDiff([change("a.ts", "+x", { unstaged: true }), change(".env", "+x", { unstaged: true }), change("b.ts")])
  expect(files.split("\n")).toEqual(["a.ts (+1 -0, also has unstaged edits)", ".env (+1 -0, private, contents not shown, also has unstaged edits)", "b.ts (+1 -0)"])
})

describe("secret check", () => {
  // Built from pieces so this file does not trip secret scanners itself.
  test.each([
    ["-----BEGIN RSA " + "PRIVATE KEY-----", "private key"],
    ["AKIA" + "ABCDEFGHIJKLMNOP", "AWS"],
    ["ghp_" + "a1".repeat(18), "GitHub"],
    ["postgres://app:" + "s3cretpw@db/x", "URL"],
    ["const apiKey = '" + "abcd1234efgh5678'", "password or token"],
    ["{\"password\": \"" + "abcd1234efgh5678\"}", "password or token"],
  ])("finds case %#", (text, kind) => {
    const { secrets } = prepareDiff([change("a.ts", `+${text}`)])
    expect(secrets).toHaveLength(1)
    expect(secrets[0]!.kind).toContain(kind)
    expect(JSON.stringify(secrets)).not.toContain(text)
  })
  test.each([
    "const token = getToken()", "password: '${DB_PASSWORD_1234567}'", "https://example.com:8080/a", "token: 'your-token-goes-here'",
    "https://user:${PASS}@host", "tokens = 12345678901234567890",
  ])("ignores %s", text => expect(prepareDiff([change("a.ts", `+${text}`)]).secrets).toEqual([]))
  test("checks text beyond the cap too", () => {
    expect(prepareDiff([change("a.ts", `${"+ok\n".repeat(100)}+AKIA${"A".repeat(16)}`)], [], 100).secrets).toHaveLength(1)
  })
})

test("the cap keeps small files whole and cuts the huge one", () => {
  const small = change("small.ts", "+small")
  const huge = change("huge.ts", "+line\n".repeat(20_000))
  const { diff } = prepareDiff([huge, small], [], 1000)
  expect(diff.length).toBeLessThanOrEqual(1001)
  expect(diff).toContain("+small")
  expect(diff).toContain("not shown]")
})

test("a very long file list is shortened with a count", () => {
  const { files } = prepareDiff(Array.from({ length: 5000 }, (_, i) => change(`src/file-${i}.ts`)))
  expect(files.length).toBeLessThan(20_100)
  expect(files).toMatch(/and \d+ more files$/)
})
