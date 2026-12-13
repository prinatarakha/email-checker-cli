import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, describe, it } from "node:test"
import { main, parseEmailList } from "../src/cli.js"
import { openDb } from "../src/db.js"

let dir
let dbPath
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "email-checker-cli-"))
  dbPath = join(dir, "t.db")
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

/** Runs the CLI in-process and captures what it wrote. */
async function run(...args) {
  let stdout = ""
  let stderr = ""
  const code = await main([...args, "--db", dbPath, "--no-color"], {
    stdout: { write: (s) => (stdout += s), isTTY: false },
    stderr: { write: (s) => (stderr += s), isTTY: false },
  })
  return { code, stdout, stderr }
}

describe("parseEmailList", () => {
  it("skips blanks, comments and an 'email' header, and reads CSV column one", () => {
    assert.deepEqual(parseEmailList('Email\n\n# note\na@x.co\n"b@x.co",Bob\r\n  c@x.co  \n'), ["a@x.co", "b@x.co", "c@x.co"])
  })
})

describe("cli", () => {
  it("prints help with no arguments", async () => {
    const r = await run()
    assert.equal(r.code, 0)
    assert.match(r.stdout, /USAGE/)
    assert.match(r.stdout, /doctor/)
  })

  it("rejects unknown options with exit code 64", async () => {
    const r = await run("--bogus")
    assert.equal(r.code, 64)
    assert.match(r.stderr, /Unknown option/i)
  })

  it("checks an address, saves it, and lists it in history", async () => {
    const check = await run("not-an-email", "--no-smtp")
    assert.equal(check.code, 1)
    assert.match(check.stdout, /Invalid/)
    assert.match(check.stdout, /missing an @/)

    const history = await run("history")
    assert.match(history.stdout, /not-an-email/)
    assert.match(history.stdout, /invalid/)

    const status = await run("status", "not-an-email")
    assert.equal(status.code, 1)
    assert.match(status.stdout, /Invalid/)
  })

  it("emits one JSON object per line with --json", async () => {
    const r = await run("bad one", "no-at-sign", "--no-smtp", "--json")
    const lines = r.stdout.trim().split("\n").map((l) => JSON.parse(l))
    assert.equal(lines.length, 2)
    assert.equal(lines[0].status, "invalid")
    assert.equal(lines[0].cached, false)
  })

  it("does not write to the database with --no-save", async () => {
    await run("nope", "--no-smtp", "--no-save")
    const db = openDb(dbPath)
    assert.equal(db.stats().inquiries, 0)
    db.close()
  })

  it("reuses a recent saved result with --max-age", async () => {
    await run("nope", "--no-smtp")
    const again = await run("nope", "--no-smtp", "--max-age", "1", "--json")
    assert.equal(JSON.parse(again.stdout).cached, true)
    const db = openDb(dbPath)
    assert.equal(db.stats().inquiries, 1)
    db.close()
  })

  it("checks a list file in bulk mode and summarises", async () => {
    const file = join(dir, "list.txt")
    writeFileSync(file, "email\none\ntwo@\n")
    const r = await run("bulk", file, "--no-smtp")
    assert.equal(r.code, 1)
    assert.match(r.stdout, /2 checked · 0 valid · 0 risky · 2 invalid/)
  })

  it("shows stats, one inquiry and exports CSV and JSON", async () => {
    await run("nope", "--no-smtp")
    assert.match((await run("stats")).stdout, /Inquiries\s+1/)
    assert.match((await run("show", "1")).stdout, /Invalid/)
    assert.equal((await run("show", "99")).code, 1)
    assert.equal((await run("show", "abc")).code, 64)

    const csv = (await run("export")).stdout.trim().split("\n")
    assert.match(csv[0], /^id,created_at,email/)
    assert.match(csv[1], /nope/)
    const json = JSON.parse((await run("export", "--format", "json")).stdout)
    assert.equal(json[0].result.email, "nope")
    assert.equal((await run("export", "--status", "valid")).stdout.trim().split("\n").length, 1)
    assert.equal((await run("export", "--status", "bogus")).code, 64)
  })

  it("reports an unknown status as a usage error", async () => {
    assert.equal((await run("status")).code, 64)
    assert.equal((await run("bulk")).code, 64)
  })
})
