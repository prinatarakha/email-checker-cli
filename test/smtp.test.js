import assert from "node:assert/strict"
import net from "node:net"
import { afterEach, describe, it } from "node:test"
import { checkPort25 } from "../src/port25.js"
import { classifyRcpt, probeMailbox } from "../src/smtp.js"
import { closedPort, startFakeSmtp } from "./helpers/fake-smtp.js"

describe("classifyRcpt", () => {
  const table = [
    [250, "2.1.5 OK", "accepted"],
    [251, "User not local; will forward", "accepted"],
    [252, "Cannot VRFY user", "unverifiable"],
    [550, "5.1.1 The email account that you tried to reach does not exist.", "rejected"],
    [550, "5.1.1 <x@y.z>: Recipient address rejected: User unknown in virtual mailbox table", "rejected"],
    [550, "5.4.1 Recipient address rejected: Access denied. AS(201806281)", "rejected"],
    [553, "5.1.3 mailbox syntax incorrect", "rejected"],
    [550, "mailbox unavailable", "rejected"],
    [550, "5.2.2 Mailbox full", "full"],
    [452, "4.2.2 The email account is over quota", "full"],
    [450, "4.2.0 Greylisted, try again later", "temporary"],
    [451, "4.7.1 Temporary local problem", "temporary"],
    [550, "5.7.1 Service unavailable, Client host [1.2.3.4] blocked using Spamhaus", "blocked"],
    [554, "5.7.1 Relay access denied", "blocked"],
    [554, "Transaction failed", "blocked"],
    [550, "No", "rejected"],
  ]
  for (const [code, text, expected] of table) {
    it(`${code} "${text}" → ${expected}`, () => assert.equal(classifyRcpt(code, text), expected))
  }
})

describe("probeMailbox", () => {
  let server
  afterEach(async () => {
    await server?.close()
    server = undefined
  })
  const probe = (extra = {}) =>
    probeMailbox({ host: "127.0.0.1", port: server.port, email: "real@example.test", heloName: "me.test", mailFrom: "probe@me.test", timeoutMs: 2000, ...extra })

  it("reports an accepted mailbox and detects a normal (non catch-all) server", async () => {
    server = await startFakeSmtp({ rcpt: (a) => (a === "real@example.test" ? "250 2.1.5 OK" : "550 5.1.1 No such user") })
    const r = await probe()
    assert.equal(r.outcome, "accepted")
    assert.equal(r.code, 250)
    assert.equal(r.catchAll, false)
  })

  it("detects a catch-all server", async () => {
    server = await startFakeSmtp()
    const r = await probe()
    assert.equal(r.outcome, "accepted")
    assert.equal(r.catchAll, true)
  })

  it("reports a rejected mailbox and skips the catch-all test", async () => {
    server = await startFakeSmtp({ rcpt: () => "550 5.1.1 The email account does not exist" })
    const r = await probe()
    assert.equal(r.outcome, "rejected")
    assert.equal(r.code, 550)
    assert.equal(r.catchAll, null)
    assert.equal(server.commands.filter((c) => c.startsWith("RCPT")).length, 1)
  })

  it("reads multi-line replies and keeps the enhanced status code once", async () => {
    server = await startFakeSmtp({ rcpt: () => "550-5.1.1 The email account that you tried to reach does not exist.\r\n550-5.1.1 Please double-check.\r\n550 5.1.1 Learn more" })
    const r = await probe()
    assert.equal(r.outcome, "rejected")
    assert.equal(r.response, "5.1.1 The email account that you tried to reach does not exist. Please double-check. Learn more")
  })

  it("reports greylisting as temporary", async () => {
    server = await startFakeSmtp({ rcpt: () => "450 4.2.0 Greylisted" })
    assert.equal((await probe()).outcome, "temporary")
  })

  it("reports a refused greeting as blocked", async () => {
    server = await startFakeSmtp({ greeting: "554 5.7.1 Your IP is listed in a blocklist" })
    const r = await probe()
    assert.equal(r.outcome, "blocked")
    assert.equal(r.stage, "greeting")
  })

  it("reports a refused sender at the MAIL FROM stage", async () => {
    server = await startFakeSmtp({ mailFrom: () => "553 5.1.8 Sender address rejected: Domain not found" })
    const r = await probe()
    assert.equal(r.outcome, "blocked")
    assert.equal(r.stage, "mail-from")
  })

  it("falls back to HELO when EHLO is refused", async () => {
    server = await startFakeSmtp({ ehlo: ["502 5.5.2 Not implemented"] })
    assert.equal((await probe()).outcome, "accepted")
    assert.ok(server.commands.some((c) => c.startsWith("HELO")))
  })

  it("never sends DATA", async () => {
    server = await startFakeSmtp()
    await probe()
    await new Promise((resolve) => setTimeout(resolve, 50)) // let the server log the final QUIT
    assert.ok(!server.commands.some((c) => /^DATA/i.test(c)))
    assert.equal(server.commands.at(-1), "QUIT")
  })

  it("can skip the catch-all probe", async () => {
    server = await startFakeSmtp()
    const r = await probe({ catchAllProbe: false })
    assert.equal(r.catchAll, null)
  })

  it("reports an unreachable server", async () => {
    const port = await closedPort()
    const r = await probeMailbox({ host: "127.0.0.1", port, email: "a@b.test", timeoutMs: 1000 })
    assert.equal(r.outcome, "unreachable")
    assert.ok(r.error)
  })

  it("times out on a server that never answers", async () => {
    const silent = net.createServer(() => {}) // accepts the connection, never speaks
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve))
    const r = await probeMailbox({ host: "127.0.0.1", port: silent.address().port, email: "a@b.test", timeoutMs: 300 })
    silent.closeAllConnections?.()
    silent.close()
    assert.equal(r.outcome, "timeout")
  })
})

describe("checkPort25", () => {
  it("is open when every target answers with its own banner", async () => {
    const a = await startFakeSmtp({ greeting: "220 mx.google.com ESMTP gsmtp" })
    try {
      const report = await checkPort25({ port: a.port, timeoutMs: 1000, targets: [{ name: "Fake", host: "127.0.0.1", banner: /google/i }] })
      assert.equal(report.status, "open")
      assert.equal(report.targets[0].ok, true)
    } finally {
      await a.close()
    }
  })

  it("flags a connection whose banner isn't the provider's (ISP interception)", async () => {
    const a = await startFakeSmtp({ greeting: "220 isp-proxy.example ESMTP" })
    try {
      const report = await checkPort25({ port: a.port, timeoutMs: 1000, targets: [{ name: "Fake", host: "127.0.0.1", banner: /google/i }] })
      assert.equal(report.status, "intercepted")
    } finally {
      await a.close()
    }
  })

  it("is blocked when nothing answers", async () => {
    const report = await checkPort25({ port: await closedPort(), timeoutMs: 500, targets: [{ name: "Fake", host: "127.0.0.1", banner: /x/ }] })
    assert.equal(report.status, "blocked")
    assert.ok(report.advice.length > 0)
  })

  it("is partial when only some targets answer", async () => {
    const a = await startFakeSmtp({ greeting: "220 mx.google.com ESMTP" })
    try {
      const report = await checkPort25({
        port: a.port,
        timeoutMs: 500,
        targets: [
          { name: "Up", host: "127.0.0.1", banner: /google/i },
          { name: "Down", host: "127.0.0.2", banner: /x/ },
        ],
      })
      assert.equal(report.status, "partial")
    } finally {
      await a.close()
    }
  })
})
