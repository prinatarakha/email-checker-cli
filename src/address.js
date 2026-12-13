import { DISPOSABLE_DOMAINS, FREE_PROVIDERS, ROLE_LOCAL_PARTS, TYPO_TARGETS } from "./lists.js"

/**
 * @typedef {{ email: string, local: string, domain: string, asciiDomain: string }} ParsedAddress
 * @typedef {{ ok: true, address: ParsedAddress } | { ok: false, reason: string }} ParseResult
 */

// RFC 5322 dot-atom: atext characters (plus UTF-8, RFC 6531) separated by single dots.
const ATEXT = "[A-Za-z0-9!#$%&'*+/=?^_`{|}~\\-\\u0080-\\uFFFF]+"
const DOT_ATOM = new RegExp(`^${ATEXT}(?:\\.${ATEXT})*$`, "u")
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/
const TLD = /^(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/

/** Converts a Unicode domain to its ASCII (punycode) form, or null when it is not a valid host. */
function toAsciiDomain(domain) {
  // URL parsing would silently drop a path, port or credentials; none belong in a mail domain.
  if (/[/?#:\\@%]/.test(domain)) return null
  try {
    return new URL(`http://${domain}`).hostname || null
  } catch {
    return null
  }
}

/** Splits and validates an address. Only the forms real mail servers accept are allowed. @returns {ParseResult} */
export function parseAddress(input) {
  const email = String(input).trim()
  if (/\s/.test(email)) return { ok: false, reason: "Spaces aren't allowed in an email address." }
  const at = email.lastIndexOf("@")
  if (at === -1) return { ok: false, reason: "The address is missing an @." }
  if (email.indexOf("@") !== at) return { ok: false, reason: "The address has more than one @." }

  const local = email.slice(0, at)
  const rawDomain = email.slice(at + 1).toLowerCase()
  if (!local) return { ok: false, reason: "Nothing comes before the @." }
  if (!rawDomain) return { ok: false, reason: "Nothing comes after the @." }
  if (local.startsWith('"'))
    return { ok: false, reason: "Quoted local parts aren't accepted by most mail servers." }
  if (!DOT_ATOM.test(local)) {
    return {
      ok: false,
      reason: /\.\.|^\.|\.$/.test(local)
        ? "Dots can't start, end or repeat in the part before the @."
        : "The part before the @ has characters that aren't allowed.",
    }
  }
  if (rawDomain.startsWith("["))
    return { ok: false, reason: "IP address domains aren't accepted by most mail servers." }

  const domain = rawDomain.endsWith(".") ? rawDomain.slice(0, -1) : rawDomain
  const asciiDomain = toAsciiDomain(domain)
  if (!asciiDomain) return { ok: false, reason: "The domain isn't a valid host name." }

  const labels = asciiDomain.split(".")
  const tld = labels.at(-1) ?? ""
  if (labels.length < 2) return { ok: false, reason: "The domain needs a dot, like example.com." }
  if (!labels.every((label) => LABEL.test(label)))
    return { ok: false, reason: "The domain has an invalid label or character." }
  if (!TLD.test(tld)) return { ok: false, reason: "The domain's ending (TLD) isn't valid." }

  return { ok: true, address: { email: `${local}@${asciiDomain}`, local, domain, asciiDomain } }
}

/** RFC 5321 size limits. Returns the problems found (empty = within limits). */
export function lengthProblems(address) {
  const problems = []
  if (address.local.length > 64)
    problems.push(`Part before the @ is ${address.local.length} characters (max 64).`)
  if (address.asciiDomain.length > 253)
    problems.push(`Domain is ${address.asciiDomain.length} characters (max 253).`)
  if (address.email.length > 254)
    problems.push(`Address is ${address.email.length} characters (max 254).`)
  return problems
}

export const isFreeProvider = (domain) => FREE_PROVIDERS.has(domain)

/** Matches the domain and every parent domain, so `x.mailinator.com` counts too. */
export function isDisposable(domain) {
  const labels = domain.split(".")
  for (let i = 0; i < labels.length - 1; i++) {
    if (DISPOSABLE_DOMAINS.has(labels.slice(i).join("."))) return true
  }
  return false
}

/** `support+tag@` and `no.reply@` are role accounts too: tags and separators are ignored. */
export function isRoleAccount(local) {
  const base = local.toLowerCase().split("+")[0] ?? ""
  return ROLE_LOCAL_PARTS.has(base) || ROLE_LOCAL_PARTS.has(base.replace(/[._]/g, "-"))
}

/**
 * Edit distance where swapping two adjacent characters counts as one edit (optimal string
 * alignment), so `gmial` is one keystroke from `gmail`. Returns `max + 1` early when lengths alone exceed `max`.
 */
export function editDistance(a, b, max = Infinity) {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let beforePrevious = []
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const current = [i]
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        value = Math.min(value, beforePrevious[j - 2] + 1)
      }
      current.push(value)
    }
    beforePrevious = previous
    previous = current
  }
  return previous[b.length]
}

/**
 * Suggests a popular domain one or two keystrokes away (`gmial.com`, `gmail.con`). Known providers are
 * never "corrected" (`mail.com` is a real service, not a gmail typo).
 */
export function suggestDomain(domain) {
  if (FREE_PROVIDERS.has(domain) || DISPOSABLE_DOMAINS.has(domain)) return null
  const max = domain.length < 9 ? 1 : 2
  let best = null
  for (const target of TYPO_TARGETS) {
    const distance = editDistance(domain, target, max)
    if (distance > 0 && distance <= max && (!best || distance < best.distance)) {
      best = { target, distance }
    }
  }
  return best?.target ?? null
}
