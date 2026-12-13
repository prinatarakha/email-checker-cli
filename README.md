# email-checker-cli

Verify an email address from your terminal, **including whether the mailbox exists**.

It runs 15 checks (format, typos, disposable and role addresses, DNS, MX, SPF, DMARC, …) and then does what
most free checkers can't: it opens an SMTP connection to the recipient's mail server and asks whether it would
accept the address. **No email is ever sent** (the conversation stops before `DATA`). Every inquiry is saved to a
local SQLite database, so you keep a history and the latest status of every address.

- Zero dependencies: Node's built-in `node:sqlite`, `node:dns` and `node:net` only
- Detects catch-all domains by also probing a random address
- Tells you when your network blocks port 25 (`email-checker doctor`) instead of silently guessing
- Colour terminal output, `--json` for scripts, CSV/JSON export from the database

> Created by [Rakha](https://rakha.id).

```
$ email-checker no-such-person-8271@gmail.com
✖ Invalid  no-such-person-8271@gmail.com
  The mail server says this mailbox doesn't exist (550).
  1 failed · 11 passed · 2 info · 1 skipped · 2103 ms

ADDRESS
  ✔ Format           Written correctly, with an allowed set of characters.
  ✔ Length           Within the RFC 5321 size limits.
  ✔ Typo             No common domain typo detected.
  ✔ Role account     Looks like a personal address, not a role inbox.
  ℹ Business domain  A free webmail provider, not an organisation's own domain.
  ✔ Disposable       Not a known disposable email service.

DOMAIN
  ✔ Domain           gmail.com exists in DNS.
  ✔ MX records       5 MX records found.
  ✔ Null MX          No null MX record: the domain doesn't refuse email.
  ✔ Mail servers     Every mail server resolves to an IP address.
  ℹ Provider         Mail is handled by Google Workspace / Gmail.
  ✔ SPF              The domain publishes an SPF record.
  ✔ DMARC            DMARC policy is "none".

MAILBOX
  ✖ Mailbox          The mail server says this mailbox doesn't exist (550).
    gmail-smtp-in.l.google.com → rejected 550 5.1.1 The email account that you tried to reach does not exist. …
  – Catch-all        Skipped: the mailbox wasn't confirmed, so there is nothing to compare.
```

## Use it with your AI agent

Don't want to read docs? Give your AI agent (Claude, ChatGPT, Cursor, Codex, …) this file and tell it what to
check. It installs the tool, tests your network and runs the checks for you:

[`SKILL.md`](SKILL.md) · raw link: `https://raw.githubusercontent.com/prinatarakha/email-checker-cli/main/SKILL.md`

> Install this and check whether jane@example.com is a real email.

For Claude Code, copy it in as a skill: `mkdir -p ~/.claude/skills/email-checker && curl -fsSL https://raw.githubusercontent.com/prinatarakha/email-checker-cli/main/SKILL.md -o ~/.claude/skills/email-checker/SKILL.md`

The agent has to be able to run commands on your computer, because the mailbox check must run from your own network.

## Requirements

- Node.js **22.13 or newer** (for `node:sqlite` without flags)
- For the mailbox probe: a network that allows **outbound port 25** (see [Port 25](#port-25))

## Install

```bash
git clone https://github.com/prinatarakha/email-checker-cli.git
cd email-checker-cli
npm link            # puts `email-checker` on your PATH (or run `node bin/email-checker.js`)
```

Or run it without installing anything: `npx -y github:prinatarakha/email-checker-cli jane@example.com`

## Usage

```bash
email-checker someone@example.com              # one address
email-checker a@x.com b@y.com c@z.com          # several
email-checker bulk list.txt                    # one address per line (CSV: first column), "-" reads stdin
email-checker someone@example.com --no-smtp    # DNS and address checks only, no mailbox probe
email-checker someone@example.com --json       # one JSON object per line
email-checker someone@example.com -v           # show every check's details

email-checker doctor                           # can this machine reach mail servers on port 25?
email-checker history                          # past inquiries, newest first
email-checker history someone@example.com      # ...for one address
email-checker status someone@example.com       # its latest saved status
email-checker show 12                          # one saved inquiry, in full
email-checker stats                            # totals and breakdowns
email-checker export > inquiries.csv           # also: --format json, --latest, --status valid
```

`email-checker --help` lists every option.

### Verdicts

| Status    | Meaning                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------- |
| `valid`   | The recipient's mail server confirmed the mailbox exists, and nothing looks off.                          |
| `invalid` | It can't receive mail: bad format, no such domain, null MX, no mail server, or the mailbox was rejected.  |
| `risky`   | It probably receives mail, but with a catch: catch-all domain, full mailbox, disposable, role, typo.      |
| `unknown` | The mailbox couldn't be confirmed: greylisting, the server refused the probe, or port 25 isn't reachable. |

Exit codes: `0` every address valid, `1` at least one invalid, `2` none invalid but some risky or unknown,
`64` usage error. Handy for scripts: `email-checker "$EMAIL" --no-save || echo "don't send"`.

### How the mailbox probe works

1. Resolve the domain's MX records and pick the best mail server (up to three are tried).
2. Connect on port 25, `EHLO`, upgrade with `STARTTLS` when offered, `MAIL FROM:<you>`.
3. `RCPT TO:<address>`: the server's answer is the verdict (`250` accepts, `550 5.1.1` means no such user).
4. If it was accepted, also ask about a random address at the same domain. If that is accepted too, the server
   accepts everything (**catch-all**) and the first answer proves nothing, so the result is `risky`.
5. `QUIT`. Nothing is delivered.

Replies are classified as accepted, rejected, full, temporary (greylisting), blocked (the server refused _us_:
IP reputation or policy) or unverifiable. Only the first two settle the question; the rest become `unknown`
or `risky` with the server's own words in the details.

## Port 25

Home ISPs and most cloud providers (AWS, GCP, Azure, DigitalOcean, …) block outbound port 25, and the mailbox
probe needs it. Check your network:

```
$ email-checker doctor
⚠ Partly open  Port 25 works for 1/3 providers. The others refused or timed out.

  ✔ Google     gmail-smtp-in.l.google.com:25     248 ms  220 mx.google.com ESMTP … - gsmtp
  ✖ Microsoft  outlook-com.olc.protection.outlook.com:25   connecting to … timed out
  ✖ Yahoo      mta5.am0.yahoodns.net:25                    connecting to … timed out
```

| `doctor` says | What it means                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------- |
| Open          | Every provider answered with its own greeting. Mailbox probes will work.                                  |
| Partly open   | Some providers refuse unknown or residential IPs (Microsoft often does). Their domains come back `unknown`. |
| Intercepted   | Something on your network answers port 25 with its own banner. Don't trust probe results from here.       |
| Blocked       | Nothing answered. Try a mobile hotspot, or run the CLI on a VPS that allows port 25.                      |

`check` and `bulk` run this test once before probing. On a blocked network they skip the probe straight away
(with a warning) instead of waiting for a timeout on every address; `--no-preflight` turns that off.
`doctor` exits `0` when open, `1` when blocked, `2` otherwise.

## Getting good answers: `--helo` and `--from`

Mail servers judge the machine that is asking. For the best results run from a host with a real domain and set:

```bash
export EMAIL_CHECKER_HELO=mail.yourdomain.com   # what we say in EHLO (ideally matches your IP's reverse DNS)
export EMAIL_CHECKER_FROM=postmaster@yourdomain.com   # a sender on a domain that exists
```

or pass `--helo` / `--from`. With the defaults (`localhost` and `postmaster@<hostname>`) some servers refuse the
sender, and the result says so (`The server refused the sender address. Set --from…`).

## The database

Every `check` and `bulk` run is saved (turn off with `--no-save`) to
`~/.email-checker/inquiries.db`, or wherever `--db <file>` / `EMAIL_CHECKER_DB` points. It's a plain SQLite file,
so you can also query it directly:

```sql
-- inquiries: one row per check, never overwritten
--   id, email, domain, status, reason, suggestion, mailbox_status, smtp_code, smtp_response,
--   mx_host, catch_all, duration_ms, result_json (the full report), created_at (UTC, ISO 8601)
-- latest_status: a view with the newest inquiry per address

SELECT status, COUNT(*) FROM latest_status GROUP BY status;
SELECT email, smtp_response FROM inquiries WHERE mailbox_status = 'rejected' ORDER BY id DESC;
```

`--max-age <hours>` reuses a saved result instead of probing the same address again. That is kinder to the
servers you ask, and it's faster. `unknown` results are never reused.

## Using it responsibly

- Probing is a normal SMTP conversation, but mail servers log it. Large or fast runs from one IP get
  blocklisted, which then makes every later check `unknown`. Bulk mode pauses between probes (`--delay`).
- Only check addresses you have a legitimate reason to check, and respect the privacy rules that apply to you.
- A server that accepts a recipient hasn't promised the _person_ reads it. `valid` means "the mail server says
  the mailbox exists", nothing more.
- STARTTLS certificates are not verified: nothing secret is sent on these connections.

## Development

```bash
npm test      # 100+ tests, no network needed: SMTP behaviour is tested against a scriptable fake server
```

```
bin/email-checker.js   entry point
src/cli.js             commands and options
src/checker.js         runs the 15 checks and decides the verdict
src/smtp.js            SMTP session, reply classification, mailbox probe
src/port25.js          the port 25 diagnostic
src/db.js              SQLite schema and queries
src/address.js, dns.js, lists.js, render.js
```

This is the standalone, local version of the [Email Checker](https://tools.rakha.id/email-checker) tool on
tools.rakha.id, which can't do the mailbox step because Cloudflare Workers can't open port 25.

## Credits

Created by **[Rakha](https://rakha.id)** ([@prinatarakha](https://github.com/prinatarakha)).

## License

MIT
