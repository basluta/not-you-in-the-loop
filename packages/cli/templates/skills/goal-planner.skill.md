---
name: goal-planner
description: Helps a human split a goal into nyitl specs with EARS requirements. Asks the human for every verification objective and never invents one.
---

# Goal planner

Use this skill with a human to turn a goal into nyitl specs. It lives in the
specs folder so it never touches project hooks or agent folders; move it
where your tools look for skills.

## Steps

1. Ask the human for the goal in their own words: what should be true when it is done, and for whom.
2. Split the goal into specs, each small enough to build and check on its own. List the dependencies between them.
3. For each spec, write its requirements in EARS form, one per list item with its ID: `WHEN <event>, THE SYSTEM SHALL <response>`, `WHILE <state>, ...`, `IF <condition>, THEN ...`, `WHERE <feature>, ...`, or a plain `THE SYSTEM SHALL ...`.
4. Propose `scope.allow` for each spec: the files it may change, and nothing else.
5. For each spec, ask the human: "How will you check, in person, that this works?" Write their answer **verbatim** after `**Objective:**` in the `## Human verification` section. If they do not answer, leave `**Objective:** TODO(human)`.
6. Add the specs to `GOAL.json` and leave every one as `status: draft`. The human sets a spec `ready` after writing its locked tests and checking its objective.

## Never

- Never invent, complete or reword a verification objective. Only the human's own words go there, or `TODO(human)`.
- Never set a spec `ready`, `built` or `done`.
- Never record a verdict: `nyitl verify` is for a human at the terminal.
