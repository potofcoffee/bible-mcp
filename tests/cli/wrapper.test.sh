#!/bin/sh
# SPDX-License-Identifier: GPL-3.0-or-later
set -eu

script_dir=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
temp_dir=$(mktemp -d)
trap 'rm -rf "$temp_dir"' EXIT HUP INT TERM
mkdir -p "$temp_dir/bin" "$temp_dir/project dir"
cp "$script_dir/bible-mcp" "$temp_dir/project dir/bible-mcp"
cp "$script_dir/.env.example" "$temp_dir/project dir/.env.example"
cat > "$temp_dir/bin/docker" <<'STUB'
#!/bin/sh
for arg do
  printf '%s\n' "$arg" >> "$DOCKER_CALLS"
done
exit "${DOCKER_EXIT_CODE:-0}"
STUB
chmod +x "$temp_dir/bin/docker"
export PATH="$temp_dir/bin:$PATH"
export DOCKER_CALLS="$temp_dir/docker-calls"

(cd / && "$temp_dir/project dir/bible-mcp" test --filter 'two words')
actual=$(cat "$DOCKER_CALLS")
case "$actual" in
  *'compose'*"$temp_dir/project dir/compose.yaml"*"$temp_dir/project dir/compose.dev.yaml"*'npm'*'test'*'two words'*) ;;
  *) printf 'arguments were not forwarded intact: %s\n' "$actual" >&2; exit 1 ;;
esac

: > "$DOCKER_CALLS"
if DOCKER_EXIT_CODE=37 "$temp_dir/project dir/bible-mcp" test; then
  printf 'wrapper did not propagate the container exit code\n' >&2
  exit 1
else
  status=$?
  [ "$status" -eq 37 ] || { printf 'expected exit 37, got %s\n' "$status" >&2; exit 1; }
fi

"$temp_dir/project dir/bible-mcp" help >/dev/null
(cd / && "$temp_dir/project dir/bible-mcp" setup)
[ -f "$temp_dir/project dir/.env" ] || { printf 'setup did not create .env\n' >&2; exit 1; }
printf 'preserve me\n' > "$temp_dir/project dir/.env"
(cd / && "$temp_dir/project dir/bible-mcp" setup)
[ "$(cat "$temp_dir/project dir/.env")" = 'preserve me' ] || { printf 'setup overwrote .env\n' >&2; exit 1; }
[ -d "$temp_dir/project dir/var/data" ] || { printf 'setup did not create data directory\n' >&2; exit 1; }
[ -f "$temp_dir/project dir/var/config/entitlements.json" ] || { printf 'setup did not create the default policy\n' >&2; exit 1; }
[ -f "$temp_dir/project dir/var/config/versification-mappings.json" ] || { printf 'setup did not create the default mapping file\n' >&2; exit 1; }
mkdir -p "$temp_dir/project dir/input files"
: > "$temp_dir/project dir/input files/edition.osis"
: > "$temp_dir/project dir/input files/manifest.json"
: > "$DOCKER_CALLS"
(cd / && "$temp_dir/project dir/bible-mcp" import "$temp_dir/project dir/input files/edition.osis" "$temp_dir/project dir/input files/manifest.json")
actual=$(cat "$DOCKER_CALLS")
case "$actual" in
  *'run'*'/input/edition.osis:ro'*'/input/manifest.json:ro'*'npm'*'import'*'/input/edition.osis'*'/input/manifest.json'*) ;;
  *) printf 'import paths were not mounted read-only and forwarded: %s\n' "$actual" >&2; exit 1 ;;
esac
: > "$DOCKER_CALLS"
(cd / && "$temp_dir/project dir/bible-mcp" versions)
actual=$(cat "$DOCKER_CALLS")
case "$actual" in *'run'*'npm'*'versions'*) ;; *) printf 'versions did not invoke the container CLI: %s\n' "$actual" >&2; exit 1 ;; esac
: > "$DOCKER_CALLS"
(cd / && "$temp_dir/project dir/bible-mcp" invite --admin)
actual=$(cat "$DOCKER_CALLS")
case "$actual" in *'run'*'--silent'*'cli'*'invite'*'--admin'*) ;; *) printf 'invite did not invoke the container CLI: %s\n' "$actual" >&2; exit 1 ;; esac
: > "$DOCKER_CALLS"
(cd / && "$temp_dir/project dir/bible-mcp" users --revoke user-1)
actual=$(cat "$DOCKER_CALLS")
case "$actual" in *'run'*'--silent'*'cli'*'users'*'--revoke'*'user-1'*) ;; *) printf 'users did not invoke the container CLI: %s\n' "$actual" >&2; exit 1 ;; esac
backup_path="$temp_dir/project dir/private backup.sqlite"
: > "$DOCKER_CALLS"
(cd / && "$temp_dir/project dir/bible-mcp" backup "$backup_path")
[ -f "$backup_path" ] || { printf 'backup did not create its destination\n' >&2; exit 1; }
actual=$(cat "$DOCKER_CALLS")
case "$actual" in *'run'*'-T'*'npm'*'backup'*'-'*) ;; *) printf 'backup did not stream through the container: %s\n' "$actual" >&2; exit 1 ;; esac
if "$temp_dir/project dir/bible-mcp" backup "$backup_path" 2>/dev/null; then
  printf 'backup overwrote an existing destination\n' >&2
  exit 1
fi
: > "$DOCKER_CALLS"
(cd / && "$temp_dir/project dir/bible-mcp" restore "$backup_path" --confirm)
actual=$(cat "$DOCKER_CALLS")
case "$actual" in *'ps'*'run'*'backup.sqlite:ro'*'npm'*'restore'*'--confirm'*) ;; *) printf 'restore did not mount and confirm the backup: %s\n' "$actual" >&2; exit 1 ;; esac
if "$temp_dir/project dir/bible-mcp" import missing.osis missing.json 2>/dev/null; then
  printf 'import accepted missing files\n' >&2
  exit 1
fi
printf 'wrapper integration checks passed\n'
