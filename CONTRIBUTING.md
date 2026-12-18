# Contributing

Discuss substantial architectural changes before implementation. Use English descriptions and conventional commits for changes. Include motivation, tests, security implications and documentation updates. Follow [QUALITY.md](QUALITY.md) and [AGENTS.md](AGENTS.md). Contributions must be compatible with GPL-3.0-or-later; original source files include the SPDX identifier. Do not submit third-party material without permission. Report security issues privately as described in SECURITY.md.

## Development environment

Docker Engine and Docker Compose v2 are the only application runtime prerequisites on the host. Run `./bible-mcp setup` to create missing local configuration and private data directories, then use `./bible-mcp shell`, `./bible-mcp test`, `./bible-mcp lint` or `./bible-mcp quality`. CI invokes the same `./bible-mcp quality` command. Do not put licensed Bible text, secrets, production data or backups in Git.
