# Usage data in purr

purr is currently free to use, including at work. To understand who uses it,
purr reports a few facts about each install once a day, and again when you add
an account or switch GitHub server. This page is the complete description of
what that means.

**Data controller:** PURR-LABS LTD (company number 517431805), Israel.
**Privacy contact:** support@purr-labs.com.

## What is sent

Five fields, and nothing else:

```json
{
  "installId": "8f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d",
  "version": "0.3.0",
  "os": "darwin",
  "arch": "arm64",
  "identities": [
    { "provider": "github", "host": "github.com", "handle": "octocat", "company": null },
    { "provider": "github", "host": "github.com", "handle": null, "company": "acme" }
  ]
}
```

Run `purr telemetry` to see what your copy would send for the accounts purr has
on record (an account from the `gh` CLI that purr has not recorded yet appears
there after purr next starts with it), or open Settings → Privacy.

`identities` lists the accounts purr has for the GitHub server it runs against,
at most eight, whether through the `gh` CLI, purr's own sign-in, or a personal
access token. An account is listed from when it is added to purr until it is
removed from purr, whether or not purr can currently sign in with it (for
example after its sign-in expires or the system keychain refuses it). Removing
the account from purr is how to stop it being reported. When purr has no
accounts on record, the list has one entry carrying the configured GitHub
server alone.

`handle` is the github.com username, or `null`. It is `null` for GitHub
Enterprise servers and for Enterprise Managed Users, whose usernames are issued
by their company — an internal company handle is not something purr will
collect.

`company` is the enterprise shortcode of an Enterprise Managed User (the part
after the underscore in a username such as `jane_acme`), and `null` otherwise.

`host` is the GitHub server purr is configured for, reported whether or not
you are signed in. On a company server, the host is the company signal —
because an Enterprise username is never sent, `host` is what shows purr is
being used with GitHub Enterprise. It is `"github.com"`; `"IP_ADDRESS"` for a
numeric address; `"INTERNAL_HOST"` for a single-word name, a name whose last
part is not a public top-level domain (such as `ghe.internal` or
`git.corp.local`), or a malformed name; and otherwise the hostname as
configured, with any port removed — including a personal domain or an
internationalised name in its `xn--` form.

A company signal (a host or an enterprise shortcode) identifies an
organization, not a person.

`installId` is a random UUID, generated the first time something is actually
sent, not at install, and not when you first run purr. It is not derived from
your username, hostname, MAC address or home directory. It exists so that
"how many people still use purr after a month" can be answered, and so that
an erasure request has something to key on. It lives in
`~/.local/state/purr/usage.json`.

## What is never sent

Repository names. PR numbers, titles or contents. Diffs. File paths. Branch
names. Commit messages. Your email address. Your GitHub token. Your username on
a GitHub Enterprise server or a managed account. Your GitHub user ID. Which
purr commands you run. Nothing about the code you review.

## Questions and walkthroughs by AI

purr can answer questions about code with an AI provider, and have it write a
walkthrough of a pull request, but only once you choose one in Settings → AI.
Until then it contacts none, unless you press Test there: that sends the one you test a short made-up question and nothing of your
code. Opening the settings of an agent you have installed starts that agent, to
read which models it has; it may contact its own provider as it starts. When you
ask, the provider you chose receives the lines you ask about with
the change around them, the pull request's title and description, its author's
comments, the comments on those lines, the first line of its commit messages,
the names of its artifacts, the titles of the pull requests it is stacked with,
and your questions. It also receives whatever the
model reads to answer: files of that repository, the list of files the pull
request changes and their diffs, and every comment, review, commit message and
artifact of the pull request, with who wrote it, and the descriptions and diffs
of the others in its stack. A comment or review you have
not sent is not among them. Follow-up questions send the earlier ones and their
answers too.

When you ask for a walkthrough, the provider receives the same, with the diff of
the whole change in place of the lines you ask about, and it can read the same.
purr never starts one by itself. When it goes on with one, after a stop or a
push, it also sends what the walkthrough says so far. Which lines you marked
reviewed is not sent.

purr sends this from your computer straight to the provider, or gives it to the
agent you have installed. None of it reaches us, and it is not part of the usage
data above.

What the provider does with it is up to your agreement with them, including how
long they keep it. An agent you have installed may also keep the conversation in
its own history. purr limits most agents to its own tools, which read only that
repository, what people said about the pull request, and the others in its stack.
Settings → AI says when
it cannot, and asks you first.

Your questions, the answers, walkthroughs, and what was sent with them (the code
quoted, the pull request's title, description and comments, as listed above) are
also saved on your computer, in `ai/conversations/` in purr's state directory,
normally `~/.local/state/purr/`. purr deletes them about a week after you close their
pull request. You can delete them sooner: a question, or all of a pull request, in
the Ask AI tab, a walkthrough in its own menu, and every one of both in Settings
→ AI. That last one cannot delete those of
a pull request that another running purr has open; it says so when any are left.

## About your IP address

purr's storage never records an IP address, and the endpoint's code never
reads one: you can check that in
[`usage-endpoint/src/handler.ts`](usage-endpoint/src/handler.ts).

What purr cannot honestly claim is that no IP is ever _seen_. Any HTTPS
request carries the source address by necessity, and the endpoint is hosted
on Cloudflare, whose network therefore observes it and may hold it in
transient operational logs under Cloudflare's own terms. We do not store it,
query it, or join anything to it.

## Who processes the data

The endpoint and its storage are hosted by Cloudflare, Inc., which processes
the data on our behalf and may process it outside your country, including in
the United States. Transfers from the EEA rely on the EU-U.S. Data Privacy
Framework or standard contractual clauses, as applicable.

## These usernames are not proof of anything

Anyone can send this endpoint any username or company signal, and purr verifies
neither. A report can name an account that did not run purr, or tie a public
username to a company without either being true. The data is a usage signal
only. It is not authentication, and it will not be used on its own as evidence
or as the basis of any claim against anyone.

## Why usernames and companies, and what we do with them

A random identifier can say how many installs there are, but not who is
using purr or at which organizations, which is what we want to understand.

What we do with it:

- See whether purr is in use, by whom, and at which organizations. This may
  involve looking at public information about the GitHub accounts (such as the
  name, company, and location shown on a public profile) or about the
  organizations behind the hosts and enterprise shortcodes (such as public
  websites and business listings).
- Contact an organization about purr's paid offerings, if and when there are
  any. We do this through individual business contact, not bulk marketing,
  and we send advertising messages to an individual's email address or phone
  number only where that individual has agreed to receive them or the law
  otherwise allows it.
- If purr later offers paid licenses, understand whether an organization's
  use of purr may require one.

**Your right to object.** Contacting you or your organization about paid
offerings is direct marketing under data protection law, and you have an
absolute right under GDPR Article 21(2) to object to it. To object, email
support@purr-labs.com; once we have your objection, we stop.

We never sell the data. We use it only for the purposes above. If we want to
use the data for a materially different purpose, we will update this notice
and, where required by law, ask for your consent first.

## How often, and when it starts

Once every 24 hours, and again straight away when you add an account or switch
GitHub server. Removing an account is not reported; the next daily report
leaves it out. Never before you have agreed to it.

- **In the app** (desktop or browser), a dialog appears the first time.
  Nothing is stored on your machine and nothing is sent until you answer it.
  Choosing **OK** leaves reporting on; **Don't send** turns it off.
- **In the terminal**, purr prints the notice once and then **sends nothing
  at all** unless you run `purr telemetry on`. Text scrolling past is not
  agreement, so terminal-only use is off until you say otherwise.

Until one of those happens, no install ID exists on your machine: there is
nothing to identify, so nothing is written.

## How to turn it off

Reporting from the terminal is off until you run `purr telemetry on`. To
stop it anywhere, any one of these is enough:

- `purr telemetry off`
- Settings → Privacy → Don't send
- `PURR_TELEMETRY=0`
- `DO_NOT_TRACK=1`
- `sh install.sh --no-telemetry` at install time

purr also sends nothing when `CI` is set.

When it is off, no network request is made at all: not sent-and-discarded,
not attempted. If you opt out before purr has ever run, no install ID is
created either.

## Retention and erasure

Each daily record is kept for 24 months and then deleted automatically. An
install with no records left is deleted entirely, along with its account and
host records.

To erase sooner, email support@purr-labs.com with the install ID from
`purr telemetry` or Settings → Privacy, or with your github.com username. It
is one command at our end
([`usage-endpoint/scripts/forget.ts`](usage-endpoint/scripts/forget.ts)), so
there is no reason for it to take long. Erasing by install ID removes that
install completely, including all daily, account and host records. Erasing by
username removes your username from any install that reported it, and removes
the install itself when no other username remains on it. A GitHub Enterprise
or managed account has no username on record, so it is erased by install ID
(from `purr telemetry` or Settings → Privacy).

**Erasure does not stop collection.** If you keep using purr with telemetry
on, a new record appears the next day, a fresh one, not the old one restored.
To erase _and_ stay erased, turn telemetry off first.

## Legal basis

Where you are subject to Israeli law, or where consent is otherwise required,
we rely on the consent you give in the in-app dialog or by running
`purr telemetry on`. You may withdraw it at any time as described in
[How to turn it off](#how-to-turn-it-off). Elsewhere, we rely on our
legitimate interests in understanding whether purr is used, by whom and at
which organizations, in offering purr's paid offerings if and when there are
any, and in understanding whether an organization's use of purr may require a
paid license.

You have the right to access, correct, erase, or object to this processing.
Email support@purr-labs.com.

You can complain to the data protection authority where you live or work, or
to Israel's Privacy Protection Authority, which oversees us.

## Changes to this notice

We may update this notice. Material changes will be announced in the release
notes and in the app before they take effect. If purr is transferred to
another company, that company will become the controller of this data and
will be bound by this notice.
