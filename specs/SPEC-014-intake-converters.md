---
id: SPEC-014
title: Intake converters for Word and Excel files
kind: task
status: draft
depends_on: ["SPEC-011"]
context_files: []
commit:
  type: feat
  scope: intake
scope:
  allow:
    - "packages/core/src/plugins/registry.mjs"
    - "packages/core/src/plugins/loader.mjs"
    - "packages/core/src/types.mjs"
    - "packages/plugin-intake/**"
    - "package-lock.json"
    - "tests/specs/SPEC-014/**"
  deny: []
  locked:
    - "tests/specs/SPEC-014/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-014/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-014 — Intake converters for Word and Excel files

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, sections 3.2 and 6.

## Requirements

- **REQ-014-01** THE SYSTEM SHALL extend the plugin registry with `registerIntakeConverter({ name, extensions, convert })` and SHALL expose the registered converters, with the name of the plugin that registered each one, in the plugin runtime.
- **REQ-014-02** IF a converter repeats a name already registered, has no extension, or has an extension that is not lowercase and dot-prefixed, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-014-03** THE SYSTEM SHALL select a converter for an extension by the intake option `converters`, else the last converter registered for it by a plugin other than `nyitl:intake`, else the intake plugin's built-in converter.
- **REQ-014-04** THE SYSTEM SHALL give the converted role to every bundle file whose extension has a selected converter, overriding the role its extension has otherwise.
- **REQ-014-05** WHEN a bundle file is converted, THE SYSTEM SHALL pass the converter the file's absolute path, its path relative to the bundle folder, an output folder under `.nyitl/intake/`, a byte limit and an abort signal.
- **REQ-014-06** IF a converter throws, exceeds the plugin's `timeout_ms`, or returns neither `{ kind: 'text', text }` nor `{ kind: 'attachment', path, media }` with `media` `image` or `pdf`, THEN THE SYSTEM SHALL fail the conversion with an error naming the file and the converter.
- **REQ-014-07** THE SYSTEM SHALL register built-in converters for `.docx` and `.xlsx` that read ZIP archives with Node built-ins only, supporting stored and deflate entries.
- **REQ-014-08** IF an archive uses ZIP64 or encryption, or an entry or the whole archive exceeds 64 MiB uncompressed, THEN THE SYSTEM SHALL fail the conversion with an error naming the file and the reason.
- **REQ-014-09** WHEN converting a `.docx` file, THE SYSTEM SHALL produce Markdown from `word/document.xml` in which paragraphs become lines, paragraphs with a heading style or an outline level become headings, numbered paragraphs become list items and tables become Markdown tables.
- **REQ-014-10** WHEN converting a `.docx` file, THE SYSTEM SHALL keep tracked insertions, drop tracked deletions, and begin the output with a note listing the kinds of content it skipped.
- **REQ-014-11** WHEN converting an `.xlsx` file, THE SYSTEM SHALL produce one Markdown section per sheet, in workbook order and titled with the sheet name, holding a table of the sheet's used range.
- **REQ-014-12** THE SYSTEM SHALL render `.xlsx` cells holding shared strings, inline strings, booleans, numbers and errors as stored, and cells holding formulas as their cached values, without recomputing them.
- **REQ-014-13** WHEN an `.xlsx` cell's number format is a date format, THE SYSTEM SHALL render its date serial as an ISO 8601 date.
- **REQ-014-14** IF a sheet has more rows than the intake option `maxSheetRows` (default 2000), THEN THE SYSTEM SHALL keep its first `maxSheetRows` rows and end the section with an explicit marker giving the number of omitted rows.

## Human verification

**Objective:** TODO(human)
