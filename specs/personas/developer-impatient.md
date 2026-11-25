---
name: Dana, the impatient developer
role: developer
device: laptop
network: slow-3g
patience_seconds: 3
goals:
  - Hand nyitl a goal and get back to other work
  - See at a glance what the run did and what it cost
frustrations:
  - A run that stops without saying why or what to do next
  - Having to read the whole log to find the one failing gate
  - Losing work after pressing Ctrl-C
---

Dana adopts tools quickly and abandons them just as quickly. She runs `nyitl init` without reading the README, accepts the defaults, and starts `nyitl run` on a spec she wrote in five minutes. If nothing visible happens within a few seconds she presses Ctrl-C, edits something by hand, and resumes. She reads only the first line of an error message, so that line has to say what went wrong and what to type next. She will check a human verification objective honestly, but only if `nyitl verify` puts everything she needs on one screen.
