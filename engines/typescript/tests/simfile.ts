// Checks src/simfile.ts against ITGmania's own loaders on the simfiles in simfile/: edge cases of
// timing tags, warps, fakes, .sm conversions and hold matching. simfile/itgmania.ndjson.gz holds what
// ITGmania v1.3.0's NotesLoaderSSC/NotesLoaderSM and TimingData give for each dance-single chart:
// {"chart": "file|stepsType|difficulty|meter", "notes": [[row, column, type, second, warped, fake, hold rows]]}.

import * as fs from "node:fs"
import * as path from "node:path"
import * as zlib from "node:zlib"
import { parseNotes, parseSimfile, SimfileTiming, timingTags } from "../src/simfile"

type NoteLine = [number, number, string, number, boolean, boolean, number]

// ITGmania's seconds are 32-bit floats printed to 9 digits; the loader's agree to about 10 µs.
const SECOND_TOLERANCE = 1e-4
const ROWS_PER_BEAT = 48

const dir = path.join(import.meta.dirname, "simfile")
const expected = new Map<string, NoteLine[]>()
for (const line of zlib.gunzipSync(fs.readFileSync(path.join(dir, "itgmania.ndjson.gz"))).toString().split("\n")) {
  if (!line) continue
  const { chart, notes } = JSON.parse(line) as { chart: string; notes: NoteLine[] }
  expected.set(chart, notes)
}

function difference(actual: NoteLine[], wanted: NoteLine[]): string | undefined {
  if (actual.length !== wanted.length) return `${actual.length} notes, ITGmania has ${wanted.length}`
  for (let i = 0; i < wanted.length; i++) {
    const a = actual[i]
    const w = wanted[i]
    const same =
      a[0] === w[0] && a[1] === w[1] && a[2] === w[2] && a[4] === w[4] && a[5] === w[5] && a[6] === w[6] &&
      Math.abs(a[3] - w[3]) <= SECOND_TOLERANCE
    if (!same) return `note ${i}: ${JSON.stringify(a)}, ITGmania has ${JSON.stringify(w)}`
  }
  return undefined
}

let failed = 0
const seen = new Set<string>()
for (const file of fs.readdirSync(dir).filter(f => /\.(ssc|sm)$/.test(f)).sort()) {
  const format = file.endsWith(".sm") ? "sm" : "ssc"
  const { header, charts } = parseSimfile(fs.readFileSync(path.join(dir, file), "utf8"), format)
  for (const chart of charts) {
    if (chart.STEPSTYPE?.toLowerCase() !== "dance-single") continue
    const key = `${file}|${chart.STEPSTYPE}|${chart.DIFFICULTY}|${chart.METER}`
    seen.add(key)
    const { notes } = parseNotes(chart.NOTES ?? "", new SimfileTiming(timingTags(header, chart, format)), 4)
    const actual = notes
      .map((n): NoteLine => [
        Math.round(n.beat * ROWS_PER_BEAT),
        n.col,
        n.type,
        n.second,
        !!n.warped,
        !!n.fake,
        "hold" in n ? Math.round(n.hold * ROWS_PER_BEAT) : 0,
      ])
      .sort((a, b) => a[0] - b[0] || a[1] - b[1])
    const wanted = expected.get(key)
    const problem = wanted
      ? difference(actual, [...wanted].sort((a, b) => a[0] - b[0] || a[1] - b[1]))
      : "ITGmania has no such chart"
    if (problem) {
      failed++
      console.log(`FAIL ${key}: ${problem}`)
    }
  }
}
for (const key of expected.keys()) {
  if (!seen.has(key)) {
    failed++
    console.log(`FAIL ${key}: not loaded`)
  }
}
console.log(`${expected.size - failed}/${expected.size} charts agree with ITGmania`)
process.exit(failed ? 1 : 0)
