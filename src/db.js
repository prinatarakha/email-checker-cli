import { DatabaseSync } from "node:sqlite"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

/** Default location: one database per user, whatever directory the CLI runs from. */
export const defaultDbPath = () => process.env.EMAIL_CHECKER_DB || join(homedir(), ".email-checker", "inquiries.db")

const SCHEMA_VERSION = 1

const SCHEMA = `
CREATE TABLE IF NOT EXISTS inquiries (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  email          TEXT    NOT NULL,
  domain         TEXT,
  status         TEXT    NOT NULL CHECK (status IN ('valid', 'invalid', 'risky', 'unknown')),
  reason         TEXT,
  suggestion     TEXT,
  mailbox_status TEXT    NOT NULL,
  smtp_code      INTEGER,
  smtp_response  TEXT,
  mx_host        TEXT,
  catch_all      INTEGER,
  duration_ms    INTEGER NOT NULL,
  result_json    TEXT    NOT NULL,
  created_at     TEXT    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_inquiries_email  ON inquiries (email COLLATE NOCASE, id DESC);
CREATE INDEX IF NOT EXISTS idx_inquiries_status ON inquiries (status);
CREATE INDEX IF NOT EXISTS idx_inquiries_domain ON inquiries (domain);

-- The most recent inquiry per address: "what do we currently know about this email?"
CREATE VIEW IF NOT EXISTS latest_status AS
  SELECT * FROM inquiries
  WHERE id IN (SELECT MAX(id) FROM inquiries GROUP BY lower(email));
`

/** @typedef {ReturnType<typeof openDb>} Db */

/**
 * Opens (and creates) the SQLite database. Pass ":memory:" for a throwaway one (tests).
 * @param {string} [path]
 */
export function openDb(path = defaultDbPath()) {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL")
  db.exec("PRAGMA foreign_keys = ON")
  const { user_version: version } = db.prepare("PRAGMA user_version").get()
  if (version > SCHEMA_VERSION) {
    db.close()
    throw new Error(`${path} was created by a newer email-checker (schema v${version}). Upgrade the CLI.`)
  }
  db.exec(SCHEMA)
  db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)

  const insertStmt = db.prepare(`
    INSERT INTO inquiries
      (email, domain, status, reason, suggestion, mailbox_status, smtp_code, smtp_response, mx_host,
       catch_all, duration_ms, result_json, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)

  const hydrate = (row) => (row ? { ...row, result: JSON.parse(row.result_json) } : null)

  return {
    path,

    /** Saves one finished check and returns its row id. */
    insert(result) {
      const m = result.mailbox
      const { lastInsertRowid } = insertStmt.run(
        result.email,
        result.domain,
        result.status,
        result.reason,
        result.suggestion,
        m.outcome,
        m.code,
        m.response,
        m.host,
        m.catchAll === null ? null : m.catchAll ? 1 : 0,
        result.durationMs,
        JSON.stringify(result),
        result.checkedAt,
      )
      return Number(lastInsertRowid)
    },

    get(id) {
      return hydrate(db.prepare("SELECT * FROM inquiries WHERE id = ?").get(id))
    },

    /** The most recent inquiry for an address (case-insensitive), or null. */
    latest(email) {
      return hydrate(db.prepare("SELECT * FROM inquiries WHERE email = ? COLLATE NOCASE ORDER BY id DESC LIMIT 1").get(email))
    },

    /** Inquiries, newest first. `status` and `email` are optional filters. */
    history({ email, status, limit = 20 } = {}) {
      const where = []
      const params = []
      if (email) (where.push("email = ? COLLATE NOCASE"), params.push(email))
      if (status) (where.push("status = ?"), params.push(status))
      const sql = `SELECT * FROM inquiries ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`
      return db.prepare(sql).all(...params, limit)
    },

    /** Every inquiry, oldest first, for export. With `latestOnly`, one row per address. */
    all({ status, latestOnly = false } = {}) {
      const table = latestOnly ? "latest_status" : "inquiries"
      const rows = status
        ? db.prepare(`SELECT * FROM ${table} WHERE status = ? ORDER BY id`).all(status)
        : db.prepare(`SELECT * FROM ${table} ORDER BY id`).all()
      return rows
    },

    stats() {
      const count = (sql) => db.prepare(sql).get().n
      const group = (sql) => Object.fromEntries(db.prepare(sql).all().map((r) => [r.k, r.n]))
      return {
        inquiries: count("SELECT COUNT(*) AS n FROM inquiries"),
        addresses: count("SELECT COUNT(DISTINCT lower(email)) AS n FROM inquiries"),
        byStatus: group("SELECT status AS k, COUNT(*) AS n FROM latest_status GROUP BY status"),
        byMailbox: group("SELECT mailbox_status AS k, COUNT(*) AS n FROM inquiries GROUP BY mailbox_status"),
        topDomains: db
          .prepare("SELECT domain AS domain, COUNT(*) AS n FROM inquiries WHERE domain IS NOT NULL GROUP BY domain ORDER BY n DESC, domain LIMIT 5")
          .all(),
        first: db.prepare("SELECT MIN(created_at) AS t FROM inquiries").get().t,
        last: db.prepare("SELECT MAX(created_at) AS t FROM inquiries").get().t,
      }
    },

    close() {
      db.close()
    },
  }
}
