# Contributing to Trout

Thanks for your interest in Trout. Bug reports, ideas and pull requests are all
welcome. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Reporting bugs and asking for features

- **Bugs**: open an issue with the bug report form. The output of `/trout:status`
  is the most useful thing you can include. Leave out connection strings and
  anything else secret.
- **Features**: open an issue with the feature request form and describe the
  problem first. Trout keeps a small surface on purpose (see
  [design notes](docs/design-notes.md)), so it helps to agree on the shape before
  writing code.
- **Security issues**: report them privately, as described in
  [SECURITY.md](SECURITY.md), never in a public issue.

## Working on Trout

[docs/development.md](docs/development.md) covers the repository layout, the CLI
and the test suites. In short:

```bash
npm install
npm test                      # unit tests, no database needed

docker compose up -d          # a throwaway SQL Server 2022 on port 14330
TROUT_TEST_CONNECTION="Server=localhost,14330;Database=master;User ID=sa;Password=Trout_Dev_2026!;Encrypt=true;TrustServerCertificate=true" npm test
```

Set `TROUT_TEST_DOTNET=1` as well to run the suites that scaffold and drive a
real net8.0 host (needs the .NET 8 SDK). To try your local copy as a plugin, run
`claude --plugin-dir <path to this repo>` from a host app's repository.

CI runs the unit tests on Node 20 and 22, the full integration suite against
SQL Server 2022 with .NET 8, and `claude plugin validate --strict .`.

## Pull requests

- Keep each pull request to one change, and link the issue it addresses.
- Add or update tests with the change. Integration tests run against a real
  database, not mocks, because locking and type behaviour are what they test.
- Follow the rules in the README's "Things that are load-bearing" section. In
  particular, a schema change is always a **new, additive, numbered migration**
  in both `sql/sqlserver/` and `sql/postgres/`. Never edit a migration that has
  shipped.
- Update the docs and `CHANGELOG.md` when behaviour changes.
- Keep organisation-specific names, tenants and URLs out of code, samples and
  tests. Use invented names such as Acme.

By contributing, you agree that your contributions are licensed under the
[MIT License](LICENSE).
