#!/usr/bin/env bash
# External review of a task's diff by Gemini 4 (AGENTS.md rule 8).
#
# Usage: scripts/external-review.sh [--design] <base> "<Task N: title>" [<head>]
#
# The diff is <base>..<head>; <head> defaults to HEAD.
#
# The reviewer runs read-only from an empty temp dir, with all context inline:
# headless agy aborts on the first permission request. agy -p does not read
# the prompt from stdin (checked on 2026-11-23: `-p -` is taken literally), so
# the prompt goes in argv and must stay below macOS ARG_MAX (1 MiB).
set -euo pipefail

with_design=0
if [ "${1:-}" = "--design" ]; then
  with_design=1
  shift
fi
if [ $# -ne 2 ] && [ $# -ne 3 ]; then
  echo 'usage: scripts/external-review.sh [--design] <base> "<Task N: title>" [<head>]' >&2
  exit 2
fi
base=$1
title=$2
head=${3:-HEAD}

root=$(git rev-parse --show-toplevel)
plan="$root/docs/superpowers/plans/2026-11-23-nyitl-bootstrap-core.md"
design="$root/docs/superpowers/specs/2026-11-22-nyitl-bootstrap-design.md"
model="gemini-4-neon-xhigh"
max_bytes=900000

git -C "$root" rev-parse --verify --quiet "$base^{commit}" >/dev/null || { echo "unknown base commit: $base" >&2; exit 2; }
git -C "$root" rev-parse --verify --quiet "$head^{commit}" >/dev/null || { echo "unknown head commit: $head" >&2; exit 2; }

# The title goes through ENVIRON (awk -v would interpret backslashes), and
# headings inside fenced code blocks do not end the section.
section=$(TITLE="### $title" awk '
  $0 == ENVIRON["TITLE"] { on = 1; print; next }
  on && /^```/ { fence = !fence }
  on && !fence && (/^### Task / || /^## /) { exit }
  on { print }
' "$plan")
[ -n "$section" ] || { echo "plan section not found: ### $title" >&2; exit 2; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
prompt="$work/prompt.md"

{
  echo 'IMPORTANT: Do NOT call any tools. Do not read, write or run anything. Everything you need is inline below. Answer in English.'
  echo
  echo '# Your role'
  echo
  echo 'You are the independent Checker in a Maker-Checker process. A model from another family (the Maker) wrote the diff below for the nyitl project, following the plan section and the design. Review it adversarially. Report:'
  echo '- defects: wrong behaviour, crashes, races, data loss, security holes;'
  echo '- test cheating: tests that cannot fail, assert on mocks, or were weakened to pass;'
  echo '- contract mismatches with the plan section or the design (names, signatures, values, order of operations);'
  echo '- missing tests for behaviour the plan or the design requires.'
  echo
  echo 'For each finding give: severity (high, medium or low), the file and line, what is wrong, and a concrete fix. Say explicitly when you find nothing at a severity. Do not restate what is correct.'
  echo
  echo '# AGENTS.md'
  echo
  cat "$root/AGENTS.md"
  echo
  echo '# Plan section under review'
  echo
  printf '%s\n' "$section"
  if [ "$with_design" -eq 1 ]; then
    echo
    echo '# Design document'
    echo
    cat "$design"
  fi
  echo
  echo "# Diff ($base..$head, package-lock.json excluded)"
  echo
  # Tags, not a ``` fence: the diff itself may contain fences.
  echo '<diff>'
  git -C "$root" diff "$base..$head" -- . ':(exclude)package-lock.json'
  echo '</diff>'
} > "$prompt"

size=$(wc -c < "$prompt" | tr -d ' ')
if [ "$size" -gt "$max_bytes" ]; then
  echo "review prompt is $size bytes, above $max_bytes: split the review into smaller diffs" >&2
  exit 1
fi

# Optional, machine-specific: where the owner's agy runs behind the aisw
# account switcher, check the active workspace first, as their shell wrapper
# does. Its output goes to stderr so it never mixes with the review.
if command -v aisw >/dev/null 2>&1; then
  command aisw workspace check --tool antigravity >&2
fi
cd "$work"
command agy -p "$(cat "$prompt")" --model "$model" --output-format text
