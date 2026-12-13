import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { editDistance, isDisposable, isFreeProvider, isRoleAccount, lengthProblems, parseAddress, suggestDomain } from "../src/address.js"

const parsed = (input) => {
  const result = parseAddress(input)
  assert.ok(result.ok, result.reason)
  return result.address
}

describe("parseAddress", () => {
  for (const input of ["jane@example.org", "first.last+tag@example.co.id", "o'brien@example.com", "x@sub.domain.example", "user@xn--bcher-kva.example"]) {
    it(`accepts ${input}`, () => assert.equal(parseAddress(input).ok, true))
  }

  it("lower-cases the domain, keeps the local part, trims and drops a trailing dot", () => {
    assert.deepEqual(parsed("  Jane@Example.COM. "), {
      email: "Jane@example.com",
      local: "Jane",
      domain: "example.com",
      asciiDomain: "example.com",
    })
  })

  it("converts Unicode domains to punycode", () => {
    assert.equal(parsed("hi@bücher.example").asciiDomain, "xn--bcher-kva.example")
  })

  const rejected = [
    ["plainaddress", "missing an @"],
    ["a@b@c.com", "more than one @"],
    ["@example.com", "Nothing comes before"],
    ["user@", "Nothing comes after"],
    ["us er@example.com", "Spaces"],
    ["user..name@example.com", "Dots can't"],
    [".user@example.com", "Dots can't"],
    ["user.@example.com", "Dots can't"],
    ['"quoted"@example.com', "Quoted"],
    ["user()@example.com", "characters that aren't allowed"],
    ["user@[192.168.0.1]", "IP address"],
    ["user@localhost", "needs a dot"],
    ["user@-example.com", "invalid label"],
    ["user@exa_mple.com", "invalid label"],
    ["user@example.c", "TLD"],
    ["user@example.123", "valid host"],
    ["user@example.com/path", "valid host"],
    ["user@example.com:25", "valid host"],
  ]
  for (const [input, reason] of rejected) {
    it(`rejects ${input}`, () => {
      const result = parseAddress(input)
      assert.equal(result.ok, false)
      assert.match(result.reason, new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    })
  }
})

describe("lengthProblems", () => {
  it("passes normal addresses", () => assert.deepEqual(lengthProblems(parsed("jane@example.org")), []))
  it("flags a local part over 64 characters", () => assert.match(lengthProblems(parsed(`${"a".repeat(65)}@example.com`))[0], /max 64/))
  it("flags an address over 254 characters", () => {
    const domain = `${Array.from({ length: 4 }, () => "d".repeat(60)).join(".")}.com`
    assert.match(lengthProblems(parsed(`${"a".repeat(10)}@${domain}`)).join(" "), /max 254/)
  })
})

describe("classification", () => {
  it("knows free providers", () => {
    assert.equal(isFreeProvider("gmail.com"), true)
    assert.equal(isFreeProvider("example.org"), false)
  })
  it("matches disposable domains and their subdomains", () => {
    assert.equal(isDisposable("mailinator.com"), true)
    assert.equal(isDisposable("abc.mailinator.com"), true)
    assert.equal(isDisposable("notmailinator.com"), false)
  })
  it("detects role accounts, ignoring tags and separators", () => {
    assert.equal(isRoleAccount("support"), true)
    assert.equal(isRoleAccount("Support+billing"), true)
    assert.equal(isRoleAccount("no.reply"), true)
    assert.equal(isRoleAccount("jane"), false)
  })
})

describe("typos", () => {
  it("computes edit distance with transpositions", () => {
    assert.equal(editDistance("gmail.com", "gmail.com"), 0)
    assert.equal(editDistance("gmial.com", "gmail.com"), 1)
    assert.equal(editDistance("kitten", "sitting"), 3)
    assert.equal(editDistance("a", "abcdef", 2), 3)
  })
  const typos = [
    ["gmial.com", "gmail.com"],
    ["gmail.con", "gmail.com"],
    ["gmial.con", "gmail.com"],
    ["hotmial.com", "hotmail.com"],
    ["yahooo.com", "yahoo.com"],
    ["outlok.com", "outlook.com"],
  ]
  for (const [domain, expected] of typos) it(`suggests ${domain} → ${expected}`, () => assert.equal(suggestDomain(domain), expected))
  for (const domain of ["gmail.com", "mail.com", "example.org", "example.com", "me.com"]) {
    it(`leaves ${domain} alone`, () => assert.equal(suggestDomain(domain), null))
  }
})
