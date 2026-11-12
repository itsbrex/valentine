#!/bin/bash
# Sourced by the launchd wrappers. `daily_log <prefix>` redirects this shell's
# stdout+stderr into ~/.valentine/<prefix>-YYYY-MM-DD.log (the date is looked up
# per line, so a long-running agent rolls over at midnight), keeps the files at
# 0600, and moves logs older than VALENTINE_LOG_DAYS (default 14) to the Trash.
# Never deletes: uses `trash` (skips rotation with a warning if it is missing).
# The plist's StandardOutPath still points at ~/.valentine/<prefix>.log; it now
# only catches whatever the wrapper prints before this redirect takes over.

daily_log() {
  local prefix="$1" dir="$HOME/.valentine" keep="${VALENTINE_LOG_DAYS:-14}"
  mkdir -p "$dir"
  chmod 700 "$dir" 2>/dev/null || true

  if command -v trash >/dev/null 2>&1; then
    local old=()
    while IFS= read -r -d '' f; do old+=("$f"); done < <(
      find "$dir" -maxdepth 1 -type f -name "$prefix-????-??-??.log" -mtime "+$keep" -print0
    )
    [ "${#old[@]}" -eq 0 ] || trash "${old[@]}" || echo "daily_log: trash failed for old $prefix logs" >&2
  else
    echo "daily_log: 'trash' not found; skipping rotation of $prefix logs" >&2
  fi

  umask 077
  exec > >(
    while IFS= read -r line || [ -n "$line" ]; do
      f="$dir/$prefix-$(date +%F).log"
      printf '%s\n' "$line" >> "$f"
      chmod 600 "$f" 2>/dev/null || true
    done
  ) 2>&1
}
