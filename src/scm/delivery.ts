import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { AgentCli, AgentCliResult } from '../harness/agent-cli.js';
import { logger } from '../lib/logger.js';
import { boundFailingTests, CI_FAILURE_CAUSES } from './ci-diagnosis.js';
import {
	PULL_REQUEST_CONTEXT_FILENAME,
	type PullRequestContext,
	type PullRequestReview,
} from './pull-request-context.js';

const execFileAsync = promisify(execFile);

// Git exports repository-local variables while running hooks. They override
// `cwd`, so carrying them into a worktree delivery can redirect commands to
// the hook's repository/index. Preserve transport/auth variables, but always
// let the requested worktree determine repository location.
const repositoryLocalGitEnvironment = [
	'GIT_ALTERNATE_OBJECT_DIRECTORIES',
	'GIT_CONFIG',
	'GIT_CONFIG_PARAMETERS',
	'GIT_OBJECT_DIRECTORY',
	'GIT_DIR',
	'GIT_WORK_TREE',
	'GIT_IMPLICIT_WORK_TREE',
	'GIT_GRAFT_FILE',
	'GIT_INDEX_FILE',
	'GIT_NO_REPLACE_OBJECTS',
	'GIT_REPLACE_REF_BASE',
	'GIT_PREFIX',
	'GIT_INTERNAL_SUPER_PREFIX',
	'GIT_SHALLOW_FILE',
	'GIT_COMMON_DIR',
] as const;

/**
 * The environment a `git` invocation must run with when `cwd` alone decides which
 * repository it acts on. Exported because every worktree-scoped git read needs the
 * same scrubbing, not only delivery's writes — the checkpoint continuation gate
 * (`src/pipeline/checkpoint.ts`) reads `git status` inside a worktree and would
 * otherwise be redirected by an inherited `GIT_DIR`/`GIT_WORK_TREE`. One list, so
 * the two cannot drift.
 */
export function gitEnvironmentForCwd(): NodeJS.ProcessEnv {
	const env = { ...process.env };
	for (const key of repositoryLocalGitEnvironment) delete env[key];
	return env;
}

export const VerificationSchema = z.object({
	command: z.string().min(1),
	outcome: z.literal('passed'),
});

export const ImplementationHandoffSchema = z
	.object({
		/**
		 * The implementer's one-line summary of the change (issue #1242) — the
		 * `{subject}` SWARM renders the repository's commit subject pattern with. The
		 * agent no longer writes the subject's format itself.
		 */
		subject: z.string().min(1).max(200).optional(),
		/**
		 * The whole Conventional Commits subject a pre-#1242 hand-off carried. Still
		 * accepted, so a delivery resumed from a worktree an older prompt prepared
		 * completes: its type and summary are read back out of it.
		 */
		commitSubject: z.string().min(1).max(200).optional(),
		verification: z.array(VerificationSchema).min(1),
		summary: z.string().min(1),
		limitations: z.array(z.string()).default([]),
		readyForDelivery: z.literal(true),
		/**
		 * The implementer's `{work_type}` (issues #1241, #1242 — the branch name's and
		 * the commit subject's) and `{friendly_name}` for a branch name pattern that has
		 * one. Free strings on purpose, normalised by the phase with fallbacks: a
		 * malformed naming hint must never cost a whole delivery.
		 */
		workType: z.string().optional(),
		friendlyName: z.string().optional(),
	})
	.refine((handoff) => handoff.subject !== undefined || handoff.commitSubject !== undefined, {
		message: 'subject is required',
		path: ['subject'],
	});
export type ImplementationHandoff = z.infer<typeof ImplementationHandoffSchema>;

/**
 * A command the reviewer ran, and whether it passed. Unlike
 * {@link VerificationSchema} — which the *implementation* hand-off uses, where a
 * failing command means the work isn't deliverable — a reviewer's failing
 * command is itself evidence for a finding, so `failed` is a legitimate outcome
 * to report rather than a reason to reject the hand-off (issue #470).
 */
export const ReviewVerificationSchema = z.object({
	command: z.string().min(1),
	outcome: z.enum(['passed', 'failed']),
});

/**
 * Severity decides two things mechanically: which slots a finding must fill
 * (see {@link ReviewHandoffSchema}'s refinement) and the run's verdict. Only
 * `blocker`/`major` block a PR.
 */
export const REVIEW_FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const;
export type ReviewFindingSeverity = (typeof REVIEW_FINDING_SEVERITIES)[number];

/** Closed vocabulary, so the same defect gets the same label on every model/CLI (issue #470). */
export const REVIEW_FINDING_CATEGORIES = [
	'correctness',
	'security',
	'contract',
	'performance',
	'test-coverage',
	'docs',
	'consistency',
] as const;

/** Whether a severity blocks the PR — the single rule the verdict derives from. */
export function isBlockingSeverity(severity: ReviewFindingSeverity): boolean {
	return severity === 'blocker' || severity === 'major';
}

/** What a re-review concluded about a finding an earlier pass raised. */
export const REVIEW_CARRIED_STATUSES = ['resolved', 'partial', 'outstanding', 'regressed'] as const;

/**
 * A single value, read as the one-element list a list slot wants.
 *
 * Normalizing the *shape* of a prose slot is deliberately not the latitude the
 * semantic rules refuse to give (see {@link checkVerdictMatchesSeverities}): what
 * a verdict means has to be identical whichever model produced the review, whereas
 * whether one named test arrived as `"x"` or `["x"]` is a JSON accident with a
 * single correct reading — and issue #861 threw away a complete review, every
 * finding traced through the checkout, over exactly that. `undefined`/`null` pass
 * through so `.optional()`/`.default()` still decide an absent slot, and every
 * element is still validated, so an empty or blank list still fails closed.
 *
 * `z.preprocess` is the established mechanism here (`src/scm/events.ts`,
 * `src/pm/events.ts`, `src/queue/jobs.ts`), though those are all whole-envelope
 * legacy upgraders — per-slot shape tolerance is a new usage of it.
 */
function asList(value: unknown): unknown {
	if (value === undefined || value === null || Array.isArray(value)) return value;
	return [value];
}

/**
 * A list of strings, read back as the single block of prose a text slot wants —
 * {@link asList}'s mirror, for a slot whose shape went the other way. Joined with
 * a space, never a newline: `compactFinding` (`src/pipeline/review-body.ts`)
 * renders `evidence` and `suggestion` inline in one Markdown line, which a newline
 * would break. Anything that is not a list of strings passes through untouched, so
 * Zod reports the real defect instead of a stringified object.
 */
function asText(value: unknown): unknown {
	if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) return value;
	return value.join(' ');
}

/** A free-text slot, tolerant of a model that split it across a list. */
const textSlot = () => z.preprocess(asText, z.string().min(1));
/** A list-of-strings slot, tolerant of a model that wrote a single entry bare. */
const textListSlot = () => z.preprocess(asList, z.array(z.string().min(1)).min(1));

/**
 * A free-text slot where **blank is absent** (issue #1037). `textSlot().optional()`
 * exempts only a *missing* key — `.optional()` wraps the effect, so Zod
 * short-circuits before the inner `min(1)` ever runs — while an explicitly present
 * `""` is parsed and fails as a raw `too_small` on `verification[n].detail`, naming
 * neither the command nor the outcome that required it. Moving `.optional()` inside
 * lets the preprocess see the absent key too, so a blank one reads the same way and
 * reaches the refinement that knows what the slot is for. Confirmed live: a
 * resolve-conflicts hand-off wrote `detail: ""` on two entries and a merge that was
 * already resolved, staged and verified was discarded over it.
 *
 * Deliberately a second factory rather than a change to {@link textSlot}: every
 * other slot's blank handling is unchanged, so this is the conflict hand-off's rule
 * and not a repo-wide relaxation of what an empty string means.
 */
const optionalTextSlot = () =>
	z.preprocess((value) => {
		const text = asText(value);
		return typeof text === 'string' && text.trim() === '' ? undefined : text;
	}, z.string().min(1).optional());

/**
 * One review finding. Every prose slot is shape-normalized; `id`, `severity` and
 * `category` deliberately are not, because an enum's shape *is* its semantics and
 * a joined id is a corrupted value rather than a recovered one.
 *
 * Exported so the prompt-contract audit (`tests/unit/pipeline/review.test.ts`)
 * derives the slot names it checks from the schema rather than a hand-kept list.
 */
export const ReviewFindingSchema = z.object({
	/** `F<n>`, minted by the pass that first raised it and carried by every later pass. */
	id: z.string().regex(/^F\d+$/, 'finding id must be F<n>'),
	title: textSlot(),
	severity: z.enum(REVIEW_FINDING_SEVERITIES),
	category: z.enum(REVIEW_FINDING_CATEGORIES),
	/** Required at every severity: the `file:line` anchors the claim rests on. */
	evidence: textSlot(),
	// Blocking tier (blocker/major) — required there, forbidden below it. `tests`
	// is a list like `fixPlan` rather than a bare string (issue #861): two adjacent
	// slots of the same tier disagreeing on cardinality is what a model continuing
	// the pattern kept getting wrong, and there was never a reason for them to.
	failureScenario: textSlot().optional(),
	impact: textSlot().optional(),
	fixPlan: textListSlot().optional(),
	tests: textListSlot().optional(),
	// Compact tier (minor/nit) — one paragraph instead of five slots, because the
	// suggestion *is* the plan and the full treatment turns a naming nit into 200
	// words. `downgradeRationale` is the pressure valve: it lets a reviewer justify
	// calling something minor rather than quietly parking a real defect there.
	suggestion: textSlot().optional(),
	downgradeRationale: textSlot().optional(),
});

export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

const ReviewDocCheckSchema = z.object({
	// `path` stays a plain string: joining a list of path fragments would produce a
	// path naming no document, which is a corrupted value rather than a recovered one.
	path: z.string().min(1),
	status: z.enum(['accurate', 'updated', 'not-applicable', 'stale']),
	note: z.preprocess(asText, z.string()).optional(),
});

export type ReviewDocCheck = z.infer<typeof ReviewDocCheckSchema>;

const ReviewCarriedSchema = z.object({
	id: z.string().regex(/^F\d+$/, 'carried finding id must be F<n>'),
	title: textSlot(),
	status: z.enum(REVIEW_CARRIED_STATUSES),
	detail: textSlot(),
});

export type ReviewCarriedFinding = z.infer<typeof ReviewCarriedSchema>;

/**
 * One split sibling whose whole scope this pull request delivers in addition to
 * its own (issue #953) — the reviewer's fold-in declaration, stated as data
 * rather than left to be pattern-matched out of prose.
 *
 * Declared only after tracing that sibling's acceptance criteria through *this*
 * diff; two tasks merely looking related is not a declaration. Nothing acts on it
 * in this phase — it is rendered into the posted review and persisted on the
 * Review run row, so the decision is auditable at the moment it is taken. What
 * acts on it is the merge of this very pull request
 * (`src/dispatch/absorbed-child-settle.ts`, issue #959), which settles each
 * declared card only after re-proving it is a split child SWARM created.
 */
export const ReviewAbsorbedSchema = z.object({
	/** The sibling card's issue URL, exactly as the board shows it. */
	url: z.string().min(1),
	/** Human reference for logs, comments and the rendered body — e.g. `#947`. */
	reference: z.string().min(1),
	/** Which of that task's acceptance criteria this pull request delivers, and where. */
	evidence: textSlot(),
});

export type ReviewAbsorbed = z.infer<typeof ReviewAbsorbedSchema>;

/** Which slots each severity tier must fill, and which it must leave empty. */
const BLOCKING_SLOTS = ['failureScenario', 'impact', 'fixPlan', 'tests'] as const;
const COMPACT_SLOTS = ['suggestion', 'downgradeRationale'] as const;

/**
 * Enforce the two rendering tiers, and unique finding ids.
 *
 * Done in the schema rather than asked for in the prompt because a model can
 * neither be trusted to pad a nit into five slots nor to trace a blocker's
 * failure scenario — and the renderer (`src/pipeline/review-body.ts`) relies on
 * each tier's slots being present. Ids must be unique because a re-review's
 * disposition and the respond-to-review flow key on them, so a collision would
 * silently merge two problems into one.
 */
function checkFindingTiers(findings: readonly ReviewFinding[], ctx: z.RefinementCtx): void {
	const seen = new Set<string>();
	for (const [index, finding] of findings.entries()) {
		if (seen.has(finding.id))
			ctx.addIssue({
				code: 'custom',
				path: ['findings', index, 'id'],
				message: `duplicate finding id ${finding.id}`,
			});
		seen.add(finding.id);
		checkFindingSlots(finding, index, ctx);
	}
}

/** One finding's required/forbidden slots for its tier. Split out for the complexity budget. */
function checkFindingSlots(finding: ReviewFinding, index: number, ctx: z.RefinementCtx): void {
	const blocking = isBlockingSeverity(finding.severity);
	const required = blocking ? BLOCKING_SLOTS : ([COMPACT_SLOTS[0]] as const);
	const forbidden = blocking ? COMPACT_SLOTS : BLOCKING_SLOTS;
	const issue = (field: string, message: string) =>
		ctx.addIssue({
			code: 'custom',
			path: ['findings', index, field],
			message: `${finding.id} is ${finding.severity}, so ${field} ${message}`,
		});
	for (const field of required) if (finding[field] === undefined) issue(field, 'is required');
	for (const field of forbidden) if (finding[field] !== undefined) issue(field, 'must be omitted');
}

/**
 * Every carried item a re-review did **not** resolve must reappear in `findings`
 * under the same id.
 *
 * Without this the two lists are independent, so a re-review could render a
 * disposition table reading "F1 ❌ not addressed" above the verdict `approve` —
 * clearing the review gate and, with merge automation on for the PR's repository
 * (`repositories[].autoMerge`), merging a PR whose requested changes were never made. Routing the item through
 * `findings` instead of coupling it to the verdict directly is deliberate: it
 * lets {@link checkVerdictMatchesSeverities} do the verdict work from the
 * severity the reviewer assigns, so a still-outstanding *nit* from an earlier
 * pass can be approved while a still-outstanding blocker cannot. It is also what
 * makes an `F<n>` id stable across passes rather than merely unique within one.
 */
function checkCarriedItemsAreReported(
	carried: readonly ReviewCarriedFinding[],
	findings: readonly ReviewFinding[],
	ctx: z.RefinementCtx,
): void {
	const reported = new Set(findings.map((f) => f.id));
	for (const [index, item] of carried.entries()) {
		if (item.status === 'resolved' || reported.has(item.id)) continue;
		ctx.addIssue({
			code: 'custom',
			path: ['carried', index, 'status'],
			message: `${item.id} is ${item.status}, so it must also appear in findings under the same id`,
		});
	}
}

/**
 * A card may be declared absorbed at most once.
 *
 * Enforced rather than instructed, for the same reason
 * {@link checkVerdictMatchesSeverities} is: two entries naming the same sibling
 * would have the code that eventually acts on the declaration settle that card
 * twice, and a duplicate is a JSON slip no reviewer intends.
 */
function checkAbsorbedAreDistinct(absorbed: readonly ReviewAbsorbed[], ctx: z.RefinementCtx): void {
	const seen = new Set<string>();
	for (const [index, entry] of absorbed.entries()) {
		if (seen.has(entry.url))
			ctx.addIssue({
				code: 'custom',
				path: ['absorbed', index, 'url'],
				message: `duplicate absorbed task ${entry.reference} (${entry.url})`,
			});
		seen.add(entry.url);
	}
}

/**
 * The verdict is a pure function of the severity histogram, so it is enforced
 * rather than instructed — this is what makes "blocker" and "approve" mean the
 * same thing whichever model produced the review, which prose alone never
 * achieved.
 */
function checkVerdictMatchesSeverities(
	verdict: 'approve' | 'request-changes',
	findings: readonly ReviewFinding[],
	ctx: z.RefinementCtx,
): void {
	const blocking = findings.filter((f) => isBlockingSeverity(f.severity));
	if (blocking.length > 0 && verdict !== 'request-changes')
		ctx.addIssue({
			code: 'custom',
			path: ['verdict'],
			message: `${blocking.map((f) => f.id).join(', ')} ${blocking.length === 1 ? 'is' : 'are'} blocker/major, so the verdict must be request-changes`,
		});
	if (blocking.length === 0 && verdict === 'request-changes')
		ctx.addIssue({
			code: 'custom',
			path: ['verdict'],
			message: 'request-changes requires at least one blocker/major finding',
		});
}

/**
 * The Review phase's hand-off (issue #470). The agent fills **fields**, and
 * everything SWARM decides — the verdict submitted, the vote, Respond-to-review,
 * re-reviews, the merge — reads those fields, never prose. Since issue #1321 the
 * agent also writes the posted report itself (`report`), following the structure
 * the Review prompt builds in, so a project can have it in its own language
 * through Custom prompt. That report is checked against these fields before it is
 * posted, and `src/pipeline/review-body.ts` renders the fallback from them, so a
 * report that drifted from the hand-off never hides a blocking finding. (The
 * pre-#470 shape had a free `body` and no fields at all, which is what let each
 * harness invent its own format *and* its own verdict wording.)
 *
 * `verdict` is deliberately only `approve`/`request-changes`. The old third
 * option, `comment`, mirrored `gh pr review`'s event flags rather than any SWARM
 * state, and it closed every exit at once: no merge dispatch (only `approve`
 * persists one), no Respond-to-review run (skipped as a minor verdict under the
 * default `skipOnMinors`), a consumed slot against `REVIEW_VERDICT_CAP`, and no
 * `manual-intervention-required` signal — so the PR looked reviewed and was
 * silently terminal. A reviewer that cannot reach a verdict must fail its run,
 * which retries, rather than post a terminal non-verdict.
 *
 * The **shape** of every prose slot is normalized before validation
 * ({@link asList}/{@link asText}) — a single entry read as a one-element list, a
 * list of strings read back as one string. That is not a weakening of the
 * enforcement {@link checkVerdictMatchesSeverities} exists for: every semantic
 * rule below still fails closed, and a slot whose type carries meaning (a
 * verdict, a severity, a category, an `F<n>` id, a document path, a command
 * line) is normalized nowhere.
 */
export const ReviewHandoffSchema = z
	.object({
		verdict: z.enum(['approve', 'request-changes']),
		/** The `## Scope` paragraph: what the change is and what was confirmed. */
		summary: textSlot(),
		verification: z.preprocess(asList, z.array(ReviewVerificationSchema).min(1)),
		/**
		 * One row per document the reviewed repository requires to stay current —
		 * its README plus whatever its own contributor/agent guide names. Which
		 * documents those are is the repository's business, not SWARM's: this phase
		 * reviews any project SWARM manages, so nothing here names a path.
		 */
		docsChecked: z.preprocess(asList, z.array(ReviewDocCheckSchema).min(1)),
		/** Conditions the reviewer found but that predate this PR, so they aren't charged to it. */
		preExisting: z.preprocess(asList, z.array(z.string().min(1))).default([]),
		findings: z.preprocess(asList, z.array(ReviewFindingSchema)).default([]),
		/**
		 * Re-review only: what became of each finding an earlier pass raised. Anything
		 * not `resolved` must also be reported in `findings` under the same id
		 * ({@link checkCarriedItemsAreReported}), which is what keeps the disposition
		 * table and the verdict from contradicting each other.
		 */
		carried: z.preprocess(asList, z.array(ReviewCarriedSchema)).default([]),
		/**
		 * The split siblings this pull request also delivers in full (issue #953).
		 * Empty on essentially every review, and deliberately **not** gated on the
		 * verdict: a fold-in noticed alongside a `request-changes` pass would
		 * otherwise be lost, because a re-review is scoped to the previously
		 * requested changes and would never restate it.
		 */
		absorbed: z.preprocess(asList, z.array(ReviewAbsorbedSchema)).default([]),
		/**
		 * The review report the agent wrote itself (issue #1321), following the
		 * structure built into the Review prompt, in the language the project's Custom
		 * prompt asks for. Prose, never semantics: the verdict, the vote and every later
		 * phase read the fields above, and SWARM posts this text only when it states the
		 * same verdict and names every blocking finding's id — otherwise it posts the
		 * report it renders from those fields (`src/pipeline/review-body.ts`). So a
		 * missing, blank or mis-typed report is dropped rather than failing the review.
		 */
		report: z
			.string()
			.transform((text) => text.trim() || undefined)
			.optional()
			.catch(undefined),
	})
	.superRefine((handoff, ctx) => {
		checkFindingTiers(handoff.findings, ctx);
		checkCarriedItemsAreReported(handoff.carried, handoff.findings, ctx);
		checkVerdictMatchesSeverities(handoff.verdict, handoff.findings, ctx);
		checkAbsorbedAreDistinct(handoff.absorbed, ctx);
	});

export type ReviewHandoff = z.infer<typeof ReviewHandoffSchema>;

/**
 * The pre-#470 hand-off shape, accepted **only** when resuming a delivery whose
 * worktree an older agent already wrote (`src/pipeline/review.ts`). A fresh run
 * must satisfy {@link ReviewHandoffSchema}; without this fallback an in-flight
 * half-delivered review would fail validation on every retry instead of
 * completing the submission it had already started.
 */
export const LegacyReviewHandoffSchema = z.object({
	verdict: z.enum(['approve', 'request-changes', 'comment']),
	body: z.string().min(1),
	findings: z
		.array(
			z.object({
				title: z.string().min(1),
				body: z.string().min(1),
				fixPlan: z.string().min(1),
			}),
		)
		.default([]),
});

export type LegacyReviewHandoff = z.infer<typeof LegacyReviewHandoffSchema>;

export const ReviewResponseHandoffSchema = z.object({
	outcome: z.enum(['fixed', 'pushed-back', 'no-findings']),
	body: z.string().min(1),
	commitSubject: z.string().min(1).max(200).optional(),
	verification: z.array(VerificationSchema).default([]),
});

export const CiResponseHandoffSchema = z.object({
	outcome: z.enum(['fixed', 'no-fix']),
	body: z.string().min(1),
	commitSubject: z.string().min(1).max(200).optional(),
	verification: z.array(VerificationSchema).default([]),
	// The structured half of a `no-fix` diagnosis (issue #1488), recorded on the run
	// row. Optional, so an older agent's or a resumed run's hand-off still validates,
	// and lenient, so a malformed diagnosis never fails the run it describes: a cause
	// outside the vocabulary (or a non-string) reads as none, and `failingTests` is
	// cut to what a diagnosis carries (`boundFailingTests`) — a non-array reads as none.
	cause: z.enum(CI_FAILURE_CAUSES).optional().catch(undefined),
	failingTests: z
		.array(z.unknown())
		.optional()
		.catch(undefined)
		.transform((names) => (names === undefined ? undefined : boundFailingTests(names))),
});

/**
 * What a command the conflict-resolver ran actually did. Wider than
 * {@link VerificationSchema}'s single literal for the same reason
 * {@link ReviewVerificationSchema} is (issue #470): an agent that ran the suite
 * and *proved* its failures predate the merge has a result to report, and one
 * literal left it only "claim it passed" or "lose the finished merge" — the
 * schema violation discards the whole run (issue #924, hit twice in one day,
 * both times after the resolution work was already done).
 *
 * - `passed` — the command succeeded on the merged tree.
 * - `pre-existing-failure` — it failed, and the identical failure was
 *   reproduced without this merge. Delivered: the merge did not break it.
 * - `failed` — it failed because of this merge, or the agent could not
 *   establish otherwise. Refused by the phase, nothing committed or pushed.
 */
export const CONFLICT_VERIFICATION_OUTCOMES = ['passed', 'pre-existing-failure', 'failed'] as const;

export const ConflictVerificationSchema = z.object({
	command: z.string().min(1),
	outcome: z.enum(CONFLICT_VERIFICATION_OUTCOMES),
	/** Required for either failing outcome — see {@link ConflictHandoffSchema}'s refinement. */
	detail: optionalTextSlot(),
});

export type ConflictVerification = z.infer<typeof ConflictVerificationSchema>;

/**
 * The Resolve-conflicts phase's hand-off. `outcome` is deliberately *not*
 * shape-normalized (an enum's shape is its semantics — the rule stated above
 * {@link ReviewFindingSchema}), so the prose both live incidents crammed into it
 * (`"passed: reproduced the identical 4 sessions.test.ts failures…"`) still
 * fails; `detail` is the slot that prose belongs in, and the refinement below is
 * what makes a failing outcome unreportable without it.
 */
export const ConflictHandoffSchema = z
	.object({
		status: z.literal('resolved'),
		body: z.string().min(1),
		verification: z.array(ConflictVerificationSchema).min(1),
	})
	.superRefine((handoff, ctx) => {
		for (const [index, entry] of handoff.verification.entries())
			if (entry.outcome !== 'passed' && entry.detail === undefined)
				ctx.addIssue({
					code: 'custom',
					path: ['verification', index, 'detail'],
					message: `'${entry.command}' is ${entry.outcome}, so detail is required: what failed, and — for pre-existing-failure — how you established this merge did not cause it`,
				});
	});

export type ConflictHandoff = z.infer<typeof ConflictHandoffSchema>;

export const DeliveryProgressSchema = z.object({
	deliveryId: z.string(),
	/**
	 * The branch this delivery pushes to, once decided (issue #1241). Recorded before
	 * the commit so a resumed delivery pushes to the name its first attempt chose
	 * rather than rendering another.
	 */
	branch: z.string().optional(),
	/**
	 * The commit subject this delivery commits with and titles its pull request by,
	 * once decided (issue #1242) — recorded beside {@link branch} for the same reason.
	 */
	commitSubject: z.string().optional(),
	/**
	 * The head of an abandoned pull request's branch this delivery replaces (issue
	 * #1334): an Implementation that starts afresh after its earlier pull request was
	 * closed reuses the branch name, so its push has to replace that head — and only
	 * that head ({@link pushLeaseArgs}). Recorded beside {@link branch} so a resumed
	 * delivery pushes under the same lease.
	 */
	replacingSha: z.string().optional(),
	commitSha: z.string().optional(),
	pushed: z.boolean().default(false),
	pullRequestNumber: z.number().int().positive().optional(),
	pullRequestUrl: z.string().url().optional(),
	reviewId: z.number().int().positive().optional(),
	commentId: z.number().int().positive().optional(),
	/**
	 * Whether the follow-up Review for a `fixed` Respond-to-review response has
	 * already been enqueued (issue #241) — checked before
	 * {@link ScheduleFollowUpReview} runs so a resumed delivery retry doesn't
	 * re-enqueue once the checkpoint is saved (the queue's own deterministic job
	 * id already absorbs a repeat in the narrower crash window before this is
	 * written).
	 */
	followUpEnqueued: z.boolean().default(false),
});
export type DeliveryProgress = z.infer<typeof DeliveryProgressSchema>;

export interface CreatePullRequestInput {
	baseBranch: string;
	branch: string;
	title: string;
	body: string;
}

export interface ScmDeliveryProvider {
	commitIdentity: { name: string; email: string };
	findPullRequest(branch: string): Promise<{ number: number; url: string } | undefined>;
	createPullRequest(input: CreatePullRequestInput): Promise<{ number: number; url: string }>;
	/**
	 * Push exactly `expectedSha` to `branch`. With `replacingSha` (issue #1334) the
	 * push may replace the remote branch, but only while it is still at that commit —
	 * a lease ({@link pushLeaseArgs}), never a blind force.
	 */
	pushBranch(
		cwd: string,
		branch: string,
		expectedSha: string,
		replacingSha?: string,
	): Promise<void>;
	submitReview(input: {
		prNumber: number;
		verdict: z.infer<typeof ReviewHandoffSchema>['verdict'];
		body: string;
		deliveryId: string;
	}): Promise<number>;
	postComment(input: { prNumber: number; body: string; deliveryId: string }): Promise<number>;
	/**
	 * Read a pull request's title, description, branches, URL and discussion
	 * (issue #1239) — the one read this seam carries, so a phase can hand the agent
	 * the pull request without the agent reaching for a provider-specific CLI. A
	 * read, not a mutation: it runs under the provider's own credential and changes
	 * nothing. Rejects with `ScmReadUnsupportedError` on a provider that has no
	 * reader yet.
	 */
	readPullRequestContext(prNumber: number): Promise<PullRequestContext>;
	/**
	 * Read the one submitted review a Respond-to-review run answers (issue #1240):
	 * author, state, summary body and its file-anchored comments. `reviewId` is the
	 * neutral id ingress put on the event — opaque here, interpreted only by the
	 * provider. A read under the provider's own credential. Rejects with
	 * `ScmReadUnsupportedError` on a provider without a reader, and with a plain
	 * error when the id does not resolve to a review on this pull request.
	 */
	readReview(prNumber: number, reviewId: string): Promise<PullRequestReview>;
}

export const HANDOFF_FILENAMES = {
	implementation: 'implementation_handoff.json',
	review: 'review_handoff.json',
	respondToReview: 'respond_to_review_handoff.json',
	respondToCi: 'respond_to_ci_handoff.json',
	resolveConflicts: 'resolve_conflicts_handoff.json',
	/**
	 * Not a phase delivery contract like the five above — the continuation
	 * hand-off an implementer phase keeps current so a run cut short can be
	 * continued from the recorded remainder (`src/pipeline/checkpoint.ts`,
	 * `docs/CHECKPOINTS.md` Tier 2). It is registered here precisely because
	 * {@link SCRATCH_PATHSPECS} is derived from this object: that is what makes
	 * `validatePreparedTree` reject it when tracked and `commitPreparedTree`
	 * unstage it, so it can never land in a customer PR.
	 */
	checkpoint: 'swarm_checkpoint.json',
} as const;

const PROGRESS_FILENAME = '.swarm_delivery.json';
// The pull-request context is SWARM's input to an agent rather than a hand-off,
// so it is scratch without being one of HANDOFF_FILENAMES.
export const SCRATCH_PATHSPECS = [
	...Object.values(HANDOFF_FILENAMES),
	PULL_REQUEST_CONTEXT_FILENAME,
	PROGRESS_FILENAME,
] as const;

export class DeliveryDeferredError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'DeliveryDeferredError';
	}
}

/**
 * A delivery failure no retry can get past, because nothing that runs between
 * attempts can change what it refused on (issue #839).
 *
 * Deliberately **not** a {@link DeliveryDeferredError}. A deferral preserves the
 * checkout and resumes the delivery *without re-running the agent*
 * ({@link resumedDeliveryAgent}), so the retry re-validates byte-identical state
 * and fails identically — spending the whole `MAX_RATE_LIMIT_RETRIES` budget and
 * its backoff while the preserved checkout keeps the branch away from the phase
 * that could actually unblock the PR. Every failure classifier keys deferral off
 * `DeliveryDeferredError` alone (`classifyDeferrable`,
 * `src/transport/assignment-execution.ts`; `handlePhaseFailure`,
 * `src/worker/consumer.ts`), so *not* being one is what makes this terminal on
 * the same-host and DB-free paths alike.
 *
 * This is a **rule, not a list**: every refusal {@link validatePreparedTree} and
 * {@link commitPreparedTree} can raise is thrown as one of these (see
 * `refuseDelivery`, and {@link NothingToDeliverError}, its one subclass), so the next refusal added there is terminal without anyone
 * remembering to classify it. Because the error *class* does not survive the
 * federated wire (the dispatcher rebuilds a remote worker's terminal failure as
 * `AgentRunError{kind:'error'}`), the message is the whole report the operator
 * gets — it must name the state that was refused and what clears it.
 */
export class UnretryableDeliveryError extends Error {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'UnretryableDeliveryError';
	}
}

/**
 * The first member of the {@link UnretryableDeliveryError} rule (issue #558): a
 * push that cannot succeed however many times it is retried, because the
 * delivered commit is not a descendant of what `origin` already has on the
 * branch. A diverged branch produces the identical `! [rejected] (fetch first)`
 * on every attempt, so retrying buys nothing but the retry budget (four attempts
 * over ~35 minutes in the incident this comes from).
 *
 * Kept as its own class — and its own `name` — because the divergence has two
 * SHAs to name in the message the run, the board, and the logs all carry.
 */
export class DeliveryDivergedError extends UnretryableDeliveryError {
	constructor(message: string, options?: ErrorOptions) {
		super(message, options);
		this.name = 'DeliveryDivergedError';
	}
}

/**
 * The prepared tree holds nothing but SWARM's own hand-off artifacts, so there is
 * nothing to commit (issue #1335). A member of the {@link UnretryableDeliveryError}
 * rule like every other prepared-tree refusal — a retry resumes without re-running
 * the agent, so it would stage the same empty tree — but its own class, because the
 * remedy depends on the phase: Implementation, whose agent was asked to change the
 * repository and changed none of it, catches it to say why and to take the card out
 * of "In progress" (`src/pipeline/implementation.ts`), while every other caller lets
 * it fail as it always did.
 *
 * The default message deliberately names no "re-run the phase": a re-run of the
 * same work item usually finds the same nothing to change, and the caller is the
 * one that knows what does clear it.
 */
export class NothingToDeliverError extends UnretryableDeliveryError {
	constructor(
		message = 'Unsafe delivery: every change in the working tree is a SWARM hand-off artifact, so there is nothing to deliver. Nothing was committed or pushed.',
		options?: ErrorOptions,
	) {
		super(message, options);
		this.name = 'NothingToDeliverError';
	}
}

/**
 * Refuse to deliver this tree, terminally. Every refusal
 * {@link validatePreparedTree} and {@link commitPreparedTree} can raise goes
 * through here, bar {@link NothingToDeliverError}, which is the same class one
 * level down — that funnel is what makes the classification a rule rather than
 * a second hard-coded class beside {@link DeliveryDivergedError}: a new refusal
 * added to either function cannot be a plain `Error` without going out of its
 * way to be one.
 *
 * `remedy` is not decoration. This message is the whole report an operator gets:
 * the terminal path posts it on the PR or board item
 * (`reportPhaseFailureToBoardOrPr`, `src/worker/consumer.ts`), so it must say
 * what state was refused and what clears it. The `Unsafe delivery:` prefix stays
 * — operators key on it.
 */
function refuseDelivery(reason: string, remedy: string): never {
	throw new UnretryableDeliveryError(`Unsafe delivery: ${reason}. ${remedy}`);
}

export function resumedDeliveryAgent(cli: AgentCli): AgentCliResult {
	return {
		cli,
		exitCode: 0,
		signal: null,
		stdout: '',
		stderr: '',
		durationMs: 0,
		timedOut: false,
		aborted: false,
		outputTruncated: false,
	};
}

// Input parameter widened to `unknown` (the parsed JSON is exactly that), so a
// schema carrying defaults or a `superRefine` — whose input type differs from its
// output — still infers `T` as the *output* type rather than collapsing to the
// looser input shape.
export function readHandoff<T>(
	cwd: string,
	filename: string,
	schema: z.ZodType<T, z.ZodTypeDef, unknown>,
): T {
	const path = join(cwd, filename);
	if (!existsSync(path)) throw new Error(`Agent did not write required hand-off ${filename}`);
	try {
		return schema.parse(JSON.parse(readFileSync(path, 'utf8')));
	} catch (error) {
		throw new Error(
			`Invalid hand-off ${filename}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function deliveryIdentity(parts: readonly string[]): string {
	return createHash('sha256').update(parts.join('\0')).digest('hex').slice(0, 32);
}

export function loadDeliveryProgress(cwd: string, deliveryId: string): DeliveryProgress {
	const path = join(cwd, PROGRESS_FILENAME);
	if (!existsSync(path)) return { deliveryId, pushed: false, followUpEnqueued: false };
	const progress = DeliveryProgressSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
	if (progress.deliveryId !== deliveryId)
		throw new Error('Delivery progress belongs to another operation');
	return progress;
}

export function saveDeliveryProgress(cwd: string, progress: DeliveryProgress): void {
	writeFileSync(join(cwd, PROGRESS_FILENAME), `${JSON.stringify(progress, null, 2)}\n`, {
		mode: 0o600,
	});
}

export function hasDeliveryProgress(cwd: string): boolean {
	return existsSync(join(cwd, PROGRESS_FILENAME));
}

/**
 * Whether this failure — or any failure it wraps — is one no retry can get past.
 *
 * Walks the `cause` chain (as `describeError` does) so wrapping a refusal on the
 * way out of a phase cannot silently re-open the retry loop this closes.
 */
export function isUnretryableDeliveryFailure(error: unknown): boolean {
	const seen = new Set<unknown>();
	let current: unknown = error;
	while (current instanceof Error && !seen.has(current)) {
		if (current instanceof UnretryableDeliveryError) return true;
		seen.add(current);
		current = current.cause;
	}
	return false;
}

/**
 * Whether a failed delivery should be deferred for a retry that resumes from the
 * preserved checkout — the rule every pushing phase's failure path applies, in
 * one place so the four cannot drift.
 *
 * Two conditions: the attempt must have recorded delivery progress, so there *is*
 * something to resume, and the failure must be one a retry could plausibly get
 * past. An {@link UnretryableDeliveryError} is not, and that class — not a named
 * error — is the whole test (issue #839). Issue #558's {@link
 * DeliveryDivergedError} is its first member: the remote already holds a commit
 * the delivered one does not descend from, so every retry repeats the identical
 * rejection. Every prepared-tree refusal is another: a retry resumes *without*
 * re-running the agent, so it re-validates the same tree and refuses it again.
 */
export function shouldDeferDeliveryFailure(error: unknown, cwd: string): boolean {
	return !isUnretryableDeliveryFailure(error) && hasDeliveryProgress(cwd);
}

async function git(cwd: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync('git', args, { cwd, env: gitEnvironmentForCwd() });
	return stdout.trim();
}

/** Multi-path git output reads as one sentence rather than stray lines. */
function joinPaths(output: string): string {
	return output.split('\n').join(', ');
}

/**
 * Refuse a prepared tree that must not be committed. Everything raised here is
 * terminal by construction — it goes through `refuseDelivery`, so it is an
 * {@link UnretryableDeliveryError} and `shouldDeferDeliveryFailure` will not spend
 * the retry budget re-validating a tree nothing between attempts can change. A
 * refusal added here inherits that; keep it going through the same helper.
 */
export async function validatePreparedTree(
	cwd: string,
	options: PreparedTreeOptions = {},
): Promise<void> {
	const unresolved = await git(cwd, ['diff', '--name-only', '--diff-filter=U']);
	if (unresolved)
		refuseDelivery(
			`the index still holds unresolved conflicts in ${joinPaths(unresolved)}`,
			"Nothing runs between delivery attempts that could stage them, so this was not retried. Mark each resolved path with 'git add' ('git rm' for a delete/delete conflict), then re-run this phase.",
		);
	const status = await git(cwd, ['status', '--porcelain']);
	if (!status && !(await unchangedMergeAllowed(cwd, options)))
		refuseDelivery(
			'the phase reported a deliverable result but the working tree holds no changes at all',
			'Nothing was committed, pushed, or commented; re-run the phase.',
		);
	const trackedScratch = await git(cwd, ['ls-files', '--', ...SCRATCH_PATHSPECS]);
	if (trackedScratch)
		refuseDelivery(
			`SWARM scratch artifact ${joinPaths(trackedScratch)} is tracked by the repository`,
			"Untrack it ('git rm --cached <path>') and ignore it, then re-run this phase.",
		);
}

/** How {@link commitPreparedTree} may relax its refusals for one caller. */
export interface PreparedTreeOptions {
	/**
	 * Commit a pending merge (`MERGE_HEAD` present) even when its tree equals
	 * `HEAD`'s — a base that advanced only by a change the head already holds, or
	 * by a commit and its revert (issue #1117). The merge commit is still the whole
	 * point there: it is what makes the base an ancestor of the head. Without a
	 * pending merge the ordinary "no changes" refusals stand.
	 */
	allowUnchangedMerge?: boolean;
}

/** Whether a tree with no changes may still be committed, per {@link PreparedTreeOptions}. */
async function unchangedMergeAllowed(cwd: string, options: PreparedTreeOptions): Promise<boolean> {
	if (!options.allowUnchangedMerge) return false;
	try {
		await git(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD']);
		return true;
	} catch {
		return false;
	}
}

export async function commitPreparedTree(
	cwd: string,
	subject: string,
	identity: { name: string; email: string },
	options: PreparedTreeOptions = {},
): Promise<string> {
	await validatePreparedTree(cwd, options);
	await git(cwd, ['add', '--all', '--', '.']);
	// `git add` treats an explicitly named ignored path as an error, even when it
	// is an exclude pathspec. Unstage hand-off files after adding instead.
	await git(cwd, ['reset', '--quiet', '--', ...SCRATCH_PATHSPECS]);
	const staged = await git(cwd, ['diff', '--cached', '--name-only']);
	if (!staged && !(await unchangedMergeAllowed(cwd, options))) throw new NothingToDeliverError();
	await git(cwd, [
		'-c',
		`user.name=${identity.name}`,
		'-c',
		`user.email=${identity.email}`,
		'commit',
		'--no-verify',
		'-m',
		subject,
	]);
	return git(cwd, ['rev-parse', 'HEAD']);
}

/**
 * The full object name of the commit `ref` names in this checkout, or `undefined`
 * when git cannot resolve it to a commit. A provider may spell a SHA abbreviated
 * (Bitbucket's 12 characters), so an exact compare against git's own output has
 * to go through this first.
 */
export async function resolveCommitSha(cwd: string, ref: string): Promise<string | undefined> {
	try {
		return await git(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
	} catch {
		return undefined;
	}
}

/** The branch's head on `origin`, fetched fresh. */
export async function remoteBranchHead(cwd: string, branch: string): Promise<string> {
	await git(cwd, ['fetch', 'origin', branch]);
	return git(cwd, ['rev-parse', `origin/${branch}`]);
}

/**
 * The branch's head on `origin` as the remote holds it right now, or `null` when
 * `origin` has no such branch (issue #1334). Asked with `ls-remote` rather than read
 * off `refs/remotes/origin/<branch>`, which a fetch without `--prune` keeps pointing
 * at a branch's last head after the branch itself was deleted. Throws when git could
 * not ask the remote at all.
 */
export async function lsRemoteBranchHead(cwd: string, branch: string): Promise<string | null> {
	const ref = `refs/heads/${branch}`;
	const output = await git(cwd, ['ls-remote', 'origin', ref]);
	// `ls-remote` matches a pattern against the ref name's tail, so keep the exact ref.
	for (const line of output.split('\n')) {
		const [sha, name] = line.split('\t');
		if (sha && name === ref) return sha;
	}
	return null;
}

export async function assertRemoteHead(
	cwd: string,
	branch: string,
	expectedSha: string,
): Promise<void> {
	const remote = await remoteBranchHead(cwd, branch);
	if (remote !== expectedSha)
		throw new Error(`Remote head drift for ${branch}: expected ${expectedSha}, found ${remote}`);
}

/**
 * The exit code git reported, or `null` when the failure was not git answering at
 * all (a spawn failure, a killed process). Only the codes git documents are
 * actionable: everything else has to be read as "no answer".
 */
function gitExitCode(error: unknown): number | null {
	if (typeof error !== 'object' || error === null || !('code' in error)) return null;
	const code = (error as { code: unknown }).code;
	return typeof code === 'number' ? code : null;
}

/**
 * Whether `descendant` contains `ancestor` — the module's one spelling of the
 * "contains, not equals" rule, and the same question `localRefBehindRemote` asks in
 * `src/worker/git-worktree-manager.ts`, so nothing here can grow a second
 * definition of "diverged".
 *
 * `null` when git could not evaluate the question at all. `merge-base
 * --is-ancestor` exits **1** for a clean "no" and **128** for a question it could
 * not answer (an absent or unresolvable commit), and collapsing the two is what
 * would let a git blip read as a rewritten branch — so the distinction is kept here
 * and each caller decides which way to fail.
 */
async function isAncestor(
	cwd: string,
	ancestor: string,
	descendant: string,
): Promise<boolean | null> {
	try {
		await git(cwd, ['merge-base', '--is-ancestor', ancestor, descendant]);
		return true;
	} catch (error) {
		return gitExitCode(error) === 1 ? false : null;
	}
}

/**
 * Whether this checkout holds `sha` at all: `true`, a confirmed `false`, or `null`
 * when git could not answer the question.
 *
 * The object is deliberately *not* peeled to `^{commit}`. `cat-file -e` exits **1**
 * only for an object name it resolved and found missing, and peeling turns that
 * missing object into the same **128** git reports for a string that is no object
 * name at all — which would make an unresolvable dispatched ref (`'not-a-sha'`) as
 * terminal as a force-push. Unpeeled, exit 1 *is* the force-pushed commit and 128 is
 * "ask someone else", which is the split {@link assertCheckoutHoldsHead} needs.
 * Whether the object is a commit is a question `merge-base --is-ancestor` asks next,
 * and fails open on.
 */
async function commitPresent(cwd: string, sha: string): Promise<boolean | null> {
	try {
		await git(cwd, ['cat-file', '-e', sha]);
		return true;
	} catch (error) {
		return gitExitCode(error) === 1 ? false : null;
	}
}

/**
 * The report for a branch whose dispatched head is gone. The error class does not
 * survive the federated wire, so this message is the whole thing an operator gets
 * (see {@link UnretryableDeliveryError}): it names the branch, the commit the
 * dispatch was pinned to, and what is on the branch instead.
 */
function rewrittenHeadMessage(branch: string, expectedSha: string, head: string): string {
	return (
		`Branch '${branch}' no longer contains ${expectedSha}, the head this phase was dispatched ` +
		`for: it is now at ${head}, which does not descend from it, so that commit was rewritten ` +
		`out of the branch by a force-push or a rebase. Nothing an agent wrote against this ` +
		`checkout could answer the event that dispatched it, so no agent was run and nothing was ` +
		`committed or pushed. Re-run this phase for ${head} once the branch has settled.`
	);
}

/**
 * Whether the checkout still holds the commit this dispatch was pinned to (issue
 * #850), asked *before* the agent runs — so a branch that moved under a writing
 * phase is reported as what it is, rather than as a rejected push an entire agent
 * run later.
 *
 * `'unchanged'` when HEAD *is* that commit — no network call and no log, so the
 * ordinary case behaves exactly as it did. `{ advancedTo }` when HEAD contains it:
 * the branch moved on legitimately — a Resolve-conflicts merge landing while this
 * dispatch waited on the PR-scoped hold (issue #850 phase 1/2) is the routine
 * case — and the response belongs on the newer tip, so the caller warns and carries
 * on rather than failing. Throws an {@link UnretryableDeliveryError} when HEAD does
 * not contain it at all: the reviewed/checked commit was rewritten out of the
 * branch, so nothing the agent writes against this tree answers the event that
 * dispatched it, and a retry would only re-validate identical state (issue #839).
 *
 * Fails **open** on git failing to answer — logged and reported `'unchanged'`,
 * because a blip must not fail a phase that would otherwise have succeeded and
 * {@link pushDeliveredBranch} still classifies a real divergence. That covers a head
 * that cannot be read, an ancestry git will not evaluate, and a dispatched ref git
 * cannot resolve as an object name at all: none of the three is evidence the branch
 * was rewritten. Only a *confirmed* absence is terminal — `merge-base --is-ancestor`
 * cannot tell that from a broken repository (both exit 128) and a force-pushed branch
 * is exactly where the object is gone, so presence is probed separately by
 * {@link commitPresent}, which reports absence only when git resolved the name and
 * found nothing.
 */
export async function assertCheckoutHoldsHead(
	cwd: string,
	branch: string,
	expectedSha: string,
): Promise<'unchanged' | { advancedTo: string }> {
	let head: string;
	try {
		head = await git(cwd, ['rev-parse', 'HEAD']);
	} catch (error) {
		logger.warn('Could not read the checkout head — proceeding without the dispatched-head check', {
			branch,
			expectedSha,
			error: error instanceof Error ? error.message : String(error),
		});
		return 'unchanged';
	}
	if (head === expectedSha) return 'unchanged';
	const present = await commitPresent(cwd, expectedSha);
	if (present === null) {
		logger.warn('Git could not resolve the dispatched head — proceeding without the check', {
			branch,
			expectedSha,
			head,
		});
		return 'unchanged';
	}
	if (!present) throw new UnretryableDeliveryError(rewrittenHeadMessage(branch, expectedSha, head));
	const contains = await isAncestor(cwd, expectedSha, head);
	if (contains === null) {
		logger.warn('Git could not compare the checkout head with the dispatched head — proceeding', {
			branch,
			expectedSha,
			head,
		});
		return 'unchanged';
	}
	if (!contains)
		throw new UnretryableDeliveryError(rewrittenHeadMessage(branch, expectedSha, head));
	return { advancedTo: head };
}

/**
 * What git says when it refuses a non-fast-forward update. Matched against both
 * the error message and its captured `stderr`, because `execFile` surfaces the
 * output in one, the other, or both depending on how the provider spawns `git`.
 */
const PUSH_REJECTION_MARKERS = [
	'! [rejected]',
	'non-fast-forward',
	'fetch first',
	'updates were rejected',
];

function looksLikePushRejection(error: unknown): boolean {
	if (typeof error !== 'object' || error === null) return false;
	const message = error instanceof Error ? error.message : '';
	const stderr = 'stderr' in error ? String((error as { stderr: unknown }).stderr) : '';
	const text = `${message}\n${stderr}`.toLowerCase();
	return PUSH_REJECTION_MARKERS.some((marker) => text.includes(marker));
}

/**
 * The remote head when the branch has genuinely diverged from `expectedSha`, or
 * `null` when it has not (or when git cannot answer).
 *
 * "Diverged" is the precise question `git push` refused on: is the remote tip an
 * ancestor of the commit being delivered? A rejection whose remote tip *is* an
 * ancestor was not a divergence at all (a concurrent hook, a protected-branch
 * rule, a race that has since resolved), so it stays a retryable failure — and
 * so does any rejection this cannot verify, which keeps a network/`fetch`
 * failure from being misreported as unpushable work.
 */
async function divergedRemoteHead(
	cwd: string,
	branch: string,
	expectedSha: string,
): Promise<string | null> {
	try {
		await git(cwd, ['fetch', 'origin', branch]);
		const remote = await git(cwd, ['rev-parse', `origin/${branch}`]);
		if (!remote || remote === expectedSha) return null;
		// An unanswerable ancestry check keeps this classifier's existing verdict: it is
		// only ever consulted about a push git *already* rejected, so the rejection is
		// the evidence and `isAncestor` only has to confirm the direction.
		return (await isAncestor(cwd, remote, expectedSha)) === true ? null : remote;
	} catch {
		return null;
	}
}

/**
 * The one wording for a branch that cannot fast-forward, so an operator reads the
 * same report whichever side catches it (issue #850) — the push git rejected, or the
 * pre-commit assert that got there first. Only the subject differs: once the commit
 * exists there is a delivered commit to reconcile or discard, and before it does
 * there is only the checkout it would have been built on.
 */
function divergedBranchMessage(
	branch: string,
	remote: string,
	local: { sha: string; committed: boolean },
): string {
	const subject = local.committed
		? `the delivered commit ${local.sha}`
		: `this phase's checkout, which is at ${local.sha}`;
	const remedy = local.committed
		? `The delivered commit stays on the local '${branch}' ref for inspection; reconcile it ` +
			`with origin/${branch} (or discard it) before re-running this phase.`
		: `Nothing was committed or pushed; re-run this phase against the branch's current head.`;
	return (
		`Branch '${branch}' has diverged: origin/${branch} is at ${remote}, which is not an ` +
		`ancestor of ${subject}, so this push can never fast-forward. ${remedy}`
	);
}

/**
 * Refuse to build a commit that can never be pushed (issue #850) — the pre-commit
 * assert Resolve-conflicts already makes ({@link assertRemoteHead}), asked as the
 * question a push actually refuses on: is `origin/<branch>` still an ancestor of
 * what we are about to commit on top of? Asked *before* the commit exists, so the
 * honest report replaces the doomed commit rather than following it a push
 * round-trip later.
 *
 * Same {@link DeliveryDivergedError} and the same wording as {@link
 * pushDeliveredBranch}, so an operator reads one report whichever side catches it.
 * Fails **open** on a git error, exactly as `divergedRemoteHead` already does: a
 * failed fetch must not fail a phase, and the push still classifies a real
 * divergence.
 */
export async function assertRemoteFastForwardable(cwd: string, branch: string): Promise<void> {
	let head: string;
	try {
		head = await git(cwd, ['rev-parse', 'HEAD']);
	} catch (error) {
		logger.warn('Could not read the checkout head — proceeding without the fast-forward check', {
			branch,
			error: error instanceof Error ? error.message : String(error),
		});
		return;
	}
	const remote = await divergedRemoteHead(cwd, branch, head);
	if (remote)
		throw new DeliveryDivergedError(
			divergedBranchMessage(branch, remote, { sha: head, committed: false }),
		);
}

/**
 * The base branch's head when `deliveredSha` does not already contain it, or
 * `null` when it does — "did the base move out from under this resolution?",
 * asked as the question that actually decides the pull request's mergeability
 * (issue #1001).
 *
 * The hazard is the mirror of {@link assertRemoteHead}'s at the other end of a
 * Resolve-conflicts run: the base is read once, the resolution takes minutes, and
 * on a repository SWARM itself keeps merging into, a merge landing inside that
 * window is the expected case rather than the unlucky one — leaving the pull
 * request conflicting again the moment the push lands. Containment is the exact
 * test, not a SHA comparison against the dispatched base: a commit that already
 * holds the base tip merges into it as a fast-forward, so it cannot conflict,
 * whichever base snapshot the agent happened to fetch for itself.
 *
 * Deliberately takes a `deliveredSha` rather than reading HEAD, because the
 * caller asks this on **both** sides of its push: before, to avoid delivering a
 * merge already known to be stale, and again afterwards, because nothing
 * constrains `origin/<base>` while the pull request's own branch is updated, so
 * only a read taken with the commit already on the remote can say the pull
 * request was mergeable at an instant that actually happened.
 *
 * Fails **open** when git cannot read the remote at all — a fetch blip must not
 * fail a phase whose merge is otherwise good, the rule {@link
 * assertRemoteFastForwardable} and {@link assertCheckoutHoldsHead} already
 * apply — but **closed** on an ancestry git declines to evaluate with both
 * commits in hand, exactly as {@link divergedRemoteHead} does: an unprovable
 * containment is not evidence the merge is current, and being wrong here reports
 * a pull request resolved while it is still conflicted.
 */
export async function advancedBaseHead(
	cwd: string,
	baseBranch: string,
	deliveredSha: string,
): Promise<string | null> {
	let base: string;
	try {
		await git(cwd, ['fetch', 'origin', baseBranch]);
		base = await git(cwd, ['rev-parse', `origin/${baseBranch}`]);
	} catch (error) {
		logger.warn('Could not re-read the base branch — proceeding without the stale-merge check', {
			baseBranch,
			deliveredSha,
			error: error instanceof Error ? error.message : String(error),
		});
		return null;
	}
	if (!base) return null;
	return (await isAncestor(cwd, base, deliveredSha)) === true ? null : base;
}

/** What {@link mergeBaseIntoCheckout} found, with the base head it merged (or would have). */
export type BaseMergeResult =
	| { status: 'merged'; baseSha: string }
	| { status: 'up-to-date'; baseSha: string }
	| { status: 'conflict'; baseSha: string; paths: string[] };

/**
 * Merge the base branch's current head into the checkout, **without committing** —
 * the deterministic half of a worker-side branch update (issue #1117), where no
 * agent runs and git alone decides whether the base merges cleanly.
 *
 * The base is fetched and pinned to one SHA first, so the merge — and the second
 * parent of the commit the caller then builds from it — is exactly the base head
 * read here, not whatever `origin/<base>` names a moment later. A head that
 * already contains that base is `up-to-date` and nothing is merged. A merge git
 * cannot complete on its own is aborted before returning, so a `conflict` leaves
 * the checkout exactly where it was and nothing for a commit to pick up; the
 * conflicted paths are reported for the message an operator reads.
 *
 * Anything else git refuses (a fetch that fails, a merge that dies for a reason
 * other than conflicts) is thrown untouched: it is not an answer about the merge.
 */
export async function mergeBaseIntoCheckout(
	cwd: string,
	baseBranch: string,
): Promise<BaseMergeResult> {
	await git(cwd, ['fetch', 'origin', baseBranch]);
	const baseSha = await git(cwd, ['rev-parse', `origin/${baseBranch}`]);
	if ((await isAncestor(cwd, baseSha, 'HEAD')) === true) return { status: 'up-to-date', baseSha };
	try {
		await git(cwd, ['merge', '--no-ff', '--no-commit', baseSha]);
		return { status: 'merged', baseSha };
	} catch (error) {
		const unresolved = await git(cwd, ['diff', '--name-only', '--diff-filter=U']).catch(() => '');
		if (!unresolved) throw error;
		await git(cwd, ['merge', '--abort']);
		return { status: 'conflict', baseSha, paths: unresolved.split('\n') };
	}
}

/**
 * Rename the branch a worktree has checked out to `branch` (issue #1241) — the step
 * that turns Implementation's provisional checkout into its decided task branch. A
 * checkout already on `branch` is left alone. Best-effort: every push is
 * `<sha>:refs/heads/<branch>`, so the delivery does not depend on the local ref's
 * name; renaming only keeps a provisional `VT-1538` from blocking a later local
 * checkout of `VT-1538/…`.
 */
export async function renameCheckedOutBranch(cwd: string, branch: string): Promise<void> {
	try {
		const current = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
		if (current === branch) return;
		await git(cwd, ['branch', '-m', branch]);
	} catch (error) {
		logger.warn('Could not rename the checked-out branch — pushing by commit regardless', {
			cwd,
			branch,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * The `git push` arguments that let a push replace `branch` on the remote, but only
 * while it is still at `replacingSha` (issue #1334) — empty without one, so an
 * ordinary push stays fast-forward-only. The expected value is explicit because every
 * provider pushes to a URL rather than a named remote, which has no remote-tracking
 * ref for git to infer a lease from. A branch moved since it was observed is refused
 * like any other rejected push, so someone else's work on it is never overwritten.
 */
export function pushLeaseArgs(branch: string, replacingSha: string | undefined): string[] {
	return replacingSha ? [`--force-with-lease=refs/heads/${branch}:${replacingSha}`] : [];
}

/** `replacingSha` as a trailing `pushBranch` argument, or none at all without one. */
export function leaseArgument(replacingSha: string | undefined): [] | [string] {
	return replacingSha === undefined ? [] : [replacingSha];
}

/**
 * Push a delivered commit, turning an unwinnable push into a terminal
 * {@link DeliveryDivergedError} instead of a retry (issue #558).
 *
 * Every phase that pushes goes through here rather than calling
 * `ScmDeliveryProvider.pushBranch` directly, so the classification is one
 * provider-neutral rule rather than six copies inside the SCM adapters: the
 * adapters keep spelling the push in their own vocabulary, and this reads only
 * what git reported about the *refusal*. Anything it cannot prove is a
 * divergence is rethrown untouched and stays deferrable.
 */
export async function pushDeliveredBranch(
	delivery: Pick<ScmDeliveryProvider, 'pushBranch'>,
	cwd: string,
	branch: string,
	expectedSha: string,
	replacingSha?: string,
): Promise<void> {
	try {
		// The lease is passed only when there is one, so an ordinary push reaches the
		// provider exactly as it always did.
		await delivery.pushBranch(cwd, branch, expectedSha, ...leaseArgument(replacingSha));
	} catch (error) {
		if (!looksLikePushRejection(error)) throw error;
		// A refused lease (issue #1334) means the branch is no longer at the head it was
		// observed at — deleted since, or moved. Push once more without it: a plain push
		// only fast-forwards, so it recreates a deleted branch, advances one that moved to
		// an ancestor of this commit, and is refused for one carrying someone else's work,
		// which the classification below then reports as the divergence it is. Retrying
		// the lease instead would repeat the identical refusal on every attempt.
		if (replacingSha !== undefined) {
			logger.warn('Leased push refused — retrying as an ordinary fast-forward push', {
				branch,
				expectedSha,
				replacingSha,
			});
			return pushDeliveredBranch(delivery, cwd, branch, expectedSha);
		}
		const remote = await divergedRemoteHead(cwd, branch, expectedSha);
		if (!remote) throw error;
		throw new DeliveryDivergedError(
			divergedBranchMessage(branch, remote, { sha: expectedSha, committed: true }),
			{ cause: error },
		);
	}
}
