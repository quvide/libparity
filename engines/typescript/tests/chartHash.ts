// GrooveStats chart hash as Simply Love's SL-ChartParser.lua computes it (also used by ITGmania,
// GrooveStats and ArrowCloud): SHA1 of the minimized #NOTES data followed by the normalized #BPMS
// (the chart's own when set), first 16 hex digits.

import { createHash } from "node:crypto"

function minimizeChart(chart: string): string {
  const out: string[] = []
  let measure: string[] = []
  const flush = () => {
    while (measure.length > 0 && measure.length % 2 === 0) {
      let empty = true
      for (let i = 1; i < measure.length; i += 2) {
        if (measure[i] !== "0".repeat(measure[i].length)) {
          empty = false
          break
        }
      }
      if (!empty) break
      measure = measure.filter((_, i) => i % 2 === 0)
    }
    out.push(...measure)
    measure = []
  }
  for (const line of chart.split("\n")) {
    if (line.length === 0) continue
    if (line === ",") {
      flush()
      out.push(",")
    } else measure.push(line)
  }
  if (measure.length) flush()
  return out.join("\n")
}

function normalizeFloats(param: string): string {
  const decimal = (s: string) =>
    (Math.floor(parseFloat(s.replace(/[\x00-\x1f]/g, "")) * 1000 + 0.5) / 1000).toFixed(3)
  return param
    .split(",")
    .filter(s => s.length)
    .map(pair => {
      const [beat, bpm] = pair.split("=")
      return `${decimal(beat)}=${decimal(bpm)}`
    })
    .join(",")
}

export function chartHash(notes: string, bpms: string): string {
  const body = notes
    .replace(/\r\n?/g, "\n")
    .replace(/\/\/[^\n]*/g, "")
    .replace(/[\r\t\f\v ]+/g, "")
    .replace(/^\n+/, "")
    .replace(/\n$/, "")
  return createHash("sha1")
    .update(minimizeChart(body) + normalizeFloats(bpms.replace(/\s+/g, "")), "utf8")
    .digest("hex")
    .slice(0, 16)
}
