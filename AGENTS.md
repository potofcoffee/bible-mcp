# Agent instructions

Read README, QUALITY, SECURITY and docs before implementation. Use English for code, documentation, issues and commits. Follow the roadmap in small, reviewable increments. Use GPL-3.0-or-later SPDX headers in original source files. Never commit licensed Bible texts, secrets or production databases.

Prefer strict TypeScript, explicit domain types, dependency injection at boundaries and pure functions for reference parsing. Keep MCP, authentication, rights, storage and ingestion separate. Validate external input at runtime. Do not invent missing verses or licensing information. Preserve source Unicode and edition-specific versification. Do not bypass authorization for convenience.

Every change requires relevant tests, documentation and passing quality gates. Fix root causes rather than suppressing diagnostics. Do not claim tests passed unless executed. Establish CI in the first implementation increment. Do not publish or deploy without explicit approval.

Docker-first is mandatory. Implement the executable root `./bible-mcp` script and Compose-based development tooling in Phase 1. Do not require host Node.js, npm or SQLite. Follow docs/deployment.md. CI must invoke the same containerized quality commands as developers.
