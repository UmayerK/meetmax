import { after, before, describe, test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { normalizeCommit, normalizeFile, normalizePr, normalizeReview, parseRemoteSlug, prAuthor, prList, prShow } from "../tools/prs.mjs"

const INSTALL = "Install the GitHub CLI (gh) or set GITHUB_TOKEN to read pull requests."
const URL42 = "https://github.com/acme/relay/pull/42"
const SHA = (c) => c.repeat(40)

// ---- the same pull requests in gh's `--json` shape and in the REST shape

const ghPr42 = {
  number: 42,
  title: "Fix the relay timeout",
  author: { login: "dana", is_bot: false },
  state: "MERGED",
  isDraft: false,
  headRefName: "fix/relay-timeout",
  baseRefName: "main",
  createdAt: "2026-11-28T09:00:00Z",
  updatedAt: "2026-11-29T12:00:00Z",
  mergedAt: "2026-11-29T11:30:00Z",
  closedAt: "2026-11-29T11:30:00Z",
  url: URL42,
  body: "Raises the relay timeout from 5s to 15s.",
  reviewDecision: "APPROVED",
  commits: [
    { oid: SHA("a"), messageHeadline: "Raise the timeout", authors: [{ login: "dana", name: "Dana" }] },
    { oid: SHA("b"), messageHeadline: "Add a test", authors: [{ login: "dana", name: "Dana" }] },
    { oid: SHA("c"), messageHeadline: "Fix lint", authors: [{ login: "dana", name: "Dana" }] },
    { oid: SHA("d"), messageHeadline: "Tweak the comment", authors: [{ login: "umayerk", name: "Umayer" }] }
  ],
  files: [{ path: "src/relay.ts", additions: 12, deletions: 4 }],
  reviews: [
    { author: { login: "ryan" }, state: "COMMENTED" },
    { author: { login: "ryan" }, state: "APPROVED" }
  ]
}

const restPull42 = {
  number: 42,
  title: "Fix the relay timeout",
  user: { login: "dana" },
  state: "closed",
  draft: false,
  head: { ref: "fix/relay-timeout" },
  base: { ref: "main" },
  created_at: "2026-11-28T09:00:00Z",
  updated_at: "2026-11-29T12:00:00Z",
  merged_at: "2026-11-29T11:30:00Z",
  closed_at: "2026-11-29T11:30:00Z",
  html_url: URL42,
  url: "https://api.github.com/repos/acme/relay/pulls/42",
  body: "Raises the relay timeout from 5s to 15s.",
  commits: 4
}
const restCommits42 = [
  { sha: SHA("a"), commit: { message: "Raise the timeout\n\nlonger body", author: { name: "Dana" } }, author: { login: "dana" } },
  { sha: SHA("b"), commit: { message: "Add a test", author: { name: "Dana" } }, author: { login: "dana" } },
  { sha: SHA("c"), commit: { message: "Fix lint", author: { name: "Dana" } }, author: { login: "dana" } },
  { sha: SHA("d"), commit: { message: "Tweak the comment", author: { name: "Umayer" } }, author: { login: "umayerk" } }
]
const restFiles42 = [{ filename: "src/relay.ts", additions: 12, deletions: 4, status: "modified" }]
const restReviews42 = [
  { user: { login: "ryan" }, state: "COMMENTED" },
  { user: { login: "ryan" }, state: "APPROVED" }
]

// draft + plain-open + merged: states that read the same from gh and REST
const ghList = [
  { number: 51, title: "WIP: new transport", author: { login: "ryan" }, state: "OPEN", isDraft: true, reviewDecision: "", updatedAt: "2026-12-01T08:00:00Z", url: "https://github.com/acme/relay/pull/51" },
  { number: 50, title: "Bump deps", author: { login: "app/dependabot" }, state: "OPEN", isDraft: false, reviewDecision: "", updatedAt: "2026-11-30T08:00:00Z", url: "https://github.com/acme/relay/pull/50" },
  { number: 42, title: "Fix the relay timeout", author: { login: "dana" }, state: "MERGED", isDraft: false, reviewDecision: "APPROVED", updatedAt: "2026-11-29T12:00:00Z", mergedAt: "2026-11-29T11:30:00Z", url: URL42 }
]
const restList = [
  { number: 51, title: "WIP: new transport", user: { login: "ryan" }, state: "open", draft: true, updated_at: "2026-12-01T08:00:00Z", merged_at: null, html_url: "https://github.com/acme/relay/pull/51" },
  { number: 50, title: "Bump deps", user: { login: "app/dependabot" }, state: "open", draft: false, updated_at: "2026-11-30T08:00:00Z", merged_at: null, html_url: "https://github.com/acme/relay/pull/50" },
  { number: 42, title: "Fix the relay timeout", user: { login: "dana" }, state: "closed", draft: false, updated_at: "2026-11-29T12:00:00Z", merged_at: "2026-11-29T11:30:00Z", html_url: URL42 }
]

const LIST_TEXT = [
  "acme/relay: 3 pull requests",
  "#51  WIP: new transport  — @ryan  (draft)  updated 2026-12-01  https://github.com/acme/relay/pull/51",
  "#50  Bump deps  — @app/dependabot  updated 2026-11-30  https://github.com/acme/relay/pull/50",
  `#42  Fix the relay timeout  — @dana  (merged)  updated 2026-11-29  ${URL42}`
].join("\n")

const AUTHOR_TEXT =
  'PR #42 "Fix the relay timeout" was opened by @dana on 2026-11-28 and merged 2026-11-29. ' +
  "Commits: dana (3), umayerk (1). Reviewed by @ryan (approved). Touches src/relay.ts (+12/−4)."

const SHOW_TEXT = [
  "PR #42  Fix the relay timeout",
  "Author: @dana",
  "State: merged",
  "Branch: fix/relay-timeout → main",
  "Dates: opened 2026-11-28, merged 2026-11-29, updated 2026-11-29",
  `URL: ${URL42}`,
  "",
  "Description:",
  "Raises the relay timeout from 5s to 15s.",
  "",
  "Commits (4):",
  `  ${"a".repeat(7)}  dana  Raise the timeout`,
  `  ${"b".repeat(7)}  dana  Add a test`,
  `  ${"c".repeat(7)}  dana  Fix lint`,
  `  ${"d".repeat(7)}  umayerk  Tweak the comment`,
  "",
  "Files changed (1):",
  "  src/relay.ts  +12/−4",
  "",
  "Reviews:",
  "  @ryan  approved"
].join("\n")

// ---- fakes

const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body })

/** exec that plays `gh` with canned JSON and records every call. */
function fakeGh(responses, calls = []) {
  return async (cmd, args) => {
    calls.push({ cmd, args })
    if (cmd !== "gh") return { stdout: "", stderr: `unexpected ${cmd}`, code: 1 }
    const key = args[1] // list | view
    return { stdout: JSON.stringify(responses[key]), stderr: "", code: 0 }
  }
}

const noGh = async () => ({ stdout: "", stderr: "gh: command not found", code: 127 })

/** fetch that serves REST fixtures by URL path and records the requests. */
function fakeFetch(routes, calls = []) {
  return async (url, opts) => {
    calls.push({ url, opts })
    const { pathname, search } = new URL(url)
    const hit = routes[pathname + search] ?? routes[pathname]
    return hit === undefined ? json({ message: "Not Found" }, 404) : json(hit)
  }
}

const restRoutes = {
  "/repos/acme/relay/pulls/42": restPull42,
  "/repos/acme/relay/pulls/42/commits": restCommits42,
  "/repos/acme/relay/pulls/42/files": restFiles42,
  "/repos/acme/relay/pulls/42/reviews": restReviews42
}

let tmp
before(() => {
  tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "meetmax-prs-test-")))
})
after(() => rmSync(tmp, { recursive: true, force: true }))

const baseCtx = (extra) => ({ env: { HOME: tmp }, cwd: tmp, readFile: async () => { throw Object.assign(new Error("none"), { code: "ENOENT" }) }, ...extra })

describe("parseRemoteSlug", () => {
  test("handles scp-like, https and ssh remotes", () => {
    assert.equal(parseRemoteSlug("git@github.com:acme/relay.git"), "acme/relay")
    assert.equal(parseRemoteSlug("git@github.com:acme/relay"), "acme/relay")
    assert.equal(parseRemoteSlug("https://github.com/acme/relay.git"), "acme/relay")
    assert.equal(parseRemoteSlug("https://github.com/acme/relay"), "acme/relay")
    assert.equal(parseRemoteSlug("https://github.com/acme/relay/"), "acme/relay")
    assert.equal(parseRemoteSlug("https://user:tok@github.com/acme/my.repo.git\n"), "acme/my.repo")
    assert.equal(parseRemoteSlug("ssh://git@github.com/acme/relay.git"), "acme/relay")
  })

  test("returns null for other hosts and junk", () => {
    assert.equal(parseRemoteSlug("https://gitlab.com/acme/relay.git"), null)
    assert.equal(parseRemoteSlug("git@evilgithub.com:acme/relay.git"), null)
    assert.equal(parseRemoteSlug("not a url"), null)
    assert.equal(parseRemoteSlug(""), null)
    assert.equal(parseRemoteSlug(undefined), null)
  })
})

describe("normalizers", () => {
  test("normalizePr maps gh and REST to one shape", () => {
    const fromGh = normalizePr({ ...ghPr42, reviewDecision: "" }) // REST has no review decision
    const fromRest = normalizePr({ ...restPull42, commits: restCommits42, files: restFiles42, reviews: restReviews42 })
    assert.deepEqual(fromGh, fromRest)
    assert.equal(fromGh.state, "merged")
    assert.equal(fromGh.author, "dana")
  })

  test("state: open, closed, merged and draft", () => {
    assert.equal(normalizePr({ state: "OPEN" }).state, "open")
    assert.equal(normalizePr({ state: "closed" }).state, "closed")
    assert.equal(normalizePr({ state: "closed", merged_at: "2026-01-01T00:00:00Z" }).state, "merged")
    assert.equal(normalizePr({ state: "MERGED" }).state, "merged")
    assert.equal(normalizePr({ state: "OPEN", isDraft: true }).draft, true)
    assert.equal(normalizePr({ state: "open", draft: true }).draft, true)
    assert.equal(normalizePr({ reviewDecision: "CHANGES_REQUESTED" }).reviewDecision, "changes requested")
    assert.equal(normalizePr({ reviewDecision: "" }).reviewDecision, null)
  })

  test("search items (REST) take the merge time from pull_request", () => {
    const pr = normalizePr({ number: 1, title: "t", user: { login: "u" }, state: "closed", pull_request: { merged_at: "2026-02-02T00:00:00Z" }, html_url: "https://x/1" })
    assert.equal(pr.state, "merged")
    assert.equal(pr.url, "https://x/1")
  })

  test("normalizeCommit", () => {
    assert.deepEqual(normalizeCommit(ghPr42.commits[3]), { sha: SHA("d"), author: "umayerk", subject: "Tweak the comment" })
    assert.deepEqual(normalizeCommit(restCommits42[0]), { sha: SHA("a"), author: "dana", subject: "Raise the timeout" })
    // commit by someone without a GitHub account: fall back to the git author name
    assert.equal(normalizeCommit({ sha: SHA("e"), commit: { message: "x", author: { name: "Eve Git" } }, author: null }).author, "Eve Git")
    assert.equal(normalizeCommit({ oid: SHA("e"), messageHeadline: "x", authors: [{ login: "", name: "Eve Git" }] }).author, "Eve Git")
  })

  test("normalizeFile", () => {
    assert.deepEqual(normalizeFile({ path: "a.ts", additions: 1, deletions: 2 }), { path: "a.ts", additions: 1, deletions: 2 })
    assert.deepEqual(normalizeFile({ filename: "b.ts", additions: 3, deletions: 0 }), { path: "b.ts", additions: 3, deletions: 0 })
    assert.deepEqual(normalizeFile({ path: "c.bin" }), { path: "c.bin", additions: null, deletions: null })
  })

  test("normalizeReview", () => {
    assert.deepEqual(normalizeReview({ author: { login: "ryan" }, state: "APPROVED" }), { author: "ryan", state: "approved" })
    assert.deepEqual(normalizeReview({ user: { login: "sam" }, state: "CHANGES_REQUESTED" }), { author: "sam", state: "changes_requested" })
  })
})

describe("with the gh CLI", () => {
  test("meetmax_pr_list formats one line per pull request", async () => {
    const calls = []
    const exec = fakeGh({ list: ghList }, calls)
    const { text } = await prList.handler({ repo: "acme/relay", state: "all", author: "@ryan", search: "transport" }, baseCtx({ exec }))
    assert.equal(text, LIST_TEXT)
    const { cmd, args } = calls[0]
    assert.equal(cmd, "gh")
    assert.deepEqual(args.slice(0, 6), ["pr", "list", "-R", "acme/relay", "--state", "all"])
    assert.ok(args.includes("--author=ryan"))
    assert.ok(args.includes("--search=transport"))
    assert.ok(args.includes("--json"))
  })

  test("meetmax_pr_list shows the review state for open pull requests", async () => {
    const exec = fakeGh({ list: [{ ...ghList[1], reviewDecision: "REVIEW_REQUIRED" }] })
    const { text } = await prList.handler({ repo: "acme/relay" }, baseCtx({ exec }))
    assert.equal(text.split("\n")[1], "#50  Bump deps  — @app/dependabot  (review: review required)  updated 2026-11-30  https://github.com/acme/relay/pull/50")
    assert.match(text, /^acme\/relay: 1 open pull request\n/)
  })

  test("meetmax_pr_list says when nothing matches", async () => {
    const { text } = await prList.handler({ repo: "acme/relay" }, baseCtx({ exec: fakeGh({ list: [] }) }))
    assert.equal(text, "No open pull requests found in acme/relay.")
  })

  test("meetmax_pr_show formats the details", async () => {
    const calls = []
    const { text } = await prShow.handler({ repo: "acme/relay", number: 42 }, baseCtx({ exec: fakeGh({ view: ghPr42 }, calls) }))
    assert.equal(text, SHOW_TEXT)
    assert.deepEqual(calls[0].args.slice(0, 4), ["pr", "view", "42", "-R"])
  })

  test("meetmax_pr_show trims long descriptions and long commit lists", async () => {
    const big = {
      ...ghPr42,
      body: "x".repeat(2500),
      commits: Array.from({ length: 25 }, (_, i) => ({ oid: SHA("e"), messageHeadline: `c${i}`, authors: [{ login: "dana" }] })),
      files: Array.from({ length: 35 }, (_, i) => ({ path: `f${i}.ts`, additions: 1, deletions: 0 }))
    }
    const { text } = await prShow.handler({ repo: "acme/relay", number: 42 }, baseCtx({ exec: fakeGh({ view: big }) }))
    assert.ok(text.includes(`${"x".repeat(2000)}… [truncated]`))
    assert.ok(!text.includes("x".repeat(2001)))
    assert.ok(text.includes("Commits (first 20 of 25):"))
    assert.equal((text.match(/ {2}eeeeeee {2}dana {2}c\d+/g) ?? []).length, 20)
    assert.ok(text.includes("Files changed (first 30 of 35):"))
    assert.ok(!text.includes("f30.ts"))
  })

  test("meetmax_pr_author answers in one paragraph", async () => {
    const { text } = await prAuthor.handler({ repo: "acme/relay", number: 42 }, baseCtx({ exec: fakeGh({ view: ghPr42 }) }))
    assert.equal(text, AUTHOR_TEXT)
    assert.ok(!text.includes("\n"))
    assert.ok(!text.includes("{"))
  })

  test("meetmax_pr_author for open, draft and closed pull requests", async () => {
    const run = async (patch) => (await prAuthor.handler({ repo: "acme/relay", number: 7 }, baseCtx({ exec: fakeGh({ view: { ...ghPr42, number: 7, ...patch } }) }))).text
    assert.match(await run({ state: "OPEN", mergedAt: null, closedAt: null, reviews: [], files: [] }), /on 2026-11-28 and is still open\. Commits: dana \(3\), umayerk \(1\)\. No reviews yet\.$/)
    assert.match(await run({ state: "OPEN", isDraft: true, mergedAt: null, reviews: [] }), /and is still open as a draft\./)
    assert.match(await run({ state: "CLOSED", mergedAt: null }), /and closed 2026-11-29 without merging\./)
    const many = await run({ files: ["a", "b", "c", "d"].map((p) => ({ path: `${p}.ts`, additions: 2, deletions: 1 })) })
    assert.match(many, /Touches 4 files \(\+8\/−4\), including a\.ts, b\.ts, c\.ts\.$/)
    const changes = await run({ reviews: [{ author: { login: "ryan" }, state: "APPROVED" }, { author: { login: "sam" }, state: "CHANGES_REQUESTED" }] })
    assert.match(changes, /Reviewed by @ryan \(approved\) and @sam \(changes requested\)\./)
  })

  test("a bad number is rejected before anything runs", async () => {
    await assert.rejects(prShow.handler({ repo: "acme/relay", number: "abc" }, baseCtx({ exec: noGh })), /number must be a positive integer/)
  })
})

describe("with the REST API (no gh, token set)", () => {
  const env = { HOME: tmp, GITHUB_TOKEN: "ghp_secret_token_value" }

  test("meetmax_pr_show produces the same text as gh", async () => {
    const calls = []
    const { text } = await prShow.handler({ repo: "acme/relay", number: 42 }, baseCtx({ env, exec: noGh, fetch: fakeFetch(restRoutes, calls) }))
    assert.equal(text, SHOW_TEXT)
    assert.equal(calls.length, 4)
    for (const call of calls) {
      assert.match(call.url, /^https:\/\/api\.github\.com\/repos\/acme\/relay\/pulls\/42/)
      assert.equal(call.opts.headers.Authorization, "Bearer ghp_secret_token_value")
    }
    assert.ok(!text.includes("ghp_secret_token_value"))
  })

  test("meetmax_pr_author produces the same sentence as gh", async () => {
    const { text } = await prAuthor.handler({ repo: "acme/relay", number: 42 }, baseCtx({ env, exec: noGh, fetch: fakeFetch(restRoutes) }))
    assert.equal(text, AUTHOR_TEXT)
  })

  test("meetmax_pr_list produces the same text as gh", async () => {
    const calls = []
    const fetch = fakeFetch({ "/repos/acme/relay/pulls": restList }, calls)
    const { text } = await prList.handler({ repo: "acme/relay", state: "all" }, baseCtx({ env, exec: noGh, fetch }))
    assert.equal(text, LIST_TEXT)
    assert.match(calls[0].url, /\/repos\/acme\/relay\/pulls\?state=all&per_page=10/)
  })

  test("author/search go through the search API; merged filters closed pulls", async () => {
    const calls = []
    const items = restList.slice(0, 1).map((p) => ({ ...p, pull_request: { merged_at: null } }))
    const fetch = fakeFetch({ "/search/issues": { items } }, calls)
    const { text } = await prList.handler({ repo: "acme/relay", author: "ryan", search: "transport", state: "open" }, baseCtx({ env, exec: noGh, fetch }))
    assert.match(text, /^acme\/relay: 1 open pull request\n#51 {2}WIP: new transport/)
    const q = new URL(calls[0].url).searchParams.get("q")
    assert.equal(q, "repo:acme/relay is:pr is:open author:ryan transport")

    const merged = await prList.handler({ repo: "acme/relay", state: "merged" }, baseCtx({ env, exec: noGh, fetch: fakeFetch({ "/repos/acme/relay/pulls": restList }) }))
    assert.match(merged.text, /^acme\/relay: 1 merged pull request\n#42 /)
  })

  test("falls back to REST when gh is installed but fails", async () => {
    const exec = async () => ({ stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login", code: 4 })
    const { text } = await prAuthor.handler({ repo: "acme/relay", number: 42 }, baseCtx({ env, exec, fetch: fakeFetch(restRoutes) }))
    assert.equal(text, AUTHOR_TEXT)
  })

  test("GH_TOKEN works too, and a 404 is explained", async () => {
    const ctx = baseCtx({ env: { HOME: tmp, GH_TOKEN: "t" }, exec: noGh, fetch: fakeFetch({}) })
    await assert.rejects(prShow.handler({ repo: "acme/relay", number: 9 }, ctx), /GitHub could not find pull request #9 in acme\/relay/)
  })
})

describe("without gh or a token", () => {
  test("asks to install gh or set GITHUB_TOKEN", async () => {
    let fetched = false
    const ctx = baseCtx({ exec: noGh, fetch: async () => { fetched = true; return json({}) } })
    for (const [tool, args] of [[prList, { repo: "acme/relay" }], [prShow, { repo: "acme/relay", number: 1 }], [prAuthor, { repo: "acme/relay", number: 1 }]]) {
      await assert.rejects(tool.handler(args, ctx), (err) => err.message === INSTALL)
    }
    assert.equal(fetched, false, "never touches the network without a token")
  })

  test("a failing gh without a token reports gh's reason", async () => {
    const exec = async () => ({ stdout: "", stderr: "gh: To get started with GitHub CLI, please run:  gh auth login\nmore", code: 4 })
    await assert.rejects(prShow.handler({ repo: "acme/relay", number: 1 }, baseCtx({ exec })), /The GitHub CLI failed: gh: To get started.*gh auth login/)
  })
})

describe("repository slug", () => {
  test("derives owner/name from a local repo's origin remote", async () => {
    for (const [remote, slug] of [["git@github.com:acme/relay.git\n", "acme/relay"], ["https://github.com/acme/relay\n", "acme/relay"]]) {
      const calls = []
      const exec = async (cmd, args) => {
        calls.push({ cmd, args })
        if (cmd === "git") return { stdout: remote, stderr: "", code: 0 }
        return { stdout: JSON.stringify(ghPr42), stderr: "", code: 0 }
      }
      const readFile = async () => JSON.stringify({ repos: [{ name: "relay", path: tmp }], default: "relay" })
      await prShow.handler({ number: 42 }, baseCtx({ exec, readFile }))
      assert.deepEqual(calls[0].args, ["-C", tmp, "remote", "get-url", "origin"])
      assert.equal(calls[1].args[4], slug)
      // a local repo name works as the repo argument too
      await prShow.handler({ repo: "relay", number: 42 }, baseCtx({ exec, readFile }))
      assert.equal(calls.at(-1).args[4], slug)
    }
  })

  test("errors explain both options when no repo is known", async () => {
    await assert.rejects(prList.handler({}, baseCtx({ exec: noGh })), /Pass repo as "owner\/name".*connect a local repository/s)
  })

  test("a local repo without a GitHub origin is explained without leaking the URL", async () => {
    const exec = async () => ({ stdout: "https://user:supersecret@gitlab.com/a/b.git\n", stderr: "", code: 0 })
    const readFile = async () => JSON.stringify({ repos: [{ name: "relay", path: tmp }], default: "relay" })
    await assert.rejects(prShow.handler({ number: 1 }, baseCtx({ exec, readFile })), (err) => {
      assert.match(err.message, /Could not work out the GitHub repository of "relay".*owner\/name/)
      assert.ok(!err.message.includes("supersecret"))
      return true
    })
  })
})
