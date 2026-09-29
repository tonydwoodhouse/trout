# Security

Trout runs with your user's permissions: an MCP server and a CLI on your machine,
and generated C# in your web app. See "What this plugin runs" in the README.

## Reporting a vulnerability

Please report security issues privately through
[GitHub's private vulnerability reporting](https://github.com/tonydwoodhouse/trout/security/advisories/new),
not in a public issue. Include the Trout version, what you found, and how to
reproduce it. You should get a reply within a week.

## Supported versions

Fixes go into the latest release. Upgrade with `/plugin marketplace update trout`,
then run `/trout:upgrade` in each host repo.
