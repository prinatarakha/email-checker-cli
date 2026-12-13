import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { openDb } from "../src/db.js"

const result = (over = {}) => ({
  email: "a@example.com",
  domain: "example.com",
  status: "valid",
  reason: "ok",
  suggestion: null,
  checks: [{ id: "mailbox", status: "pass" }],
  mailbox: { outcome: "accepted", code: 250, response: "OK", host: "mx.example.com", catchAll: false, tls: true },
  durationMs: 120,
  checkedAt: "2026-01-01T00:00:00.000Z",
  ...over,
})

describe("database", () => {
  it("stores an inquiry and reads it back with the full result", () => {
    const db = openDb(":memory:")
    const id = db.insert(result())
    const row = db.get(id)
    assert.equal(row.email, "a@example.com")
    assert.equal(row.status, "valid")
    assert.equal(row.mailbox_status, "accepted")
    assert.equal(row.smtp_code, 250)
    assert.equal(row.catch_all, 0)
    assert.deepEqual(row.result.checks, [{ id: "mailbox", status: "pass" }])
    assert.equal(db.get(999), null)
  })

  it("keeps every inquiry (history) and exposes the newest as the latest status", () => {
    const db = openDb(":memory:")
    db.insert(result({ status: "unknown", mailbox: { ...result().mailbox, outcome: "temporary", code: 450, catchAll: null } }))
    db.insert(result({ status: "valid", checkedAt: "2026-01-02T00:00:00.000Z" }))
    assert.equal(db.history({ email: "A@EXAMPLE.COM" }).length, 2)
    assert.equal(db.latest("a@Example.com").status, "valid")
    assert.equal(db.all({ latestOnly: true }).length, 1)
    assert.equal(db.all().length, 2)
  })

  it("filters history by status and limit, newest first", () => {
    const db = openDb(":memory:")
    for (const [email, status] of [["a@x.co", "valid"], ["b@x.co", "invalid"], ["c@x.co", "valid"]]) db.insert(result({ email, status }))
    assert.deepEqual(db.history({ status: "valid" }).map((r) => r.email), ["c@x.co", "a@x.co"])
    assert.equal(db.history({ limit: 1 })[0].email, "c@x.co")
    assert.equal(db.latest("nobody@x.co"), null)
  })

  it("rejects an unknown status", () => {
    const db = openDb(":memory:")
    assert.throws(() => db.insert(result({ status: "great" })), /CHECK constraint/)
  })

  it("stores null for a domain-less (malformed) address and for an untested catch-all", () => {
    const db = openDb(":memory:")
    const id = db.insert(result({ email: "nope", domain: null, mailbox: { outcome: "not_probed", code: null, response: null, host: null, catchAll: null, tls: false } }))
    const row = db.get(id)
    assert.equal(row.domain, null)
    assert.equal(row.catch_all, null)
  })

  it("summarises totals, latest statuses, outcomes and top domains", () => {
    const db = openDb(":memory:")
    db.insert(result({ email: "a@x.co", domain: "x.co", status: "unknown" }))
    db.insert(result({ email: "a@x.co", domain: "x.co", status: "valid" }))
    db.insert(result({ email: "b@y.co", domain: "y.co", status: "invalid", mailbox: { ...result().mailbox, outcome: "rejected" } }))
    const stats = db.stats()
    assert.equal(stats.inquiries, 3)
    assert.equal(stats.addresses, 2)
    assert.deepEqual(stats.byStatus, { valid: 1, invalid: 1 })
    assert.equal(stats.byMailbox.accepted, 2)
    assert.equal(stats.topDomains[0].domain, "x.co")
  })

  it("persists to a file and reopens with the data intact", () => {
    const dir = mkdtempSync(join(tmpdir(), "email-checker-"))
    try {
      const path = join(dir, "nested", "t.db")
      const first = openDb(path)
      first.insert(result())
      first.close()
      const second = openDb(path)
      assert.equal(second.stats().inquiries, 1)
      second.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
