import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { CHECKS, checkEmail, verdictOf } from "../src/checker.js"

/** An in-memory resolver. Unknown names are NXDOMAIN; a zone entry without a type is NODATA. */
function fakeResolver(zones) {
  const fail = (code) => Object.assign(new Error(code), { code })
  const get = (name, type) => {
    const zone = zones[name]
    if (!zone) throw fail("ENOTFOUND")
    if (zone.down) throw fail("ETIMEOUT")
    const records = zone[type]
    if (!records) throw fail("ENODATA")
    return records
  }
  return {
    resolveMx: async (n) => get(n, "MX"),
    resolve4: async (n) => get(n, "A"),
    resolve6: async (n) => get(n, "AAAA"),
    resolveTxt: async (n) => get(n, "TXT"),
  }
}

const GOOD = {
  "example.org": {
    MX: [
      { priority: 10, exchange: "alt1.aspmx.l.google.com." },
      { priority: 1, exchange: "aspmx.l.google.com." },
    ],
    A: ["104.21.1.1"],
    TXT: [["v=spf1 include:_spf.google.com ~all"], ["google-site-verification=abc"]],
  },
  "_dmarc.example.org": { TXT: [["v=DMARC1; p=quarantine; rua=mailto:d@example.org"]] },
  "aspmx.l.google.com": { A: ["142.250.4.26"], AAAA: ["2404:6800:4003::1a"] },
  "alt1.aspmx.l.google.com": { A: ["142.250.4.27"] },
}

const accepted = (extra = {}) => async ({ host }) => ({ host, outcome: "accepted", code: 250, response: "OK", stage: "rcpt-to", tls: true, catchAll: false, error: null, ...extra })
const outcome = (value, extra = {}) => async ({ host }) => ({ host, outcome: value, code: null, response: null, stage: "rcpt-to", tls: false, catchAll: null, error: null, ...extra })
const statusOf = (result, id) => result.checks.find((c) => c.id === id)?.status
const run = (email, zones, options = {}) => checkEmail(email, { resolver: fakeResolver(zones), probe: accepted(), port25: "open", ...options })

describe("checkEmail", () => {
  it("returns every check once, in order", async () => {
    const r = await run("jane@example.org", GOOD)
    assert.deepEqual(r.checks.map((c) => c.id), CHECKS.map(([id]) => id))
  })

  it("is valid when the mail server confirms a non catch-all mailbox", async () => {
    const r = await run("jane@example.org", GOOD)
    assert.equal(r.status, "valid")
    assert.equal(statusOf(r, "mailbox"), "pass")
    assert.equal(statusOf(r, "catch-all"), "pass")
    assert.equal(r.mailbox.outcome, "accepted")
    assert.equal(r.domain, "example.org")
  })

  it("sorts MX by preference, tries the best host first and identifies the provider", async () => {
    const hosts = []
    const r = await run("jane@example.org", GOOD, { probe: async (o) => (hosts.push(o.host), accepted()(o)) })
    assert.deepEqual(hosts, ["aspmx.l.google.com"])
    assert.deepEqual(r.checks.find((c) => c.id === "mx").details, ["1 aspmx.l.google.com", "10 alt1.aspmx.l.google.com"])
    assert.match(r.checks.find((c) => c.id === "provider").summary, /Google/)
  })

  it("is invalid when the mailbox is rejected", async () => {
    const r = await run("ghost@example.org", GOOD, { probe: outcome("rejected", { code: 550, response: "no such user" }) })
    assert.equal(r.status, "invalid")
    assert.equal(statusOf(r, "mailbox"), "fail")
    assert.equal(r.mailbox.code, 550)
  })

  it("is risky on a catch-all domain", async () => {
    const r = await run("a@example.org", GOOD, { probe: accepted({ catchAll: true }) })
    assert.equal(r.status, "risky")
    assert.equal(statusOf(r, "mailbox"), "warn")
    assert.equal(statusOf(r, "catch-all"), "warn")
  })

  it("is risky when the mailbox is full", async () => {
    const r = await run("a@example.org", GOOD, { probe: outcome("full", { code: 552 }) })
    assert.equal(r.status, "risky")
  })

  it("is unknown when the probe is inconclusive, and tries the next MX hosts", async () => {
    const hosts = []
    const r = await run("a@example.org", GOOD, { probe: async (o) => (hosts.push(o.host), outcome("temporary", { code: 450 })(o)) })
    assert.equal(r.status, "unknown")
    assert.equal(statusOf(r, "mailbox"), "skipped")
    assert.equal(hosts.length, 2)
    assert.equal(r.checks.find((c) => c.id === "mailbox").details.length, 2)
  })

  it("explains a refused sender address", async () => {
    const r = await run("a@example.org", GOOD, { probe: outcome("blocked", { stage: "mail-from", code: 553 }) })
    assert.equal(r.status, "unknown")
    assert.match(r.checks.find((c) => c.id === "mailbox").summary, /--from/)
  })

  it("is unknown when no mail server can be reached", async () => {
    const r = await run("a@example.org", GOOD, { probe: outcome("unreachable", { error: "refused" }) })
    assert.equal(r.status, "unknown")
    assert.match(r.checks.find((c) => c.id === "mailbox").summary, /doctor/)
  })

  it("skips the probe when port 25 is blocked, without calling it", async () => {
    let called = false
    const r = await run("a@example.org", GOOD, { port25: "blocked", probe: async () => ((called = true), accepted()({})) })
    assert.equal(called, false)
    assert.equal(r.status, "unknown")
    assert.match(r.checks.find((c) => c.id === "mailbox").summary, /port 25 is blocked/)
  })

  it("skips the probe with smtp: false", async () => {
    let called = false
    const r = await run("a@example.org", GOOD, { smtp: false, probe: async () => ((called = true), accepted()({})) })
    assert.equal(called, false)
    assert.equal(r.status, "unknown")
    assert.equal(r.mailbox.outcome, "not_probed")
  })

  it("fails a malformed address without any DNS lookups", async () => {
    const resolver = { resolveMx: () => assert.fail("DNS used"), resolve4: () => assert.fail(), resolve6: () => assert.fail(), resolveTxt: () => assert.fail() }
    const r = await checkEmail("not-an-email", { resolver })
    assert.equal(r.status, "invalid")
    assert.equal(r.domain, null)
    assert.equal(statusOf(r, "format"), "fail")
    assert.equal(r.checks.filter((c) => c.status === "skipped").length, CHECKS.length - 1)
  })

  it("fails a domain that doesn't exist and skips the probe", async () => {
    const r = await run("a@nope.example", {}, { probe: () => assert.fail("must not probe") })
    assert.equal(r.status, "invalid")
    assert.equal(statusOf(r, "domain"), "fail")
    assert.equal(statusOf(r, "mailbox"), "skipped")
  })

  it("fails a domain with a null MX", async () => {
    const r = await run("a@nomail.example", { "nomail.example": { MX: [{ priority: 0, exchange: "" }], A: ["1.2.3.4"] } })
    assert.equal(statusOf(r, "null-mx"), "fail")
    assert.equal(statusOf(r, "mx"), "skipped")
    assert.equal(r.status, "invalid")
  })

  it("warns and probes the domain itself when there is no MX but an A record", async () => {
    const hosts = []
    const r = await run("a@web.example", { "web.example": { A: ["1.2.3.4"] } }, { probe: async (o) => (hosts.push(o.host), accepted()(o)) })
    assert.equal(statusOf(r, "mx"), "warn")
    assert.deepEqual(hosts, ["web.example"])
  })

  it("fails when there are no MX and no address records", async () => {
    const r = await run("a@empty.example", { "empty.example": {} })
    assert.equal(statusOf(r, "mx"), "fail")
    assert.equal(r.status, "invalid")
  })

  it("fails when no mail server resolves", async () => {
    const r = await run("a@broken.example", { "broken.example": { MX: [{ priority: 10, exchange: "mx.broken.example" }] } })
    assert.equal(statusOf(r, "mx-hosts"), "fail")
    assert.equal(r.status, "invalid")
  })

  it("does not fail an address when DNS is unreachable", async () => {
    const r = await run("a@down.example", { "down.example": { down: true } })
    assert.equal(statusOf(r, "domain"), "warn")
    assert.equal(r.status, "risky")
  })

  it("warns about disposable domains, role accounts and typos", async () => {
    const zones = {
      "mailinator.com": { MX: [{ priority: 1, exchange: "mail.mailinator.com" }] },
      "mail.mailinator.com": { A: ["1.1.1.1"] },
      "gmial.com": { MX: [{ priority: 1, exchange: "mx.gmial.com" }] },
      "mx.gmial.com": { A: ["2.2.2.2"] },
    }
    assert.equal(statusOf(await run("x@mailinator.com", zones), "disposable"), "warn")
    assert.equal(statusOf(await run("support@example.org", GOOD), "role"), "warn")
    const typo = await run("jane@gmial.com", zones)
    assert.equal(statusOf(typo, "typo"), "warn")
    assert.equal(typo.suggestion, "jane@gmail.com")
    assert.equal(typo.status, "risky")
  })

  it("treats SPF, DMARC and a free provider as information only", async () => {
    const zones = { "gmail.com": { MX: [{ priority: 5, exchange: "gmail-smtp-in.l.google.com" }] }, "gmail-smtp-in.l.google.com": { A: ["142.250.4.26"] } }
    const r = await run("someone@gmail.com", zones)
    assert.equal(statusOf(r, "free"), "info")
    assert.equal(statusOf(r, "spf"), "info")
    assert.equal(statusOf(r, "dmarc"), "info")
    assert.equal(r.status, "valid")
  })

  it("reports a reason, the duration and a timestamp", async () => {
    let t = 1_000
    const r = await run("ghost@example.org", GOOD, { probe: outcome("rejected", { code: 550 }), now: () => (t += 50) })
    assert.match(r.reason, /doesn't exist/)
    assert.equal(r.durationMs, 50)
    assert.match(r.checkedAt, /^\d{4}-\d\d-\d\dT/)
  })
})

describe("verdictOf", () => {
  const c = (id, status) => ({ id, status })
  it("ranks fail over warn over a confirmed mailbox", () => {
    assert.equal(verdictOf([c("a", "fail"), c("b", "warn"), c("mailbox", "pass")]), "invalid")
    assert.equal(verdictOf([c("b", "warn"), c("mailbox", "pass")]), "risky")
    assert.equal(verdictOf([c("a", "info"), c("mailbox", "pass")]), "valid")
    assert.equal(verdictOf([c("a", "pass"), c("mailbox", "skipped")]), "unknown")
  })
})
