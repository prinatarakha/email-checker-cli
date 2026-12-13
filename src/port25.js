import { connectSession, SmtpError } from "./smtp.js"

/**
 * Outbound port 25 is what a mailbox probe needs, and it is the first thing home ISPs and cloud
 * providers block. This opens a connection to well-known public mail servers and waits for the
 * `220` greeting, which proves a real SMTP conversation can happen from this machine.
 */
export const PORT25_TARGETS = [
  { name: "Google", host: "gmail-smtp-in.l.google.com", banner: /google|gsmtp/i },
  { name: "Microsoft", host: "outlook-com.olc.protection.outlook.com", banner: /outlook|microsoft|protection/i },
  { name: "Yahoo", host: "mta5.am0.yahoodns.net", banner: /yahoo/i },
]

/**
 * @typedef {{
 *   name: string, host: string, ok: boolean, ms: number | null, banner: string | null,
 *   suspicious: boolean, error: string | null, kind: string | null,
 * }} Port25Target
 * @typedef {{
 *   status: "open" | "blocked" | "intercepted" | "partial",
 *   summary: string, advice: string[], targets: Port25Target[],
 * }} Port25Report
 */

async function checkTarget(target, timeoutMs, port) {
  const started = performance.now()
  const result = { name: target.name, host: target.host, ok: false, ms: null, banner: null, suspicious: false, error: null, kind: null }
  let session
  try {
    session = await connectSession({ host: target.host, port, timeoutMs })
    const greeting = await session.read()
    result.ms = Math.round(performance.now() - started)
    result.banner = greeting.lines[0] ?? null
    result.ok = greeting.code === 220
    // A transparent ISP proxy answers with its own banner instead of the real server's.
    result.suspicious = result.ok && !target.banner.test(greeting.lines.join(" "))
    if (!result.ok) result.error = `unexpected greeting: ${greeting.lines[0]}`
  } catch (error) {
    if (!(error instanceof SmtpError)) throw error
    result.error = error.message
    result.kind = error.kind
  } finally {
    if (session) {
      try {
        session.socket.write("QUIT\r\n")
      } catch {
        // already closed
      }
      session.close()
    }
  }
  return result
}

/**
 * Tests outbound connectivity on port 25 (or `port`) to several providers in parallel.
 * @param {{ targets?: typeof PORT25_TARGETS, timeoutMs?: number, port?: number }} [options]
 * @returns {Promise<Port25Report>}
 */
export async function checkPort25({ targets = PORT25_TARGETS, timeoutMs = 6000, port = 25 } = {}) {
  const results = await Promise.all(targets.map((target) => checkTarget(target, timeoutMs, port)))
  const reached = results.filter((r) => r.ok)
  const genuine = reached.filter((r) => !r.suspicious)

  if (genuine.length === results.length) {
    return { status: "open", summary: `Port ${port} is open: ${genuine.length}/${results.length} providers answered.`, advice: [], targets: results }
  }
  if (reached.length > 0 && genuine.length === 0) {
    return {
      status: "intercepted",
      summary: `Port ${port} connects, but the greeting isn't the provider's own: something on your network is intercepting SMTP.`,
      advice: [
        "Your ISP, router or VPN is proxying port 25, so mailbox answers can't be trusted.",
        "Run the CLI from a server that allows unfiltered outbound port 25.",
      ],
      targets: results,
    }
  }
  if (genuine.length > 0) {
    return {
      status: "partial",
      summary: `Port ${port} works for ${genuine.length}/${results.length} providers. The others refused or timed out.`,
      advice: [
        "Some providers (Microsoft in particular) block unknown or residential IPs. Checks for their domains may come back unknown.",
      ],
      targets: results,
    }
  }
  return {
    status: "blocked",
    summary: `Port ${port} is blocked: no provider answered.`,
    advice: [
      "Home ISPs and cloud providers (AWS, GCP, Azure, DigitalOcean, ...) usually block outbound port 25.",
      "Try another network (a mobile hotspot often works), or run the CLI on a VPS whose provider allows port 25.",
      "Meanwhile `email-checker check --no-smtp` still runs every check except the mailbox probe.",
    ],
    targets: results,
  }
}
