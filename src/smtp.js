import net from "node:net"
import tls from "node:tls"
import { randomBytes } from "node:crypto"

/**
 * A minimal SMTP client, just enough for a recipient probe: connect, EHLO, (STARTTLS), MAIL FROM,
 * RCPT TO, QUIT. It never sends DATA, so no message is ever delivered.
 */

/** @typedef {"timeout"|"refused"|"unreachable"|"dns"|"closed"|"tls"|"network"} SmtpErrorKind */

export class SmtpError extends Error {
  /** @param {SmtpErrorKind} kind */
  constructor(kind, message) {
    super(message)
    this.name = "SmtpError"
    this.kind = kind
  }
}

function kindOf(error) {
  switch (error?.code) {
    case "ECONNREFUSED":
      return "refused"
    case "ETIMEDOUT":
      return "timeout"
    case "EHOSTUNREACH":
    case "ENETUNREACH":
      return "unreachable"
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return "dns"
    case "ECONNRESET":
    case "EPIPE":
      return "closed"
    default:
      return "network"
  }
}

/** Reads SMTP replies (possibly multi-line) off a socket and lets callers await them one at a time. */
export class Session {
  constructor(socket, timeoutMs) {
    this.timeoutMs = timeoutMs
    this.error = null
    this.waiter = null
    this.#reset()
    this.#attach(socket)
  }

  #reset() {
    this.buffer = ""
    this.current = []
    this.replies = []
  }

  #attach(socket) {
    this.socket = socket
    socket.on("data", (chunk) => {
      this.buffer += chunk.toString("utf8")
      this.#parse()
    })
    socket.on("error", (error) => this.#fail(new SmtpError(kindOf(error), error.message)))
    socket.on("close", () => this.#fail(new SmtpError("closed", "the server closed the connection")))
  }

  #parse() {
    let newline
    while ((newline = this.buffer.indexOf("\n")) !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, "")
      this.buffer = this.buffer.slice(newline + 1)
      this.current.push(line)
      // The last line of a reply is "250 text" (space); continuation lines are "250-text".
      if (/^\d{3}(?: |$)/.test(line)) {
        this.replies.push({
          code: Number(line.slice(0, 3)),
          lines: this.current,
          // Continuation lines repeat the enhanced status code ("5.1.1 ..."): keep it once.
          text: this.current
            .map((l, i) => (i === 0 ? l.slice(4) : l.slice(4).replace(/^\d\.\d{1,3}\.\d{1,3}\s+/, "")))
            .join(" ")
            .trim(),
        })
        this.current = []
      }
    }
    if (this.waiter && this.replies.length > 0) {
      const { resolve } = this.waiter
      this.waiter = null
      resolve(this.replies.shift())
    }
  }

  #fail(error) {
    if (!this.error) this.error = error
    if (this.waiter) {
      const { reject } = this.waiter
      this.waiter = null
      reject(this.error)
    }
  }

  /** @returns {Promise<{ code: number, lines: string[], text: string }>} */
  read() {
    if (this.replies.length > 0) return Promise.resolve(this.replies.shift())
    if (this.error) return Promise.reject(this.error)
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null
        reject(new SmtpError("timeout", "timed out waiting for the server"))
      }, this.timeoutMs)
      this.waiter = {
        resolve: (reply) => (clearTimeout(timer), resolve(reply)),
        reject: (error) => (clearTimeout(timer), reject(error)),
      }
    })
  }

  send(command) {
    this.socket.write(`${command}\r\n`)
    return this.read()
  }

  /** Upgrades the connection to TLS in place. Certificates are not verified: nothing secret is sent. */
  async startTls(servername) {
    const raw = this.socket
    raw.removeAllListeners("data")
    raw.removeAllListeners("error")
    raw.removeAllListeners("close")
    raw.on("error", () => {})
    const secure = await new Promise((resolve, reject) => {
      const socket = tls.connect({
        socket: raw,
        servername: net.isIP(servername) ? undefined : servername,
        rejectUnauthorized: false,
      })
      const timer = setTimeout(() => {
        socket.destroy()
        reject(new SmtpError("tls", "the TLS handshake timed out"))
      }, this.timeoutMs)
      socket.once("secureConnect", () => (clearTimeout(timer), resolve(socket)))
      socket.once("error", (error) => (clearTimeout(timer), reject(new SmtpError("tls", error.message))))
    })
    this.#reset()
    this.#attach(secure)
  }

  close() {
    this.socket.destroy()
  }
}

/** Opens a TCP connection and returns a Session. Rejects with an SmtpError. */
export function connectSession({ host, port = 25, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port })
    const timer = setTimeout(() => {
      socket.destroy()
      reject(new SmtpError("timeout", `connecting to ${host}:${port} timed out`))
    }, timeoutMs)
    socket.once("connect", () => {
      clearTimeout(timer)
      socket.removeAllListeners("error")
      resolve(new Session(socket, timeoutMs))
    })
    socket.once("error", (error) => {
      clearTimeout(timer)
      reject(new SmtpError(kindOf(error), error.message))
    })
  })
}

// ---- Reply classification ----------------------------------------------------------------------

/**
 * What a server's answer to `RCPT TO` means for the mailbox:
 *  - `accepted`      the server will take mail for this address
 *  - `rejected`      the mailbox doesn't exist (or is disabled)
 *  - `full`          the mailbox exists but is over quota
 *  - `unverifiable`  the server says it can't tell (252)
 *  - `temporary`     greylisting or a transient error: try again later
 *  - `blocked`       the server refused us (IP reputation, policy), which says nothing about the mailbox
 * @returns {"accepted"|"rejected"|"full"|"unverifiable"|"temporary"|"blocked"}
 */
export function classifyRcpt(code, text = "") {
  const t = text.toLowerCase()
  if (code === 250 || code === 251) return "accepted"
  if (code === 252) return "unverifiable"
  const full = /(5\.2\.2|4\.2\.2|mailbox full|over quota|quota exceeded|insufficient (system )?storage)/.test(t)
  if (code >= 400 && code < 500) return full ? "full" : "temporary"
  if (code >= 500 && code < 600) {
    if (
      /(5\.1\.[1-6]|5\.2\.1|user unknown|unknown user|no such (user|recipient|mailbox)|does not exist|doesn't exist|invalid (recipient|mailbox)|recipient (address )?rejected|mailbox (unavailable|not found|disabled)|no mailbox|undeliverable|account (has been )?(disabled|deactivated|suspended))/.test(
        t,
      )
    )
      return "rejected"
    if (full) return "full"
    if (
      /(5\.7\.\d|spam|block|blacklist|blocklist|denied|policy|reputation|spamhaus|\brbl\b|relay|not allowed|authentication required|banned|abuse)/.test(
        t,
      )
    )
      return "blocked"
    return code === 550 || code === 551 || code === 553 ? "rejected" : "blocked"
  }
  return "blocked"
}

const tempOrBlocked = (code) => (code >= 400 && code < 500 ? "temporary" : "blocked")

/**
 * @typedef {{
 *   host: string,
 *   outcome: "accepted"|"rejected"|"full"|"unverifiable"|"temporary"|"blocked"|"unreachable"|"timeout"|"error",
 *   code: number | null,
 *   response: string | null,
 *   stage: "connect"|"greeting"|"ehlo"|"starttls"|"mail-from"|"rcpt-to",
 *   tls: boolean,
 *   catchAll: boolean | null,
 *   error: string | null,
 * }} ProbeResult
 */

/**
 * Asks one mail server whether it would accept `email`. Also tries a random address at the same
 * domain: if that is accepted too, the server accepts everything (catch-all) and the answer for
 * `email` proves nothing.
 *
 * @param {{
 *   host: string, email: string, port?: number, heloName?: string, mailFrom?: string,
 *   timeoutMs?: number, starttls?: boolean, catchAllProbe?: boolean,
 * }} options
 * @returns {Promise<ProbeResult>}
 */
export async function probeMailbox(options) {
  const first = await attempt(options, options.starttls !== false)
  // A broken TLS handshake says nothing about the mailbox: retry once on a plain connection.
  if (first.error && first.stage === "starttls") return attempt(options, false)
  return first
}

async function attempt(options, useTls) {
  const {
    host,
    email,
    port = 25,
    heloName = "localhost",
    mailFrom = `probe@${heloName}`,
    timeoutMs = 10_000,
    catchAllProbe = true,
  } = options
  /** @type {ProbeResult} */
  const result = {
    host,
    outcome: "error",
    code: null,
    response: null,
    stage: "connect",
    tls: false,
    catchAll: null,
    error: null,
  }
  let session
  try {
    session = await connectSession({ host, port, timeoutMs })

    result.stage = "greeting"
    const greeting = await session.read()
    if (greeting.code !== 220) return done(result, tempOrBlocked(greeting.code), greeting)

    result.stage = "ehlo"
    let ehlo = await session.send(`EHLO ${heloName}`)
    if (ehlo.code >= 500) ehlo = await session.send(`HELO ${heloName}`)
    if (ehlo.code !== 250) return done(result, tempOrBlocked(ehlo.code), ehlo)

    if (useTls && ehlo.lines.some((line) => /^250[- ]STARTTLS\b/i.test(line))) {
      result.stage = "starttls"
      const reply = await session.send("STARTTLS")
      if (reply.code !== 220) return done(result, tempOrBlocked(reply.code), reply)
      await session.startTls(host)
      result.tls = true
      result.stage = "ehlo"
      ehlo = await session.send(`EHLO ${heloName}`)
      if (ehlo.code !== 250) return done(result, tempOrBlocked(ehlo.code), ehlo)
    }

    result.stage = "mail-from"
    const from = await session.send(`MAIL FROM:<${mailFrom}>`)
    if (from.code !== 250) return done(result, tempOrBlocked(from.code), from)

    result.stage = "rcpt-to"
    const rcpt = await session.send(`RCPT TO:<${email}>`)
    done(result, classifyRcpt(rcpt.code, rcpt.text), rcpt)

    if (result.outcome === "accepted" && catchAllProbe) {
      const domain = email.slice(email.lastIndexOf("@") + 1)
      const random = `no-such-user-${randomBytes(6).toString("hex")}@${domain}`
      try {
        await session.send("RSET")
        await session.send(`MAIL FROM:<${mailFrom}>`)
        const second = await session.send(`RCPT TO:<${random}>`)
        result.catchAll = classifyRcpt(second.code, second.text) === "accepted"
      } catch {
        result.catchAll = null // the first answer stands; we just couldn't test for catch-all
      }
    }
    return result
  } catch (error) {
    if (!(error instanceof SmtpError)) throw error
    result.outcome = error.kind === "timeout" ? "timeout" : ["refused", "unreachable", "dns"].includes(error.kind) ? "unreachable" : "error"
    result.error = error.message
    if (error.kind === "tls") result.stage = "starttls"
    return result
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
}

function done(result, outcome, reply) {
  result.outcome = outcome
  result.code = reply.code
  result.response = reply.text
  return result
}
