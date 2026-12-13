/** Terminal output. ANSI colours only, no dependencies; colours are off when piped or NO_COLOR is set. */

const CODES = { bold: 1, dim: 2, red: 31, green: 32, yellow: 33, blue: 34, gray: 90 }

export function painter(enabled) {
  return (style, text) => (enabled ? `\x1b[${CODES[style]}m${text}\x1b[0m` : String(text))
}

export const shouldColor = (flag, stream = process.stdout) => {
  if (flag !== undefined) return flag
  if (process.env.NO_COLOR) return false
  if (process.env.FORCE_COLOR) return true
  return Boolean(stream.isTTY)
}

const VERDICTS = {
  valid: { icon: "✔", label: "Valid", style: "green" },
  risky: { icon: "⚠", label: "Risky", style: "yellow" },
  invalid: { icon: "✖", label: "Invalid", style: "red" },
  unknown: { icon: "?", label: "Unknown", style: "blue" },
}
const CHECKS = {
  pass: { icon: "✔", style: "green" },
  warn: { icon: "⚠", style: "yellow" },
  fail: { icon: "✖", style: "red" },
  info: { icon: "ℹ", style: "gray" },
  skipped: { icon: "–", style: "blue" },
}
const GROUPS = [
  ["address", "ADDRESS"],
  ["domain", "DOMAIN"],
  ["mailbox", "MAILBOX"],
]

export const verdictStyle = (status) => VERDICTS[status] ?? VERDICTS.unknown

/** "1 failed · 2 warnings · 9 passed": only non-zero counts, in severity order. */
export function tally(checks) {
  const count = (status) => checks.filter((c) => c.status === status).length
  return [
    [count("fail"), "failed", "failed"],
    [count("warn"), "warning", "warnings"],
    [count("pass"), "passed", "passed"],
    [count("info"), "info", "info"],
    [count("skipped"), "skipped", "skipped"],
  ]
    .filter(([n]) => n > 0)
    .map(([n, one, many]) => `${n} ${n === 1 ? one : many}`)
    .join(" · ")
}

/** One result as a block of text. Details are shown for problems and the mailbox, or for all with `verbose`. */
export function renderResult(result, { color = false, verbose = false, cached = false } = {}) {
  const p = painter(color)
  const v = verdictStyle(result.status)
  const out = []
  out.push(`${p(v.style, `${v.icon} ${p("bold", v.label)}`)}  ${p("bold", result.email)}${cached ? p("dim", "  (cached)") : ""}`)
  if (result.reason) out.push(`  ${result.reason}`)
  if (result.suggestion) out.push(`  Did you mean ${p("bold", result.suggestion)}?`)
  out.push(p("dim", `  ${tally(result.checks)} · ${result.durationMs} ms`))

  for (const [group, title] of GROUPS) {
    const checks = result.checks.filter((c) => c.group === group)
    if (checks.length === 0) continue
    out.push("", p("bold", title))
    for (const c of checks) {
      const s = CHECKS[c.status]
      out.push(`  ${p(s.style, s.icon)} ${c.label.padEnd(16)} ${c.summary}`)
      const showDetails = verbose || c.status === "fail" || c.status === "warn" || c.id === "mailbox"
      if (showDetails) for (const line of c.details) out.push(`    ${p("dim", line)}`)
    }
  }
  return out.join("\n")
}

/** A single line, for bulk runs. */
export function renderLine(result, { color = false, cached = false } = {}) {
  const p = painter(color)
  const v = verdictStyle(result.status)
  const status = p(v.style, `${v.icon} ${v.label}`.padEnd(10))
  const mailbox = result.mailbox.outcome === "not_probed" ? "" : p("dim", ` [${result.mailbox.outcome}${result.mailbox.code ? ` ${result.mailbox.code}` : ""}]`)
  return `${status} ${result.email}${mailbox}${cached ? p("dim", " (cached)") : ""}`
}

const localTime = (iso) => {
  const d = new Date(iso)
  const pad = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function renderHistory(rows, { color = false } = {}) {
  if (rows.length === 0) return "No inquiries yet."
  const p = painter(color)
  const lines = [p("dim", `${"ID".padStart(5)}  ${"WHEN".padEnd(16)}  ${"STATUS".padEnd(9)}  ${"MAILBOX".padEnd(12)}  EMAIL`)]
  for (const r of rows) {
    const v = verdictStyle(r.status)
    lines.push(
      `${String(r.id).padStart(5)}  ${localTime(r.created_at)}  ${p(v.style, r.status.padEnd(9))}  ${r.mailbox_status.padEnd(12)}  ${r.email}`,
    )
  }
  return lines.join("\n")
}

export function renderStats(stats, dbPath, { color = false } = {}) {
  const p = painter(color)
  const out = [p("bold", "Email checker database"), p("dim", dbPath), ""]
  out.push(`Inquiries   ${stats.inquiries}`, `Addresses   ${stats.addresses}`)
  if (stats.inquiries === 0) return out.join("\n")
  out.push(`First       ${localTime(stats.first)}`, `Last        ${localTime(stats.last)}`)
  out.push("", p("bold", "LATEST STATUS PER ADDRESS"))
  for (const status of ["valid", "risky", "invalid", "unknown"]) {
    const v = verdictStyle(status)
    out.push(`  ${p(v.style, `${v.icon} ${v.label}`.padEnd(10))} ${stats.byStatus[status] ?? 0}`)
  }
  out.push("", p("bold", "MAILBOX OUTCOMES"))
  for (const [k, n] of Object.entries(stats.byMailbox).sort((a, b) => b[1] - a[1])) out.push(`  ${k.padEnd(14)} ${n}`)
  out.push("", p("bold", "TOP DOMAINS"))
  for (const { domain, n } of stats.topDomains) out.push(`  ${domain.padEnd(28)} ${n}`)
  return out.join("\n")
}

const PORT_STATUS = {
  open: { icon: "✔", style: "green", label: "Open" },
  partial: { icon: "⚠", style: "yellow", label: "Partly open" },
  intercepted: { icon: "⚠", style: "yellow", label: "Intercepted" },
  blocked: { icon: "✖", style: "red", label: "Blocked" },
}

export function renderPort25(report, port, { color = false } = {}) {
  const p = painter(color)
  const s = PORT_STATUS[report.status]
  const out = [`${p(s.style, `${s.icon} ${p("bold", s.label)}`)}  ${report.summary}`, ""]
  for (const t of report.targets) {
    const mark = t.ok ? (t.suspicious ? p("yellow", "⚠") : p("green", "✔")) : p("red", "✖")
    const detail = t.ok
      ? `${t.ms} ms  ${p("dim", t.banner ?? "")}${t.suspicious ? p("yellow", "  (not the provider's own banner)") : ""}`
      : p("dim", t.error ?? "failed")
    out.push(`  ${mark} ${t.name.padEnd(10)} ${`${t.host}:${port}`.padEnd(50)} ${detail}`)
  }
  if (report.advice.length > 0) out.push("", ...report.advice.map((line) => `  ${p("dim", "•")} ${line}`))
  return out.join("\n")
}
