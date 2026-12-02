// .ssc/.sm text to engine input, loaded and timed the way ITGmania loads and times it
// (NotesLoaderSSC/NotesLoaderSM, TimingData, NoteDataUtil::LoadFromSMNoteDataString),
// including its float arithmetic, so seconds match ITGmania's to about 10 µs rather
// than drifting by up to a millisecond over a song. This is the loader the conformance corpus is
// extracted with, so its seconds are the reference's seconds. It is outside the engine
// API (engines/API.md): TypeScript only.

import { HoldNotedataEntry, Notedata, NotedataEntry, NoteType } from "./NoteTypes.js"

export const TIMING_TAGS = [
  "OFFSET",
  "BPMS",
  "STOPS",
  "DELAYS",
  "WARPS",
  "FAKES",
  "TIMESIGNATURES",
  "LABELS",
  "SPEEDS",
  "SCROLLS",
  "DISPLAYBPM",
] as const
export type TimingTag = (typeof TIMING_TAGS)[number]
/**
 * The timing a chart plays with, as tag values in .ssc (version 0.7 and later) form,
 * e.g. { BPMS: "0=120,64=180" }. Built by timingTags, which resolves song versus chart
 * timing and turns .sm negative BPMs and stops into warps. Seconds come from OFFSET, BPMS,
 * STOPS, DELAYS and WARPS, and FAKES marks notes. The rest is carried for consumers:
 * TIMESIGNATURES ("0=4=4,32=3=4"), LABELS ("0=Intro,64=Drop"), SPEEDS and SCROLLS as the
 * .ssc file has them without their invalid segments, and DISPLAYBPM ("150", "120:180" or "*").
 */
export type TimingTags = Partial<Record<TimingTag, string>>

export type SimfileFormat = "ssc" | "sm"
export type SimfileTags = Record<string, string>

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
const FAST_BPM_WARP = 9999999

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

/** "beat=value,beat=value", skipping malformed entries */
export function parsePairs(value: string | undefined): [number, number][] {
  return (value ?? "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean)
    .map(s => s.split("="))
    .filter(parts => parts.length === 2)
    .map(([a, b]) => [parseFloat(a), parseFloat(b)] as [number, number])
    .filter(([a, b]) => isFinite(a) && isFinite(b))
}

const formatPairs = (pairs: [number, number][]) => pairs.map(([a, b]) => `${a}=${b}`).join(",")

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

const validBpms = (v?: string) => parsePairs(v).filter(([beat, bpm]) => beat >= 0 && bpm > 0)
const validStops = (v?: string) => parsePairs(v).filter(([beat, len]) => beat >= 0 && len > 0)
const positive = (v?: string) => parsePairs(v).filter(([, len]) => len > 0)

/** SMLoader::ProcessTimeSignatures and TimingData::AddSegment: valid segments by beat, 4/4 until the first one */
function timeSignatures(v?: string): string | undefined {
  const byBeat = new Map<number, string>()
  for (const entry of (v ?? "").split(",")) {
    const parts = entry.split("=")
    if (parts.length < 3) continue
    const beat = parseFloat(parts[0]) || 0
    const numerator = parseInt(parts[1]) || 0
    const denominator = parseInt(parts[2]) || 0
    if (beat < 0 || numerator < 1 || denominator < 1) continue
    byBeat.set(beat, `${numerator}=${denominator}`)
  }
  if (!byBeat.size) return undefined
  if (!byBeat.has(0)) byBeat.set(0, "4=4")
  const sorted = [...byBeat.entries()].sort((a, b) => a[0] - b[0])
  return sorted
    .filter(([, sig], i) => i === 0 || sig !== sorted[i - 1][1])
    .map(([beat, sig]) => `${beat}=${sig}`)
    .join(",")
}

const beatOf = (entry: string[]) => parseFloat(entry[0]) || 0

/** segments of a tag whose values are kept as written; `valid` gets one segment split at "=" */
function keptSegments(v: string | undefined, valid: (parts: string[]) => boolean): string | undefined {
  const kept = (v ?? "")
    .split(",")
    .map(entry => entry.trim())
    .filter(entry => entry && valid(entry.split("=")))
  return kept.length ? kept.join(",") : undefined
}

// SSCLoader::ProcessLabels, SMLoader::ProcessSpeeds, SSCLoader::ProcessScrolls
const labels = (v?: string) => keptSegments(v, parts => parts.length === 2 && beatOf(parts) >= 0)
const speeds = (v?: string) =>
  keptSegments(v, parts => parts.length >= 3 && beatOf(parts) >= 0 && (parseFloat(parts[2]) || 0) >= 0)
const scrolls = (v?: string) => keptSegments(v, parts => parts.length >= 2 && beatOf(parts) >= 0)

/** SetDisplayBPM: "*" for a random display, else the specified BPM or min:max */
function displayBpm(v?: string): string | undefined {
  if (v === undefined) return undefined
  const [min, max] = v.split(":").map(part => part.trim())
  if (min === "*") return "*"
  const low = parseFloat(min) || 0
  return max ? `${low}:${parseFloat(max) || 0}` : `${low}`
}

// Chart tags whose segments give an .ssc chart timing of its own (Steps::GetTimingData: non-empty TimingData).
const OWN_TIMING_CHECKS: [string, (v?: string) => boolean][] = [
  ["BPMS", v => validBpms(v).length > 0],
  ["STOPS", v => validStops(v).length > 0],
  ["DELAYS", v => positive(v).length > 0],
  ["WARPS", v => positive(v).length > 0],
  ["FAKES", v => positive(v).length > 0],
  ["LABELS", v => parsePairs((v ?? "").replace(/=[^,]*/g, "=0")).some(([beat]) => beat >= 0)],
  ...["TIMESIGNATURES", "TICKCOUNTS", "COMBOS", "SPEEDS", "SCROLLS"].map(
    k => [k, (v?: string) => (v ?? "").split(",").some(e => e.includes("="))] as [string, (v?: string) => boolean]
  ),
]

/**
 * The timing a chart plays with in ITGmania. An .ssc chart (version 0.7 and later) with any
 * timing segment of its own uses only its own timing, with its own OFFSET if it has one;
 * otherwise the song's. In .sm files negative BPMs and stops become warps, stops before
 * beat 0 move the offset, and #WARPS and #FAKES don't exist.
 */
export function timingTags(header: SimfileTags, chart: SimfileTags = {}, format: SimfileFormat = "ssc"): TimingTags {
  const tags: TimingTags = {}
  const set = (key: TimingTag, pairs: [number, number][]) => {
    if (pairs.length) tags[key] = formatPairs(pairs)
  }
  const setValue = (key: TimingTag, value: string | undefined) => {
    if (value !== undefined) tags[key] = value
  }
  if (format === "sm") {
    const { bpms, stops, warps, offsetShift } = smBpmsAndStops(
      parsePairs(header.BPMS).filter(([, bpm]) => bpm !== 0),
      parsePairs(header.STOPS).filter(([, len]) => len !== 0)
    )
    set("BPMS", bpms)
    set("STOPS", stops)
    set("DELAYS", positive(header.DELAYS))
    set("WARPS", warps)
    setValue("TIMESIGNATURES", timeSignatures(header.TIMESIGNATURES))
    setValue("DISPLAYBPM", displayBpm(header.DISPLAYBPM))
    const offset = (parseFloat(header.OFFSET ?? "0") || 0) + offsetShift
    if (header.OFFSET !== undefined || offsetShift) tags.OFFSET = `${offset}`
    return tags
  }
  const version = header.VERSION !== undefined ? parseFloat(header.VERSION) || 0 : DEFAULT_VERSION
  const own = version >= VERSION_SPLIT_TIMING && OWN_TIMING_CHECKS.some(([k, check]) => k in chart && check(chart[k]))
  const source = own ? chart : header
  set("BPMS", validBpms(source.BPMS))
  set("STOPS", validStops(source.STOPS))
  set("DELAYS", positive(source.DELAYS))
  set(
    "WARPS",
    parsePairs(source.WARPS)
      .map(([beat, value]): [number, number] =>
        !own && version < VERSION_SPLIT_TIMING && value > beat ? [beat, value - beat] : [beat, value]
      )
      .filter(([, len]) => len > 0)
  )
  set("FAKES", positive(source.FAKES))
  setValue("TIMESIGNATURES", timeSignatures(source.TIMESIGNATURES))
  setValue("LABELS", labels(source.LABELS))
  setValue("SPEEDS", speeds(source.SPEEDS))
  setValue("SCROLLS", scrolls(source.SCROLLS))
  setValue("DISPLAYBPM", displayBpm(chart.DISPLAYBPM ?? header.DISPLAYBPM))
  const offset = own && chart.OFFSET !== undefined ? chart.OFFSET : header.OFFSET
  if (offset !== undefined) tags.OFFSET = offset
  return tags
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

/** SMLoader::ProcessBPMsAndStops: .sm negative BPMs, "infinite" BPMs and negative stops as warps */
function smBpmsAndStops(bpmChanges: [number, number][], stopChanges: [number, number][]) {
  const bpms: [number, number][] = []
  const stops: [number, number][] = []
  const warps: [number, number][] = []
  let offsetShift = 0
  const vBPMs = [...bpmChanges].sort((a, b) => a[0] - b[0])
  const vStops = [...stopChanges].sort((a, b) => a[0] - b[0])
  let bpm = 0
  let prevbeat = 0
  let warpstart = -1
  let warpend = -1
  let prewarpbpm = 0
  let timeofs = 0

  let istop = 0
  for (; istop < vStops.length && vStops[istop][0] < 0; istop++) offsetShift -= vStops[istop][1]
  let ibpm = 0
  for (; ibpm < vBPMs.length && vBPMs[ibpm][0] <= 0; ibpm++) bpm = vBPMs[ibpm][1]
  if (bpm === 0) {
    // ITGmania steps past the first BPM after beat 0 here and reads the one after it
    ibpm++
    bpm = ibpm < vBPMs.length ? vBPMs[ibpm][1] : 60
  }
  if (bpm > 0 && bpm <= FAST_BPM_WARP) bpms.push([0, bpm])

  while (ibpm < vBPMs.length || istop < vStops.length) {
    const changeIsBpm = istop >= vStops.length || (ibpm < vBPMs.length && vBPMs[ibpm][0] <= vStops[istop][0])
    const change = changeIsBpm ? vBPMs[ibpm] : vStops[istop]
    if (bpm <= FAST_BPM_WARP) {
      timeofs += ((change[0] - prevbeat) * 60) / bpm
      if (warpstart >= 0 && bpm > 0 && timeofs > 0) {
        warpend = change[0] - (timeofs * bpm) / 60
        warps.push([warpstart, warpend - warpstart])
        if (bpm !== prewarpbpm) bpms.push([warpstart, bpm])
        warpstart = -1
      }
    }
    prevbeat = change[0]
    if (changeIsBpm) {
      if (warpstart < 0 && (change[1] < 0 || change[1] > FAST_BPM_WARP)) {
        warpstart = change[0]
        prewarpbpm = bpm
        timeofs = 0
      } else if (warpstart < 0) {
        bpms.push([change[0], change[1]])
      }
      bpm = change[1]
      ibpm++
    } else {
      if (warpstart < 0 && change[1] < 0) {
        warpstart = change[0]
        prewarpbpm = bpm
        timeofs = change[1]
      } else if (warpstart < 0) {
        stops.push([change[0], change[1]])
      } else {
        timeofs += change[1]
        if (change[1] > 0 && timeofs > 0) {
          warpend = change[0]
          warps.push([warpstart, warpend - warpstart])
          stops.push([change[0], timeofs])
          if (bpm < 0 || bpm > FAST_BPM_WARP) {
            warpstart = change[0]
            timeofs = 0
          } else {
            if (bpm !== prewarpbpm) bpms.push([warpstart, bpm])
            warpstart = -1
          }
        }
      }
      istop++
    }
  }
  if (warpstart >= 0) {
    warpend = bpm < 0 || bpm > FAST_BPM_WARP ? 99999999 : prevbeat - (timeofs * bpm) / 60
    warps.push([warpstart, warpend - warpstart])
    if (bpm !== prewarpbpm) bpms.push([warpstart, bpm])
  }
  return { bpms, stops, warps: warps.filter(([, len]) => len > 0), offsetShift }
}

/** std::lrint: nearest integer, ties to even */
function lrint(x: number): number {
  const r = Math.round(x)
  return Math.abs(x % 1) === 0.5 && r % 2 !== 0 ? r - 1 : r
}

/** ITGmania's BeatToNoteRow, in float as there */
export const beatToRow = (beat: number) => lrint(Math.fround(Math.fround(beat) * ROWS_PER_BEAT))

interface Segment {
  row: number
  value: number
}

const rowToBeat = (row: number) => Math.fround(row / ROWS_PER_BEAT)

/** a warp's or fake's beats cover the row, compared in float as ITGmania does */
const inSpan = (segment: Segment, row: number) =>
  rowToBeat(row) < Math.fround(rowToBeat(segment.row) + rowToBeat(segment.value))

/** warps and fakes: the value is the length in whole rows, and a length that rounds to 0 drops the segment */
const lengthSegments = (tag?: string) =>
  segments(parsePairs(tag).map(([beat, len]): [number, number] => [beat, beatToRow(len)])).filter(s => s.value > 0)

/** one segment per row, the last given winning (TimingData::AddSegment), sorted by row */
function segments(pairs: [number, number][]): Segment[] {
  const byRow = new Map<number, number>()
  for (const [beat, value] of pairs) {
    const row = beatToRow(beat)
    byRow.delete(row)
    byRow.set(row, value)
  }
  return [...byRow.entries()].map(([row, value]) => ({ row, value })).sort((a, b) => a.row - b.row)
}

/** the last segment at or before row */
function segmentAt(list: Segment[], row: number): Segment | undefined {
  let lo = 0
  let hi = list.length - 1
  let found: Segment | undefined
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (list[mid].row <= row) {
      found = list[mid]
      lo = mid + 1
    } else hi = mid - 1
  }
  return found
}

// TimingData's FindEvent order for events on the same row; a note is looked up as MARKER.
enum Event {
  WARP_DESTINATION,
  BPM,
  DELAY,
  MARKER,
  STOP,
  WARP,
}

interface Checkpoint {
  row: number
  event: Event
  time: number
  bps: number
  warping: boolean
}

export class SimfileTiming {
  readonly warnings: string[] = []
  private bpms: Segment[]
  private stops: Segment[]
  private delays: Segment[]
  private warps: Segment[]
  private fakes: Segment[]
  private offset: number
  private checkpoints: Checkpoint[] = []

  /** tags as timingTags gives them */
  constructor(tags: TimingTags) {
    this.bpms = segments(validBpms(tags.BPMS))
    if (!this.bpms.length) {
      this.warnings.push("no BPMs, using 60")
      this.bpms = [{ row: 0, value: 60 }]
    }
    this.bpms[0] = { ...this.bpms[0], row: 0 }
    this.stops = segments(validStops(tags.STOPS))
    this.delays = segments(positive(tags.DELAYS))
    this.warps = lengthSegments(tags.WARPS)
    this.fakes = lengthSegments(tags.FAKES)
    this.offset = parseFloat(tags.OFFSET ?? "0") || 0
    this.walk()
  }

  // TimingData::EnsureLookups: the state after every timing event, in event order.
  private walk() {
    let row = 0
    let time = 0
    let bps = Math.fround(Math.fround(this.bpms[0].value) / 60)
    let warping = false
    let warpDestination = 0
    const next = { bpm: 0, stop: 0, delay: 0, warp: 0 }
    for (;;) {
      let eventRow = Infinity
      let event: Event | undefined
      const consider = (r: number | undefined, e: Event) => {
        if (r !== undefined && r < eventRow) {
          eventRow = r
          event = e
        }
      }
      if (warping) consider(beatToRow(warpDestination), Event.WARP_DESTINATION)
      consider(this.bpms[next.bpm]?.row, Event.BPM)
      consider(this.delays[next.delay]?.row, Event.DELAY)
      consider(this.stops[next.stop]?.row, Event.STOP)
      consider(this.warps[next.warp]?.row, Event.WARP)
      if (event === undefined) break
      time = Math.fround(time + (warping ? 0 : Math.fround(rowToBeat(eventRow - row) / bps)))
      switch (event) {
        case Event.WARP_DESTINATION:
          warping = false
          break
        case Event.BPM:
          bps = Math.fround(Math.fround(this.bpms[next.bpm++].value) / 60)
          break
        case Event.STOP:
          time = Math.fround(time + Math.fround(this.stops[next.stop++].value))
          break
        case Event.DELAY:
          time = Math.fround(time + Math.fround(this.delays[next.delay++].value))
          break
        case Event.WARP: {
          warping = true
          const warp = this.warps[next.warp++]
          warpDestination = Math.max(warpDestination, Math.fround(rowToBeat(warp.row) + rowToBeat(warp.value)))
          break
        }
      }
      row = eventRow
      this.checkpoints.push({ row, event, time, bps, warping })
    }
  }

  /** Music time of a note row: delays on the row have passed, stops on it haven't. */
  secondsAtRow(row: number): number {
    let lo = 0
    let hi = this.checkpoints.length - 1
    let cp: Checkpoint = { row: 0, event: Event.BPM, time: 0, bps: this.bpms[0].value / 60, warping: false }
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const c = this.checkpoints[mid]
      if (c.row < row || (c.row === row && c.event < Event.MARKER)) {
        cp = c
        lo = mid + 1
      } else hi = mid - 1
    }
    return Math.fround(Math.fround(cp.time + (cp.warping ? 0 : Math.fround(rowToBeat(row - cp.row) / cp.bps))) - Math.fround(this.offset))
  }

  secondsAt(beat: number): number {
    return this.secondsAtRow(beatToRow(beat))
  }

  /** TimingData::IsWarpAtRow: inside the latest warp starting at or before the row, unless a stop or delay sits on it */
  isWarpedRow(row: number): boolean {
    const warp = segmentAt(this.warps, row)
    if (!warp || !inSpan(warp, row)) return false
    if (!this.stops.length && !this.delays.length) return true
    const onRow = (list: Segment[]) => segmentAt(list, row)?.row === row
    return !onRow(this.stops) && !onRow(this.delays)
  }

  isWarped(beat: number): boolean {
    return this.isWarpedRow(beatToRow(beat))
  }

  /** TimingData::IsFakeAtRow */
  isFakeRow(row: number): boolean {
    const fake = segmentAt(this.fakes, row)
    return !!fake && inSpan(fake, row)
  }

  isFake(beat: number): boolean {
    return this.isFakeRow(beatToRow(beat))
  }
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
  const byPosition = new Map<string, NotedataEntry>()
  const lastInColumn: (NotedataEntry | undefined)[] = []
  const unclosed = new Set<HoldNotedataEntry>()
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
          const head = lastInColumn[col] as HoldNotedataEntry | undefined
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
        const base = {
          beat,
          col,
          second: timing.secondsAtRow(row),
          warped: timing.isWarpedRow(row),
          fake: type === "Fake" || timing.isFakeRow(row),
        }
        const key = `${row}:${col}`
        const replaced = byPosition.get(key)
        if (replaced) unclosed.delete(replaced as HoldNotedataEntry)
        const note: NotedataEntry =
          type === "Hold" || type === "Roll" ? { ...base, type, hold: 0 } : { ...base, type }
        if ("hold" in note) unclosed.add(note)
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
  const notes = [...byPosition.values()].sort((a, b) => a.beat - b.beat || a.col - b.col)
  const lastBeat = notes.reduce((last, n) => Math.max(last, n.beat + ("hold" in n ? n.hold : 0)), 0)
  return { notes, lastBeat, warnings }
}
