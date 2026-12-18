// .ssc/.sm text to engine input, loaded the way ITGmania loads it (MsdFile, NotesLoaderSSC/
// NotesLoaderSM, NoteDataUtil::LoadFromSMNoteDataString) and timed by ./timing. This is the
// loader the conformance corpus is extracted with, so its seconds are the reference's seconds.
// It is outside the engine API (engines/API.md): TypeScript only.

import { Notedata, NoteType } from "./NoteTypes.js"
import { beatToRow, SimfileFormat, SimfileTags, SimfileTiming, timeNotes, UntimedNote } from "./timing.js"

export * from "./timing.js"

export interface ParsedSimfile {
  /** tags before the first chart; keys are upper case */
  header: SimfileTags
  /** one per chart, in file order; an .sm chart has STEPSTYPE, DESCRIPTION, DIFFICULTY, METER, RADARVALUES and NOTES */
  charts: SimfileTags[]
}

export interface ParsedNotes {
  notes: Notedata
  /** end of the last note or hold, in beats */
  lastBeat: number
  warnings: string[]
}

const ROWS_PER_BEAT = 48
const VERSION_SPLIT_TIMING = 0.7
const DEFAULT_VERSION = 0.83

/** ITGmania's MsdFile: `#KEY:param:param;`, `//` comments, `\` escapes, a `#` first on a line ends an unterminated value */
export function parseMsd(text: string): { key: string; value: string; params: string[] }[] {
  const out: { key: string; value: string; params: string[] }[] = []
  let params: string[] | null = null
  let cur: string | null = null
  const endParam = () => {
    if (params && cur !== null) params.push(cur)
    cur = null
  }
  const endValue = () => {
    if (params && params.length) {
      const key = params[0].trim().toUpperCase()
      out.push({ key, value: params.slice(1).join(":"), params: params.slice(1) })
    }
    params = null
  }
  let i = 0
  while (i < text.length) {
    const c = text[i]
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++
      continue
    }
    if (params && c === "#" && cur !== null && /(^|[\r\n])[ \t]*$/.test(cur)) {
      cur = cur.replace(/[\r\n \t]+$/, "")
      endParam()
      endValue()
    }
    if (!params) {
      if (c === "#") {
        params = []
        cur = ""
        i++
      } else i += c === "\\" ? 2 : 1
      continue
    }
    if (c === ":" || c === ";") endParam()
    if (c === ":") {
      cur = ""
      i++
      continue
    }
    if (c === ";") {
      endValue()
      i++
      continue
    }
    if (c === "\\") i++
    if (i < text.length) cur = (cur ?? "") + text[i++]
  }
  if (params) {
    endParam()
    endValue()
  }
  return out
}

// Tags that ITGmania reads again and again into the same timing; for the rest the last one wins.
const ACCUMULATING: Record<SimfileFormat, Set<string>> = {
  ssc: new Set(["BPMS", "STOPS", "DELAYS", "WARPS", "FAKES", "TIMESIGNATURES", "LABELS", "SPEEDS", "SCROLLS"]),
  sm: new Set(["DELAYS", "TIMESIGNATURES"]),
}

function collect(tags: SimfileTags, key: string, value: string, format: SimfileFormat) {
  if (format === "sm" && key === "FREEZES") key = "STOPS"
  tags[key] = ACCUMULATING[format].has(key) && tags[key] ? `${tags[key]},${value}` : value
}

/** the tags of one section of a simfile (an .ssc header or chart), with ITGmania's duplicate-tag rules */
export function sectionTags(text: string, format: SimfileFormat = "ssc"): SimfileTags {
  const tags: SimfileTags = {}
  for (const { key, value } of parseMsd(text)) collect(tags, key, value.trim(), format)
  return tags
}

export function parseSimfile(text: string, format: SimfileFormat): ParsedSimfile {
  const header: SimfileTags = {}
  const charts: SimfileTags[] = []
  let current: SimfileTags | null = null
  for (const { key, value, params } of parseMsd(text)) {
    if (format === "sm") {
      if (key !== "NOTES" && key !== "NOTES2") {
        collect(header, key, value.trim(), format)
      } else if (params.length >= 6) {
        const [type, desc, diff, meter, radar, data] = params
        charts.push({
          STEPSTYPE: type.trim(),
          DESCRIPTION: desc.trim(),
          DIFFICULTY: diff.trim(),
          METER: meter.trim(),
          RADARVALUES: radar.trim(),
          NOTES: data,
        })
      }
      continue
    }
    if (key === "NOTEDATA") {
      current = {}
      charts.push(current)
    } else if (current) {
      collect(current, key, key === "NOTES" || key === "NOTES2" ? value : value.trim(), format)
      if (key === "NOTES" || key === "NOTES2") {
        if (key === "NOTES2") current.NOTES = value
        current = null
      }
    } else {
      collect(header, key, value.trim(), format)
    }
  }
  return { header, charts }
}

/** The chart's ATTACKS, FGCHANGES and BGCHANGES, as written in the simfile. Absent when empty. */
export type EffectTags = Partial<Record<"ATTACKS" | "FGCHANGES" | "BGCHANGES", string>>

/** An .ssc chart (version 0.7 and later) with an ATTACKS tag uses its own attacks; FG and BG changes are the song's. */
export function effectTags(header: SimfileTags, chart: SimfileTags = {}, format: SimfileFormat = "ssc"): EffectTags {
  const version = header.VERSION !== undefined ? parseFloat(header.VERSION) || 0 : DEFAULT_VERSION
  const ownAttacks = format === "ssc" && version >= VERSION_SPLIT_TIMING && "ATTACKS" in chart
  const values = {
    ATTACKS: ownAttacks ? chart.ATTACKS : header.ATTACKS,
    FGCHANGES: header.FGCHANGES,
    BGCHANGES: header.BGCHANGES,
  }
  const tags: EffectTags = {}
  for (const [key, value] of Object.entries(values) as [keyof EffectTags, string | undefined][]) {
    if (value?.trim()) tags[key] = value.trim()
  }
  return tags
}

const NOTE_TYPES: Record<string, NoteType> = { "1": "Tap", "2": "Hold", "4": "Roll", M: "Mine", F: "Fake", L: "Lift" }

/**
 * The text of a NOTES tag (measures separated by commas, one row per line) as engine input,
 * placed on ITGmania's 48-rows-per-beat grid. Characters past `columns` on a line are ignored.
 * A tail closes a hold only if the hold head is the column's last note before it; hold heads
 * left without a tail are dropped.
 */
export function parseNotes(notesText: string, timing: SimfileTiming, columns = Infinity): ParsedNotes {
  const warnings: string[] = []
  type Loaded = { beat: number; col: number; type: NoteType; hold?: number }
  const byPosition = new Map<string, Loaded>()
  const lastInColumn: (Loaded | undefined)[] = []
  const unclosed = new Set<Loaded>()
  const measures = notesText.split(",").filter(m => m.length > 0)
  for (let mi = 0; mi < measures.length; mi++) {
    const lines = measures[mi]
      .split("\n")
      .map(l => l.replace(/^[\r\n\t ]+|[\r\n\t ]+$/g, ""))
      .filter(l => l.length > 0)
    for (let li = 0; li < lines.length; li++) {
      const fraction = Math.fround(li / lines.length)
      const row = beatToRow(Math.fround(Math.fround(mi + fraction) * 4))
      const beat = row / ROWS_PER_BEAT
      const line = lines[li]
      for (let p = 0, col = 0; col < columns && p < line.length; col++) {
        const c = line[p++]
        if (line[p] === "[") {
          const close = line.indexOf("]", p)
          p = close < 0 ? line.length : close + 1
        }
        if (c === "3") {
          const head = lastInColumn[col]
          if (!head || !unclosed.has(head)) {
            warnings.push(`hold tail without head at beat ${beat} col ${col}`)
            continue
          }
          head.hold = beat - head.beat
          unclosed.delete(head)
          continue
        }
        const type = NOTE_TYPES[c]
        if (!type) continue
        const key = `${row}:${col}`
        const replaced = byPosition.get(key)
        if (replaced) unclosed.delete(replaced)
        const note: Loaded = type === "Hold" || type === "Roll" ? { beat, col, type, hold: 0 } : { beat, col, type }
        if (note.hold !== undefined) unclosed.add(note)
        byPosition.delete(key)
        byPosition.set(key, note)
        lastInColumn[col] = note
      }
    }
  }
  for (const head of unclosed) {
    warnings.push(`hold without tail at beat ${head.beat} col ${head.col}, dropped`)
    byPosition.delete(`${Math.round(head.beat * ROWS_PER_BEAT)}:${head.col}`)
  }
  const notes = timeNotes([...byPosition.values()] as UntimedNote[], timing)
  const lastBeat = notes.reduce((last, n) => Math.max(last, n.beat + ("hold" in n ? n.hold : 0)), 0)
  return { notes, lastBeat, warnings }
}
