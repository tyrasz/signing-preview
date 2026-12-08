# Security

signing-preview tells people what a signing request will do before they sign it. A flaw in it can cost someone
their funds, so reports of flaws are wanted, and wanted privately first.

## Reporting a vulnerability

Report it privately through GitHub: on the repository's **Security** tab, choose **Report a vulnerability**
(https://github.com/tyrasz/signing-preview/security/advisories/new). Only the maintainers see it.

Please don't put the details in a public issue or pull request. If GitHub doesn't offer you that page, open an
issue that says only that you have a security report, with none of its details, and you will be told how to send
it.

What helps: the request (its method and parameters) and its chain, what the preview said (its JSON is best), what
the request really does (a transaction hash, or how to see it), and the version or commit you used.

## What counts

- A preview that says something other than what the signed request does, or leaves out what matters: a transfer,
  approval, permission or recipient that is missing or understated; a wrong amount, token or chain; a caution or
  danger that isn't raised; a request shown as checked that wasn't.
- A way for a site, a contract or a token to make the preview differ from what will happen: telling a simulation
  from the real run beyond what the README [says a contract can tell](README.md#what-a-contract-can-tell-of-a-simulation-and-what-it-is-shown),
  text that hides or misleads, a name passed off as another's.
- The interceptor letting a signing request through to the wallet unpreviewed, or after it was refused.
- The server (`signing-preview/server` and the `signing-preview` command): a request that crashes or stalls it,
  that makes it reach a host it wasn't given, or that brings out what it should keep (a node URL's key, another
  request's data). The README says [what it holds a request to](README.md#what-the-server-holds-a-request-to).
- The package holding something its sources in this repository don't build.

A contract or protocol the previewer doesn't decode yet, a limit the README names, or a gas figure that is a
little off is an ordinary issue rather than a vulnerability, unless it makes a preview say something false.

## Versions

Fixes go to `main` and into the next tagged release. Earlier releases aren't patched.

## What to expect

This is a small project: no bounty, and no promised time to answer. A report is read, answered in its advisory,
and fixed in the open once a fix is ready, with credit to its reporter if they want it.
