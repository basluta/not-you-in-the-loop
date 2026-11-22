# The not-you-in-the-loop Manifesto

AI agents can write code faster than any of us. The bottleneck is no longer typing; it is **supervision**. We sit in the loop, watching a terminal, re-reading diffs, catching the test that was quietly rewritten, the file that should never have been touched, the bill that kept climbing overnight.

That is not collaboration. That is babysitting.

`nyitl` exists to take you out of the loop without taking you out of control. You decide **what** must be true, and you are the one who checks that it is. The loop decides **how**, inside boundaries it cannot talk its way out of, and it hands you a receipt for every step.

## The person is the problem, and the solution

Anyone who builds with agents for long enough learns the same uncomfortable lesson: the weakest part of the loop is the person in it. We get tired. We approve diffs we only skimmed. The more an agent produces, the less of it we really read. The person is the problem.

The person is also the only solution. An agent can write code, run tests, even review another agent's diff. It cannot want anything, and only someone who wants something can tell whether they got it.

For decades, code was where we met our software. We wrote it by hand, and by writing it we understood it. Code was the outward form of what we meant: the thing we put outside ourselves and could point at. Agentic development can skip that step. Code now gets written without passing through anyone's hands, and "I wrote it, so I know what it does" no longer holds. So we have to rethink what we are in this process, and what we do in it.

Our answer: development needs a new junction, a place where human and machine meet, and a new end. We find both in **verification**. It is the end in both senses of the word: where the work stops, and what the work is for.

### Necessary complexity

Fred Brooks split the complexity of software into the accidental kind, which comes from how we express and produce code, and the essential kind, which comes from the problem itself. No tool, he argued, removes the essential kind: "The hardest single part of building a software system is deciding precisely what to build." Agents are the strongest tool yet against accidental complexity. They leave the essential kind untouched and push it to the two ends of the loop: deciding what must be true, and confirming that it is. Software engineering does not become simpler. Its necessary complexity moves to where only a person can stand. `nyitl` puts contracts and verification where that complexity lives, and gates, budgets and receipts around the machinery that serves them.

### Judgment cannot be handed over (Kant)

Kant observed that the understanding can be equipped with rules, but that judgment, the ability to tell whether a case falls under a rule, "is a peculiar talent which can be practised only, and cannot be taught." Tests are rules. Deciding that a green suite means the system does what we wanted is judgment. Rules for applying our rules would need judgment of their own to be applied, and so on without end. The regress stops at a person.

### The tool shows itself in use (Heidegger)

Heidegger noticed that a tool that works withdraws from view: the hammer disappears into the hammering and becomes conspicuous only when it breaks. Software behaves the same way. A test suite inspects the system as an object with properties; a person meets it as a tool in use, in the middle of a real task, where its failures show up as broken work. He also wrote that the essence of technology is nothing technological: it is a way of ordering the world, not just a set of instruments. Modern technology, he warned, tends to order everything as standing-reserve, a stock on call, until people risk being ordered as stock too. A human who babysits an agent has become exactly that: a component on call in someone else's loop. `nyitl` refuses that role on your behalf.

### Outside the system (Gödel)

Gödel proved that any consistent, effectively axiomatized formal system able to express basic arithmetic contains true statements it cannot prove, and cannot prove its own consistency from within. We use this as an analogy, not as a theorem about software: a closed loop of agents, tests and auditors cannot certify, from the inside, that it does what it was meant to do. To see a system from within, you first have to step outside it. That is the place this project gives you. Not in the loop: outside it, where the loop can be judged.

### What follows

Every sprint ends the same way. Before the loop starts, the human writes into the spec (the contract, and the single source of truth) the objective they will check in person. When the machine has finished, the human checks it. No gate, auditor or persona can sign that check for them.

The check matters to three parties:
- **The human**, who learns whether they got what they asked for.
- **The people** who will depend on the software.
- **The agents**, because a human verdict is the only feedback that comes from outside their loop.

## Principles

### 1. Intent is human. Execution is not.
Humans write the constitution and the specs. Each spec is a contract and the single source of truth: its requirements, its acceptance tests and its human verification objective define what done means. Agents write everything needed to meet it. Nobody moves the goalposts, least of all the player.

### 2. The end is verification.
The machine can close a spec; only a person can accept it. Every sprint ends with the check the human declared in the contract before the loop started. Until that check passes, the work is built, not done.

### 3. Disk is the only memory.
Every iteration starts fresh and reads the truth from files: constitution, spec, last receipt. No long, drifting conversation history. If it isn't on disk, it doesn't exist.

### 4. Boundaries are enforced, not requested.
A prompt is advice; a gate is law. Scope, locked files and git metadata are checked after every iteration and after every test run. Out-of-bounds file changes are reverted and recorded. Tampering with git metadata, the run lock or past receipts stops the loop at once, until a human has looked.

### 5. No model grades its own work.
The builder never has the last word. An independent auditor, designed to run on a different model family, reads the full diff against the constitution and the spec. Maker and checker should never share a brain, and neither of them signs the human verification.

### 6. Tests are part of the contract.
An acceptance test the builder cannot edit is the cheapest, sharpest defense against cheating. Changing it to pass is not a shortcut; it is a breach.

### 7. Every iteration leaves a receipt.
What ran, what changed, which gates passed, what it cost, and what the human decided. Autonomy without an audit trail is just hope.

### 8. Stopping is a feature.
Iteration limits, stall detection, token and money budgets, tamper detection. A loop that knows when to stop is worth more than one that never gives up.

### 9. Take over without losing a line.
Pause any time. Your edits are never reverted, your commits are never rewritten, and the same verification gates (tests, hooks, auditor) check your work too. Autonomous and manual are two speeds of the same process, not two products.

### 10. Local, model-agnostic, light.
Your code, your machine, your choice of models. The core has no build step and almost no dependencies. Any agentic CLI can be the builder or the auditor.

### 11. We eat our own cooking.
Beyond its hand-built bootstrap core, `nyitl` is governed by its own constitution, built by its own loop and verified by its owner at the end of every sprint. If it isn't good enough to build itself, it isn't good enough to build your software.

## What nyitl is not

- **Not another agent.** It drives the agents you already use.
- **Not a way to remove humans.** It moves them to where they matter: declaring intent and verifying outcomes.
- **Not a cloud service.** Nothing leaves your machine except what your chosen models need.
- **Not an OS sandbox.** `nyitl` enforces repository boundaries after the fact and stops on tampering, but it does not isolate your machine or network. OS-level isolation stays with your agent CLI or your container.
- **Not magic.** Code executed by tests can still try to fool a test runner. That is why there is an auditor, and why the receipts exist. And no harness can stop a human from approving what they did not check: the verification is yours to do honestly.

## References

- Frederick P. Brooks Jr., "No Silver Bullet: Essence and Accidents of Software Engineering", *Computer* 20(4), 1987.
- Immanuel Kant, *Critique of Pure Reason*, A133/B172 (Kemp Smith translation, 1929).
- Martin Heidegger, *Being and Time* (1927), §§15–16; "The Question Concerning Technology" (1954).
- Kurt Gödel, "Über formal unentscheidbare Sätze der Principia Mathematica und verwandter Systeme I", *Monatshefte für Mathematik und Physik* 38, 1931.

---

*You are not in the loop. You are above it.*
