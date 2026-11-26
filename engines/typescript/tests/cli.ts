import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { parseArgs } from "node:util"
import { expandBpms, fixtureReadings, parseFixture, FixtureNote, ParsedFixture } from "./dsl"
import { Foot } from "../src/ParityDataTypes"
import { FIXTURES } from "./fixtures/index"
import {
  runEngine,
  checkMirror,
  checkUDMirror,
  checkLRUDMirror,
  MirrorCheck,
} from "./engine"
import { MineRowReport, RowReport, evaluateFixture } from "./evaluate"
import { generateSong, GEN_DIR } from "./sscgen"
import { compareAnnotated, fmtEdgeSide, printComparison } from "./compare"
import { createProgress } from "./progress"

// Single source of truth for flags: parseArgs config and --help output are
// both derived from this table. Add a flag here and it's parsed, validated,
// and documented.
interface OptSpec {
  type: "boolean" | "string"
  short?: string
  arg?: string // value placeholder shown in help, e.g. "<file.ssc>"
  desc: string
  group: keyof typeof GROUPS
}

const GROUPS = {
  fixture:
    "Positional args select fixtures by exact name, or by glob when the filter\ncontains * or ?:",
  general: "General:",
} as const

const OPTIONS: Record<string, OptSpec> = {
  verbose: {
    type: "boolean",
    short: "v",
    desc: "per-row tables for every fixture (default output is status lines only)",
    group: "fixture",
  },
  explain: {
    type: "boolean",
    desc: "failing fixtures: force expected feet as overrides and report per-category cost deltas plus a per-edge cost breakdown of both paths; mirror-asymmetric fixtures: per-row mismatches with the same base/exp/mir per-edge breakdown",
    group: "general",
  },
  "no-mirror": {
    type: "boolean",
    desc: "skip mirror-invariance checks",
    group: "fixture",
  },
  gen: {
    type: "boolean",
    desc: `write openable .ssc charts to ${GEN_DIR}/ under the package root`,
    group: "fixture",
  },
  reverse: {
    type: "boolean",
    short: "r",
    desc: "print per-row tables bottom-up (notefield order)",
    group: "general",
  },
  facing: {
    type: "boolean",
    short: "f",
    desc: "show the engine-determined facing (L/F/R) after the feet in per-row tables",
    group: "general",
  },
  "bpm-factor": {
    type: "string",
    arg: "<f>",
    desc: "scale every tempo by this factor",
    group: "general",
  },
  help: { type: "boolean", short: "h", desc: "show this help", group: "general" },
}

function usage(): string {
  const flagCol = (name: string, o: OptSpec) =>
    "  " +
    [o.short ? `-${o.short},` : undefined, `--${name}`, o.arg]
      .filter(Boolean)
      .join(" ")
  const width =
    Math.max(...Object.entries(OPTIONS).map(([n, o]) => flagCol(n, o).length)) + 2
  const lines = [
    "usage: parity [filter...] [options]",
    "",
    "Runs the fixture suite.",
  ]
  for (const [group, header] of Object.entries(GROUPS)) {
    lines.push("", header)
    for (const [name, o] of Object.entries(OPTIONS)) {
      if (o.group !== group) continue
      let col = flagCol(name, o).padEnd(width)
      for (const word of o.desc.split(" ")) {
        if (col.length + word.length > 78) {
          lines.push(col.trimEnd())
          col = " ".repeat(width)
        }
        col += word + " "
      }
      lines.push(col.trimEnd())
    }
  }
  return lines.join("\n")
}

let values: Record<string, string | boolean | undefined>
let filters: string[]
try {
  const parsed = parseArgs({
    args: process.argv.slice(2),
    options: Object.fromEntries(
      Object.entries(OPTIONS).map(([name, o]) => [
        name,
        { type: o.type, ...(o.short ? { short: o.short } : {}) },
      ])
    ),
    allowPositionals: true,
  })
  values = parsed.values
  filters = parsed.positionals
} catch (err) {
  console.error(`${(err as Error).message}\n\n${usage()}`)
  process.exit(2)
}
if (values.help) {
  console.log(usage())
  process.exit(0)
}

const doGen = values.gen === true
const verbose = values.verbose === true
const noMirror = values["no-mirror"] === true
const explain = values.explain === true
const reverseRows = values.reverse === true
const showFacing = values.facing === true
const bpmFactor =
  values["bpm-factor"] === undefined
    ? 1
    : parseFloat(values["bpm-factor"] as string)
if (!Number.isFinite(bpmFactor) || bpmFactor <= 0) {
  console.error(`invalid --bpm-factor: ${values["bpm-factor"]}`)
  process.exit(2)
}

const RED = "\x1b[31m"
const GREEN = "\x1b[32m"
const YELLOW = "\x1b[33m"
const CYAN = "\x1b[36m"
const DIM = "\x1b[2m"
const RESET = "\x1b[0m"

function fmtExpectation(exp: {
  expectedTechs: string[]
  skip: boolean
}): string {
  if (exp.skip) return "*"
  return exp.expectedTechs.join(" ")
}

// pad to width based on the plain text, then colorize — ANSI codes would
// otherwise count toward padEnd's length
function padColored(plain: string, colored: string, width: number): string {
  return colored + " ".repeat(Math.max(0, width - plain.length))
}

function fmtFeet(feet: (string | null | undefined)[]): string {
  return [0, 1, 2, 3]
    .map(c => (feet[c] === undefined ? "." : feet[c] === null ? "?" : feet[c]))
    .join("")
}

// Copy of the fixture's notes with every expected foot forced as a parity
// override, or undefined when the pattern has no foot expectations.
function forceExpectedFeet(parsed: ParsedFixture): FixtureNote[] | undefined {
  const overridden: FixtureNote[] = parsed.notedata.map(n => ({ ...n }))
  let count = 0
  for (const row of parsed.rows) {
    if (row.skip) continue
    for (let col = 0; col < 4; col++) {
      const want = row.feet[col]
      if (want !== "L" && want !== "R") continue
      const note = overridden.find(
        n => Math.abs(n.beat - row.beat) < 1e-6 && n.col === col
      )
      if (note) {
        note.parity = { override: want === "L" ? "Left" : "Right" }
        count++
      }
    }
  }
  for (const m of parsed.coverage) {
    const note = overridden.find(n => n.beat === m.head.beat && n.col === m.head.col)!
    const foot = m.foot === "L" ? "Left" : m.foot === "R" ? "Right" : Foot.NONE
    note.parity = {
      ...note.parity,
      holdOverrides: [...(note.parity?.holdOverrides ?? []), { beat: m.beat, foot }],
    }
    count++
  }
  return count === 0 ? undefined : overridden
}

// One line per alternative reading the engine didn't take everywhere: the
// tempos it lost at (blank when it lost at all of them), and its forced-path
// cost over the engine's choice there, red past the margin. A preferred
// reading listed here lost somewhere and is marked. Columns align within the
// fixture.
function readingLines(
  results: { bpm: number; gaps: { name: string; gap: number }[] }[],
  margin?: number,
  prefer?: string
): string[] {
  const names = [...new Set(results.flatMap(r => r.gaps.map(g => g.name)))]
  const rows = names.map(name => {
    const lost = results.flatMap(r =>
      r.gaps.filter(g => g.name === name).map(g => ({ bpm: r.bpm, gap: g.gap }))
    )
    const gs = lost.map(l => l.gap)
    const lo = Math.min(...gs)
    const hi = Math.max(...gs)
    const bpms =
      lost.length < results.length ? "@" + lost.map(l => l.bpm).sort((a, b) => a - b).join(",") : ""
    return { name, bpms, lo: lo.toFixed(1), hi: lo === hi ? "" : hi.toFixed(1), over: margin !== undefined && hi > margin }
  })
  const w = (f: (r: (typeof rows)[number]) => string) => Math.max(...rows.map(r => f(r).length))
  const nameW = w(r => r.name)
  const bpmW = w(r => r.bpms)
  const loW = w(r => r.lo)
  const costW = w(r => r.lo.padStart(loW) + (r.hi ? ` … ${r.hi}` : ""))
  return rows.map(r => {
    const preferred = r.name === prefer
    const name = preferred ? `${RED}${r.name}${RESET}` : r.name
    const cost = r.lo.padStart(loW) + (r.hi ? ` … ${r.hi}` : "")
    const bpms = bpmW ? `${DIM}${r.bpms.padEnd(bpmW)}${RESET}  ` : ""
    const costCell = padColored(cost, `${r.over ? RED : DIM}${cost}${RESET}`, costW)
    const mark = preferred ? `  ${RED}preferred${RESET}` : ""
    return `   ${padColored(r.name, name, nameW)}  ${bpms}${costCell}${mark}`.trimEnd()
  })
}

// Force a fixture's expected feet as parity overrides, so the comparison
// explains WHY the engine deviates from the fixture's ground truth.
function explainFixture(parsed: ParsedFixture) {
  const overridden = forceExpectedFeet(parsed)
  if (overridden === undefined) {
    console.log(`   ${DIM}no expected feet to force${RESET}`)
    return
  }
  const cmp = compareAnnotated(overridden, parsed.lastBeat)
  printComparison(cmp, s => console.log("   " + s), { edges: true, reverse: reverseRows, facing: showFacing })
}

// Per-row table of a failing mirror run: the base run mapped into mirrored
// columns (what invariance predicts) against what the engine actually chose.
// With edges, each mismatched edge gets the same side-by-side cost breakdown
// a regular failing run gets under --explain: base (the reference), exp (the
// correct feet priced on the mirrored chart), mir (the engine's choice).
function printMirrorRun(name: string, check: MirrorCheck, edges: boolean) {
  console.log(
    `   ${YELLOW}${name} run — feet:exp is the base run mirrored; cost:exp prices those same feet on the mirrored chart (invariance says base = exp):${RESET}`
  )
  const totals = [
    `base path ${check.baseTotal.toFixed(2)}`,
    `mirrored engine chose ${check.mirroredTotal.toFixed(2)}`,
  ]
  if (check.expectedTotal !== undefined) {
    totals.push(
      `correct feet on mirrored chart ${check.expectedTotal.toFixed(2)}`
    )
  }
  if (check.mirAtBaseTotal !== undefined) {
    totals.push(
      `mirrored route on base chart ${check.mirAtBaseTotal.toFixed(2)}`
    )
  }
  console.log(`   ${DIM}${totals.join("  ·  ")}${RESET}`)
  if (check.mirAtBaseTotal !== undefined) {
    console.log(
      `   ${DIM}correct path prices symmetrically — the asymmetry is on the divergent route; mir@base reprices the mirrored engine's route on the base chart${RESET}`
    )
  }
  if (check.rows.length === 0) {
    for (const v of check.violations) console.log(`   ${YELLOW}${v}${RESET}`)
    return
  }
  console.log(
    `   ${DIM}${"row".padEnd(4)} ${"beat".padEnd(7)} ${"feet:exp".padEnd(9)} ${"feet:act".padEnd(9)} ${showFacing ? "fac:b→m→e".padEnd(10) + " " : ""}${"tech:base".padEnd(11)} ${"tech:mir".padEnd(11)} ${"cost:base→exp".padEnd(15)} err:base→mir${RESET}`
  )
  const rows = reverseRows ? [...check.rows].reverse() : check.rows
  const edgeDiffers = (a: Record<string, number>, b: Record<string, number>) => {
    const cats = new Set([...Object.keys(a), ...Object.keys(b)])
    cats.delete("TOTAL")
    return [...cats].some(c => Math.abs((a[c] ?? 0) - (b[c] ?? 0)) > 0.005)
  }
  for (const r of rows) {
    const mark = r.ok ? `${DIM}·${RESET}` : `${RED}✗${RESET}`
    const feetActCell = [...r.actualFeet]
      .map((ch, c) => (r.expectedFeet[c] !== ch ? `${RED}${ch}${RESET}` : ch))
      .join("")
    const techsBad = r.baseTechs.join(" ") !== r.mirroredTechs.join(" ")
    const techMir = r.mirroredTechs.join(" ") || (techsBad ? "-" : "")
    const techMirCell = techsBad ? `${RED}${techMir}${RESET}` : techMir
    // mirrored/priced facing painted red when it breaks the invariance
    // prediction (e = the run cost:exp actually prices)
    const facPlain = `${r.baseFacing}→${r.mirroredFacing}→${r.expectedRunFacing}`
    const paintFac = (f: string) =>
      f !== r.expectedFacing ? `${RED}${f}${RESET}` : f
    const facCell = `${r.baseFacing}→${paintFac(r.mirroredFacing)}→${paintFac(r.expectedRunFacing)}`
    const costEqual = Math.abs(r.baseCost - r.expectedCost) <= 0.005
    const cost = costEqual
      ? `${DIM}${r.baseCost.toFixed(2)}${RESET}${" ".repeat(Math.max(0, 15 - r.baseCost.toFixed(2).length))}`
      : `${RED}${`${r.baseCost.toFixed(2)}→${r.expectedCost.toFixed(2)}`.padEnd(15)}${RESET}`
    const picked =
      Math.abs(r.mirroredCost - r.expectedCost) > 0.005
        ? ` ${DIM}(picked ${r.mirroredCost.toFixed(2)})${RESET}`
        : ""
    const errsPlain =
      r.baseErrors.length || r.mirroredErrors.length
        ? `${r.baseErrors.join(" ") || "-"}→${r.mirroredErrors.join(" ") || "-"}`
        : ""
    const errsCell =
      r.baseErrors.join() !== r.mirroredErrors.join()
        ? `${RED}${errsPlain}${RESET}`
        : errsPlain
    console.log(
      ` ${mark} ${String(r.row).padEnd(4)} ${r.beat.toFixed(2).padEnd(7)} ` +
        `${r.expectedFeet.padEnd(9)} ${padColored(r.actualFeet, feetActCell, 9)} ` +
        `${showFacing ? padColored(facPlain, facCell, 10) + " " : ""}` +
        `${r.baseTechs.join(" ").padEnd(11)} ${padColored(techMir, techMirCell, 11)} ` +
        `${cost} ${errsCell}${picked}`
    )
    // cost:exp prices the forced run — if the engine refused an override,
    // that run stepped something other than feet:exp and the price is off
    if (r.expectedRunFeet !== r.expectedFeet) {
      console.log(
        `     ${YELLOW}priced run stepped ${r.expectedRunFeet}, not feet:exp — override not honored${RESET}`
      )
    }
    const showMirAtBase =
      r.mirAtBaseEdge !== undefined &&
      edgeDiffers(r.mirAtBaseEdge, r.mirroredEdge)
    if (!edges) {
      for (const d of r.costDiffs) {
        console.log(`     ${RED}${d}${RESET}`)
      }
      for (const d of r.mirCostDiffs ?? []) {
        console.log(`     ${RED}mir@base: ${d}${RESET}`)
      }
    } else if (
      r.costDiffs.length > 0 ||
      edgeDiffers(r.mirroredEdge, r.expectedEdge) ||
      showMirAtBase
    ) {
      console.log(`     ${DIM}${"base".padEnd(8)}${RESET} ${fmtEdgeSide(r.baseEdge)}`)
      console.log(`     ${DIM}${"exp".padEnd(8)}${RESET} ${fmtEdgeSide(r.expectedEdge)}`)
      console.log(`     ${DIM}${"mir".padEnd(8)}${RESET} ${fmtEdgeSide(r.mirroredEdge)}`)
      if (showMirAtBase) {
        console.log(
          `     ${DIM}${"mir@base".padEnd(8)}${RESET} ${fmtEdgeSide(r.mirAtBaseEdge!)}`
        )
      }
    }
  }
}

// ------------------------------------------------------------ fixture suite

// A filter matches by exact fixture name — a multi-variant file's bare
// filename selects all of its `file.variant` entries; * (any run) and
// ? (any char) turn it into a glob matched against the whole name.
function fixtureMatcher(q: string): (name: string) => boolean {
  if (!/[*?]/.test(q))
    return name => name === q || name.startsWith(q + ".")
  const re = new RegExp(
    "^" +
      q.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") +
      "$"
  )
  return name => re.test(name)
}

function runFixtures(): number {
  const matchers = filters.map(fixtureMatcher)
  const selected = FIXTURES.filter(
    f => filters.length === 0 || matchers.some(m => m(f.name))
  )

  if (selected.length === 0) {
    console.error(`No fixtures match: ${filters.join(", ")}`)
    return 2
  }

  let failures = 0
  let mirrorFailures = 0
  let udAsymmetries = 0
  let lrudAsymmetries = 0
  const summary: string[] = []
  const progress = createProgress("fixtures", selected.length)

  // Per-fixture output is buffered and printed grouped by result:
  // passes first, then known issues, then partials, then failures/errors.
  const SECTIONS = ["PASS", "KNOWN", "PARTIAL", "FAIL"] as const
  type Section = (typeof SECTIONS)[number]
  const SECTION_LABELS: Record<Section, string> = {
    PASS: "passes",
    KNOWN: "known issues",
    PARTIAL: "partial",
    FAIL: "failures",
  }
  const grouped: Record<Section, string[]> = {
    PASS: [],
    KNOWN: [],
    PARTIAL: [],
    FAIL: [],
  }

  for (const [i, fixture] of selected.entries()) {
    progress.update(i, fixture.name)
    let line: string
    let section: Section = "FAIL"
    const buffer: string[] = []
    const realLog = console.log
    console.log = (...args: unknown[]) => {
      buffer.push(args.map(String).join(" "))
    }
    try {
      // A multi-bpm fixture runs once per tempo but reports as a single entry;
      // the status line notes the tempo(s) that fail.
      const variants = expandBpms(fixture, bpmFactor)
      const multi = variants.length > 1

      if (doGen) {
        const songsRoot = path.join(
          path.dirname(fileURLToPath(import.meta.url)),
          ".."
        )
        // one song per fixture, generated at the defined (first) tempo
        const dir = generateSong(parseFixture(variants[0]), songsRoot)
        console.log(`${DIM}wrote${RESET} ${dir}`)
      }

      const skipped: MirrorCheck = {
        ok: true,
        violations: [],
        tieBreaks: [],
        rows: [],
        baseTotal: 0,
        mirroredTotal: 0,
      }
      const results = variants.map(variant => {
        const readings = fixtureReadings(variant).map(r => ({
          name: r.name,
          parsed: parseFixture({ ...variant, pattern: r.pattern }),
        }))
        const run = runEngine(readings[0].parsed.notedata, readings[0].parsed.lastBeat)
        const scored = readings.map(r => ({ ...r, report: evaluateFixture(r.parsed, run) }))
        // the reading the engine came closest to: feet first, then notation,
        // then declaration order
        const closest = scored.reduce((a, b) =>
          b.report.footProblems < a.report.footProblems ||
          (b.report.footProblems === a.report.footProblems &&
            b.report.problems < a.report.problems)
            ? b
            : a
        )
        const chosen = closest.report.footProblems === 0 ? closest : undefined
        // the fixture is judged against the preferred reading when there is one
        const judged = scored.find(r => r.name === variant.prefer) ?? closest
        const parsed = judged.parsed
        const report = judged.report
        // every other reading forced through the engine: its cost over the
        // engine's own choice (every reading, when the engine matched none)
        const gaps = scored
          .filter(r => scored.length > 1 && r !== chosen)
          .map(r => {
            const forced = forceExpectedFeet(r.parsed)
            if (!forced) return { name: r.name, gap: 0 }
            const cmp = compareAnnotated(forced, r.parsed.lastBeat)
            return {
              name: r.name,
              gap: cmp.annotated.bestPathCost - cmp.natural.bestPathCost,
            }
          })
        const overMargin =
          variant.margin === undefined
            ? []
            : gaps.filter(g => g.gap > variant.margin!)
        // engine run with the expected feet forced, for the tech:ann column;
        // only computed when the per-row table can print (-v, or --explain
        // on a failing fixture — default mode prints no tables)
        const forced =
          verbose || (explain && report.problems > 0)
            ? forceExpectedFeet(parsed)
            : undefined
        const annRun = forced ? runEngine(forced, parsed.lastBeat) : undefined
        const mirror = noMirror ? skipped : checkMirror(parsed, run)
        // Front/back (D<->U) invariance is expected to hold at foot granularity
        // just like L/R — part-level heel/toe assignments necessarily flip.
        const udMirror = noMirror ? skipped : checkUDMirror(parsed, run)
        const lrudMirror = noMirror ? skipped : checkLRUDMirror(parsed, run)
        return {
          bpm: variant.bpm,
          parsed,
          run,
          annRun,
          report,
          reading: chosen?.name ?? "none",
          gaps,
          overMargin,
          mirror,
          udMirror,
          lrudMirror,
          pass: report.problems === 0 && overMargin.length === 0,
          symmetric: mirror.ok && udMirror.ok && lrudMirror.ok,
        }
      })

      const pass = results.every(r => r.pass)
      const symmetric = results.every(r => r.symmetric)
      // feet fully correct but something secondary is off — tech-notation
      // expectations or a mirror invariant — reported as PARTIAL
      const notationOnly =
        !pass &&
        results.every(r => r.report.footProblems === 0 && r.overMargin.length === 0)
      const partial = notationOnly || (pass && !symmetric)
      const failedBpms = results
        .filter(r => !r.pass)
        .map(r => r.bpm)
        .sort((a, b) => a - b)
      // note failing tempos only when tempo actually discriminates: a fixture
      // that fails at every bpm carries no bpm tag
      const bpmTag =
        multi && failedBpms.length > 0 && failedBpms.length < results.length
          ? ` ${DIM}@${failedBpms.join(" @")}${RESET}`
          : ""
      const asymTag = (label: string, badBpms: number[]) =>
        badBpms.length === 0
          ? ""
          : ` ${YELLOW}${label}${
              multi && badBpms.length < results.length
                ? "@" + badBpms.sort((a, b) => a - b).join(",")
                : ""
            }${RESET}`
      const mirrorTag =
        asymTag("mirror-asymmetric", results.filter(r => !r.mirror.ok).map(r => r.bpm)) +
        asymTag("ud-mirror-asymmetric", results.filter(r => !r.udMirror.ok).map(r => r.bpm)) +
        asymTag("lrud-mirror-asymmetric", results.filter(r => !r.lrudMirror.ok).map(r => r.bpm))
      const known = fixture.knownIssue !== undefined
      if (!pass && !known) failures++
      if (results.some(r => !r.mirror.ok)) mirrorFailures++
      if (results.some(r => !r.udMirror.ok)) udAsymmetries++
      if (results.some(r => !r.lrudMirror.ok)) lrudAsymmetries++

      let status: string
      if (known && pass && symmetric) {
        status = `${YELLOW}FIXED?${RESET}` // passing but marked known-broken: update the fixture
        section = "KNOWN"
      } else if (known) {
        status = `${YELLOW}KNOWN${RESET}`
        section = "KNOWN"
      } else if (pass && symmetric) {
        status = `${GREEN}PASS${RESET}`
        section = "PASS"
      } else if (partial) {
        status = `${CYAN}PARTIAL${RESET}`
        section = "PARTIAL"
      } else {
        status = `${RED}FAIL${RESET}`
      }
      const marginTag = fixture.margin !== undefined ? ` ${DIM}margin ${fixture.margin}${RESET}` : ""
      line = `${status}  ${fixture.name}${bpmTag}${mirrorTag}${marginTag}`
      console.log(line)
      for (const l of readingLines(results, fixture.margin, fixture.prefer)) console.log(l)
      if (known && pass && symmetric) {
        console.log(
          `   ${YELLOW}passes despite knownIssue — verify and remove the marker: ${fixture.knownIssue}${RESET}`
        )
      } else if (known) {
        if (!verbose) {
          console.log(`   ${DIM}${fixture.knownIssue}${RESET}`)
        }
      } else if (partial) {
        const reasons = []
        const notationProblems = results.reduce(
          (n, r) => n + r.report.notationProblems,
          0
        )
        if (notationProblems > 0) {
          reasons.push(
            `${notationProblems} tech-notation problem${notationProblems === 1 ? "" : "s"}`
          )
        }
        if (!symmetric) reasons.push("mirror asymmetry")
        console.log(`   ${DIM}feet match; ${reasons.join("; ")}${RESET}`)
      }

      for (const r of results) {
        // Default mode stays at one status line per fixture (the bpm tag
        // already names the failing tempos); per-row tables and mirror
        // detail need -v or --explain. Engine errors always surface.
        const show =
          verbose || (explain && ((!r.pass && !known) || !r.symmetric))
        if (!show) {
          if (r.report.error && !known) {
            if (multi) console.log(`   ${DIM}@${r.bpm}:${RESET}`)
            console.log(`   ${RED}${r.report.error}${RESET}`)
          }
          continue
        }
        if (multi) console.log(`   ${DIM}@${r.bpm}:${RESET}`)
        if (r.report.error) {
          console.log(`   ${RED}${r.report.error}${RESET}`)
        }
        for (const g of r.gaps) {
          console.log(
            `   ${DIM}reading ${g.name}: forced path ${g.gap.toFixed(1)} over the engine's choice${r.reading === "none" ? "" : ` (${r.reading})`}${RESET}`
          )
        }
        if (!r.pass || verbose) {
          console.log(
            `   ${DIM}${"row".padEnd(4)} ${"beat".padEnd(7)} ${"cols".padEnd(5)} ${"feet:exp".padEnd(9)} ${"feet:act".padEnd(9)} ${showFacing ? "fac".padEnd(4) + " " : ""}${"tech:exp".padEnd(10)} ${"tech:act".padEnd(10)} ${"tech:ann".padEnd(10)} ${"cost".padEnd(8)} err${RESET}`
          )
          type Entry = { beat: number; note?: [number, RowReport]; mine?: MineRowReport }
          const entries: Entry[] = [
            ...[...r.report.rows.entries()].map(e => ({ beat: e[1].expectation.beat, note: e })),
            ...r.report.mineRows.map(m => ({ beat: m.expectation.beat, mine: m })),
          ].sort((a, b) => a.beat - b.beat)
          if (reverseRows) entries.reverse()
          for (const entry of entries) {
            if (entry.mine) {
              const m = entry.mine
              const mark = m.problems.length ? `${RED}✗${RESET}` : `${DIM}·${RESET}`
              const act = m.techs.join(" ") || (m.problems.length ? "-" : "")
              const actCell = m.problems.length ? `${RED}${act}${RESET}` : act
              const ann = (r.annRun ?? r.run).mineRows.find(x => Math.abs(x.beat - m.expectation.beat) < 1e-6)?.techs.join(" ") ?? ""
              console.log(
                ` ${mark} ${"".padEnd(4)} ${m.expectation.beat.toFixed(2).padEnd(7)} ${m.expectation.chars.padEnd(5)} ` +
                  `${"".padEnd(9)} ${"".padEnd(9)} ${showFacing ? "".padEnd(4) + " " : ""}` +
                  `${m.expectation.expectedTechs.join(" ").padEnd(10)} ${padColored(act, actCell, 10)} ${ann}`
              )
              continue
            }
            const [i, row] = entry.note!
            const exp = row.expectation
            const mark = row.problems.length ? `${RED}✗${RESET}` : `${DIM}·${RESET}`
            const cost = r.run.edgeCosts[i]?.["TOTAL"] ?? 0
            const beat = exp.beat.toFixed(2)
            const beatCell = row.badBeat ? `${RED}${beat}${RESET}` : beat
            const feetAct = fmtFeet(row.actual.feet)
            const feetActCell = [...feetAct]
              .map((ch, col) =>
                row.badCols.includes(col) ? `${RED}${ch}${RESET}` : ch
              )
              .join("")
            // a tech mismatch with no actual techs still needs something to
            // paint red, or the mismatch is invisible in the row
            const techAct =
              row.actual.techs.join(" ") || (row.badTechs ? "-" : "")
            const techActCell = row.badTechs ? `${RED}${techAct}${RESET}` : techAct
            const techAnn = (r.annRun ?? r.run).rows[i]?.techs.join(" ") ?? ""
            console.log(
              ` ${mark} ${String(i).padEnd(4)} ${padColored(beat, beatCell, 7)} ${exp.chars.padEnd(5)} ` +
                `${fmtFeet(exp.feet).padEnd(9)} ${padColored(feetAct, feetActCell, 9)} ` +
                `${showFacing ? (r.run.facings[i] ?? "?").padEnd(4) + " " : ""}` +
                `${fmtExpectation(exp).padEnd(10)} ${padColored(techAct, techActCell, 10)} ` +
                `${techAnn.padEnd(10)} ` +
                `${cost.toFixed(2).padEnd(8)} ${row.actual.errors.join(" ")}`
            )
          }
        }
        // per-beat violation lines are omitted here: the per-row tables below
        // show every mismatch with highlights
        if (!r.mirror.ok) printMirrorRun("mirror", r.mirror, explain)
        if (!r.udMirror.ok) printMirrorRun("ud-mirror", r.udMirror, explain)
        if (!r.lrudMirror.ok) printMirrorRun("lrud-mirror", r.lrudMirror, explain)
        if (verbose) {
          for (const d of r.mirror.tieBreaks.slice(0, 8)) {
            console.log(`   ${DIM}mirror tie-break: ${d}${RESET}`)
          }
        }
        console.log()
      }
      if (explain) {
        for (const r of results) {
          if (r.pass) continue
          if (multi) console.log(`   ${DIM}@${r.bpm}:${RESET}`)
          explainFixture(r.parsed)
          console.log()
        }
      }
      summary.push(
        `${section}${results.some(r => !r.mirror.ok) ? " (mirror!)" : ""}  ${fixture.name}`
      )
    } catch (err) {
      failures++
      section = "FAIL"
      console.log(`${RED}ERROR${RESET} ${fixture.name}: ${(err as Error).stack}`)
      summary.push(`ERROR ${fixture.name}`)
    } finally {
      console.log = realLog
    }
    grouped[section].push(buffer.join("\n"))
  }

  progress.clear()
  if (bpmFactor !== 1) console.log(`${DIM}bpm ×${bpmFactor}${RESET}`)
  for (const s of SECTIONS) {
    if (grouped[s].length === 0) continue
    console.log(`${DIM}${`── ${SECTION_LABELS[s]} `.padEnd(60, "─")}${RESET}`)
    for (const block of grouped[s]) console.log(block)
    console.log()
  }

  console.log("─".repeat(60))
  const knownCount = summary.filter(s => s.startsWith("KNOWN")).length
  const partialCount = summary.filter(s => s.startsWith("PARTIAL")).length
  const asymParts = [
    [mirrorFailures, "lr"],
    [udAsymmetries, "ud"],
    [lrudAsymmetries, "lrud"],
  ]
    .filter(([n]) => n)
    .map(([n, label]) => `${YELLOW}${n} ${label}-mirror-asymmetric${RESET}`)
  const mirrorSummary = noMirror
    ? `, ${DIM}mirror checks skipped${RESET}`
    : asymParts.length
      ? `, ${asymParts.join(", ")}`
      : ""
  console.log(
    `${summary.filter(s => s.startsWith("PASS")).length}/${selected.length} fixtures pass` +
      (partialCount
        ? `, ${CYAN}${partialCount} partial (feet ok; notation or symmetry differs)${RESET}`
        : "") +
      (knownCount ? `, ${knownCount} known issues` : "") +
      (failures ? `, ${RED}${failures} unexpected failures${RESET}` : "") +
      mirrorSummary
  )
  if (
    !verbose &&
    !explain &&
    (failures || partialCount || mirrorFailures || udAsymmetries || lrudAsymmetries)
  ) {
    console.log(`${DIM}(-v or --explain for per-row detail)${RESET}`)
  }
  return failures > 0 ? 1 : 0
}

process.exit(runFixtures())
