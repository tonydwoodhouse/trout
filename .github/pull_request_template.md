## What this changes

<!-- One or two sentences on what changes and why. Link the issue it closes. -->

## How it was tested

- [ ] `npm test` passes
- [ ] Integration suites run against SQL Server (`TROUT_TEST_CONNECTION`), if the change touches the database, the MCP server or the board
- [ ] `claude plugin validate --strict .` passes, if the change touches the manifests, commands or skills

## Checklist

- [ ] Any schema change is a new, additive, numbered migration in both `sql/sqlserver/` and `sql/postgres/`
- [ ] Docs and `CHANGELOG.md` are updated where behaviour changes
- [ ] No connection strings, secrets or organisation-specific names
