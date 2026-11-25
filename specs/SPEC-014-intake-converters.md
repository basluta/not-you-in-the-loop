---
id: SPEC-014
title: Intake converters for Word and Excel files
kind: task
status: draft
depends_on: ["SPEC-011", "SPEC-013"]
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
    - "tests/specs/SPEC-014/**"
  deny: []
  locked:
    - "tests/specs/SPEC-014/acceptance.test.mjs"
verify:
  test: "node --test 'tests/specs/SPEC-000/**/*.test.mjs' 'tests/specs/SPEC-007/**/*.test.mjs' 'tests/specs/SPEC-008/**/*.test.mjs' 'tests/specs/SPEC-009/**/*.test.mjs' 'tests/specs/SPEC-010/**/*.test.mjs' 'tests/specs/SPEC-011/**/*.test.mjs' 'tests/specs/SPEC-013/**/*.test.mjs' 'tests/specs/SPEC-014/**/*.test.mjs'"
  typecheck: "npm run typecheck"
budget:
  max_iterations: 8
---

# SPEC-014 — Intake converters for Word and Excel files

Design: `docs/superpowers/specs/2026-11-25-intake-approval-planner-design.md`, sections 3.2 and 6 as amended by section 14 (items 5–7 and 9).

## Requirements

- **REQ-014-01** THE SYSTEM SHALL extend the plugin registry with `registerIntakeConverter({ name, extensions, convert })` and SHALL expose the registered converters, with the name of the plugin that registered each one, in the plugin runtime.
- **REQ-014-02** IF a converter repeats a name already registered, has no extension, or has an extension that is not lowercase and dot-prefixed, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-014-03** THE SYSTEM SHALL select a converter for an extension by the intake option `converters`, else the last converter registered for it by a plugin other than `nyitl:intake`, else the intake plugin's built-in converter.
- **REQ-014-04** IF the `converters` option names a converter no plugin registered, or one that does not handle that extension, THEN THE SYSTEM SHALL raise a ConfigError.
- **REQ-014-05** THE SYSTEM SHALL give the converted role to every bundle file, other than the root-level metadata files, whose extension has a selected converter, overriding the role its extension has otherwise.
- **REQ-014-06** WHEN a bundle file is converted, THE SYSTEM SHALL pass the converter the file's absolute path, its path relative to the bundle folder, an output folder created fresh under `.nyitl/intake/<id>/` for this command and removed when it ends, a byte limit and an abort signal.
- **REQ-014-07** IF a converter throws, exceeds the plugin's `timeout_ms`, returns text longer than the byte limit, returns an attachment that is not an existing regular file inside its output folder, or returns neither `{ kind: 'text', text, warnings? }` nor `{ kind: 'attachment', path, media }` with `media` `image` or `pdf`, THEN THE SYSTEM SHALL fail the conversion with an error naming the file and the converter.
- **REQ-014-08** WHEN the owner runs `nyitl intake show <id>`, THE SYSTEM SHALL print the selected converter of each converted file.
- **REQ-014-09** THE SYSTEM SHALL register built-in converters for `.docx` and `.xlsx` that read ZIP archives with Node built-ins only, decompressing deflate entries asynchronously with a `maxOutputLength` equal to what is left of a 64 MiB limit per entry and per archive, and reading each entry's data offset from its local header.
- **REQ-014-10** IF an archive uses a compression method other than 0 and 8, a ZIP64 sentinel or locator, or an encryption flag, or exceeds the 64 MiB limits once decompressed, THEN THE SYSTEM SHALL fail the conversion with an error naming the file and the reason.
- **REQ-014-11** THE SYSTEM SHALL read the XML parts by local name, ignoring namespace prefixes, handling CDATA sections and comments, stripping a UTF-8 BOM and decoding the predefined entities and numeric character references.
- **REQ-014-12** WHEN converting a `.docx` file, THE SYSTEM SHALL produce Markdown from `word/document.xml` in which paragraphs become lines, paragraphs whose own or whose style's outline level is set, or whose style is named `heading N`, become headings, paragraphs with `w:numPr` become list items, and tables become Markdown tables whose cells escape `|` and join their paragraphs with `<br>`.
- **REQ-014-13** WHEN converting a `.docx` file, THE SYSTEM SHALL keep tracked insertions, drop tracked deletions, and begin the output with a note listing the kinds of content it skipped that the file actually holds.
- **REQ-014-14** WHEN converting an `.xlsx` file, THE SYSTEM SHALL produce one Markdown section per sheet, in workbook order as `xl/workbook.xml` and its relationships give it and titled with the sheet name, holding a table of the sheet's used range with each cell placed by its `r` reference.
- **REQ-014-15** THE SYSTEM SHALL render `.xlsx` cells holding shared strings (joining rich-text runs and skipping phonetic runs), inline strings, booleans, numbers, errors and cached formula values, string results included, as stored, without recomputing any formula.
- **REQ-014-16** WHEN an `.xlsx` cell's number format is a date format, THE SYSTEM SHALL render its serial as `YYYY-MM-DD`, or as `YYYY-MM-DDTHH:MM:SS` when it has a time part, honouring `date1904` and the 1900 leap-year bug.
- **REQ-014-17** IF a sheet's used range has more rows than the intake option `maxSheetRows` (default 2000), THEN THE SYSTEM SHALL keep its first `maxSheetRows` rows, end the section with `… <n> more rows omitted (maxSheetRows)`, and return the same text as a warning.
- **REQ-014-18** THE SYSTEM SHALL check the abort signal between archive entries and between sheets.

## Human verification

**Objective:** TODO(human)
