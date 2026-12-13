import { parseArgs } from "node:util"
import { readFileSync } from "node:fs"
import { hostname } from "node:os"
import { setTimeout as sleep } from "node:timers/promises"
import { checkEmail } from "./checker.js"
import { defaultDbPath, openDb } from "./db.js"
import { createResolver } from "./dns.js"
import { checkPort25 } from "./port25.js"
import { renderHistory, renderLine, renderPort25, renderResult, renderStats, shouldColor, painter } from "./render.js"

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version

const HELP = `email-checker ${VERSION}
Verify email addresses from your terminal: format, DNS, MX and a real SMTP mailbox probe.
Every inquiry is saved to a local SQLite database.

USAGE
  email-checker <email...>             Check one or more addresses (same as "check")
  email-checker check <email...>
  email-checker bulk <file|->          Check a list, one address per line ("-" reads stdin)
  email-checker doctor                 Test whether outbound port 25 works from this machine
  email-checker history [email]        Past inquiries, newest first
  email-checker status <email>         The latest saved status of an address
  email-checker show <id>              One saved inquiry in full
  email-checker stats                  Totals and breakdowns from the database
  email-checker export                 Dump the database as CSV or JSON

OPTIONS
  --no-smtp          Skip the mailbox probe (DNS and address checks only)
  --helo <name>      Name to say in EHLO         (env EMAIL_CHECKER_HELO, default: your hostname)
  --from <address>   Sender used in MAIL FROM    (env EMAIL_CHECKER_FROM, default: postmaster@<helo>)
  --timeout <sec>    Per-step network timeout    (default 10)
  --no-preflight     Don't test port 25 before probing
  --max-age <hours>  Reuse a saved result newer than this instead of re-checking
  --delay <ms>       Pause between probes in bulk mode (default 1500)
  --db <file>        Database file               (env EMAIL_CHECKER_DB, default ~/.email-checker/inquiries.db)
  --no-save          Don't record this run in the database
  --json             Machine-readable output (one JSON object per line)
  -v, --verbose      Show every check's details
  --no-color         Disable colours
  --limit <n>        history: rows to show (default 20)
  --status <s>       history/export: only valid | risky | invalid | unknown
  --format <f>       export: csv (default) or json
  --latest           export: one row per address
  --port <n>         doctor: port to test (default 25)
  -h, --help         Show this help
  --version          Show the version

EXIT CODES
  0  every address is valid     1  at least one is invalid
  2  none invalid, but at least one risky or unknown     64  usage error

Probing sends no email: it stops before DATA. Use it only on addresses you are allowed to check.

Created by Rakha · https://rakha.id · https://github.com/prinatarakha/email-checker-cli`

const OPTIONS = {
  smtp: { type: "boolean" },
  helo: { type: "string" },
  from: { type: "string" },
  timeout: { type: "string" },
  preflight: { type: "boolean" },
  "max-age": { type: "string" },
  delay: { type: "string" },
  db: { type: "string" },
  save: { type: "boolean" },
  json: { type: "boolean" },
  verbose: { type: "boolean", short: "v" },
  color: { type: "boolean" },
  limit: { type: "string" },
  status: { type: "string" },
  format: { type: "string" },
  latest: { type: "boolean" },
  port: { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
}

const COMMANDS = new Set(["check", "bulk", "doctor", "history", "status", "show", "stats", "export", "help"])
const STATUSES = ["valid", "risky", "invalid", "unknown"]

class UsageError extends Error {}

const number = (value, name, fallback, { min = 0 } = {}) => {
  if (value === undefined) return fallback
  const n = Number(value)
  if (!Number.isFinite(n) || n < min) throw new UsageError(`--${name} must be a number ≥ ${min}`)
  return n
}

/** The machine's hostname if it looks like a real domain, else "localhost". */
const defaultHelo = () => {
  const name = hostname()
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(name) ? name : "localhost"
}

/** One address per line; blank lines, "#" comments and a leading "email" header are ignored; CSV uses column 1. */
export function parseEmailList(text) {
  const emails = text
    .split(/\r?\n/)
    .map((line) => line.split(",")[0].trim().replace(/^["']|["']$/g, ""))
    .filter((line) => line && !line.startsWith("#"))
  if (emails[0]?.toLowerCase() === "email") emails.shift()
  return emails
}

const readStdin = async () => {
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}

const csvCell = (value) => {
  const s = value === null || value === undefined ? "" : String(value)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}
const CSV_COLUMNS = ["id", "created_at", "email", "domain", "status", "reason", "suggestion", "mailbox_status", "smtp_code", "smtp_response", "mx_host", "catch_all", "duration_ms"]

export async function main(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  let parsed
  try {
    parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true, allowNegative: true })
  } catch (error) {
    stderr.write(`${error.message}\nRun "email-checker --help".\n`)
    return 64
  }
  const { values: opts, positionals } = parsed
  const out = (text = "") => stdout.write(`${text}\n`)
  const err = (text = "") => stderr.write(`${text}\n`)

  if (opts.version) return out(VERSION), 0
  if (opts.help || positionals[0] === "help" || positionals.length === 0) {
    out(HELP)
    return 0
  }

  // `email-checker a@b.co` is shorthand for `email-checker check a@b.co`.
  const command = COMMANDS.has(positionals[0]) ? positionals.shift() : "check"
  const color = shouldColor(opts.color, stdout)
  const p = painter(shouldColor(opts.color, stderr))

  try {
    if (command === "doctor") return await doctor(opts, out, color)
    return await withDb(opts, command, async (db) => {
      switch (command) {
        case "check":
        case "bulk":
          return runChecks(command, positionals, opts, db, { out, err, color, p })
        case "history":
          return history(positionals[0], opts, db, out, color)
        case "status":
          return statusOf(positionals[0], opts, db, out, color)
        case "show":
          return show(positionals[0], opts, db, out, color)
        case "stats":
          return stats(opts, db, out, color)
        case "export":
          return exportDb(opts, db, out)
      }
    })
  } catch (error) {
    if (error instanceof UsageError) {
      err(`${error.message}\nRun "email-checker --help".`)
      return 64
    }
    err(`Error: ${error.message}`)
    return 1
  }
}

/** Commands that read or write the database open it for the duration of the call. `--no-save` skips it for check/bulk. */
async function withDb(opts, command, fn) {
  if (opts.save === false && (command === "check" || command === "bulk")) return fn(null)
  const db = openDb(opts.db ?? defaultDbPath())
  try {
    return await fn(db)
  } finally {
    db.close()
  }
}

// ---- doctor ------------------------------------------------------------------------------

async function doctor(opts, out, color) {
  const port = number(opts.port, "port", 25, { min: 1 })
  const timeoutMs = number(opts.timeout, "timeout", 6, { min: 1 }) * 1000
  const report = await checkPort25({ port, timeoutMs })
  if (opts.json) out(JSON.stringify({ port, ...report }))
  else out(renderPort25(report, port, { color }))
  return report.status === "open" ? 0 : report.status === "blocked" ? 1 : 2
}

// ---- check / bulk ---------------------------------------------------------------------------

async function runChecks(command, args, opts, db, { out, err, color, p }) {
  let emails
  if (command === "bulk") {
    if (args.length !== 1) throw new UsageError('bulk needs one file path, or "-" for stdin.')
    emails = parseEmailList(args[0] === "-" ? await readStdin() : readFileSync(args[0], "utf8"))
  } else {
    emails = args
  }
  if (emails.length === 0) throw new UsageError(command === "bulk" ? "The list has no addresses." : "Give at least one email address.")

  const smtp = opts.smtp !== false
  const timeoutMs = number(opts.timeout, "timeout", 10, { min: 1 }) * 1000
  const maxAge = number(opts["max-age"], "max-age", undefined, { min: 0 })
  const delay = number(opts.delay, "delay", 1500, { min: 0 })
  const heloName = opts.helo ?? process.env.EMAIL_CHECKER_HELO ?? defaultHelo()
  const mailFrom = opts.from ?? process.env.EMAIL_CHECKER_FROM ?? `postmaster@${heloName}`
  const resolver = createResolver({ timeoutMs })

  // Fail fast on networks that block port 25 instead of timing out on every address.
  let port25 = null
  if (smtp && opts.preflight !== false) {
    const report = await checkPort25({ timeoutMs: Math.min(timeoutMs, 5000) })
    port25 = report.status
    if (report.status === "blocked" || report.status === "intercepted") {
      err(p("yellow", `⚠ ${report.summary}`))
      err(p("yellow", "  Mailbox probes are skipped. Run `email-checker doctor` for details, or pass --no-smtp to silence this."))
    }
  }

  const results = []
  for (const [index, email] of emails.entries()) {
    let result
    let cached = false
    const saved = maxAge !== undefined && db ? db.latest(email) : null
    if (saved && saved.status !== "unknown" && Date.now() - Date.parse(saved.created_at) < maxAge * 3_600_000) {
      result = saved.result
      cached = true
    } else {
      result = await checkEmail(email, { resolver, smtp, port25, heloName, mailFrom, timeoutMs })
      if (db) db.insert(result)
    }
    results.push(result)

    if (opts.json) out(JSON.stringify({ ...result, cached }))
    else if (command === "bulk") out(renderLine(result, { color, cached }))
    else out((index > 0 ? "\n" : "") + renderResult(result, { color, verbose: opts.verbose, cached }))

    const probed = !cached && result.mailbox.outcome !== "not_probed"
    if (command === "bulk" && probed && index < emails.length - 1) await sleep(delay)
  }

  if (command === "bulk" && !opts.json) {
    const count = (s) => results.filter((r) => r.status === s).length
    out(`\n${results.length} checked · ${count("valid")} valid · ${count("risky")} risky · ${count("invalid")} invalid · ${count("unknown")} unknown`)
  }
  if (db && !opts.json) err(p("dim", `Saved to ${db.path}`))

  if (results.some((r) => r.status === "invalid")) return 1
  return results.every((r) => r.status === "valid") ? 0 : 2
}

// ---- database commands ------------------------------------------------------------------------

function checkStatusOption(opts) {
  if (opts.status && !STATUSES.includes(opts.status)) throw new UsageError(`--status must be one of: ${STATUSES.join(", ")}`)
}

function history(email, opts, db, out, color) {
  checkStatusOption(opts)
  const rows = db.history({ email, status: opts.status, limit: number(opts.limit, "limit", 20, { min: 1 }) })
  if (opts.json) for (const { result_json, ...row } of rows) out(JSON.stringify({ ...row, result: JSON.parse(result_json) }))
  else out(renderHistory(rows, { color }))
  return 0
}

function statusOf(email, opts, db, out, color) {
  if (!email) throw new UsageError("status needs an email address.")
  const row = db.latest(email)
  if (!row) {
    out(`No inquiry saved for ${email}.`)
    return 1
  }
  if (opts.json) out(JSON.stringify({ ...row.result, id: row.id }))
  else out(renderResult(row.result, { color, verbose: opts.verbose }))
  return row.status === "valid" ? 0 : row.status === "invalid" ? 1 : 2
}

function show(id, opts, db, out, color) {
  if (!/^\d+$/.test(id ?? "")) throw new UsageError("show needs a numeric inquiry id (see `history`).")
  const row = db.get(Number(id))
  if (!row) {
    out(`No inquiry with id ${id}.`)
    return 1
  }
  if (opts.json) out(JSON.stringify({ ...row.result, id: row.id }))
  else out(renderResult(row.result, { color, verbose: true }))
  return 0
}

function stats(opts, db, out, color) {
  const data = db.stats()
  if (opts.json) out(JSON.stringify({ path: db.path, ...data }))
  else out(renderStats(data, db.path, { color }))
  return 0
}

function exportDb(opts, db, out) {
  checkStatusOption(opts)
  const format = opts.format ?? "csv"
  if (!["csv", "json"].includes(format)) throw new UsageError("--format must be csv or json.")
  const rows = db.all({ status: opts.status, latestOnly: opts.latest })
  if (format === "json") {
    out(JSON.stringify(rows.map(({ result_json, ...row }) => ({ ...row, result: JSON.parse(result_json) })), null, 2))
  } else {
    out(CSV_COLUMNS.join(","))
    for (const row of rows) out(CSV_COLUMNS.map((c) => csvCell(row[c])).join(","))
  }
  return 0
}
