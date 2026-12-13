import {
  isDisposable,
  isFreeProvider,
  isRoleAccount,
  lengthProblems,
  parseAddress,
  suggestDomain,
} from "./address.js"
import { joinTxt, lookup } from "./dns.js"
import { MX_PROVIDERS } from "./lists.js"
import { probeMailbox } from "./smtp.js"

/**
 * @typedef {"pass"|"warn"|"fail"|"info"|"skipped"} CheckStatus
 * @typedef {{ id: string, group: "address"|"domain"|"mailbox", label: string, status: CheckStatus, summary: string, details: string[] }} Check
 * @typedef {"valid"|"invalid"|"risky"|"unknown"} Verdict
 * @typedef {{
 *   outcome: string, code: number|null, response: string|null, host: string|null,
 *   catchAll: boolean|null, tls: boolean,
 * }} MailboxInfo
 * @typedef {{
 *   email: string, domain: string|null, status: Verdict, reason: string, suggestion: string|null,
 *   checks: Check[], mailbox: MailboxInfo, durationMs: number, checkedAt: string,
 * }} CheckResult
 */

export const CHECKS = [
  ["format", "address", "Format"],
  ["length", "address", "Length"],
  ["typo", "address", "Typo"],
  ["role", "address", "Role account"],
  ["free", "address", "Business domain"],
  ["disposable", "address", "Disposable"],
  ["domain", "domain", "Domain"],
  ["mx", "domain", "MX records"],
  ["null-mx", "domain", "Null MX"],
  ["mx-hosts", "domain", "Mail servers"],
  ["provider", "domain", "Provider"],
  ["spf", "domain", "SPF"],
  ["dmarc", "domain", "DMARC"],
  ["mailbox", "mailbox", "Mailbox"],
  ["catch-all", "mailbox", "Catch-all"],
]
const META = Object.fromEntries(CHECKS.map(([id, group, label]) => [id, { group, label }]))

const check = (id, status, summary, details = []) => ({ id, ...META[id], status, summary, details })
const skipped = (id, why) => check(id, "skipped", `Skipped: ${why}`)

/** Maximum MX hosts to try before giving up on a mailbox answer. */
const MAX_PROBE_HOSTS = 3

/** Fail > warn > mailbox confirmed > everything else. Info and skipped checks never change the verdict. */
export function verdictOf(checks) {
  if (checks.some((c) => c.status === "fail")) return "invalid"
  if (checks.some((c) => c.status === "warn")) return "risky"
  if (checks.find((c) => c.id === "mailbox")?.status === "pass") return "valid"
  return "unknown"
}

const providerFor = (hosts) => {
  for (const host of hosts) {
    const match = MX_PROVIDERS.find(({ suffix }) => host === suffix || host.endsWith(`.${suffix}`))
    if (match) return match.name
  }
  return null
}

const NOT_PROBED = { outcome: "not_probed", code: null, response: null, host: null, catchAll: null, tls: false }

/**
 * Runs every check for one address. Never throws for a bad address.
 *
 * @param {string} input
 * @param {{
 *   resolver: import("./dns.js").Resolver,
 *   smtp?: boolean,
 *   port25?: "open"|"blocked"|"intercepted"|"partial"|null,
 *   heloName?: string, mailFrom?: string, timeoutMs?: number, starttls?: boolean,
 *   probe?: typeof probeMailbox, now?: () => number,
 * }} options
 * @returns {Promise<CheckResult>}
 */
export async function checkEmail(input, options) {
  const { resolver, smtp = true, port25 = null, probe = probeMailbox, now = Date.now } = options
  const started = now()
  const finish = (email, domain, checks, suggestion, mailbox) => {
    const status = verdictOf(checks)
    const decisive =
      checks.find((c) => c.status === "fail") ??
      checks.find((c) => c.status === "warn") ??
      checks.find((c) => c.id === "mailbox")
    return {
      email,
      domain,
      status,
      reason: decisive?.summary ?? "",
      suggestion,
      checks,
      mailbox,
      durationMs: Math.max(0, Math.round(now() - started)),
      checkedAt: new Date(started).toISOString(),
    }
  }

  const parsed = parseAddress(input)
  if (!parsed.ok) {
    const rest = CHECKS.filter(([id]) => id !== "format").map(([id]) => skipped(id, "the format is invalid."))
    return finish(String(input).trim(), null, [check("format", "fail", parsed.reason), ...rest], null, NOT_PROBED)
  }

  const { address } = parsed
  const domain = address.asciiDomain
  const tooLong = lengthProblems(address)
  const suggested = suggestDomain(domain)

  const addressChecks = [
    check("format", "pass", "Written correctly, with an allowed set of characters."),
    tooLong.length > 0
      ? check("length", "fail", "Too long for mail servers to accept.", tooLong)
      : check("length", "pass", "Within the RFC 5321 size limits."),
    suggested
      ? check("typo", "warn", `The domain looks like a typo of ${suggested}.`, [`${address.local}@${suggested}`])
      : check("typo", "pass", "No common domain typo detected."),
    isRoleAccount(address.local)
      ? check("role", "warn", "A role address (team or system inbox), not a person.")
      : check("role", "pass", "Looks like a personal address, not a role inbox."),
    isFreeProvider(domain)
      ? check("free", "info", "A free webmail provider, not an organisation's own domain.")
      : check("free", "pass", "The domain isn't a free webmail provider."),
    isDisposable(domain)
      ? check("disposable", "warn", "A throwaway inbox service. These are abandoned quickly.")
      : check("disposable", "pass", "Not a known disposable email service."),
  ]

  const dns = await dnsChecks(resolver, domain)
  const checks = [...addressChecks, ...dns.checks]

  const blocker = checks.find((c) => c.status === "fail")
  let mailbox = NOT_PROBED
  if (!smtp) {
    checks.push(skipped("mailbox", "the SMTP probe is off (--no-smtp)."), skipped("catch-all", "the SMTP probe is off."))
  } else if (blocker) {
    const why = `${blocker.label} failed, so the domain can't receive mail.`
    checks.push(skipped("mailbox", why), skipped("catch-all", why))
  } else if (dns.targets.length === 0) {
    const why = "no mail server could be found to ask."
    checks.push(skipped("mailbox", why), skipped("catch-all", why))
  } else if (port25 === "blocked" || port25 === "intercepted") {
    const why =
      port25 === "blocked"
        ? "outbound port 25 is blocked on this network. Run `email-checker doctor`."
        : "your network intercepts port 25, so answers can't be trusted. Run `email-checker doctor`."
    checks.push(skipped("mailbox", why), skipped("catch-all", "no mailbox probe was made."))
  } else {
    const probed = await probeHosts(dns.targets, address.email, options)
    mailbox = probed.mailbox
    checks.push(...probed.checks)
  }

  return finish(address.email, domain, checks, suggested ? `${address.local}@${suggested}` : null, mailbox)
}

// ---- DNS -------------------------------------------------------------------------------------

async function dnsChecks(resolver, domain) {
  const [mx, a, aaaa, txt, dmarc] = await Promise.all([
    lookup(() => resolver.resolveMx(domain)),
    lookup(() => resolver.resolve4(domain)),
    lookup(() => resolver.resolve6(domain)),
    lookup(() => resolver.resolveTxt(domain)),
    lookup(() => resolver.resolveTxt(`_dmarc.${domain}`)),
  ])
  const dependants = ["mx", "null-mx", "mx-hosts", "provider", "spf", "dmarc"]
  const stop = (domainCheck, why) => ({
    checks: [domainCheck, ...dependants.map((id) => skipped(id, why))],
    targets: [],
  })

  if (mx.state === "nxdomain" || (mx.state === "failed" && a.state === "nxdomain")) {
    return stop(check("domain", "fail", `${domain} doesn't exist (NXDOMAIN).`), "the domain doesn't exist.")
  }
  if (mx.state === "failed" && a.state === "failed" && aaaa.state === "failed") {
    return stop(check("domain", "warn", "DNS lookups failed or timed out. Try again."), "DNS couldn't be reached.")
  }
  const domainCheck = check("domain", "pass", `${domain} exists in DNS.`)

  // MX and null MX (RFC 7505: a lone "0 ." means "this domain accepts no mail").
  const records = (mx.state === "ok" ? mx.records : [])
    .map((r) => ({ priority: r.priority, exchange: r.exchange.replace(/\.$/, "").toLowerCase() || "." }))
    .sort((x, y) => x.priority - y.priority || x.exchange.localeCompare(y.exchange))
  const nullMx = records.some((r) => r.exchange === ".")
  const exchanges = records.filter((r) => r.exchange !== ".")
  const addresses = [...(a.state === "ok" ? a.records : []), ...(aaaa.state === "ok" ? aaaa.records : [])]

  const nullMxCheck = nullMx
    ? check("null-mx", "fail", "The domain publishes a null MX: it accepts no email.", ["0 ."])
    : check("null-mx", "pass", "No null MX record: the domain doesn't refuse email.")

  let mxCheck
  let targets
  if (nullMx) {
    mxCheck = skipped("mx", "the domain refuses all email (null MX).")
    targets = []
  } else if (exchanges.length > 0) {
    mxCheck = check(
      "mx",
      "pass",
      `${exchanges.length} MX record${exchanges.length === 1 ? "" : "s"} found.`,
      exchanges.map((r) => `${r.priority} ${r.exchange}`),
    )
    targets = exchanges.map((r) => r.exchange)
  } else if (mx.state === "failed") {
    mxCheck = check("mx", "warn", "The MX lookup failed or timed out. Try again.")
    targets = []
  } else if (addresses.length > 0) {
    mxCheck = check("mx", "warn", "No MX records. Mail falls back to the domain's own address, which often isn't a mail server.")
    targets = [domain]
  } else {
    mxCheck = check("mx", "fail", "No MX records and no address records: nowhere to deliver mail.")
    targets = []
  }

  // Do the mail servers themselves resolve?
  let hostsCheck
  if (targets.length === 0) {
    hostsCheck = skipped("mx-hosts", "there are no mail servers to resolve.")
  } else {
    const resolved = await Promise.all(
      targets.slice(0, MAX_PROBE_HOSTS).map(async (host) => {
        const [v4, v6] = await Promise.all([lookup(() => resolver.resolve4(host)), lookup(() => resolver.resolve6(host))])
        const ips = [...(v4.state === "ok" ? v4.records : []), ...(v6.state === "ok" ? v6.records : [])]
        return { host, ips, failed: v4.state === "failed" && v6.state === "failed" }
      }),
    )
    const reachable = resolved.filter((r) => r.ips.length > 0)
    const details = resolved.map((r) =>
      r.ips.length > 0
        ? `${r.host} → ${r.ips.slice(0, 2).join(", ")}${r.ips.length > 2 ? ", …" : ""}`
        : `${r.host} → ${r.failed ? "lookup failed" : "no address"}`,
    )
    if (reachable.length === resolved.length) {
      hostsCheck = check("mx-hosts", "pass", "Every mail server resolves to an IP address.", details)
    } else if (reachable.length > 0) {
      hostsCheck = check("mx-hosts", "pass", "At least one mail server resolves.", details)
    } else if (resolved.every((r) => r.failed)) {
      hostsCheck = check("mx-hosts", "warn", "Mail server lookups failed. Try again.", details)
    } else {
      hostsCheck = check("mx-hosts", "fail", "No mail server resolves to an IP address.", details)
    }
  }

  const provider = providerFor(exchanges.map((r) => r.exchange))
  const providerCheck =
    exchanges.length === 0
      ? skipped("provider", "no MX records to identify.")
      : check("provider", "info", provider ? `Mail is handled by ${provider}.` : "Self-hosted or a less common provider.")

  const spf = (txt.state === "ok" ? joinTxt(txt.records) : []).filter((v) => /^v=spf1(\s|$)/i.test(v))
  const spfCheck =
    txt.state === "failed"
      ? skipped("spf", "the TXT lookup failed.")
      : spf.length === 1
        ? check("spf", "pass", "The domain publishes an SPF record.", spf)
        : spf.length > 1
          ? check("spf", "info", "More than one SPF record: receivers treat SPF as broken.", spf)
          : check("spf", "info", "No SPF record. Fine for receiving, weaker for sending.")

  const dmarcRecord = (dmarc.state === "ok" ? joinTxt(dmarc.records) : []).find((v) => /^v=DMARC1(;|\s|$)/i.test(v))
  const policy = dmarcRecord ? /(?:^|;)\s*p=(\w+)/i.exec(dmarcRecord)?.[1]?.toLowerCase() : null
  const dmarcCheck =
    dmarc.state === "failed"
      ? skipped("dmarc", "the DMARC lookup failed.")
      : dmarcRecord
        ? check("dmarc", "pass", policy ? `DMARC policy is "${policy}".` : "The domain publishes DMARC.", [dmarcRecord])
        : check("dmarc", "info", "No DMARC record. Fine for receiving, weaker for sending.")

  return {
    checks: [domainCheck, mxCheck, nullMxCheck, hostsCheck, providerCheck, spfCheck, dmarcCheck],
    targets,
  }
}

// ---- SMTP ------------------------------------------------------------------------------------

/** Outcomes that settle the question; anything else makes us try the next MX host. */
const CONCLUSIVE = new Set(["accepted", "rejected", "full", "unverifiable"])

async function probeHosts(targets, email, options) {
  const { heloName, mailFrom, timeoutMs, starttls, probe = probeMailbox } = options
  const attempts = []
  let final = null
  for (const host of targets.slice(0, MAX_PROBE_HOSTS)) {
    const result = await probe({ host, email, heloName, mailFrom, timeoutMs, starttls })
    attempts.push(result)
    final = result
    if (CONCLUSIVE.has(result.outcome)) break
  }
  const details = attempts.map(
    (r) => `${r.host} → ${r.outcome}${r.code ? ` ${r.code}` : ""}${r.response ? ` ${r.response}` : ""}${r.error ? ` (${r.error})` : ""}` .replace(/^(.{219}).{2,}$/, "$1…"),
  )
  const mailbox = {
    outcome: final.outcome,
    code: final.code,
    response: final.response,
    host: final.host,
    catchAll: final.catchAll,
    tls: final.tls,
  }

  let mailboxCheck
  switch (final.outcome) {
    case "accepted":
      mailboxCheck =
        final.catchAll === true
          ? check("mailbox", "warn", "The server accepts every address (catch-all), so it can't confirm this one.", details)
          : check("mailbox", "pass", `The mail server confirmed this mailbox exists (${final.code}).`, details)
      break
    case "rejected":
      mailboxCheck = check("mailbox", "fail", `The mail server says this mailbox doesn't exist (${final.code}).`, details)
      break
    case "full":
      mailboxCheck = check("mailbox", "warn", "The mailbox exists but is full, so mail may bounce.", details)
      break
    case "unverifiable":
      mailboxCheck = check("mailbox", "skipped", "The server can't verify individual mailboxes (252).", details)
      break
    case "temporary":
      mailboxCheck = check("mailbox", "skipped", "The server deferred the answer (greylisting). Try again in a few minutes.", details)
      break
    case "blocked":
      mailboxCheck = check(
        "mailbox",
        "skipped",
        final.stage === "mail-from"
          ? "The server refused the sender address. Set --from to an address on a domain you own."
          : "The server refused the probe (policy or IP reputation), so it says nothing about the mailbox.",
        details,
      )
      break
    default:
      mailboxCheck = check("mailbox", "skipped", "Couldn't reach a mail server on port 25. Run `email-checker doctor`.", details)
  }

  const catchAllCheck =
    final.outcome !== "accepted"
      ? skipped("catch-all", "the mailbox wasn't confirmed, so there is nothing to compare.")
      : final.catchAll === true
        ? check("catch-all", "warn", "A random address at this domain was accepted too: catch-all domain.")
        : final.catchAll === false
          ? check("catch-all", "pass", "A random address at this domain was rejected: not a catch-all.")
          : check("catch-all", "info", "Couldn't test for catch-all.")

  return { mailbox, checks: [mailboxCheck, catchAllCheck] }
}
