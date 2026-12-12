# Quality gates

Use strict TypeScript including noUncheckedIndexedAccess and exactOptionalPropertyTypes. No implicit or explicit any in application code, unjustified assertions, ignored diagnostics or lint baselines. Use ESLint type-aware strict rules and Prettier. Commit a lockfile; use reproducible npm ci installs.

Provide npm scripts for format:check, lint, typecheck, test, test:coverage and build. CI must run all on pushes and pull requests with least-privilege permissions. Pin third-party actions to reviewed commit SHAs. Test supported Node LTS versions. Fail on errors, uncovered regressions and unresolved high/critical dependency vulnerabilities; document any time-limited security exception.

Target 100% coverage for authorization, rights evaluation and reference parsing; minimum 90% statements, branches, functions and lines globally. Do not game coverage. Include unit, integration and end-to-end tests, malformed XML, Unicode, cross-chapter ranges, authorization failures, proxy discovery and concurrency. Use synthetic or demonstrably redistributable fixtures only. Test container startup and graceful shutdown. No disabled tests or placeholder implementations presented as complete.

All quality gates must run through `./bible-mcp quality` inside containers, including in CI. Test the shell wrapper with ShellCheck and integration tests. Verify exit-code propagation, argument forwarding, invocation from another working directory and noninteractive operation.
