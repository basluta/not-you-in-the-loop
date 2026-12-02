# nyitl — Intake bundles, client approval and the planner

Date: 2026-11-25 · Status: draft for owner review · Builds on the plugin system (`2026-11-24-plugin-extension-system-design.md`, SPEC-007…010)

Delivery: after the tag `v0.1.0-bootstrap`, through `nyitl run`, as the draft specs SPEC-011 → SPEC-015. The companion design `2026-11-25-agentic-personas-plugin-design.md` (SPEC-016, SPEC-017) shares SPEC-011.

## 1. Intent

Today a goal enters `nyitl` as text: the owner writes specs by hand, or with the `goal-planner` skill in their agent CLI. Many projects start from a drawing instead: a wireframe, a photo of a whiteboard, a mockup. Two things follow from that.

- **The drawing is what the client understands and approves.** Clients don't read EARS requirements. If the client approves the drawing, and building starts only after that approval, the client's intent enters the contract through a human act that the harness records and enforces. It mirrors the human verification at the other end of the sprint.
- **The drawing comes with documents.** Spreadsheets with data or price lists, Word documents with requirements or procedures. They give the planner the context the drawing can't.

This design adds:

- an **intake bundle**: a folder holding the drawings and the context documents, fingerprinted by one hash;
- **client approval** of a bundle, recorded by the owner at the terminal, bound to that hash and committed to git;
- a **run guard**: `nyitl run` refuses to build a spec planned from a bundle unless the client approved exactly the bundle the spec was planned from;
- **`nyitl plan`**: a planner that sees the drawings, reads the converted documents and writes draft specs, never a human verification objective;
- **converters** that turn `.docx` and `.xlsx` files into text for the planner, behind an extension point so other formats can be added.

All of it ships as the first-party plugin `nyitl:intake`. The core gains only generic extension points: plugin commands, run guards, intake converters, and read-only adapter runs with attachments.

```text
owner   nyitl intake new portal-v1     → specs/intake/portal-v1/bundle.yaml
owner   adds the drawings and documents, commits
owner   nyitl plan portal-v1           → draft specs with intake: { bundle: portal-v1, hash: sha256:… }
client  sees the drawing and says yes (in a meeting, by email…)
owner   nyitl approve portal-v1        → approval.json, committed as "chore(intake): approve portal-v1"
owner   writes each objective and the locked tests, promotes the specs to ready, commits
owner   nyitl run                      → the run guard checks hash(spec) = hash(bundle) = hash(approval), then builds
owner   nyitl verify                   → human verification, unchanged
```

Planning and approval can happen in either order. The run guard is what ties them together.

### Goals

- A bundle any owner can assemble by hand: a folder, a small YAML file, committed files.
- A client approval that cannot be silently outlived: any change to the bundle after approval blocks the build until the client approves again.
- A planner that works from drawings and documents, writes only drafts, and leaves every objective `TODO(human)`.
- `.docx` and `.xlsx` support without any new runtime dependency.
- Nothing changes for projects that don't configure the plugin.

### Non-goals

- Rendering native drawing-tool formats (`.tldr`, `.excalidraw`, Figma). The owner exports them to PNG or PDF; a converter plugin can add them later.
- Client self-service approval. It belongs to the dashboard (SPEC-005) once it exists.
- OCR, image generation, or producing mockups for the client.
- Interactive planning, which stays with the `goal-planner` skill.
- Binary (NDJSON) capabilities for commands, run guards and converters. In v1 they are ESM-only extension points.
- npm package plugins, still deferred (plugin design, amendment 5), apart from the first-party `nyitl:` specifier (7.3).

### Anti-goals (failure even if it works)

- A spec built from a bundle the client never approved, or approved in another version.
- The planner writing, proposing or pre-filling a human verification objective.
- The planner planning without having seen the material: an adapter that cannot read images, a file without a converter, context truncated without saying so.
- The planner changing files in the repository.
- A new runtime dependency in `packages/core` or in the first-party plugins.

## 2. Approaches considered

| # | Approach | Trade-off | Outcome |
|---|---|---|---|
| 1 | **Generic extension points in the core (commands, run guards, intake converters); bundles, approval and planner as a first-party plugin** | It is what the owner asked for: an extension, enabled as a plugin. The core stays light, and the same extension points serve the personas plugin. Enforcement depends on the plugin being configured, which is the owner's choice in a governance file | **Chosen by the owner** |
| 2 | The core owns bundles and approval; only converters are plugins | Approval is harder to switch off, but the feature stops being an extension and the core grows | Rejected |
| 3 | A skill only: extend `goal-planner` to accept images and documents, with the approval kept as a note | Cheapest, but nothing enforces the approval: a drawing changed after the client said yes goes unnoticed | Rejected (Principle 4) |

## 3. Intake bundles

### 3.1 Layout

A bundle is the folder `<specs>/intake/<bundle-id>/`, whose id matches `^[a-z0-9][a-z0-9-]{0,62}$`:

```text
specs/intake/portal-v1/
  bundle.yaml          # written by the owner
  home.png             # drawings
  checkout.pdf
  price-list.xlsx      # context documents
  requirements.docx
  approval.json        # written by `nyitl approve`; outside the bundle hash
```

- Subfolders are allowed.
- Living under `<specs>/` puts the bundle in the global deny during runs.
- The spec index skips `<specs>/intake/` (SPEC-011), as it already skips `personas/` and `skills/`.

`bundle.yaml`:

```yaml
title: Client portal, first release
client: ACME S.r.l. (Maria Rossi)   # who approves; the default answer in `nyitl approve`
ignore: []                          # bundle files the planner skips; they are still hashed
```

All three keys are optional; `ignore` lists paths relative to the bundle folder. Unknown keys are errors.

### 3.2 File roles

The role comes from the lowercase extension:

| Role | Extensions | What the planner gets |
|---|---|---|
| drawing | `.png .jpg .jpeg .webp .gif` | an image attachment |
| PDF | `.pdf` | a PDF attachment |
| text | `.md .txt .csv .json .yaml .yml` | the text, verbatim |
| converted | any extension with a selected converter: `.docx` and `.xlsx` built in (SPEC-014) | the converter's output |
| metadata | `bundle.yaml` | parsed, never sent as a file |

A selected converter overrides the other roles, so a plugin can, for instance, convert `.csv` files itself. A file that has no role and is not listed in `ignore` is an error for `plan`, and `intake show` flags it.

### 3.3 Hash

The hash covers the bundle's tracked files (`git ls-files -- <folder>`), except `approval.json`:

```text
manifest = one line per file, sorted bytewise by its path relative to the bundle folder (`/`-separated):
           "<sha256 hex of the content>  <path>\n"
hash     = "sha256:" + sha256(manifest)
```

- `approve`, `plan` and the run guard refuse to compute it when the bundle folder has modified tracked files, untracked files that are not ignored, or symbolic links. They name those files.
- The hash therefore always describes committed content. Gitignored clutter such as `.DS_Store` never changes it.

### 3.4 Commands

- **`nyitl intake new <id> [--title <t>] [--client <c>]`** creates the folder and `bundle.yaml`. It refuses an invalid id or an existing folder, and reminds the owner to add the files and commit them.
- **`nyitl intake show <id>`** prints:
  - each file with its role and, for converted files, the converter;
  - the hash, or the reason it can't be computed;
  - the approval state: `approved` (the approval's hash is the current hash), `stale` (it approved another hash) or `missing`;
  - every spec whose `intake.bundle` names the bundle, with its recorded hash and its status.

## 4. Client approval

### 4.1 `nyitl approve <id>`

It is modeled on `nyitl verify` (bootstrap design 5.7).

**Preconditions,** checked before writing anything:
- stdin and stdout are TTYs;
- the run lock can be taken, so `approve` never runs while `run` or `resume` is active;
- git has an author identity;
- the whole tree is clean: an approval applies to committed work, and `approve` makes a commit.

**The terminal shows** the bundle's id and title, its files with roles and sizes, the hash, the current approval state, and the specs that reference the bundle.

**It asks for:**
1. the client, defaulting to `bundle.yaml`'s `client`; it must not be empty;
2. an evidence note: how the client approved, e.g. "approved in the meeting of 2026-11-25" or "email from Maria Rossi, 2026-11-25 10:12". It must not be empty.

The answers are shown back and need a `y` to confirm. Only then does `approve` write `approval.json`:

```json
{
  "bundle": "portal-v1",
  "hash": "sha256:…",
  "files": [{ "path": "home.png", "sha256": "…" }],
  "client": "ACME S.r.l. (Maria Rossi)",
  "recordedBy": "<git author identity>",
  "at": "<ISO 8601 timestamp>",
  "note": "<the evidence note, verbatim>"
}
```

It commits only that file, with the project's hooks on and signing per `commit.sign`:

```text
chore(intake): approve portal-v1

<the evidence note, wrapped at 80 characters>

Nyitl-Intake: portal-v1
Nyitl-Intake-Hash: sha256:…
Nyitl-Approved-For: ACME S.r.l. (Maria Rossi)
Nyitl-Recorded-By: <git author identity>
```

The configuration's default trailers are added, as for a verdict commit.

- If the commit fails, `approve` restores `approval.json` to its committed version (or removes it when it was new), prints the note so the owner can retry without retyping it, and exits 1.
- A new approval replaces the file; git keeps the earlier ones.
- To withdraw an approval, the owner deletes `approval.json` and commits. No command is needed.

**What the harness cannot check:** that the client really approved. The owner records the approval, the note carries the evidence, and the commit makes it auditable. The TTY limit is the same as for `verify`: an agent with a shell outside any run could fake one.

### 4.2 The run guard

The plugin registers the run guard `intake-approval`. It checks every spec this invocation may run whose frontmatter carries:

```yaml
intake:
  bundle: portal-v1
  hash: "sha256:…"
```

It blocks the run, with one reason per spec, when:
1. `intake` is malformed, or the bundle folder is missing;
2. the bundle has uncommitted changes (3.3);
3. the bundle's current hash differs from the spec's `intake.hash`: the bundle changed after planning. The owner re-plans, or reviews the spec and updates its hash by hand;
4. `approval.json` is missing, untracked or modified;
5. the approval's hash differs from the bundle's current hash: the client approved another version.

Specs without `intake` are unaffected. The guard runs in `run`, `resume` and `run --dry-run`.

## 5. The planner (`nyitl plan`)

`nyitl plan <id> [--adapter <name>] [--goal <path>] [--replace-drafts]`

### 5.1 Steps

1. **Preconditions:**
   - the whole tree is clean, so the planner's run can be checked afterwards;
   - the bundle hash can be computed (3.3);
   - every file not in `ignore` has a role (3.2);
   - no spec references the bundle, unless `--replace-drafts` is given (5.5);
   - the adapter declares the capabilities it needs (step 3).
2. **Conversion.** Each file is prepared according to its role. Converter output is cached under `.nyitl/intake/<id>/<hash hex>/`.
   - A converter failure exits 1, naming the file and the converter.
   - If the total text exceeds `maxContextBytes` (default 256 KiB), `plan` exits 1 naming the largest files. It never truncates. The only truncation anywhere is the spreadsheet row cap of 6.2, which leaves an explicit marker.
3. **Adapter.** `--adapter`, else the plugin option `adapter`, else the builder's adapter. Its options are the plugin's `adapterOptions`, or the builder's options when the adapter is the builder's. The adapter must declare `readOnly`, plus `image` when the bundle has drawings and `pdf` when it has PDFs. Otherwise `plan` exits 1 before spawning anything, naming the missing capability.
4. **Prompt** (5.2), sent through stdin.
5. **Run** the adapter with `readOnly: true`, the drawings and PDFs as attachments, the repository as working directory, and the plugin's `timeout_ms` (default 20 minutes).
6. **Integrity.**
   - If the tree is not clean afterwards, `plan` restores every changed path (the Scope gate's safe restore, with an empty allow list), writes no spec and exits 1.
   - The tamper snapshot used by the loop is taken before the run and checked after it. A change to git metadata or `.nyitl/` exits 1 without writing any spec.
7. **Validation** of the result (5.3). An invalid result is saved as `.nyitl/intake/<id>/plan-<n>.txt`; `plan` prints every error and exits 1. There is no automatic retry.
8. **Writing** (5.4). `plan` then prints the new spec IDs and titles, the planner's open questions and its usage, and saves `.nyitl/intake/<id>/plan-<n>.json` (adapter, usage, raw result, files written).
9. **No commit.** `plan` reminds the owner to review the drafts, write each objective and the locked tests, promote the specs to `ready` and commit.

### 5.2 Prompt

- **The planning rules,** the same as the `goal-planner` skill's:
  - split the work into small specs, each buildable within the default per-spec budget;
  - write EARS requirements;
  - keep `scope.allow` narrow and declare dependencies;
  - derive everything from the bundle and the repository; turn assumptions into open questions;
  - **never write or suggest a human verification objective;**
  - answer only with the JSON of 5.3.
- The constitution and the `context.files`.
- A summary of the spec index: each spec's id, title, status and `scope.allow`, so the plan neither duplicates existing specs nor ignores them as dependencies.
- The bundle's title, client and file list with roles.
- The text of each text or converted file, in a fenced block headed by its path.
- The list of attachments.

The planner may explore the repository with its read-only tools.

### 5.3 Result format

The adapter's `resultText` must be one JSON object, optionally inside a single fenced block:

```json
{
  "goal": { "title": "Client portal, first release" },
  "specs": [
    {
      "key": "home-page",
      "title": "Home page with the latest orders",
      "depends_on": [],
      "commit": { "type": "feat", "scope": "web" },
      "scope": { "allow": ["apps/web/src/home/**", "apps/web/tests/home/**"] },
      "requirements": ["WHEN a signed-in customer opens the portal, THE SYSTEM SHALL show their five latest orders."],
      "sources": ["home.png", "requirements.docx"],
      "notes": "Locked tests to write: …"
    }
  ],
  "questions": ["The drawing shows a Reorder button: does reordering skip the cart?"]
}
```

The result is invalid when:
- any object has a key other than the ones above (this alone rules out any objective field);
- `specs` is empty;
- a `key` is not kebab-case or is used twice;
- a `depends_on` entry is neither a key of this plan nor the ID of an existing `task` spec, or the dependencies form a cycle;
- `commit.type` is not a Conventional Commits type;
- `scope.allow` is empty, holds an invalid glob (bootstrap design 5.1), or holds a glob that matches `<specs>/**`, `.nyitl/**`, `.git/**`, `nyitl.config.mjs` or `nyitl.local.mjs`;
- a requirement has no `SHALL`;
- a `sources` entry is not a bundle file.

### 5.4 Written files

- **IDs** continue from the highest numeric `SPEC-NNN` in the index, in topological plan order with ties in plan order.
- **Files** are `<specs>/SPEC-NNN-<slug>.md`; the slug is the title in lowercase ASCII kebab-case, at most 48 characters.
- **Frontmatter:** `id`, `title`, `kind: task`, `status: draft`, `depends_on` (keys turned into IDs), `context_files: []`, `commit`, `scope` with `allow`, `deny: []` and `locked: []`, and `intake: { bundle, hash }`. There is no `verify` (the config defaults apply) and no `budget`.
- **Body:**

  ```markdown
  # SPEC-NNN — <title>

  Source: intake bundle `portal-v1` (`sha256:…`): home.png, requirements.docx.

  ## Requirements

  - **REQ-NNN-01** …

  ## Planner notes

  <notes, verbatim>

  ## Human verification

  **Objective:** TODO(human)
  ```

- Every rendered spec is parsed with the spec parser before any file is written: either all files are written or none.
- **Goal file:** `--goal <path>`, default `<specs>/GOAL-<bundle-id>.json`, is written only when it does not exist: `{ "id": "GOAL-<bundle-id>", "title": <goal.title>, "specs": [...] }`. An existing goal file is never modified; `plan` prints the IDs to add to it.

### 5.5 Replanning

With `--replace-drafts`:
- if any spec that references the bundle is not a `draft`, `plan` refuses and names it. It is part of the contract now, so the owner edits it by hand;
- otherwise those drafts are deleted, and new ones are written once the new result is valid;
- the default goal file is rewritten too when it lists only those drafts.

## 6. Converters

### 6.1 Extension point (SPEC-014)

`registry.registerIntakeConverter(converter)`:

```ts
interface IntakeConverter {
  name: string;
  extensions: string[];               // lowercase, dot-prefixed: ['.docx']
  convert(input: {
    absPath: string;
    relPath: string;                  // relative to the bundle folder
    outDir: string;                   // a cache folder under .nyitl/intake/
    maxBytes: number;
    signal: AbortSignal;
  }): Promise<
    | { kind: 'text'; text: string }
    | { kind: 'attachment'; path: string; media: 'image' | 'pdf' }   // e.g. a .tldr rendered to PNG in outDir
  >;
}
```

Selection for an extension, at command time:
1. the converter named in the intake plugin's `converters` option;
2. else the last converter registered for it by a plugin other than `nyitl:intake`;
3. else the intake plugin's built-in converter.

A converter that throws, times out (the plugin's `timeout_ms`) or returns an invalid result fails the command, naming the file and the converter.

### 6.2 Built-in `.docx` and `.xlsx`, without dependencies

Both formats are ZIP archives of XML. The plugin reads them with Node built-ins only.

- **ZIP:** read the end-of-central-directory record and the central directory; support stored and deflate entries (`node:zlib.inflateRawSync`). Reject ZIP64, encrypted entries, and any entry or archive whose uncompressed size exceeds 64 MiB.
- **XML:** a small tokenizer that covers the WordprocessingML and SpreadsheetML parts used below, and decodes the five predefined entities and numeric character references.
- **`.docx` → Markdown,** from `word/document.xml`:
  - paragraphs become lines;
  - paragraphs with a heading style or an outline level become `#` headings;
  - numbered paragraphs become list items;
  - tables become Markdown tables;
  - tracked insertions are kept and tracked deletions dropped;
  - the output starts with a note listing what was skipped: images, comments, headers, footers.
- **`.xlsx` → Markdown:**
  - one section per sheet, in workbook order, titled with the sheet name;
  - a table of the used range, with shared strings, inline strings, booleans, numbers, errors and cached formula values as stored. Formulas are never recomputed;
  - date serials become ISO 8601 dates when the cell's number format is a date format;
  - a sheet longer than `maxSheetRows` (default 2000) keeps its first rows and ends with an explicit marker giving the number of omitted rows. `plan` lists such files in its summary.

## 7. Core extension points

### 7.1 Plugin commands (SPEC-011)

`registry.registerCommand(name, { summary, run(ctx) → Promise<number> })`

- The name matches `^[a-z][a-z0-9-]*$`. The built-in names `init`, `run`, `pause`, `resume`, `status`, `verify`, `watch`, `ui` and `help` are reserved. A duplicate name is a ConfigError.
- **Dispatch.** Built-in commands come first. Any other first argument makes the CLI load the configuration layers (the user layer included, as for `run`) and the plugins, run the matching command, call `dispose()` whatever the outcome, and exit with the returned code. With no match, it prints the built-in and plugin commands with their summaries and exits 1.
- `persona` is no longer a built-in: the SPEC-006 stub answers only when no plugin registers `persona`.
- **The command context** is frozen:
  - `repoRoot`, `specsDir`, `argv` (the arguments after the command name), `options` (the registering plugin's options), `config` (the frozen resolved configuration);
  - `io: { stdin, stdout, stderr, isTTY }`, and a `signal` aborted on SIGINT;
  - `getAdapter(name, options)`, covering built-in and plugin adapters, and `loadSpecIndex()`;
  - read-only `git` helpers: `lsFiles(paths)`, `status(paths)` and `authorIdent()`;
  - `human`, given to commands only: `requireTty()`, `withRunLock(fn)` and `commitPaths({ paths, message })`.
- `commitPaths` refuses when anything outside `paths` is staged, stages exactly `paths`, and commits with `git commit -F <msgFile>`, the project's hooks on and signing per `commit.sign`. On failure it unstages `paths` and rejects with the hook output.

The plugin design (3.3) keeps git mutation helpers away from plugins. Commands are the one exception, and only through `human`: they run only when a person invokes the CLI, and they commit only while holding the run lock, so they can never act inside `nyitl run`. Gates, hooks, run guards, compressors, decision providers, stall detectors and converters never receive `human`.

### 7.2 Run guards (SPEC-011)

`registry.registerRunGuard({ name, check(ctx) → Promise<{ ok: true } | { ok: false, reasons: string[] }> })`

- `run`, `resume` and `run --dry-run` call every guard after loading the plugins, and before creating a branch, writing state or starting an iteration.
- The context is frozen: `repoRoot`, `specsDir`, the goal, the spec index, the `ready` specs this invocation may run (all of the goal's, or only the `--spec` target), the configuration, and read-only `git` helpers.
- **Fail closed.** A guard that returns `ok: false` or throws blocks: the command prints every guard's reasons, leaves git and `state.json` unchanged (a `resume` keeps the stored status), releases the lock and exits 1. `--dry-run` prints the same reasons and exits 1.
- A guard can only block. It cannot change the order, the budgets or any state.

### 7.3 First-party plugin specifier (SPEC-011)

`'nyitl:intake'` (or `{ module: 'nyitl:intake', options }`) resolves to the package `@nyitl/plugin-intake` from the core's own installation (`import.meta.resolve` in `packages/core`). Only `nyitl:` names get this treatment; any other bare specifier is still a ConfigError (this amends REQ-008-06). Files outside the repository are fingerprinted as plugin design amendment 3 requires.

### 7.4 Reserved specs folders (SPEC-011)

The spec index skips `intake/`, as it skips `personas/` and `skills/`.

### 7.5 Read-only runs and attachments (SPEC-012)

- `AdapterRunInput` gains `readOnly?: boolean` and `attachments?: Array<{ path: string; media: 'image' | 'pdf' }>`, with absolute paths.
- `Adapter` gains `capabilities: { readOnly: boolean; attachments: Array<'image' | 'pdf'> }`. Asking an adapter for something it doesn't declare throws an `AdapterCapabilityError` before any process is spawned.
- **`claude`:** with `readOnly`, only `Read`, `Glob` and `Grep` are allowed: no `Edit`, no `Write`, no `Bash` rule, no `acceptEdits` mode, and `bypassPermissions` is ignored. Attachments are appended to the prompt with an instruction to open each one with `Read`. Capabilities: read-only, `image` and `pdf`.
- **`codex`:** `readOnly` uses `--sandbox read-only`; each image goes through `--image <path>`. Capabilities: read-only, `image`.
- **`agy`:** no capability until a smoke test pins read-only settings and attachments.
- **`command`:** capabilities come from `options.capabilities` (default none). When requested, the environment carries `NYITL_READ_ONLY=1` and `NYITL_ATTACHMENTS`, a JSON array. This is how tests fake a planner.
- Builder runs are unchanged.
- Opt-in smoke tests pin the exact `claude` and `codex` flags.

## 8. Plugin options (`nyitl:intake`)

```js
plugins: [
  { module: 'nyitl:intake', options: {
    adapter: 'claude',       // the planner's adapter; default: the builder's
    adapterOptions: {},      // default: the builder's options when the adapter is the builder's
    timeout_ms: 1200000,     // planner and converter timeout
    maxContextBytes: 262144,
    maxSheetRows: 2000,
    converters: {},          // { '.docx': '<converter name>' }
  } },
],
```

Unknown options are a ConfigError.

## 9. Package layout

```text
packages/plugin-intake/
  package.json        # "@nyitl/plugin-intake"; depends only on @nyitl/core and yaml (the core's pinned version)
  src/index.mjs       # the plugin: commands intake, approve and plan; the run guard; the built-in converters
  src/…               # bundle, approval, guard, planner, zip, xml, docx, xlsx
```

The code lives under `src/`, so the existing `tsc --checkJs --strict` include covers it. The plugin uses the core's exports (spec parser, glob validation, safe restore, tamper snapshot, git helpers).

## 10. Testing

No test calls a real model. Tests use temporary git repos, and a fake planner through the `command` adapter: it declares its capabilities in `options.capabilities`, reads `NYITL_ATTACHMENTS`, and follows a scenario (a valid result, invalid JSON, an extra objective field, a written file, a change under `.git/`).

- **Hash:** independent of listing order; changes with any byte or path; ignores `approval.json` and gitignored files; refuses a dirty bundle and symbolic links.
- **Approve:** refuses without a TTY, while the lock is held and on a dirty tree; commits with the trailers; restores the file when a hook rejects the commit.
- **Run guard:** each of the five block reasons; specs without `intake` unaffected; `--dry-run` exits 1; `resume` keeps its state; a throwing guard blocks.
- **Plan:** a missing capability exits before spawning; a planner that writes a file is restored and fails; an invalid result writes nothing; IDs continue the numbering; the objective is always `TODO(human)`; an existing goal file is never modified; `--replace-drafts` refuses non-drafts.
- **Converters:** fixtures saved with Word, Excel and LibreOffice, committed with the locked tests (headings, lists, tables, tracked changes; shared and inline strings, cached formula values, dates, several sheets, the row cap); ZIP64, encryption and oversized entries rejected.
- **Adapters:** argv and environment for `readOnly` and attachments; capability errors; the opt-in smoke tests.

## 11. Specs

| Spec | Title | Depends on | Main scope |
|---|---|---|---|
| SPEC-011 | Plugin commands, run guards and first-party plugins | SPEC-010 | core plugin registry and loader, spec index, goal runner, CLI |
| SPEC-012 | Read-only adapter runs with attachments | — | core adapters |
| SPEC-013 | Intake bundles, client approval and the run guard | SPEC-011 | `packages/plugin-intake` |
| SPEC-014 | Intake converters for Word and Excel files | SPEC-011 | core registry; `packages/plugin-intake` |
| SPEC-015 | Planner from an intake bundle | SPEC-012, SPEC-013, SPEC-014, SPEC-026 (external memory design, section 5) | `packages/plugin-intake` |

## 12. Left to the builder

- The module split inside the plugin, and the XML tokenizer's design.
- The exact Markdown layout of converted tables, within the rules of 6.2.
- The slug algorithm, within the rules of 5.4.

## 13. Calls made by Claude (to be checked by the owner)

1. The owner records the client's approval at the terminal, with a required evidence note. Client self-service waits for the dashboard.
2. `approve` commits by itself, like `verify`. Commands therefore get a narrow commit helper that extensions running inside the loop never get.
3. The run guard blocks the whole run, not only the affected specs, and fails closed.
4. Bundles live under `<specs>/intake/`, for the global deny; the spec index skips the folder.
5. Planning and approval can happen in either order; three equal hashes tie them together.
6. The planner runs read-only and answers with JSON that `nyitl` renders: the model never writes a spec file.
7. No automatic retry of an invalid planner result in v1.
8. The `.docx` and `.xlsx` converters use Node built-ins only; formulas show their cached values.
9. Text over `maxContextBytes` is an error. The only truncation is the spreadsheet row cap, with an explicit marker.
10. `agy` declares no capability until a smoke test proves read-only runs and attachments.
11. First-party plugins load through the `nyitl:` specifier.

## 14. Amendments from the design review

Gemini reviewed both designs and SPEC-011…017 on 2026-11-25 (15 high, 9 medium and 3 low findings). Every finding is applied below, except the `AGENTS.md` workspace map (L3), which is a governance file the owner updates once the plugin packages exist. This section overrides any earlier section it contradicts.

1. **First-party plugins (H1, H11).** In `nyitl:<name>`, the name must match `^[a-z][a-z0-9-]*$`. It resolves to `packages/plugin-<name>/src/index.mjs` beside the core's own package, never through `node_modules`, so a builder that creates the package needs no `npm install`; `loadPlugins` takes a `firstPartyDir` option for tests. Every file under the resolved package's `src/` is fingerprinted in tamper snapshots: by absolute path outside the repository, through `tamper.watch` and the global deny inside it. No spec allows `package-lock.json`.
2. **Plugin frontmatter (H2).** The spec parser drops unknown keys today. It now keeps unknown top-level frontmatter keys, verbatim, in `frontmatter.extensions` (`Record<string, unknown>`). Plugins validate their own sections; `intake` is read from `frontmatter.extensions.intake`.
3. **The command context (H4, H5, M1).**
   - `human.requireTty()` throws a `CommandRefusal` unless stdin and stdout are TTYs.
   - `human.withRunLock(fn)` calls `fn(handle)`. Only the handle carries `commitPaths({ paths, message })` and `runReadOnly(...)`, so a command cannot commit, or run an adapter read-only, without holding the lock.
   - `handle.runReadOnly({ adapter, adapterOptions, prompt, attachments, timeoutMs })` (SPEC-012) needs a clean tree. It snapshots `HEAD`, the branch, the in-progress git operations and the tamper fingerprints, and runs the adapter with `readOnly: true`. In a `finally` that also runs on abort and timeout, it restores every changed path and resets `HEAD` if it moved on the same branch, then rejects with a `ReadOnlyViolation` naming what changed. It also rejects on a non-zero exit, a timeout or an abort. It resolves with `{ resultText, usage }` only for a clean, successful run. Plugins never import restore or tamper helpers; the earlier wording of section 9 is withdrawn.
   - `ctx.runtime` is a frozen snapshot of the plugin runtime (adapters, gates, compressors, converters, …), so a command sees what other plugins registered.
   - `ctx.git`: `lsFiles(paths)` returns `Array<{ path, mode }>` (`git ls-files --stage -z`); `status(paths)` returns `Array<{ code, path }>` (`git status --porcelain=v1 -z -uall`, quotepath off); `authorIdent()` returns a string or `null`.
   - Plugin commands honour `--config <path>` and `NYITL_NO_USER_CONFIG=1` exactly as `run` does.
   - The SPEC-006 stub answers `nyitl persona` only when no plugin registers that command.
4. **Startup order with run guards (H7, M1, M9).** `run` and `resume`:
   1. check their status preconditions;
   2. take the lock;
   3. reconcile a crashed verdict, and on `resume` a crashed closure;
   4. load the plugins;
   5. call every guard, without stopping at the first block, on the reconciled set of `ready` goal specs this invocation can run: those whose dependencies are `built`, `done` or themselves in the set, narrowed to `--spec` when given.

   On a block, the command prints every reason, calls `dispose()`, releases the lock and exits 1, without creating a branch, changing the goal status or starting an iteration. The writes of step 3 stand: they are crash recovery, not progress. `--dry-run` takes no lock and runs steps 4–5 the same way.
5. **`nyitl plan` (H4, H6, H8, M3, M4).**
   - It runs inside `withRunLock` and calls the planner only through `runReadOnly`.
   - Order: the preconditions; the adapter must declare `readOnly`; conversion; then the adapter must declare every attachment media needed by the drawings, the PDFs and the converters' attachments that are not ignored; the run.
   - There is no conversion cache. Converters write into a fresh `.nyitl/intake/<id>/run-<n>/` folder, removed when the command ends. A converter's attachment must be an existing regular file inside that folder.
   - A converter's text result may carry `warnings: string[]` (such as the row-cap marker), which `plan` prints. `maxBytes` is a ceiling: a converter that would exceed it fails; it never truncates silently.
   - Rendering: the frontmatter is written with `yaml.stringify`. `title` and each requirement must be a single line without control characters. No line of `notes` may start with `#` or contain `**Objective:**`, and `notes` are rendered as a blockquote. After rendering, the parsed spec must hold exactly the plan's requirements, one `## Human verification` section, and the objective `TODO(human)`.
   - Validation also requires a non-empty `title` and `requirements`, and `sources` that are content files (not metadata, not ignored). The keys are exact: `goal` holds `title`; `commit` holds `type` and an optional `scope`; `scope` holds `allow`. A `scope.allow` glob is refused when it matches a protected file, or when its literal prefix (the segments before the first one holding `*` or `?`) and a protected directory are prefixes of one another. Protected means the global deny. The Scope gate still enforces the global deny at run time; this check is defence in depth.
   - The frontmatter written also holds `kind: task`, `context_files: []`, and `depends_on` with the plan's keys mapped to the new IDs.
   - Adapter options: `adapterOptions` apply to the plugin's `adapter`. With `--adapter`, the options are the builder's when it names the builder's adapter, and empty otherwise.
   - `--replace-drafts` deletes the old drafts before numbering, so their IDs are reused. The goal file in use (`--goal` or the default) is rewritten when it lists only those drafts. `--goal` must be inside the repository. Records are named `plan-<n>`, with `n` counted from 1. An empty slug becomes `spec`.
6. **Bundles (H8, H9, M5).**
   - `<id>` and `intake.bundle` must match `^[a-z0-9][a-z0-9-]{0,62}$` wherever they are read. `intake.hash` must match `^sha256:[0-9a-f]{64}$`, and `intake` holds exactly those two keys.
   - The root-level `bundle.yaml` and `approval.json` have the role `metadata`: they are never converted, sent, counted against `maxContextBytes` or accepted as `sources`. `bundle.yaml` is required.
   - `ignore` holds exact bundle-relative paths of existing content files.
   - A bundle is clean when `git status --porcelain=v1 -z -uall` reports nothing in its folder (no staged, modified, deleted or untracked file), when `git ls-files --stage` shows no mode `120000` (symbolic link) or `160000` (submodule), and when the folder itself is not a symbolic link.
   - Manifest lines are sorted by their UTF-8 bytes (`Buffer.compare`).
   - `approval.json` counts only when it parses, holds every field of 4.1 with the right type, and its `bundle` equals the id. Anything else is `invalid`, which blocks like `missing`.
   - `plan` refuses a bundle with no content file.
   - Plugin names are pinned: `nyitl:intake` and `nyitl:personas`. A `converters` entry that names an unknown converter, or one that does not handle that extension, is a ConfigError.
7. **ZIP and OOXML (H10, M6).**
   - Decompression is asynchronous (`zlib.inflateRaw`), with `maxOutputLength` set to what is left of the limit, so 64 MiB per entry and per archive hold whatever the headers claim. Only methods 0 and 8 are read. ZIP64 sentinels and the ZIP64 locator are rejected, and so are the encryption bits 0 and 6. Each entry's data offset comes from its local header. The abort signal is checked between entries and between sheets.
   - XML: namespace prefixes are ignored (local names only); CDATA and comments are handled; a UTF-8 BOM is stripped.
   - `.docx`: a paragraph's heading level comes from its `w:outlineLvl`, from its style's (read from `word/styles.xml`), or from a style named `heading N`. Any paragraph with `w:numPr` is a list item `- `. Table cells escape `|` and join their paragraphs with `<br>`. The opening note lists only the kinds of skipped content actually present.
   - `.xlsx`: sheets are found through `xl/workbook.xml` and `xl/_rels/workbook.xml.rels`, and cells are placed by their `r` reference. Rich shared strings join their `t` runs and skip `rPh`. Cached formula strings (`t="str"`) are kept. Dates honour `date1904` and Excel's 1900 leap-year bug, and render as `YYYY-MM-DD`, or `YYYY-MM-DDTHH:MM:SS` when the serial has a time part. `maxSheetRows` counts the rows of the used range, the first included. The marker reads `… <n> more rows omitted (maxSheetRows)` and is also returned as a warning.
8. **Adapters (M2).**
   - `NYITL_READ_ONLY=1` is set only when `readOnly` is requested, and `NYITL_ATTACHMENTS` only when there are attachments.
   - A read-only `claude` run also passes `--disallowedTools Edit Write Bash NotebookEdit`, so the user's own settings cannot allow those tools again. The opt-in smoke tests pin the exact flags.
   - Attachment paths must be absolute.
   - A plugin adapter without `capabilities` is treated as `{ readOnly: false, attachments: [] }`.
   - `AdapterCapabilityError` is exported from `@nyitl/core`.
   - SPEC-012 depends on SPEC-011, since it implements `runReadOnly` on the lock handle.
9. **Spec dependencies (H3).** SPEC-014 depends on SPEC-011 and SPEC-013, and its verify command includes SPEC-013's suite. `intake show` prints each converted file's converter (SPEC-014).
10. **SPEC-011's contract (2026-12-02).** Before its locked tests, SPEC-011 pins what sections 7.1–7.4 and items 1–4 left loose. The runtime holds `commands` by name, each with its `plugin` and that plugin's `options` (`{}` without), and `runGuards` with their `plugin`. A name registered twice is a ConfigError even within one plugin, as SPEC-008 does for the other capabilities. The CLI takes `--config <path>` or `--config=<path>` out of a plugin command's arguments wherever it stands before `--`, so a command never has to know about it. `specsDir` is absolute, in every context that carries it. `loadSpecIndex()` resolves to the spec index map, and `runtime` is a frozen snapshot without `dispose`, so a command cannot tear down what the CLI owns. `git.lsFiles` and `git.status` cover the whole repository without `paths`, and a rename reports its new path; `authorIdent()` is the `Name <email>` part of `git var GIT_AUTHOR_IDENT`. `commitPaths` resolves with the new commit's SHA and stages deletions too; `commit.sign` maps as in the closure (`-S`, `--no-gpg-sign`, nothing for `auto`). The run-guard context names the spec index `index` and holds the runnable `ready` specs themselves as `specs`, in run order, so SPEC-013's guard can read each spec's `frontmatter.extensions`; a malformed guard answer blocks, as a fail-closed guard must. A plugin command that throws or returns anything but an integer from 0 to 255 exits 1; a `CommandRefusal` prints only its message. `nyitl:<name>` resolves under the folder that holds the core's package, and `loadConfig` takes `firstPartyDir` too, so the files it fingerprints are the files `loadPlugins` imports; a missing first-party plugin names the path it looked for. `frontmatter.extensions` is `{}` when a spec has no unknown key. `report` is reserved too, for SPEC-025's strategy report. The review of the locked tests added: a `--config` without a path exits 1, and `--` reaches the command unchanged; the no-match listing and the `persona` stub dispose of the plugins they loaded; `commit.sign: auto` passes no signing flag; a guard's `reasons` must be a non-empty list of strings that are not blank, or the guard blocks as malformed; `loadConfig` resolves `nyitl:` names to fingerprint their files but never fails on a missing one, so `optional: true` still reaches `loadPlugins`; and a `resume` after a crash finishes recovering the crashed iteration before loading any plugin, because loading a plugin runs its code: it stops on the `tamper` breaker, or restores the protected paths the iteration changed and logs them, as it already does for the configuration file. This extends step 3 of item 4.
