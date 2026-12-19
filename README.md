# Bible MCP

A self-hosted, OAuth-protected Model Context Protocol server for Bible texts supplied as OSIS XML.

**Status:** Phases 1–5 provide Docker-first development, OSIS import, immutable SQLite editions, rights-aware MCP tools, source-derived search and morphology, formatted markup, and administrator-mapped edition comparison. The application also includes its own OAuth 2.0 authorization server, passkey accounts and consent UI so AI clients can connect autonomously over MCP.

## Goals

- Retrieve verses, chapters and cross-chapter ranges in multiple editions.
- Support German and English references and canonical OSIS identifiers.
- Preserve Hebrew, Aramaic, Greek, poetry and scholarly annotations.
- Return edition-specific, authenticated-user usage permissions and citation notices with every passage.
- Keep licensed source texts private and separate from the software.

## Stack

TypeScript, Node.js LTS, official MCP SDK, Streamable HTTP, SQLite, `oidc-provider`, `@simplewebauthn/server` and Docker Compose. The application is both an OAuth 2.0 authorization server and a protected MCP resource server; no external identity provider is required.

## Documentation

- [Architecture](docs/architecture.md)
- [MCP contract](docs/mcp.md)
- [OSIS ingestion](docs/osis.md)
- [Rights model](docs/rights.md)
- [Implementation roadmap](docs/roadmap.md)
- [OAuth authorization server ADR](docs/adr/0002-embedded-oauth-authorization-server.md)
- [Security](SECURITY.md)
- [Quality requirements](QUALITY.md)
- [Contributing](CONTRIBUTING.md)
- [Agent instructions](AGENTS.md)

## License

Software is licensed under GNU GPL version 3 or (at your option) any later version (SPDX: GPL-3.0-or-later). Bible editions are governed by their own rights and are not licensed by this project.

## Docker-first operation

Docker Engine and Docker Compose v2 are the only required application runtime tools on the host. The central executable `./bible-mcp` is the supported entry point for development and administration. See [deployment and CLI contract](docs/deployment.md).

## Development

Install Docker Engine and Docker Compose v2, then run `./bible-mcp setup` once and `./bible-mcp shell` to open the pinned Node development container. The host does not need Node.js, npm, SQLite or a compiler. Run `./bible-mcp quality` for format, lint, type, test, coverage, dependency-audit, build, ShellCheck, wrapper integration and production container lifecycle gates. CI calls this same command on the supported Node LTS container images.

Run `./bible-mcp import FILE MANIFEST` to import a local OSIS edition and `./bible-mcp versions` to list edition summaries. Both commands run in the development container; import inputs are mounted read-only. `./bible-mcp backup DESTINATION` creates a private online backup without replacing an existing file. `./bible-mcp restore BACKUP --confirm` validates and restores a backup while retaining the previous database; stop the production service first. To serve MCP, set the canonical `PUBLIC_BASE_URL`, create accounts with `./bible-mcp invite`, map local account IDs or groups in the entitlement policy, then start the production Compose profile as described in deployment documentation. An empty entitlement policy grants no edition access. No Bible edition content belongs in the source checkout or image.
