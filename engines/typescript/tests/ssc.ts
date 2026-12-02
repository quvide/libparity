// .ssc/.sm loader for conformance extract: notes and timing from src/simfile.ts,
// plus chart hashes and SMEditor's manual foot annotations (#PARITY, data.sme).

import * as fs from "node:fs"
import * as nodePath from "node:path"
import { chartHash } from "./chartHash"
import { FixtureNote } from "./dsl"
import { ParsedSimfile, parseNotes, parseSimfile, SimfileFormat, SimfileTiming, timingTags } from "../src/simfile"

export interface LoadedChart {
  difficulty: string
  stepsType: string
  /** GrooveStats chart hash (chartHash.ts) */
  hash: string
  notes: FixtureNote[]
  lastBeat: number
  warnings: string[]
}

function quantize(beat: number): number {
  for (const q of [4, 8, 12, 16, 24, 32, 48, 64, 96, 192]) {
    if (Math.abs(Math.round((beat * q) / 4) - (beat * q) / 4) < 1e-6) return q
  }
  return 192
}

// Where the JSON value at the start of text ends. smeditor's desktop app used to
// save without truncating, so a data.sme can hold the old file's tail after it.
function leadingJsonEnd(text: string): number {
  let depth = 0
  let inString = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (inString) {
      if (c === "\\") i++
      else if (c === '"') inString = false
    } else if (c === '"') inString = true
    else if (c === "{" || c === "[") depth++
    else if ((c === "}" || c === "]") && --depth === 0) return i + 1
  }
  return text.length
}

const formatOf = (path: string): SimfileFormat => (path.toLowerCase().endsWith(".sm") ? "sm" : "ssc")

function readSimfile(path: string): ParsedSimfile {
  return parseSimfile(fs.readFileSync(path, "utf8"), formatOf(path))
}

const COLUMNS: Record<string, number> = { "dance-single": 4, "dance-double": 8 }

/** every chart of one steps type, in file order; [] when the file has none */
export function loadSimfileCharts(path: string, stepsType = "dance-single"): LoadedChart[] {
  const { header, charts } = readSimfile(path)
  const candidates = charts.filter(c => c["STEPSTYPE"] === stepsType)
  return candidates.map(chart => buildChart(path, header, candidates, chart, stepsType, []))
}

function buildChart(
  path: string,
  header: Record<string, string>,
  candidates: Record<string, string>[],
  chart: Record<string, string>,
  stepsType: string,
  warnings: string[]
): LoadedChart {
  const timing = new SimfileTiming(timingTags(header, chart, formatOf(path)))
  const parsed = parseNotes(chart["NOTES"] ?? "", timing, COLUMNS[stepsType])
  warnings.push(...timing.warnings, ...parsed.warnings)
  const notes: FixtureNote[] = parsed.notes.map(n => {
    const note: FixtureNote = {
      beat: n.beat,
      col: n.col,
      type: n.type,
      second: n.second,
      warped: n.warped ?? false,
      fake: n.fake ?? false,
      quant: quantize(n.beat),
    }
    if ("hold" in n && n.hold) note.hold = n.hold
    return note
  })

  // Manual parity annotations. Two sources, matching SMEditor's save paths:
  // - inline #PARITY property (written only in smebak autosave backups)
  // - data.sme sidecar next to the simfile (normal .ssc saves keep the chart
  //   file vanilla and store editor data here: {parity: {gameType: [perChart]}})
  const applyOverrides = (entries: unknown[], source: string): number => {
    let count = 0
    for (const entry of entries) {
      const [beat, col, override] = entry as [number, number, unknown]
      const value =
        typeof override === "number"
          ? override
          : /^[1-4]$/.test(String(override))
            ? parseInt(String(override))
            : String(override)
      if (
        value !== "Left" &&
        value !== "Right" &&
        !(typeof value === "number" && value >= 1 && value <= 4)
      ) {
        warnings.push(`${source} override at beat ${beat}: bad value ${override}`)
        continue
      }
      const foot = value as "Left" | "Right" | number
      const note = notes.find(
        n => Math.abs(n.beat - beat) < 1 / 96 && n.col === col
      )
      if (note) {
        note.parity = { ...note.parity, override: foot }
        count++
        continue
      }
      // No note here: a mid-hold takeover annotation (SMEditor stores these
      // as override entries whose beat falls inside a hold body).
      const hold = notes.find(
        n =>
          n.col === col &&
          n.hold !== undefined &&
          n.beat < beat &&
          n.beat + n.hold >= beat - 1 / 96
      )
      if (hold) {
        hold.parity ??= {}
        const list = (hold.parity.holdOverrides ??= [])
        list.push({ beat, foot })
        list.sort((a, b) => a.beat - b.beat)
        count++
        continue
      }
      warnings.push(
        `${source} override at beat ${beat} col ${col}: no note or hold found`
      )
    }
    return count
  }

  let overrideCount = 0
  if (chart["PARITY"]) {
    try {
      const data = JSON.parse(chart["PARITY"])
      overrideCount += applyOverrides(data.overrides ?? [], "#PARITY")
    } catch (e) {
      warnings.push(`failed to parse #PARITY: ${e}`)
    }
  }
  if (overrideCount === 0) {
    const smePath = nodePath.join(nodePath.dirname(path), "data.sme")
    if (fs.existsSync(smePath)) {
      try {
        const text = fs.readFileSync(smePath, "utf8")
        const end = leadingJsonEnd(text)
        if (text.slice(end).trim()) {
          warnings.push("data.sme has leftover data after its JSON (smeditor desktop save bug); using the JSON")
        }
        const data = JSON.parse(text.slice(0, end))
        const chartIdx = candidates.indexOf(chart)
        const perChart = data.parity?.[stepsType]?.[chartIdx]
        if (perChart) {
          overrideCount += applyOverrides(perChart.overrides ?? [], "data.sme")
        } else {
          warnings.push(
            `data.sme found but has no parity entry for ${stepsType} chart #${chartIdx}`
          )
        }
      } catch (e) {
        warnings.push(`failed to parse data.sme: ${e}`)
      }
    }
  }

  const lastBeat = Math.max(0, ...notes.map(n => n.beat + (n.hold ?? 0)))

  return {
    difficulty: chart["DIFFICULTY"] ?? "?",
    stepsType,
    hash: chartHash(chart["NOTES"] ?? "", chart["BPMS"] || header["BPMS"] || ""),
    notes,
    lastBeat,
    warnings,
  }
}
