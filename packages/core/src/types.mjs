// Shared JSDoc typedefs. Import them with `@typedef {import('./types.mjs').X} X`.

/** @typedef {'draft'|'ready'|'built'|'done'} SpecStatus */
/** @typedef {'task'|'master'} SpecKind */
/** @typedef {'ubiquitous'|'event'|'state'|'unwanted'|'optional'|'complex'} EarsKind */

/**
 * @typedef {object} SpecBudget
 * @property {number} max_iterations
 * @property {number} max_tokens
 * @property {number} max_usd
 * @property {number} stall_limit
 * @property {number} iteration_timeout_ms
 */

/**
 * @typedef {object} GoalBudget
 * @property {number|null} max_tokens
 * @property {number|null} max_usd
 */

/**
 * @typedef {object} SpecFrontmatter
 * @property {string} id
 * @property {string} title
 * @property {SpecKind} kind
 * @property {SpecStatus} [status]
 * @property {string[]} depends_on
 * @property {string[]} context_files
 * @property {{type: string, scope?: string, trailers: Record<string, string>}} commit
 * @property {{allow: string[], deny: string[], locked: string[]}} scope
 * @property {{test?: string, typecheck?: string}} verify
 * @property {Partial<SpecBudget>} budget
 */

/**
 * @typedef {object} Requirement
 * @property {string} id
 * @property {EarsKind} kind
 * @property {string} text
 * @property {string|null} tracedTo
 */

/**
 * @typedef {object} ParsedSpec
 * @property {SpecFrontmatter} frontmatter
 * @property {Requirement[]} requirements
 * @property {{objective: string, text: string}|null} humanVerification
 * @property {string} body
 * @property {'\n'|'\r\n'} eol
 */

/**
 * @typedef {object} IndexedSpec
 * @property {string} id
 * @property {string} path Repo-relative.
 * @property {string} text
 * @property {ParsedSpec} parsed
 */

/**
 * @typedef {object} Goal
 * @property {string} id
 * @property {string} [title]
 * @property {Partial<GoalBudget>} [budget]
 * @property {string[]} specs
 */

/**
 * @typedef {object} Usage
 * @property {number|null} inputTokens
 * @property {number|null} outputTokens
 * @property {number|null} cacheTokens
 * @property {number|null} costUsd
 */

/**
 * @typedef {object} ChangedFile
 * @property {'A'|'M'|'D'|'R'|'T'} status
 * @property {string} path
 * @property {string} [oldPath]
 */

/** @typedef {'outside-allow'|'deny'|'locked'|'global-deny'|'agent-commit'|'nyitl-state'|'nyitl-added'|'locked-modified'|'verify-commit'|'special-file'} ViolationRule */

/**
 * @typedef {object} Violation
 * @property {string|null} path
 * @property {ViolationRule} rule
 */

/**
 * @typedef {object} GateResult
 * @property {string} name
 * @property {'pass'|'fail'|'skip'} status
 * @property {string} details
 * @property {string} [output]
 * @property {number|null} [exitCode]
 * @property {Usage} [usage]
 */

/**
 * @typedef {object} ReopenEntry
 * @property {string} spec
 * @property {number} round
 * @property {string} note
 */

/**
 * @typedef {object} GateCtx
 * @property {string} repoRoot
 * @property {IndexedSpec} spec
 * @property {ResolvedConfig} config
 * @property {string} constitution
 * @property {ChangedFile[]} changedFiles
 * @property {string} baseSha
 * @property {string} preIterHead
 * @property {number} round
 * @property {ReopenEntry[]} reopenFeedback
 * @property {{adapter: string, model: string|null}} builder The effective builder, after the CLI `--adapter` override.
 * @property {AbortSignal} signal
 * @property {() => Promise<string>} fullDiff
 */

/**
 * @typedef {object} Gate
 * @property {string} name
 * @property {(ctx: GateCtx) => Promise<Omit<GateResult, 'name'>>} run
 */

/**
 * @typedef {object} SpecState
 * @property {SpecStatus} status
 * @property {number} round
 * @property {{iterations: number, tokens: number, costUsd: number}} roundStart
 * @property {string|null} baseSha
 * @property {number} iterations Cumulative across rounds.
 * @property {number} tokens Cumulative across rounds; null usage counts as 0.
 * @property {number} costUsd Cumulative across rounds; null usage counts as 0.
 * @property {{tokens: number, costUsd: number}} roundNullUsage Iterations of the current round that reported `null` for the field.
 * @property {{tokens: number, costUsd: number}} [roundPartialUsage] Iterations of the current round that knew the field only in part (a builder or gate left it unknown); absent means none.
 * @property {{tokens: number, costUsd: number}} [nullUsage] Like roundNullUsage, over every round of the spec; absent means none.
 * @property {{tokens: number, costUsd: number}} [partialUsage] Like roundPartialUsage, over every round of the spec; absent means none.
 * @property {number} stallCount
 * @property {string|null} lastFailureSignature
 * @property {ReopenEntry[]} reopenFeedback
 * @property {string|null} builtCommit
 */

/**
 * @typedef {object} Snapshot
 * @property {string} spec
 * @property {number} iteration
 * @property {string} preIterHead
 * @property {string} branch
 * @property {string[]} inProgress
 * @property {Record<string, Record<string, string>>} fingerprints
 * @property {string|null} stateCopy
 */

/**
 * @typedef {object} RunOptions
 * @property {string} goalPath
 * @property {string|null} targetSpec
 * @property {string|null} adapter
 * @property {number|null} maxIterations
 * @property {number|null} maxUsd
 */

/** @typedef {'idle'|'running'|'paused'|'breaker'|'awaiting-verification'|'done'|'failed'} GoalStatus */
/** @typedef {'max_iterations'|'max_tokens'|'max_usd'|'stall'|'tamper'} BreakerReason */

/**
 * @typedef {object} Verifying
 * @property {string} spec
 * @property {number} round
 * @property {'pass'|'fail'} verdict
 * @property {string} note
 * @property {string} by
 * @property {string[]} reopened
 * @property {string} preVerifyHead
 * @property {string[]} [files] the repo-relative spec files the verdict rewrites; absent in older state
 */

/**
 * @typedef {object} State
 * @property {1} version
 * @property {string} goalId
 * @property {string} branch
 * @property {'autonomous'|'manual'} mode
 * @property {GoalStatus} status
 * @property {BreakerReason|null} breakerReason
 * @property {string|null} currentSpec
 * @property {RunOptions} runOptions
 * @property {{spec: string, preCloseHead: string, iteration: number}|null} closing
 * @property {Verifying|null} verifying
 * @property {Record<string, SpecState>} specs
 * @property {{iterations: number, tokens: number, costUsd: number}} totals
 */

/**
 * @typedef {object} ReceiptGate
 * @property {string} name
 * @property {'pass'|'fail'|'skip'} status
 * @property {string} details
 * @property {string} outputTail
 * @property {Usage|null} usage
 */

/**
 * @typedef {object} Receipt
 * @property {string} spec
 * @property {number} round
 * @property {number} iteration
 * @property {string} startedAt
 * @property {string} endedAt
 * @property {{adapter: string, exitCode: number|null, timedOut: boolean, usage: Usage}} builder
 * @property {{files: ChangedFile[], insertions: number, deletions: number, treeHash: string}} diff
 * @property {Violation[]} violations
 * @property {ReceiptGate[]} gates
 * @property {string|null} failureSignature
 * @property {'pass'|'fail'|'paused'|'breaker'} verdict
 * @property {string|null} checkpoint The commit this iteration produced: its checkpoint, or the spec's final commit when it closed the spec.
 * @property {string[]} warnings
 */

/**
 * @typedef {object} VerificationReceipt
 * @property {string} spec
 * @property {'human-verification'} kind
 * @property {number} round
 * @property {'pass'|'fail'} verdict
 * @property {string} note
 * @property {string} by
 * @property {string} at
 * @property {string} commit
 * @property {string[]} reopened
 * @property {string[]} warnings
 */

/**
 * @typedef {object} AdapterRunInput
 * @property {string} prompt
 * @property {string} cwd
 * @property {AbortSignal} signal
 * @property {number} timeoutMs
 * @property {string[]} verifyCommands
 */

/**
 * @typedef {object} AdapterResult
 * @property {number|null} exitCode
 * @property {boolean} timedOut
 * @property {string} stdoutTail
 * @property {string} stderrTail
 * @property {Usage} usage
 * @property {string} resultText The model's final text, unwrapped from any JSON envelope.
 */

/**
 * @typedef {object} Adapter
 * @property {string} name
 * @property {(i: AdapterRunInput) => Promise<AdapterResult>} run
 */

/**
 * @typedef {object} ConfigHooks
 * @property {(ctx: any) => unknown} [beforeIteration]
 * @property {(ctx: any, receipt: Receipt) => unknown} [afterGates]
 * @property {(ctx: any, reason: BreakerReason) => unknown} [onBreaker]
 * @property {(ctx: any, receipt: Receipt) => unknown} [onSpecBuilt]
 * @property {(ctx: any, receipt: VerificationReceipt) => unknown} [onSpecVerified]
 */

/**
 * @typedef {object} ResolvedConfig
 * @property {{adapter: string, options: Record<string, any>}} builder
 * @property {{adapter: string, model?: string, timeout_ms: number, options: Record<string, any>}|null} auditor
 * @property {{specs: string, constitution: string}} paths
 * @property {{files: string[]}} context
 * @property {{test?: string, typecheck?: string, timeout_ms: number}} verify
 * @property {Partial<SpecBudget>} budget
 * @property {Partial<GoalBudget>} goalBudget
 * @property {{sign: 'auto'|boolean, trailers: Record<string, string>}} commit
 * @property {{watch: string[]}} tamper
 * @property {ConfigHooks} hooks
 * @property {Gate[]} gates
 */

export {};
