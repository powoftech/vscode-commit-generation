export interface FileChange {
  path: string
  oldPath?: string
  added: number
  deleted: number
  binary: boolean
  patch: string
  /** The file on disk has further edits that are not staged. */
  unstaged?: boolean
}

export interface Prepared {
  files: string
  diff: string
  /** Where possible secrets were found. Never contains the secret itself. */
  secrets: { path: string; kind: string }[]
}

/** Flags that keep the output parseable whatever the user's Git configuration says. */
export const DIFF_ARGS = [
  "diff", "--cached", "--numstat", "--patch", "-z", "--find-renames", "--unified=3",
  "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative", "--submodule=short",
  "--src-prefix=a/", "--dst-prefix=b/",
]

const DIFF_LIMIT = 60_000
const LIST_LIMIT = 20_000

/** Parses the output of `git` run with DIFF_ARGS: NUL-separated line counts, an empty field, then the patch. */
export function parseDiff(output: string, truncated = false): FileChange[] {
  const files: FileChange[] = []
  let at = 0
  const field = () => {
    const end = output.indexOf("\0", at)
    if (end < 0) throw new Error("Unexpected output from git diff")
    const value = output.slice(at, end)
    at = end + 1
    return value
  }
  while (at < output.length && output[at] !== "\0") {
    const stat = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(field())
    if (!stat) throw new Error("Unexpected output from git diff")
    const renamedFrom = stat[3] === "" ? field() : undefined
    files.push({
      path: renamedFrom === undefined ? stat[3]! : field(),
      ...(renamedFrom !== undefined && { oldPath: renamedFrom }),
      added: Number(stat[1]) || 0,
      deleted: Number(stat[2]) || 0,
      binary: stat[1] === "-",
      patch: "",
    })
  }

  // Content lines always start with " ", "+", "-" or "\", so this only matches real file headers.
  const patches: string[] = []
  let previousHeader = ""
  for (const part of `\n${output.slice(at + 1)}`.split("\ndiff --git ").slice(1)) {
    const header = part.slice(0, part.indexOf("\n"))
    const patch = `diff --git ${part}`
    // A file that turns into a symlink is one entry in the counts but two patches.
    if (header === previousHeader) patches[patches.length - 1] += `\n${patch}`
    else patches.push(patch)
    previousHeader = header
  }
  // Paths decide what is private, so a patch must never be matched to the wrong path.
  if (patches.length > files.length || (!truncated && patches.length !== files.length)) {
    throw new Error("Could not match the staged files to their changes")
  }
  patches.forEach((patch, i) => { files[i]!.patch = patch.trimEnd() })
  if (truncated) for (let i = Math.max(0, patches.length - 1); i < files.length; i++) files[i]!.patch = ""
  return files
}

/** Files whose contents are left out of the diff, and which the agent may not read. */
const PRIVATE_GLOBS = [
  ".env*", ".netrc", "_netrc", ".pgpass", ".git-credentials", "id_{rsa,dsa,ecdsa,ed25519}*",
  "*.{pem,key,p12,pfx,p8,crt,cer,der,jks,keystore,ppk,asc,gpg}",
]
const GENERATED = /(?:^|\/)(?:node_modules\/.*|package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|bun\.lockb?|go\.sum|packages\.lock\.json|gradle\.lockfile|Package\.resolved|[^/]+\.(?:lock|map|min\.js|min\.css|pb\.go|g\.dart|designer\.cs|generated\.[^/.]+)|[^/]+_pb2\.py)$/i

const SECRETS: [kind: string, pattern: RegExp][] = [
  ["private key", /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY/],
  ["AWS access key", /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ["GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/],
  ["GitLab token", /\bglpat-[A-Za-z0-9_-]{20,}/],
  ["Slack token", /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/],
  ["Google API key", /\bAIza[A-Za-z0-9_-]{35}/],
  ["API key", /\b(?:sk|rk)[-_](?:live|proj|ant|or)[-_][A-Za-z0-9_-]{16,}|\bsk-[A-Za-z0-9]{32,}/],
  ["npm token", /\bnpm_[A-Za-z0-9]{36}/],
  ["password in a URL", /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`<>${}]+:[^\s/@"'`<>${}]{3,}@/i],
  ["password or token", /(?:password|passwd|secret|token|api[-_]?key|access[-_]?key)["']?\s*[:=]\s*["'`](?=[^"'`]*\d)(?=[^"'`]*[A-Za-z])[^\s"'`${}<>]{16,}["'`]/i],
]

const normalize = (glob: string) => glob.trim().replaceAll("\\", "/").replace(/^\.?\//, "")
const isAnchored = (pattern: string) => /\/(?!$)/.test(pattern)

/** Repository-relative globs. Without a slash, a pattern matches at any depth, as in .gitignore. */
export function globToRegExp(glob: string): RegExp {
  const pattern = normalize(glob)
  let depth = 0
  const source = pattern.replace(/\*\*\/|\*\*|\*|\?|\{|\}|,|[.+^$()|[\]\\]/g, token => {
    switch (token) {
      case "**/": return "(?:.*/)?"
      case "**": return ".*"
      case "*": return "[^/]*"
      case "?": return "[^/]"
      case "{": depth++; return "(?:"
      case "}": if (depth === 0) return "\\}"; depth--; return ")"
      case ",": return depth > 0 ? "|" : ","
      default: return `\\${token}`
    }
  })
  const anchor = isAnchored(pattern) ? "^" : "^(?:.*/)?"
  return new RegExp(`${anchor}${source}${")".repeat(depth)}${pattern.endsWith("/") ? ".*" : ""}$`)
}

const PRIVATE = PRIVATE_GLOBS.map(glob => new RegExp(globToRegExp(glob).source, "i"))

export interface PermissionRule { action: string; resource: string; effect: "allow" | "deny" }

/**
 * What the agent may do. OpenCode lets the last matching rule win. It checks `grep` against the text
 * searched for, not the files searched, so a search can still show contents that `read` is denied.
 */
export function agentPermissions(exclude: string[] = []): PermissionRule[] {
  const unreadable = [...PRIVATE_GLOBS, ...exclude.filter(glob => glob.trim())].flatMap(toWildcards)
  return [
    { action: "*", resource: "*", effect: "deny" },
    ...["read", "glob", "grep"].map((action): PermissionRule => ({ action, resource: "*", effect: "allow" })),
    ...unreadable.map((resource): PermissionRule => ({ action: "read", resource, effect: "deny" })),
  ]
}

/** The same files as `globToRegExp`, for OpenCode, whose `*` also matches slashes. May match more, never less. */
export function toWildcards(glob: string): string[] {
  let pattern = normalize(glob)
  if (!isAnchored(pattern)) pattern = `**/${pattern}`
  if (pattern.endsWith("/")) pattern += "*"
  let depth = 0
  for (const char of pattern) depth = char === "{" ? depth + 1 : char === "}" ? Math.max(0, depth - 1) : depth
  pattern = (pattern + "}".repeat(depth)).replaceAll("**/", "{,*/}").replace(/\*{2,}/g, "*")
  const expand = (text: string): string[] => {
    const group = /\{([^{}]*)\}/.exec(text)
    if (!group) return [text]
    return group[1]!.split(",").flatMap(option => expand(text.slice(0, group.index) + option + text.slice(group.index + group[0].length)))
  }
  return [...new Set(expand(pattern))]
}

export function prepareDiff(changes: FileChange[], exclude: string[] = [], limit = DIFF_LIMIT): Prepared {
  const globs = exclude.filter(glob => glob.trim()).map(globToRegExp)
  const matches = (file: FileChange, test: (path: string) => boolean) =>
    test(file.path) || (file.oldPath !== undefined && test(file.oldPath))
  const omitted = (file: FileChange): string | undefined => {
    if (matches(file, path => PRIVATE.some(pattern => pattern.test(path)))) return "private, contents not shown"
    if (file.binary) return "binary"
    if (matches(file, path => GENERATED.test(path))) return "generated, contents not shown"
    if (matches(file, path => globs.some(glob => glob.test(path)))) return "contents not shown"
    if (!file.patch) return "contents not shown"
    return undefined
  }

  const shown: FileChange[] = []
  const list: string[] = []
  let listLength = 0
  for (const file of changes) {
    const reason = omitted(file)
    if (!reason) shown.push(file)
    const name = file.oldPath === undefined ? file.path : `${file.oldPath} -> ${file.path}`
    const line = `${name} (+${file.added} -${file.deleted}${reason ? `, ${reason}` : ""}${file.unstaged ? ", also has unstaged edits" : ""})`
    if (listLength + line.length <= LIST_LIMIT) list.push(line)
    listLength += line.length + 1
  }
  if (list.length < changes.length) list.push(`... and ${changes.length - list.length} more files`)

  const secrets: Prepared["secrets"] = []
  for (const file of shown) {
    const found = SECRETS.find(([, pattern]) => pattern.test(file.patch))
    if (found) secrets.push({ path: file.path, kind: found[0] })
  }

  // Smallest first, so one huge file cannot crowd out the rest.
  const texts = new Map<FileChange, string>()
  let left = limit
  const bySize = [...shown].sort((a, b) => a.patch.length - b.patch.length)
  bySize.forEach((file, i) => {
    const text = cut(file.patch, Math.floor(left / (bySize.length - i)))
    texts.set(file, text)
    left -= text.length
  })
  return { files: list.join("\n"), diff: shown.map(file => texts.get(file)!).filter(Boolean).join("\n"), secrets }
}

function cut(patch: string, max: number): string {
  if (patch.length <= max) return patch
  const note = "\n[rest of this file's diff not shown]"
  const end = patch.lastIndexOf("\n", max - note.length)
  return end > 0 ? patch.slice(0, end) + note : ""
}
