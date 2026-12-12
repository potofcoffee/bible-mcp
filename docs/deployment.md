# Docker-first deployment and CLI

## Host prerequisites

Docker Engine, Docker Compose v2 and a compatible POSIX shell. Git is needed for source checkouts. No host Node.js, npm, SQLite or build toolchain. Support Linux first; document other platforms only after testing.

## Container layout

Use a multi-stage Dockerfile with pinned base image versions, reproducible dependency installs, development and minimal non-root production targets. Provide compose.yaml and a development override. Persist SQLite and configuration separately from images. Mount OSIS sources read-only for import; never copy private editions into build contexts or image layers. Add .dockerignore. Keep secrets outside Git. Expose the service through a configurable HTTPS reverse proxy; do not expose database or development ports publicly. Configure public URL and external OAuth issuer explicitly. Health checks must not reveal protected data.

## Central command interface

Provide executable root script ./bible-mcp. Resolve the project directory relative to the script, forward arguments safely without eval, preserve exit status, support noninteractive CI, and use Docker Compose consistently. No sudo or destructive implicit operations. Document each command and its options in help.

| Command | Contract |
| --- | --- |
| setup | Initialize missing local configuration and directories without overwriting existing files |
| up | Start configured services |
| down | Stop services without deleting volumes |
| restart | Restart services |
| build | Build container images |
| update | Rebuild and recreate from current checkout; never implicitly pull or reset Git |
| status | Display service status |
| logs | Follow logs; allow Compose-compatible options |
| import | Import an OSIS file and manifest through the containerized CLI |
| versions | List installed editions through the administrative CLI |
| backup | Create a consistent protected database and configuration backup |
| restore | Validate and restore a backup with explicit confirmation or explicit noninteractive approval |
| test | Run tests in the development container |
| lint | Run lint checks |
| quality | Run all format, lint, type, test, coverage, security and build gates |
| shell | Open a development container shell |
| help | Show commands and options |

Use SQLite's supported online backup mechanism or a documented quiesced backup; never copy a live database blindly. Protect backups as licensed content and sensitive configuration. Test restoration and schema compatibility. Never delete persistent volumes as part of normal shutdown or update.

CI must run the same containerized quality entry point. Use ShellCheck and wrapper integration tests. Implement lifecycle and development commands in Phase 1; add domain and backup commands in their roadmap phases. Clearly document availability; never ship successful no-op placeholders.
