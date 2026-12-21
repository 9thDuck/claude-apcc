// Tests for the claude port of the APCC task anchor and priority-weighted read-back
// (bead code-8at / code-8at.1). The anchor is the session's actual task; read-back selects by
// reference > hierarchy > weight > recency, under hard caps, and never dumps the index.
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import {
  parseAnchor,
  parseIndexRows,
  renderAnchor,
  weightOfRow,
  relevanceRank,
  selectWeightedRows,
  buildReadback,
  leadsWithAnchor,
  filterUserWords,
  nudgeText,
  userWordsMarkdown,
  recoveryText,
  freshSession,
  anchorPathForSession,
  anchorHistoryPathForSession,
  readAnchor,
  writeAnchor,
  applyOwnerTurn,
  maintainAnchor,
  handle,
  CONTEXT_CAP_CHARS,
} from "./apcc.mjs"

const anchor = (over = {}) => ({
  status: "active",
  created: "2026-12-14T00:00:00.000Z",
  session: "s1",
  source: "owner",
  supersedes: "none",
  epic: "Ship the priority read-back",
  subtask: "Write the RED tests",
  siblings: "tests:open; docs:done",
  task: "I give you task A: persist the actual task",
  distilled: "Recovery must lead with the task, not the latest Q&A.",
  constraints: "never dump the index; keep the caps",
  decisions: "Use derived weights (2026-12-13); no embeddings",
  next: "Run the tests",
  ...over,
})

test("nudgeText carries the anchor rules, hierarchy, dedupe, weight map and anchor path, and never dumps the index", () => {
  const n = nudgeText({ tokens: 120_000, threshold: 100_000, which: 1, anchorFile: ".opencode/context/task-anchor-abc12345.md" })
  assert.match(n, /Task anchor \(REQUIRED\)/)
  assert.match(n, /explicitly switches|explicit owner switch/)
  assert.match(n, /epic stays the root/)
  assert.match(n, /subtasks \(\[done\|current\|pending\] <name>\)/)
  assert.match(n, /questions/)
  assert.match(n, /supplements/)
  assert.match(n, /Hierarchy REQUIRED/)
  assert.match(n, /dedupe via `bd search <keywords>`/)
  assert.match(n, /apcc-task-anchor=5/)
  assert.match(n, /explicit anchor reference > same epic\/subtask > weight > recency/)
  assert.match(n, /Never dump the index/)
  assert.match(n, /task-anchor-abc12345\.md/)
  assert.match(n, /task-anchor-abc12345\.history\.md/)
  assert.doesNotMatch(n, /\| 2026-.*\| [a-z0-9-]+ \| .* \|/) // no index rows pasted in
})

test("anchor: parse/render round-trips the task map, hierarchy, unicode and quoted owner words", () => {
  const a = anchor({
    epic: 'Port the "priority" read-back — ünïcode',
    subtask: "Sub task: tests",
    task: 'Keep A: "persist it" — exactly',
    next: 'Run "node scripts/test.mjs"',
    subtasks: "[done] parse; [current] render; [pending] ship",
    questions: "which port first?; keep caps?",
    supplements: "code-8at, docs/research/readback.md",
  })
  const p = parseAnchor(renderAnchor(a))
  for (const key of Object.keys(a)) assert.equal(p[key], a[key], key)
  assert.equal(parseAnchor(""), null)
  assert.equal(parseAnchor("# nope\n- status: active"), null)
})

test("weight: anchor 5, tracker 4, session-notes 3, docs 2, incidental 1", () => {
  assert.equal(weightOfRow("| 2026-12-14 | apcc-task-anchor | .opencode/context/task-anchor-s1.md | x |"), 5)
  assert.equal(weightOfRow("| 2026-12-14 | s | bd note code-8at | x |"), 4)
  assert.equal(weightOfRow("| 2026-12-14 | s | bd create Decision: x | x |"), 4)
  assert.equal(weightOfRow("| 2026-12-14 | s | bd:code-8at | x |"), 4)
  // real tracker ids outrank incidental units
  assert.equal(weightOfRow("| 2026-12-14 | s | code-8at | x |"), 4)
  assert.equal(weightOfRow("| 2026-12-14 | s | code-mnk.21.1 | x |"), 4)
  assert.equal(weightOfRow("| 2026-12-14 | s | afk-pha | x |"), 4)
  assert.equal(weightOfRow("| 2026-12-14 | s | .opencode/context/session-notes.md | x |"), 3)
  assert.equal(weightOfRow("| 2026-12-14 | s | session-notes.md | x |"), 3)
  assert.equal(weightOfRow("| 2026-12-14 | s | docs/research/a.md | x |"), 2)
  assert.equal(weightOfRow("| 2026-12-14 | s | docs/plans/a.md | x |"), 2)
  assert.equal(weightOfRow("| 2026-12-14 | s | docs/plans/x.md | x |"), 2)
  assert.equal(weightOfRow("| 2026-12-14 | s | src/a.ts | x |"), 1)
  assert.equal(weightOfRow("| 2026-12-14 | s | index | x |"), 1)
  assert.equal(weightOfRow("| 2026-12-14 | s | notes | x |"), 1)
  // an anchor-shaped dest that is not the anchor slug/path is tracker-shaped (4), never 5
  assert.equal(weightOfRow({ slug: "other", dest: "apcc-task-anchor-other", summary: "" }), 4)
})

test("relevance: explicit reference > same epic/subtask > weight > recency; substring decoys stay low", () => {
  const a = anchor({
    epic: "code-8at priority read-back",
    subtask: "code-8at.1",
    task: "Fix docs/plans/p.md",
    decisions: "",
    next: "",
    constraints: "",
  })
  const rows = [
    "| 2026-12-14 | old-ref | docs/plans/p.md | old named decision |",
    "| 2026-12-14 | unrelated-bd | bd note other-1 | unrelated fresh |",
    "| 2026-12-14 | code-8at.2 | notes | work |",
    "| 2026-12-14 | plain-note | .opencode/context/session-notes.md | unrelated note |",
    "| 2026-12-14 | research | docs/research/r.md | research finding |",
    "| 2026-12-14 | decoy | bd note code-8atx-decoy | substring false positive |",
  ]
  const ranked = relevanceRank(rows, a)
  const order = ranked.map((r) => r.slug)
  assert.equal(order[0], "old-ref")
  assert.ok(order.indexOf("code-8at.2") < order.indexOf("unrelated-bd"), "same epic (bead family) beats weight")
  assert.ok(order.indexOf("unrelated-bd") < order.indexOf("plain-note"), "w4 beats w3")
  assert.ok(order.indexOf("plain-note") < order.indexOf("research"), "w3 beats w2")
  assert.equal(ranked.find((r) => r.slug === "decoy").explicit, false, "code-8atx is not code-8at")
  assert.ok(order.indexOf("old-ref") < order.indexOf("decoy"))
  assert.ok(order.indexOf("code-8at.2") < order.indexOf("decoy"), "the decoy gets no explicit-reference boost")
  const slugRef = relevanceRank(
    [
      "| 2026-12-14 | readbackplan | .opencode/context/session-notes.md | unrelated |",
      "| 2026-12-14 | other-note | bd note x | unrelated |",
    ],
    anchor({ task: "follow readbackplan next", epic: "Unrelated epic", subtask: "", decisions: "", next: "", constraints: "" })
  )
  assert.equal(slugRef[0].slug, "readbackplan", "a plain slug named in the anchor is an explicit reference")
  const recency = relevanceRank(
    [
      "| 2026-12-14 | older | .opencode/context/session-notes.md | same |",
      "| 2026-12-14 | newer | .opencode/context/session-notes.md | same |",
    ],
    null
  ).map((r) => r.slug)
  assert.deepEqual(recency, ["newer", "older"])
})

// review I7 parity fixture: same-epic is the bead family of epic/subtask plus sibling slugs; prose
// that merely resembles the epic is not same-epic, and same-epic outranks a heavier newer row.
test("same epic: bead-id family and sibling slug outrank weight; prose resemblance does not", () => {
  const a = anchor({
    epic: "code-8at priority read-back",
    subtask: "code-8at.1",
    siblings: ["code-8at.2"],
    task: "",
    distilled: "",
    decisions: "",
    next: "",
    constraints: "",
  })
  const rows = [
    "| 2026-12-14 | code-8at.2 | notes | work |",
    "| 2026-12-14 | code-mnk.21.1 | code-mnk.21.1 | unrelated fresh |",
    "| 2026-12-14 | prose-note | .opencode/context/session-notes.md | priority readback work |",
  ]
  const ranked = relevanceRank(rows, a)
  const order = ranked.map((r) => r.slug)
  assert.equal(ranked.find((r) => r.slug === "code-8at.2").sameEpic, true, "bead family is same epic")
  assert.equal(ranked.find((r) => r.slug === "prose-note").sameEpic, false, "prose resemblance is not same epic")
  assert.deepEqual(order.slice(0, 2).sort(), ["code-8at.2", "code-mnk.21.1"], "same-epic row leads the weight-4 row")
  assert.ok(order.indexOf("code-8at.2") < order.indexOf("code-mnk.21.1"))
  // an explicit sibling slug matches on the row destination too
  const sib = relevanceRank(
    [
      "| 2026-12-14 | sib | docs/plans/code-8at.2.md | sibling |",
      "| 2026-12-14 | heavy | bd note fresh | unrelated |",
    ],
    anchor({ epic: "Other epic", subtask: "", siblings: ["code-8at.2"], task: "", distilled: "", decisions: "", next: "", constraints: "" })
  )
  assert.equal(sib.find((r) => r.slug === "sib").sameEpic, true)
  assert.ok(sib.indexOf(sib.find((r) => r.slug === "sib")) < sib.indexOf(sib.find((r) => r.slug === "heavy")))
})

// Same fixture encoded in the opencode lib test (I7 parity) and maki harness (case 32).
// Explicit reference = task/distilled/decisions/next only; epic/subtask is scope.
test("I7 parity: canonical explicit-reference fixture order matches opencode/maki", () => {
  const a = anchor({
    epic: "code-8at",
    subtask: "code-8at.1",
    siblings: "code-mnk.21.1:open; afk-pha",
    task: "Rebalance the compaction priority",
    distilled: "",
    decisions: "",
    next: "",
    constraints: "",
  })
  const rows = [
    "| 2026-12-14 | code-8at.1 | bd:code-8at.1 | subtask-named row |",
    "| 2026-12-14 | code-mnk.21.1 | code-mnk.21.1 | sibling-slug row |",
    "| 2026-12-14 | random-note | docs/research/prose.md | we should not switch to the legacy api |",
    "| 2026-12-14 | decision-x | bd:decision-x | unrelated decision |",
  ]
  const order = relevanceRank(rows, a).map((r) => r.slug)
  assert.deepEqual(order, ["code-mnk.21.1", "code-8at.1", "decision-x", "random-note"])
})

test("selectWeightedRows caps rows and reports omissions", () => {
  const rows = Array.from({ length: 40 }, (_, i) => `| 2026-12-14 | slug-${i} | .opencode/context/session-notes.md | row ${i} ${"z".repeat(40)} |`)
  const sel = selectWeightedRows(rows, null, 500)
  assert.ok(sel.text.length <= 500)
  assert.ok(sel.rows.length < rows.length)
  assert.equal(sel.omitted, rows.length - sel.rows.length)
})

test("buildReadback: tiers are capped and older units collapse to one pointer line", () => {
  const a = anchor()
  const rows = Array.from({ length: 120 }, (_, i) => `| 2026-12-14 | slug-${i} | .opencode/context/session-notes.md | row ${i} ${"x".repeat(60)} |`)
  const rb = buildReadback({ anchor: a, rows, indexPath: ".opencode/context/index.md" })
  assert.ok(rb.tier0.length <= 700)
  assert.ok(rb.tier1.length <= 800)
  assert.ok(rb.tier2.length <= 2_500)
  assert.equal(rb.tier3.split("\n").length, 1)
  assert.ok(rb.tier3.length <= 120)
  assert.ok(rb.text.length <= 4_000)
  assert.ok(rb.omitted > 0)
  assert.match(rb.tier3, /^older: \d+ units at \.opencode\/context\/index\.md$/)
  assert.match(rb.tier0, /Ship the priority read-back/)
  assert.match(rb.tier0, /never dump the index/)
  assert.match(rb.tier0, /Run the tests/)
  assert.match(rb.tier1, /Use derived weights/)
  const big = buildReadback({ anchor: anchor({ epic: "E".repeat(900), task: "T".repeat(900), decisions: "D".repeat(1_200) }), rows })
  assert.ok(big.tier0.length <= 700)
  assert.ok(big.tier1.length <= 800)
  assert.ok(big.text.length <= 4_000)
})

test("recovery composition: anchor -> weighted rows -> frame -> filtered words under the claude cap", () => {
  const a = anchor()
  const rows = Array.from({ length: 80 }, (_, i) => `| 2026-12-14 | slug-${i} | .opencode/context/session-notes.md | row ${i} ${"y".repeat(80)} |`)
  const userWords = { file: "/p/user-words-s1.md", fallback: false, recent: "## t\nkeep the budget", shown: 1, total: 1, dropped: 0 }
  const ctx = recoveryText({ source: "compact", st: freshSession(0), tokensBefore: 150_000, anchor: a, rows, indexPath: ".opencode/context/index.md", userWords, beads: true })
  assert.ok(ctx.length <= CONTEXT_CAP_CHARS)
  assert.ok(ctx.length <= 8_000)
  assert.equal(leadsWithAnchor(ctx, a, rows), true)
  assert.ok(ctx.indexOf(a.epic) < 2_000)
  assert.ok(ctx.indexOf(a.epic) < ctx.indexOf("row 79"), "the anchor precedes any weighted row")
  assert.match(ctx, /Continue the ORIGINAL task/)
  assert.match(ctx, /older: \d+ units at \.opencode\/context\/index\.md/)
  assert.match(ctx, /User's newest substantive messages \(1 of 1, verbatim\)/)
  assert.doesNotMatch(ctx, /Read .* in full/)
})

test("filterUserWords: drops both nudge forms, keeps the last 20 substantive, empty kept-set is valid", () => {
  const msgs = []
  for (let i = 0; i < 810; i++) msgs.push({ ts: `n${i}`, text: i % 2 ? `Nudge ${i}. Reply with only: ok` : "Reply with only: ok" })
  for (let i = 0; i < 25; i++) msgs.push({ ts: `t${i}`, text: `real instruction ${i}` })
  const md = userWordsMarkdown(msgs)
  const f = filterUserWords(md)
  assert.equal(f.total, 835)
  assert.equal(f.kept.length, 20)
  assert.equal(f.dropped, 815)
  assert.match(f.text, /real instruction 24/)
  assert.doesNotMatch(f.text, /real instruction 4\n/)
  assert.doesNotMatch(f.text, /Nudge|Reply with only/)
  const empty = filterUserWords(userWordsMarkdown(msgs.slice(0, 810)))
  assert.equal(empty.kept.length, 0)
  assert.equal(empty.dropped, 810)
  assert.equal(empty.text, "")
})

test("applyOwnerTurn: a subtask switch keeps the epic and hierarchy; a question changes nothing; a new epic supersedes and resets hierarchy", () => {
  const a = anchor({
    subtasks: "[done] parse; [current] render; [pending] ship",
    questions: "which port first?",
    supplements: "code-8at",
  })
  const sub = applyOwnerTurn(a, "now work on the tests of A", 1_000)
  assert.equal(sub.epic, a.epic)
  assert.equal(sub.subtask, "now work on the tests of A")
  assert.equal(sub.subtasks, a.subtasks)
  assert.equal(sub.questions, a.questions)
  assert.equal(sub.supplements, a.supplements)
  assert.equal(applyOwnerTurn(a, "what about Z?", 1_000), a)
  const neo = applyOwnerTurn(a, "new task: port the design", 1_000)
  assert.equal(neo.epic, "new task: port the design")
  assert.notEqual(neo.supersedes, "none")
  assert.equal(neo.subtasks, "")
  assert.equal(neo.questions, "")
  assert.equal(neo.supplements, "")
})

// review C1: a negation/prohibition is never a task switch; the epic, created and supersedes stay.
test("applyOwnerTurn: a negated or prohibition switch never replaces the epic", () => {
  const a = anchor({ constraints: "keep the budget at 20" })
  for (const text of ["we should not switch to the old API", "I do not want to forget the budget"]) {
    const next = applyOwnerTurn(a, text, 5_000, "t-neg")
    assert.equal(next.epic, a.epic, text)
    assert.equal(next.task, a.task, text)
    assert.equal(next.subtask, a.subtask, text)
    assert.equal(next.created, a.created, "no created reset")
    assert.equal(next.supersedes, a.supersedes, "no supersede")
  }
  // a non-negated switch still switches
  assert.equal(applyOwnerTurn(a, "switch to the new API", 5_000, "t-pos").epic, "switch to the new API")
})

// review I9: the same owner message is applied once, and constraints are deduped.
test("applyOwnerTurn/maintainAnchor: a repeated owner message is a no-op (no created reset, history or index churn)", () => {
  const a = anchor({ constraints: "keep the budget at 20" })
  const once = applyOwnerTurn(a, "also keep the tests green", 1_000, "t2")
  assert.equal(once.constraints, "keep the budget at 20; also keep the tests green")
  assert.equal(applyOwnerTurn(once, "also keep the tests green", 2_000, "t2"), once, "same message + ts is a no-op")
  assert.equal(applyOwnerTurn(once, "also keep the tests green", 3_000, "t3").constraints, once.constraints, "constraint dedupe")

  const r = rig({ rows: ["| 2026-12-01 | old | bd note x | old row |"] })
  const msgs = [{ text: "now build the parser", ts: "t1" }]
  const first = maintainAnchor(r.proj, "s1", msgs, 1_000)
  assert.equal(first.changed, true)
  const file = anchorPathForSession(r.proj, "s1")
  const created = parseAnchor(fs.readFileSync(file, "utf8")).created
  const history = anchorHistoryPathForSession(r.proj, "s1")
  const idx = path.join(r.ctxDir, "index.md")
  const rowsAfterFirst = fs.readFileSync(idx, "utf8").split("\n").filter(Boolean).length
  const second = maintainAnchor(r.proj, "s1", msgs, 2_000)
  assert.equal(second.changed, false, "repeat is a no-op")
  assert.equal(parseAnchor(fs.readFileSync(file, "utf8")).created, created, "created is stable")
  assert.equal(fs.existsSync(history), false, "no history block for a repeat")
  assert.equal(fs.readFileSync(idx, "utf8").split("\n").filter(Boolean).length, rowsAfterFirst, "no second index row")
})

// review M5: the session id cannot escape .opencode/context.
test("anchorPathForSession sanitizes the session id and stays inside .opencode/context", () => {
  const proj = "/p"
  const dir = path.join(proj, ".opencode", "context")
  for (const id of ["../../x", "a/../../../x", "/etc/pa", ".."]) {
    const p = anchorPathForSession(proj, id)
    assert.equal(path.dirname(p), dir, id)
    assert.ok(p.startsWith(dir + path.sep), id)
    assert.doesNotMatch(path.basename(p), /[\\/]/, id)
  }
})

// review M6: a corrupt own anchor warns and does not fall back to the legacy file.
test("readAnchor: a corrupt own anchor warns instead of falling back to task-anchor.md", () => {
  const r = rig({ legacy: true })
  const own = anchorPathForSession(r.proj, "s1")
  fs.writeFileSync(own, "# APCC task anchor\n\n- status: active\n") // no epic: unparsable
  const read = readAnchor(r.proj, "s1")
  assert.equal(read.anchor, null)
  assert.equal(read.legacy, false)
  assert.equal(read.file, own)
  assert.match(read.warning, /could not be parsed/)
})

// review M7: the table header and separator rows are not units.
test("parseIndexRows rejects the header and separator rows (dates must be YYYY-MM-DD)", () => {
  const rows = parseIndexRows(
    [
      "| date | slug | destination | summary |",
      "| --- | --- | --- | --- |",
      "| 2026-12-13 | real-row | bd note x | real unit |",
    ].join("\n")
  )
  assert.deepEqual(rows.map((r) => r.slug), ["real-row"])
  assert.equal(weightOfRow("| date | slug | destination | summary |"), 1)
})

// review S2: a warning block is not a leading anchor.
test("leadsWithAnchor is false when there is no anchor (a warning block is not a pass)", () => {
  const warning = "APCC task anchor: none recorded for this session (no task-anchor-<sid8>.md). Continue the task named in the tracker."
  assert.equal(leadsWithAnchor(warning, null, []), false)
  assert.equal(leadsWithAnchor(warning, { status: "active", epic: "" }, []), false)
})

// ---- end to end through handle() with a real temp project ----

const u = (text, ts = "t") => JSON.stringify({ type: "user", timestamp: ts, message: { role: "user", content: text } })

function rig({ session = "s1", index = true, legacy = false, rows = [] } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "apcc-anchor-"))
  const proj = path.join(root, "proj")
  const ctxDir = path.join(proj, ".opencode", "context")
  fs.mkdirSync(ctxDir, { recursive: true })
  if (index) fs.writeFileSync(path.join(ctxDir, "index.md"), rows.length ? rows.join("\n") + "\n" : "")
  if (legacy) fs.writeFileSync(path.join(ctxDir, "task-anchor.md"), renderAnchor(anchor()))
  const transcript = path.join(root, "t.jsonl")
  fs.writeFileSync(transcript, JSON.stringify({ type: "assistant", message: { usage: { input_tokens: 120_000 } } }) + "\n")
  const bin = path.join(root, "bin")
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(path.join(bin, "bd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  const env = { CLAUDE_PROJECT_DIR: proj, APCC_CC_STATE_DIR: path.join(root, "state"), CLAUDE_CONFIG_DIR: path.join(root, "cfg"), APCC_PERSIST_THRESHOLD_TOKENS: "100000", PATH: bin }
  const input = (extra = {}) => ({ session_id: session, transcript_path: transcript, cwd: proj, hook_event_name: "UserPromptSubmit", ...extra })
  return { root, proj, ctxDir, transcript, env, input }
}

test("anchor writes are atomic, indexed as audit, and prior versions go to a history file", () => {
  const r = rig({ rows: ["| 2026-12-01 | old | bd note x | old row |"] })
  const first = writeAnchor(r.proj, "s1", anchor({ epic: "First task", task: "First task" }), { now: Date.parse("2026-12-14T00:00:00Z") })
  assert.equal(first.changed, true)
  assert.equal(fs.existsSync(anchorPathForSession(r.proj, "s1")), true)
  assert.equal(fs.existsSync(`${anchorPathForSession(r.proj, "s1")}.${process.pid}.tmp`), false)
  assert.match(fs.readFileSync(path.join(r.ctxDir, "index.md"), "utf8"), /\| apcc-task-anchor \| \.opencode\/context\/task-anchor-s1\.md \|/)
  const second = writeAnchor(r.proj, "s1", anchor({ epic: "Second task", task: "Second task" }), { now: Date.parse("2026-12-14T01:00:00Z") })
  assert.equal(second.changed, true)
  assert.match(fs.readFileSync(anchorHistoryPathForSession(r.proj, "s1"), "utf8"), /First task/)
  assert.match(fs.readFileSync(anchorPathForSession(r.proj, "s1"), "utf8"), /Second task/)
  const bare = rig({ index: false })
  writeAnchor(bare.proj, "s1", anchor())
  assert.equal(fs.existsSync(path.join(bare.ctxDir, "index.md")), false, "no index.md is invented")
})

test("recovery never renders the history file and labels a legacy anchor", () => {
  const r = rig({ legacy: true })
  fs.writeFileSync(anchorHistoryPathForSession(r.proj, "s1"), "HISTORY-SECRET prior anchor\n")
  const ctx = handle("restore", r.input({ hook_event_name: "SessionStart", source: "compact" }), r.env, 1000).hookSpecificOutput.additionalContext
  assert.match(ctx, /legacy anchor/i)
  assert.match(ctx, /Ship the priority read-back/)
  assert.doesNotMatch(ctx, /HISTORY-SECRET/)
})

test("recovery with no anchor says so instead of guessing", () => {
  const r = rig()
  const ctx = handle("restore", r.input({ hook_event_name: "SessionStart", source: "compact" }), r.env, 1000).hookSpecificOutput.additionalContext
  assert.match(ctx, /none recorded|no task anchor/i)
})

test("precompact writes the owner's anchor; question and subtask turns never retire the epic; a new epic supersedes", () => {
  const r = rig()
  fs.appendFileSync(r.transcript, u("task A: make recovery task-first", "t1") + "\n")
  handle("precompact", r.input({ hook_event_name: "PreCompact", trigger: "manual" }), r.env, 1000)
  let saved = parseAnchor(fs.readFileSync(anchorPathForSession(r.proj, "s1"), "utf8"))
  assert.equal(saved.epic, "task A: make recovery task-first")
  assert.equal(saved.source, "owner")
  assert.match(fs.readFileSync(path.join(r.ctxDir, "index.md"), "utf8"), /apcc-task-anchor/)

  fs.appendFileSync(r.transcript, u("what about the tests?", "t2") + "\n")
  handle("precompact", r.input({ hook_event_name: "PreCompact", trigger: "manual" }), r.env, 2000)
  saved = parseAnchor(fs.readFileSync(anchorPathForSession(r.proj, "s1"), "utf8"))
  assert.equal(saved.epic, "task A: make recovery task-first")
  assert.equal(saved.subtask, "", "a question turn never narrows the frame")

  fs.appendFileSync(r.transcript, u("now work on the tests of A", "t3") + "\n")
  handle("precompact", r.input({ hook_event_name: "PreCompact", trigger: "manual" }), r.env, 3000)
  saved = parseAnchor(fs.readFileSync(anchorPathForSession(r.proj, "s1"), "utf8"))
  assert.equal(saved.epic, "task A: make recovery task-first", "a subtask switch never retires the epic")
  assert.equal(saved.subtask, "now work on the tests of A")

  fs.appendFileSync(r.transcript, u("new task: port the design", "t4") + "\n")
  handle("precompact", r.input({ hook_event_name: "PreCompact", trigger: "manual" }), r.env, 4000)
  saved = parseAnchor(fs.readFileSync(anchorPathForSession(r.proj, "s1"), "utf8"))
  assert.equal(saved.epic, "new task: port the design")
  assert.notEqual(saved.supersedes, "none")
  assert.match(fs.readFileSync(anchorHistoryPathForSession(r.proj, "s1"), "utf8"), /task A: make recovery task-first/)

  const ctx = handle("restore", r.input({ hook_event_name: "SessionStart", source: "compact" }), r.env, 5000).hookSpecificOutput.additionalContext
  assert.ok(ctx.indexOf("new task: port the design") >= 0)
  assert.ok(ctx.indexOf("new task: port the design") < ctx.indexOf("what about the tests?"))
})
