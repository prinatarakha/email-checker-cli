import { promises as dns } from "node:dns"

/**
 * @typedef {{ priority: number, exchange: string }} MxRecord
 * A resolver is any object with these methods, so tests can pass a fake. Each method resolves to an
 * array (possibly empty) and rejects with a Node DNS error (`code` = ENOTFOUND, ENODATA, ETIMEOUT, ...).
 * @typedef {{
 *   resolveMx(name: string): Promise<MxRecord[]>,
 *   resolve4(name: string): Promise<string[]>,
 *   resolve6(name: string): Promise<string[]>,
 *   resolveTxt(name: string): Promise<string[][]>,
 * }} Resolver
 */

/** The system resolver (node:dns), with a hard timeout so one dead server can't hang a check. */
export function createResolver({ timeoutMs = 5000 } = {}) {
  const r = new dns.Resolver({ timeout: timeoutMs, tries: 2 })
  return {
    resolveMx: (name) => r.resolveMx(name),
    resolve4: (name) => r.resolve4(name),
    resolve6: (name) => r.resolve6(name),
    resolveTxt: (name) => r.resolveTxt(name),
  }
}

/** The domain does not exist at all. */
export const isNxDomain = (error) => error?.code === "ENOTFOUND"
/** The name exists but has no records of this type. */
export const isNoData = (error) => error?.code === "ENODATA"

/**
 * Runs a lookup and folds the outcome into one of:
 *  - `{ state: "ok", records }`   records found
 *  - `{ state: "empty" }`         NOERROR but no records of this type (or ENODATA)
 *  - `{ state: "nxdomain" }`      the name doesn't exist
 *  - `{ state: "failed", error }` the lookup itself failed (timeout, SERVFAIL, refused)
 */
export async function lookup(fn) {
  try {
    const records = await fn()
    return records.length > 0 ? { state: "ok", records } : { state: "empty" }
  } catch (error) {
    if (isNxDomain(error)) return { state: "nxdomain" }
    if (isNoData(error)) return { state: "empty" }
    return { state: "failed", error }
  }
}

/** TXT records arrive as chunk arrays; join each into one string. */
export const joinTxt = (records) => records.map((chunks) => chunks.join(""))
