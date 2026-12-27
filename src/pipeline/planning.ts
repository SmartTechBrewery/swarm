/**
 * Planning phase (PROJECT.md §5.1, ai/ARCHITECTURE.md "Pipeline phases" #1).
 *
 * An item moves to "Planning" on the board → the worker runs this: provision a
 * read-only worktree, spin up the planning agent (Antigravity per §5.1, though
 * `DEFAULT_PLANNING_CLI` below currently runs Claude Code instead — see that
 * constant's comment) to explore the code graph and write a step-by-step
 * `proposed_plan.md`, and post that plan as a comment on the linked Issue
 * (GitHub Projects items have no long-form body of their own). Whether the
 * item then moves itself to "ToDo" is a per-project setting
 * (`project.pipeline.planning.autoAdvance`, `src/config/schema.ts`) —
 * defaulting to `false`: a human reviews the plan, then moves the item
 * themselves to greenlight Implementation. When the run ends in a split, that
 * setting governs every card the run produced, not only the source task: each
 * prepared child is moved on with it (issue #911), since the `planned` label
 * that keeps a child from costing a Planning agent is also what leaves it
 * parked with nothing to dispatch it. The plan is a review artefact, not
 * code — it's delivered as a comment and the worktree is thrown away, so the
 * checkout is detached and never commits.
 *
 * Before any of that, the run is gated on the item's own unfinished prerequisites
 * (`assertDependenciesSatisfied`, issue #889) — the gate Implementation has run
 * since issue #330, applied here because a plan written against a base branch that
 * does not yet carry the blocker's implementation is stale as soon as it is
 * published. A preplanned split child is the one deliberate exception; see the
 * call site in {@link runPlanningPhase}.
 *
 * When the project opts into `pipeline.planning.verifyPlan` (issue #818), a
 * second, independent agent runs in the same still-read-only worktree between
 * the plan being written and anything being posted or applied to the board: it
 * fact-checks the plan's concrete claims against the repository and corrects
 * them in place, in `proposed_plan.md` and in every `subTasks[].plan` of
 * `proposed_split.json`, then notes on each of those plans that it ran — a
 * clean pass corrects nothing, so the note is what makes it visible (issue
 * #831). That pass is best-effort — a failure, timeout, or throw is logged and
 * Planning continues with the original, unverified plan, which carries no such
 * note.
 *
 * This is the phase's orchestration only. It composes the building blocks that
 * already exist — `GitWorktreeManager` (SWARM-14), `graftEnvironment` (SWARM-15),
 * `runAgentCli` (SWARM-16), the `PMProvider` contract (SWARM-11) — and takes them
 * (plus the work item) as inputs rather than reaching for a queue or a concrete
 * GraphQL provider. The BullMQ consumer that dequeues a `TASK_TYPE_PLANNING` job
 * and calls this, and the concrete GitHub Projects `PMProvider` adapter, are
 * their own issues (SWARM-17/35 and the PM-adapter issue); this lands ahead of
 * them the same way the router's enqueue seam did, wired up when they arrive.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { z } from 'zod';
import type { ProjectConfig } from '@/config/schema.js';
import {
	type AgentCli,
	type AgentCliResult,
	describeAgent,
	runAgentCli,
} from '@/harness/agent-cli.js';
import { agentRunError, agentRunFailed } from '@/harness/agent-failure.js';
import type { ReasoningLevel } from '@/harness/models.js';
import { logger } from '@/lib/logger.js';
import {
	assertDependenciesSatisfied,
	type HeldDependencyBlocker,
} from '@/pipeline/dependency-guard.js';
import {
	buildPreplanContract,
	embedPreplanMarker,
	evaluatePreplan,
	isPreplanSkip,
	PLANNED_LABEL,
	type PreplanContract,
	SPLIT_CHILD_LABEL,
} from '@/pipeline/preplan.js';
import {
	appendPlanVerifiedNote,
	buildPlanVerificationPrompt,
} from '@/pipeline/prompts/plan-verification.js';
import {
	buildPlanningPrompt,
	MAX_SPLIT_CHILDREN,
	PROPOSED_PLAN_FILENAME,
	PROPOSED_SCOPE_FILENAME,
	PROPOSED_SPLIT_FILENAME,
} from '@/pipeline/prompts/planning.js';
import {
	acquireResumableWorktree,
	cleanupUnlessPreserved,
	sessionRunArgs,
	shouldPreserveForLoginRetry,
	shouldPreserveForResume,
} from '@/pipeline/resume.js';
import { resolveSplitNaming } from '@/pipeline/split-naming.js';
import { resolveAutomationLabel } from '@/pm/automation-label.js';
import {
	openBlockers,
	partitionBlockersBySource,
	partitionCyclicBlockers,
	partitionCyclicDependents,
} from '@/pm/dependencies.js';
import type { PmStatusKey } from '@/pm/pipeline.js';
import type {
	PMProvider,
	UpdateWorkItemPatch,
	WorkItem,
	WorkItemBlocker,
	WorkItemDependent,
} from '@/pm/types.js';
import type { RecoveryMode } from '@/queue/jobs.js';
import {
	SWARM_GENERATED_FOOTER,
	SWARM_GENERATED_SIGNATURE,
	swarmMarker,
} from '@/scm/swarm-origin.js';
import { GitWorktreeManager, type WorktreeHandle } from '@/worker/git-worktree-manager.js';
import { graftEnvironment } from '@/worktree/graft.js';
import { taskResourceEnv } from '../worktree/task-resources.js';

export { PLANNED_LABEL, SPLIT_CHILD_LABEL } from '@/pipeline/preplan.js';
// The static planning prompt and the hand-off filenames it names now live in
// `src/pipeline/prompts/planning.ts` (issue #135); re-exported here so existing
// importers of `@/pipeline/planning.js` keep resolving them unchanged.
export {
	buildPlanningPrompt,
	MAX_SPLIT_CHILDREN,
	PROPOSED_PLAN_FILENAME,
	PROPOSED_SCOPE_FILENAME,
	PROPOSED_SPLIT_FILENAME,
};

/** The re-scope/rename patch for the original item (the smaller first task). */
const MainTaskSchema = z.object({
	title: z.string().trim().min(1),
	description: z.string(),
});

/**
 * One sibling a split produces. Unlike the main task, each sibling carries its
 * own concise `plan` — written by the parent Planning run while its repository
 * context is live, so the sibling's own Planning run can reuse it instead of
 * launching a fresh agent (docs/OPTIMIZATION.md §3, issue #178). The plan is a
 * self-contained Markdown brief (scope + acceptance criteria, exclusions,
 * relevant files/symbols, dependencies on preceding siblings, an ordered
 * outline, and verification guidance — see {@link buildPlanningPrompt}).
 *
 * `dependsOn` is the planner's dependency decision for this child (issue #1176):
 * the phase numbers (phase 1 is the main task) of the earlier phases it really
 * needs to land first, and nothing else — `[]` for a child that can be implemented
 * in parallel with the rest. Only *earlier* phases may be named, which
 * {@link ProposedSplitSchema} enforces, so the recorded edges can never form a
 * cycle and every prerequisite is created on the board ahead of what it blocks.
 * Optional so a response that omits it degrades to the conservative answer — blocked
 * by every earlier phase ({@link splitChildDependencies}) — rather than failing a
 * Planning run, or starting a phase early.
 */
const SplitSubTaskSchema = z.object({
	title: z.string().trim().min(1),
	description: z.string(),
	plan: z.string().trim().min(1),
	dependsOn: z.array(z.number().int().min(1)).optional(),
});

/**
 * Shape of {@link PROPOSED_SPLIT_FILENAME}. `mainTask` optionally re-scopes/renames
 * the original item into the smaller first task; `subTasks` are the siblings to
 * spawn (each carrying its own reusable plan). Zod is the source of truth for the
 * on-disk contract (ai/CODING_STANDARDS.md "Zod as source of truth").
 *
 * `sharedName` is the one human-readable name every phase of this split is titled
 * with (issue #594). Optional because it is a *preference*, not a prerequisite: the
 * naming convention is applied to every title SWARM writes either way
 * (`resolveSplitNaming`, `src/pipeline/split-naming.ts`), so a response that omits
 * it falls back to a name derived from the split's own titles rather than failing a
 * Planning run over wording.
 *
 * `subTasks` is capped at {@link MAX_SPLIT_CHILDREN} — the one split-size contract the
 * planner's prompt states and {@link recoverAdvancedSplitChildren} scans to. Enforcing it
 * *here* is what makes the two agree: the cap is applied when the file is read, before a
 * single child card exists, so no board write can ever produce a split whose later
 * children the recovery scan would not reach (issue #911). An over-cap file is a failed
 * run like any other malformed one, not a silently truncated split.
 *
 * Each child's `dependsOn` is checked here for the same reason (issue #1176): a child
 * naming its own or a later phase would be a forward edge — the half of a cycle, or a
 * dependency on a card that does not exist yet — and rejecting it before the first
 * board write is what keeps that from being recorded at all.
 */
const ProposedSplitSchema = z
	.object({
		sharedName: z.string().trim().min(1).optional(),
		mainTask: MainTaskSchema.optional(),
		subTasks: z
			.array(SplitSubTaskSchema)
			.max(
				MAX_SPLIT_CHILDREN,
				`A proposed split may name at most ${MAX_SPLIT_CHILDREN} subTasks; split the work across fewer, larger phases.`,
			)
			.default([]),
	})
	.superRefine((split, ctx) => {
		for (const [childIndex, sub] of split.subTasks.entries()) {
			const phaseNumber = childIndex + 2;
			for (const dependency of sub.dependsOn ?? []) {
				if (dependency < phaseNumber) continue;
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ['subTasks', childIndex, 'dependsOn'],
					message: `Phase ${phaseNumber} may depend only on earlier phases (1–${phaseNumber - 1}), not on phase ${dependency}.`,
				});
			}
		}
	});

export type ProposedSplit = z.infer<typeof ProposedSplitSchema>;

/**
 * Shape of {@link PROPOSED_SCOPE_FILENAME} — the planner-declared scope gate for
 * the single task `proposed_plan.md` covers (the first task, when the item is
 * split). Zod is the source of truth for the on-disk contract
 * (ai/CODING_STANDARDS.md "Zod as source of truth"), so the deterministic
 * post-plan guard ({@link enforceSingleTaskBudget}) reads structured,
 * planner-declared metadata rather than parsing free text out of the plan
 * (issue #268).
 *
 * - `whyOneTask` — the single-task justification (also mirrored as prose in the
 *   plan's "## Scope gate" section for the human reviewing the posted plan).
 * - `independentConcerns` — every genuinely independent concern the task
 *   combines. This is the concrete split trigger: two or more entries with no
 *   `proposed_split.json` is an oversized single task. Defaults to an empty list
 *   (a single cohesive concern the planner didn't feel the need to enumerate),
 *   which the guard treats as within budget.
 * - `affectedAreas` — the areas/files the task changes (informational; the guard
 *   deliberately does NOT gate on their count, so a focused change touching
 *   several closely-related files is never rejected for that alone).
 * - `outOfScope` — what the plan deliberately excludes.
 */
const ProposedScopeSchema = z.object({
	whyOneTask: z.string().trim().min(1),
	independentConcerns: z.array(z.string().trim().min(1)).min(1),
	affectedAreas: z.array(z.string().trim().min(1)).min(1),
	outOfScope: z.array(z.string().trim().min(1)).default([]),
});

export type ProposedScope = z.infer<typeof ProposedScopeSchema>;

/**
 * PROJECT.md §5.1 designs Antigravity as SWARM's planning agent, splitting the
 * planning and implementation roles across two different CLIs. Defaulting to
 * it here breaks Planning on any host that doesn't have `antigravity`
 * installed and authenticated — confirmed against a live run: `spawn
 * antigravity ENOENT`. Until Antigravity's setup path exists, Claude Code
 * covers Planning too (`RunPlanningPhaseOptions.cli` still overrides this per
 * call, for a project that does have Antigravity set up).
 */
export const DEFAULT_PLANNING_CLI: AgentCli = 'claude';

/**
 * Status the item moves to when `autoAdvance` is on — the board's "ToDo",
 * which is PROJECT.md §5.1's "Ready for Dev". Typed to {@link PmStatusKey} so
 * a typo fails to compile rather than silently sending the item to a status
 * the adapter can't resolve.
 */
const NEXT_STATUS: PmStatusKey = 'todo';

/** `autoAdvance` default when `project.pipeline.planning.autoAdvance` is unset. */
const DEFAULT_AUTO_ADVANCE = false;

/**
 * `autoSplit` default when `project.pipeline.planning.autoSplit` is unset. On by
 * default: evaluating task size and splitting a too-large item is the phase's
 * new baseline behavior (a task that fits one PR is never split, so this is
 * inert for right-sized work).
 */
const DEFAULT_AUTO_SPLIT = true;

/**
 * `maxConcerns` default when `project.pipeline.planning.maxConcerns` is unset —
 * the largest number of independent concerns a single unsplit task may declare
 * before {@link enforceSingleTaskBudget} rejects it (issue #268). `1` encodes
 * the concrete rule "two or more independent concerns must split": a task
 * declaring one cohesive concern (or none) is within budget; two or more with
 * no `proposed_split.json` fails Planning. Configurable per project so a team
 * can loosen the budget, but the default is deliberately conservative.
 */
const DEFAULT_MAX_CONCERNS = 1;

/**
 * `verifyPlan` default when `project.pipeline.planning.verifyPlan` is unset
 * (issue #818). Off: the verification pass is a second, full agent run, so it
 * roughly doubles the phase's agent-run cost and its worst-case wall clock —
 * a project opts in deliberately.
 */
const DEFAULT_VERIFY_PLAN = false;

/**
 * A sibling is first created in Backlog, so its validated preplan marker can be
 * written before its subsequent move to Planning emits a status event.
 */
const SIBLING_CREATION_STATUS: PmStatusKey = 'backlog';

/** Final board status for a preplanned split child. */
const SIBLING_START_STATUS: PmStatusKey = 'planning';

/**
 * Cap on captured agent output, so a chatty/runaway Antigravity run can't grow the
 * worker's memory without bound. The plan itself is read from `proposed_plan.md`,
 * not from stdout, so truncating the captured stream costs nothing here.
 */
const MAX_AGENT_OUTPUT_BYTES = 1_000_000;

export interface RunPlanningPhaseOptions {
	/** The SWARM project whose board the item lives on. */
	project: ProjectConfig;
	/**
	 * The Projects item that entered "Planning". Its `id` addresses the item for
	 * the PM provider; its `url`/`title`/`description` describe the work to plan.
	 */
	workItem: WorkItem;
	/**
	 * Task identifier for the worktree path (`task-<taskId>`) — usually the linked
	 * issue number. Passed explicitly rather than derived from `workItem` here: the
	 * item's `id` is an opaque node ID, and the worker that dequeues the job is the
	 * layer that knows the issue number, so it owns that mapping.
	 */
	taskId: string;
	/** PM provider used to post the plan comment and, if `autoAdvance`, move the item. */
	pm: PMProvider;
	/** Worktree manager for the project — provisions and cleans up the checkout. */
	worktrees?: GitWorktreeManager;
	/** Which agent CLI to run. Defaults to Antigravity. */
	cli?: AgentCli;
	/** Model for the agent's session (e.g. 'sonnet', 'opus'). Omit for the CLI's own default. */
	model?: string;
	/** Reasoning level for the agent's session. Omit for the CLI/model default (issue #180). */
	reasoning?: ReasoningLevel;
	/**
	 * Project's optional custom prompt for this phase (`agents.planning.prompt`,
	 * issue #135) — appended to the static SWARM prompt as a supplement-only
	 * section. Omit for today's prompt exactly.
	 */
	customPrompt?: string;
	/** Deterministic Claude session handle assigned by the run row. */
	sessionId?: string;
	/** Resume this Claude session when its preserved worktree still exists. */
	resumeSessionId?: string;
	/** The database run id. */
	runId?: string;
	/**
	 * Mode for recovering a cancelled preserved worktree. The full
	 * {@link RecoveryMode}, even though this phase writes no checkpoint
	 * (`docs/CHECKPOINTS.md`) and so can never legitimately be sent
	 * `'checkpoint'`: the executor forwards one value to every phase (issue #591),
	 * and narrowing it here only meant this phase could not be handed the union it
	 * is given. If a `'checkpoint'` ever does arrive, the recovery gate's
	 * `validateCheckpointForContinuation` fails it with the accurate
	 * `missing-validation` / `checkpoint-divergent` reason rather than the phase
	 * failing to compile.
	 */
	recoveryMode?: RecoveryMode;
	/**
	 * Whether to move the item to "ToDo" once the plan is posted. Defaults to
	 * `false` — a human reviews the plan and moves the item themselves. Always
	 * forced off for a spawned split-child item (see {@link SPLIT_CHILD_LABEL}),
	 * regardless of this value.
	 *
	 * When the run splits, this is the policy for **every** card it produced, not
	 * just the source task: each child the split prepared is moved to "ToDo" too
	 * (issue #911), reported on {@link PlanningPhaseResult.advancedItemIds}. That is
	 * the parent run advancing its children, which is a different question from the
	 * child's *own* Planning run never advancing itself (issue #178).
	 */
	autoAdvance?: boolean;
	/**
	 * The blockers this dispatch's previous attempt deferred on (the job payload's
	 * `dependencyBlockers`), or unset on a first check. A re-check that cannot read
	 * the item's blockers stays held on these rather than proceeding (issue #1508,
	 * `findGatingBlockers`).
	 */
	heldOnDependencies?: readonly HeldDependencyBlocker[];
	/**
	 * Whether the planning agent may split a too-large item into smaller sibling
	 * tasks. Defaults to `true`. When off, the agent plans the item as a single
	 * task (today's behavior) and any `proposed_split.json` it writes is ignored.
	 */
	autoSplit?: boolean;
	/**
	 * Largest number of independent concerns a single unsplit task may declare in
	 * {@link PROPOSED_SCOPE_FILENAME} before the post-plan guard rejects it and
	 * fails Planning (issue #268). Defaults to {@link DEFAULT_MAX_CONCERNS} (`1`).
	 * Only consulted when `autoSplit` is on.
	 */
	maxConcerns?: number;
	/**
	 * Whether to run the opt-in autonomous fact-check pass over the finished plan
	 * before anything is posted or applied to the board (issue #818). Defaults to
	 * {@link DEFAULT_VERIFY_PLAN} (`false`) — it is a second full agent run. Always
	 * best-effort: see {@link runPlanVerification}.
	 */
	verifyPlan?: boolean;
	/** Kill the agent run after this many ms. Omit for no timeout. */
	timeoutMs?: number;
	/** External cancellation — aborting kills the agent run. */
	signal?: AbortSignal;
	/** Injectable agent runner — defaults to {@link runAgentCli}; overridden in tests. */
	runAgent?: (opts: Parameters<typeof runAgentCli>[0]) => Promise<AgentCliResult>;
	/** Injectable env-grafting step — defaults to {@link graftEnvironment}; overridden in tests. */
	graft?: typeof graftEnvironment;
}

/**
 * What the opt-in verification pass achieved, surfaced on the phase result the
 * same way `split` and `planningScope` are (issue #818). Absent entirely when
 * the project did not ask for verification; `{ ran: false, corrected: false }`
 * when it was asked for but the pass failed and the original plan was kept.
 */
export interface PlanVerification {
	/** The verification agent ran to completion (exit 0, not timed out, no throw). */
	ran: boolean;
	/** It changed `proposed_plan.md` and/or `proposed_split.json`. */
	corrected: boolean;
}

export interface PlanningPhaseResult {
	/** The plan text read from `proposed_plan.md`. */
	plan: string;
	/** ID of the comment the plan was posted as. */
	commentId: string;
	/** The canonical status the item was moved to, or `undefined` when `autoAdvance` was off. */
	movedTo?: PmStatusKey;
	/** The agent run's result (exit code, duration, captured output). */
	agent: AgentCliResult;
	/**
	 * Present when the agent split the task: the work-item IDs of the spawned
	 * siblings (in order) and whether the original item was re-scoped/renamed.
	 * Absent when the item was planned as a single task.
	 */
	split?: {
		subTaskItemIds: string[];
		mainTaskUpdated: boolean;
	};
	/**
	 * The other board items this run moved to {@link movedTo}: the split children
	 * `autoAdvance` took along with the source task (issue #911). The worker
	 * self-enqueues the next phase for each, because a SWARM-authored board move is
	 * dropped by loop prevention and no webhook for it ever arrives. Absent when the
	 * run advanced nothing but its own item.
	 */
	advancedItemIds?: string[];
	/**
	 * True when this run reused a preplanned split-child plan and skipped the
	 * agent CLI entirely (docs/OPTIMIZATION.md §3). The `agent` result is then a
	 * synthetic zero-usage record — no worktree was provisioned and no model was
	 * spent.
	 */
	preplanned?: boolean;
	/**
	 * Validated structured scope metadata from a normal planning run. A
	 * preplanned split child has no local scope artifact, so it leaves this absent.
	 */
	planningScope?: ProposedScope;
	/**
	 * Outcome of the opt-in fact-check pass (`verifyPlan`, issue #818). Absent
	 * when verification was not requested — including on a preplanned split
	 * child, which runs no agent at all and so has nothing local to verify.
	 */
	verification?: PlanVerification;
}

/**
 * Read and validate {@link PROPOSED_SPLIT_FILENAME} from the worktree, or return
 * `undefined` when the agent chose not to split (file absent, or present with no
 * `subTasks`). A malformed file throws — the agent was asked for an exact shape,
 * so a broken one is a failed run, not a silent "no split" (ai/CODING_STANDARDS.md
 * "Error handling"). That includes a split naming more than {@link MAX_SPLIT_CHILDREN}
 * subTasks: this is the one place the cap can be applied while nothing has been written
 * to the board yet, so it rejects rather than truncates.
 */
export function readProposedSplit(worktreePath: string): ProposedSplit | undefined {
	const splitPath = join(worktreePath, PROPOSED_SPLIT_FILENAME);
	if (!existsSync(splitPath)) return undefined;
	const raw = readFileSync(splitPath, 'utf8').trim();
	if (raw.length === 0) return undefined;
	const parsed = ProposedSplitSchema.parse(JSON.parse(raw));
	if (parsed.subTasks.length === 0) return undefined;
	return parsed;
}

/**
 * Read and validate {@link PROPOSED_SCOPE_FILENAME} — the planner's scope gate
 * for the single task it planned. Throws an actionable error when the file is
 * missing, empty, unparseable, or violates {@link ProposedScopeSchema}: with
 * splitting enabled the planner is explicitly told to write it, so its absence
 * or a broken shape is a failed Planning run (the scope gate never got recorded),
 * not a soft miss (ai/CODING_STANDARDS.md "Error handling"). Only called on the
 * agent path when `autoSplit` is on.
 */
export function readProposedScope(worktreePath: string): ProposedScope {
	const scopePath = join(worktreePath, PROPOSED_SCOPE_FILENAME);
	if (!existsSync(scopePath)) {
		throw new Error(
			`Planning agent did not write ${PROPOSED_SCOPE_FILENAME}. Record the scope gate ` +
				`(whyOneTask, independentConcerns, affectedAreas, outOfScope) so the plan's scope is explicit.`,
		);
	}
	const raw = readFileSync(scopePath, 'utf8').trim();
	if (raw.length === 0) {
		throw new Error(
			`Planning agent wrote an empty ${PROPOSED_SCOPE_FILENAME}. Record the scope gate ` +
				`(whyOneTask, independentConcerns, affectedAreas, outOfScope).`,
		);
	}
	return ProposedScopeSchema.parse(JSON.parse(raw));
}

/**
 * Deterministic post-plan guard (issue #268). Rejects an unsplit single task
 * whose declared `independentConcerns` exceed `maxConcerns` — the objective
 * "two or more independent concerns must split" rule, driven by structured,
 * planner-declared metadata rather than a fragile free-text size heuristic.
 * Only reached on the no-split path (when a split is proposed the item is
 * already being decomposed), so it never blocks a legitimate split. It also
 * never inspects file or test counts, so a focused change touching several
 * closely-related files or carrying several tests is left alone. The throw
 * fails Planning with an actionable message rather than auto-advancing an
 * oversized plan to Implementation.
 */
function enforceSingleTaskBudget(
	scope: ProposedScope,
	maxConcerns: number,
	taskId: string,
	workItem: WorkItem,
): void {
	if (scope.independentConcerns.length <= maxConcerns) return;
	logger.warn('Planning — rejecting oversized single-task plan (declared concerns over budget)', {
		taskId,
		workItemId: workItem.id,
		declaredConcerns: scope.independentConcerns,
		maxConcerns,
	});
	throw new Error(
		`Planning produced an oversized single task: ${PROPOSED_SCOPE_FILENAME} declares ` +
			`${scope.independentConcerns.length} independent concerns ` +
			`(${scope.independentConcerns.map((c) => `"${c}"`).join(', ')}) but the single-task budget ` +
			`is ${maxConcerns}. Narrow the plan to one cohesive concern, or split the work by emitting ` +
			`${PROPOSED_SPLIT_FILENAME} with one child per concern.`,
	);
}

/**
 * What automatic preparation of a split child actually achieved, so its split
 * comment reports the real state rather than a hopeful one (issue #431). Three
 * independent facts: whether the child's plan was published as a visible comment,
 * whether preparation got all the way to Planning, and whether the run's
 * `autoAdvance` then took it on to "ToDo". A struct rather than positional
 * booleans so the call site stays readable.
 */
interface ChildPreparation {
	/** The preplan was posted as a human-readable comment on the child. */
	preplanPublished: boolean;
	/**
	 * The child's plan was saved: the marker was embedded **and** the card was
	 * labelled {@link PLANNED_LABEL}, so nothing will re-plan it (issue #737).
	 * True independently of {@link prepared}, because the two failures either side
	 * of the Planning move mean different things to the operator.
	 */
	planned: boolean;
	/** The marker was embedded and the child reached Planning. */
	prepared: boolean;
	/**
	 * The child was moved on to {@link NEXT_STATUS} with the source task, because
	 * the run's `autoAdvance` is on (issue #911). Implies {@link prepared} — a
	 * child left in Backlog by a failed preparation is never advanced.
	 */
	advanced: boolean;
}

/** Where a split child's preparation left it, as the split note reports it. */
type SplitChildOutcome = 'advanced' | 'ready' | 'backlog';

function splitChildOutcome(preparation: ChildPreparation): SplitChildOutcome {
	if (preparation.advanced) return 'advanced';
	return preparation.prepared ? 'ready' : 'backlog';
}

/**
 * What a split child inherited from the item it was split from (guard 4, issue
 * #1508), as its note reports it: the outside prerequisites now recorded on it, and
 * whether that inheritance is complete — `false` when the item's blockers could not
 * be read, or one of them could not be recorded on the child.
 */
interface OutsidePrerequisites {
	recorded: readonly WorkItemBlocker[];
	complete: boolean;
}

const NO_OUTSIDE_PREREQUISITES: OutsidePrerequisites = { recorded: [], complete: true };

/**
 * The split note's lines about {@link OutsidePrerequisites}: the inherited blockers,
 * by reference, and — when the inheritance is incomplete — a warning that SWARM may
 * not know everything this child waits for, so it did not advance it. Nothing at all
 * for a child of an item that was waiting for nothing.
 */
function outsidePrerequisiteLines(parent: WorkItem, outside: OutsidePrerequisites): string[] {
	const lines: string[] = [];
	if (outside.recorded.length > 0) {
		lines.push(
			`**Also waits for** — prerequisites recorded on **${parent.title}** before it was split, now recorded on this task too:`,
			...outside.recorded.map((b) => `- ${b.reference}${b.title ? `: ${b.title}` : ''} (${b.url})`),
			'',
		);
	}
	if (!outside.complete) {
		lines.push(
			`⚠️ SWARM could not copy every recorded prerequisite of **${parent.title}** onto this task, so it`,
			'did **not** move it to **ToDo** on its own. Check its blocked-by relationships against that',
			'task’s before moving it on.',
			'',
		);
	}
	return lines;
}

/**
 * What the split note's lifecycle advice says a child is waiting on: the inherited
 * `prerequisites` when it has any (they are listed alongside any phases), else the
 * earlier `phases`, else nothing — which makes the advice say nothing blocks it.
 */
function waitingOnLabel(
	blocked: boolean,
	outside: OutsidePrerequisites,
): 'prerequisites' | 'phases' | undefined {
	if (outside.recorded.length > 0) return 'prerequisites';
	return blocked ? 'phases' : undefined;
}

/**
 * One earlier phase a split child is blocked by, with the phase number the child's
 * note names it by (issue #1176) — no longer derivable from a position in the list,
 * since a child is blocked only by the phases it really depends on.
 */
export interface SplitPhaseBlocker {
	phaseNumber: number;
	item: WorkItem;
}

/**
 * Comment posted on a spawned sibling so the board shows what happened: which
 * phase it is, that it came from splitting the parent, whether its plan
 * was published as a readable comment, whether automatic preparation reached
 * Planning or left it in Backlog, and — the first of the two dependency guards
 * (issue #330) — the exact earlier phases that block it. The second guard is the
 * native `blocked by` relationship {@link applySplit} records; this human-readable
 * list stands in for it on a provider that can't.
 *
 * `blockers` are the earlier phases this one really depends on, as the planner
 * declared them (issue #1176), in phase order. Empty for a child the planner judged
 * independent — the note then says it can be implemented in parallel, so the phase
 * number reads as a suggested order rather than a hard sequence — and the lifecycle
 * advice drops its "stays blocked until the phases above are done" clause, which
 * would otherwise point at a list that is not there.
 *
 * `preparation` is reported honestly (issue #431): the preplan comment is only
 * pointed at when it was really posted, so a failed publication never leaves the
 * operator hunting for a comment that doesn't exist. It is read on three branches
 * rather than two since the label became the Planning gate (issue #737), because a
 * child stranded in Backlog now behaves differently depending on *which* step
 * stranded it — one already holds its plan and will never be re-planned, the other
 * holds nothing and gets a full agent run the moment it reaches Planning. Telling
 * an operator to "move it to Planning and SWARM will plan it" is true of only one
 * of them, so the note says which. A fourth branch arrived with issue #911: under
 * `autoAdvance` a prepared child is moved on to "ToDo" with the source task, which
 * makes the prepared branch's "it will **not** move to **ToDo** on its own — move
 * it when you are ready" a plain falsehood on that card.
 *
 * Carries the {@link SWARM_GENERATED_FOOTER} like every other SWARM comment, so
 * comment loop prevention never reads it back as human input — it used to be the one
 * SWARM body with nothing *but* the footer, which is why `marker` was added (issue
 * #543): a resumed split needs to recognise the note it already posted. The marker is
 * omitted only when there is no delivery identity to key it on (a direct invocation
 * with no run row), in which case the footer alone still marks the comment as SWARM's.
 */
export function splitChildCommentBody(
	parent: WorkItem,
	blockers: readonly SplitPhaseBlocker[],
	phaseNumber: number,
	totalPhases: number,
	preparation: ChildPreparation,
	marker?: string,
	outside: OutsidePrerequisites = NO_OUTSIDE_PREREQUISITES,
): string {
	const blocked = blockers.length > 0;
	const waitingOn = waitingOnLabel(blocked, outside);
	const lines = [
		`## 🧩 Phase ${phaseNumber} of ${totalPhases} — split from a larger task`,
		'',
		`This task was split off from **${parent.title}** (${parent.url}) during planning,`,
		'because that work item was too large to implement well in a single pull request.',
		'',
	];
	if (blocked) {
		lines.push(
			'**Blocked by** — this phase depends on these earlier phases, which must be completed first:',
			...blockers.map(({ phaseNumber: n, item }) => `- Phase ${n}: ${item.title} (${item.url})`),
			'',
		);
	} else {
		lines.push(
			'**Not blocked** — this phase does not depend on the other phases of this split, so it',
			'can be implemented in parallel with them; its phase number is only a suggested order.',
			'Its description says why it is independent.',
			'',
		);
	}
	lines.push(...outsidePrerequisiteLines(parent, outside));
	if (preparation.preplanPublished) {
		lines.push(
			'📋 The complete plan prepared for this task is published in the **Preplan** comment on',
			'this issue — review it there before you start this phase.',
			'',
		);
	}
	if (preparation.advanced) {
		lines.push(
			"SWARM has already prepared this task's plan and moved it to **ToDo** — this project",
			'advances a finished plan automatically. It carries the `planned` label, so no',
			'Planning-agent run is spent on it.',
			waitingOn
				? `Its implementation stays blocked until the ${waitingOn} above are done, so SWARM does not start it early.`
				: 'Nothing blocks it, so its implementation can start right away, alongside the other phases.',
			'To throw the saved plan away and have SWARM plan this task from scratch, remove the `planned` label',
			'and move the card **Backlog → Planning**.',
		);
	} else if (preparation.prepared) {
		lines.push(
			"SWARM has already prepared this task's plan and placed it in **Planning**. It carries the",
			'`planned` label, so no Planning-agent run is spent on it, and it will **not** move to',
			'**ToDo** on its own.',
			waitingOn
				? `Its implementation stays blocked until the ${waitingOn} above are done — move it to **ToDo** when you are ready and its prerequisites have landed.`
				: 'Nothing blocks it — move it to **ToDo** when you are ready, whether or not the other phases have landed.',
			'To throw the saved plan away and have SWARM plan this task from scratch, remove the `planned` label',
			'and move the card **Backlog → Planning**.',
		);
	} else if (preparation.planned) {
		lines.push(
			"SWARM saved this task's plan but could not move it to **Planning**, so it",
			'remains in **Backlog** carrying the `planned` label. Its plan is intact — move it to',
			'**Planning** when you are ready and nothing will re-plan it. To throw that plan away',
			'and have SWARM plan this task from scratch, remove the `planned` label first.',
		);
	} else {
		lines.push(
			'SWARM could not finish preparing this task automatically, so it remains in **Backlog**',
			'with no saved plan. Move it to **Planning** when you are ready and SWARM will',
			'run a Planning agent on it normally.',
		);
	}
	lines.push('', '---', SWARM_GENERATED_FOOTER);
	if (marker) lines.push('', marker);
	return lines.join('\n');
}

/**
 * Prefix of the provenance marker on a split child's visible preplan comment
 * (issue #431). Stamps the comment with the split run that produced it
 * ({@link preplanCommentMarker}), and — being a `<!-- swarm-… -->` marker —
 * is what makes the comment recognisably SWARM's own to `isSwarmGeneratedBody`,
 * so comment loop prevention drops the resulting webhook and the dependency-mention
 * scan ignores the plan's prose.
 *
 * A distinct token from the hidden `swarm-preplan:v1` contract marker: the two
 * diverge right after `preplan`, so `extractPreplanBlock`
 * (`src/pipeline/preplan.ts`) can never match this one — and it only ever reads
 * the issue *description*, never comments. The hidden marker stays the single
 * authoritative source for preplan validation — for whether a dispatched Planning
 * run may reuse the plan rather than spend an agent (the dispatch itself is gated
 * on the `planned` label, issue #737); this comment is a human-readable copy of the
 * same plan.
 */
export const PREPLAN_COMMENT_MARKER_PREFIX = '<!-- swarm-preplan-comment:';

/** The full idempotency marker for one split child's published preplan comment. */
export function preplanCommentMarker(splitId: string, childIndex: number): string {
	return `${PREPLAN_COMMENT_MARKER_PREFIX}${splitId}:${childIndex} -->`;
}

/**
 * The marker every split child SWARM creates carries in its **own issue body** —
 * `<!-- swarm-split-child:<splitId>:<childIndex> -->` — which is what makes the
 * split resumable rather than duplicating (issue #543).
 *
 * `createWorkItem` is the one board write in the split that no provider contract
 * makes idempotent, and it runs *before* the plan comment whose
 * {@link planDeliveryMarker} short-circuits a replayed delivery — so a split that
 * died between children used to have its retry create a second card for every
 * child the first attempt had already made. This marker closes that: it is stamped
 * into the child's description at creation, so `findWorkItemByDescriptionMarker`
 * finds exactly the card this delivery already created for this phase, and the
 * retry adopts it instead of spawning a sibling of a sibling.
 *
 * Two properties make it a *delivery* identity rather than a run-of-the-mill id:
 *
 * - `splitId` is the delivery id (the run-row id, reused across a retry of the same
 *   job — `reuseRunRow`, `src/worker/consumer.ts`), so a retry matches and a genuine
 *   replan — a new run row, hence a new id — matches nothing and performs its own
 *   split, exactly as the plan comment's marker behaves.
 * - `childIndex` is the child's ordinal in `proposed_split.json`, so each planned
 *   phase is matched on its own and a split interrupted *between* children resumes at
 *   the child it stopped on.
 *
 * It is embedded in the body (not attached as a label, and not recorded as a comment
 * on the parent) because the body is the one place a card's own identity durably
 * lives and is searchable in a single narrow board lookup — the same reason the
 * preplan contract rides there ({@link import('./preplan.js').embedPreplanMarker}).
 * It therefore has to *survive* that later contract write, which rewrites the whole
 * description: the marker is part of the `humanDescription` the contract's
 * `descriptionHash` is computed over, so it is re-emitted with every description the
 * split writes, and a later human edit that removes it invalidates the preplan by
 * hash anyway.
 */
export function splitChildMarker(splitId: string, childIndex: number): string {
	return swarmMarker('split-child', `${splitId}:${childIndex}`);
}

/**
 * Idempotency marker for the split-explanation comment {@link splitChildCommentBody}
 * posts on a child — the one comment in the split that carried no marker at all
 * before issue #543, so a resumed split would have posted a second copy.
 *
 * The child's *outcome* is deliberately part of the marker. The note reports what
 * preparation actually achieved, and a retry can legitimately achieve more than the
 * attempt it resumes (a child left in Backlog by a failed marker embed can reach
 * Planning the second time; one left in Planning by a refused auto-advance can reach
 * ToDo the second time, issue #911). Keying on the outcome makes a repeat of the
 * *same* report a no-op while letting a genuinely different one post — the second
 * note then corrects the first, which is the honest board state rather than a stale
 * claim nothing may contradict. The `ready`/`backlog` spellings predate the third
 * outcome and are kept, so an in-flight retry of a pre-#911 delivery still matches
 * the note it already posted.
 */
export function splitChildNoteMarker(
	splitId: string,
	childIndex: number,
	outcome: SplitChildOutcome,
): string {
	return swarmMarker('split-child-note', `${splitId}:${childIndex}:${outcome}`);
}

/**
 * Render a split child's parent-written plan as a normal, human-readable comment
 * (issue #431). GitHub does not render the hidden `swarm-preplan:v1` marker that
 * carries the same plan, so without this the operator asked to sequence the child
 * has no way to review its plan short of decoding an HTML comment. The plan is
 * emitted verbatim and untruncated — this comment is meant to be the plan, not a
 * summary of it.
 *
 * Deliberately carries **no lifecycle advice**. It is published first, before the
 * marker write and the Planning move, so at the point it is composed nothing here
 * knows whether either will succeed — a "move this to ToDo" instruction would be
 * wrong in exactly the Backlog fallback this ordering exists to produce (there is
 * no saved plan to act on, and the move would dispatch Implementation on a child
 * that was never planned). {@link splitChildCommentBody} is posted afterwards with
 * the real {@link ChildPreparation} in hand, so it is the single place that tells
 * the operator what to do next.
 */
export function preplanCommentBody(
	contract: PreplanContract,
	phaseNumber: number,
	totalPhases: number,
): string {
	return [
		`## 🗺️ Preplan — Phase ${phaseNumber} of ${totalPhases}`,
		'',
		"This is the complete plan SWARM prepared for **this** task during the parent task's",
		'Planning run. A separate comment on this issue reports where this task stands and what to do next.',
		'',
		contract.plan.trim(),
		'',
		preplanCommentMarker(contract.splitId, contract.childIndex),
	].join('\n');
}

/**
 * Per-delivery idempotency marker embedded at the tail of a plan comment (issue
 * #384). Unlike the human-visible "## 🗺️ Proposed implementation plan" heading —
 * which *every* Planning run shares, so it cannot tell a retry of *this* delivery
 * apart from an older run's leftover plan — this marker is unique to one Planning
 * delivery: `deliveryId` is the run-row id, stable across a retry of the same job
 * (the row is reused, `src/worker/consumer.ts` `reuseRunRow`) but fresh for a later
 * human replan (a new row). {@link findComment} looks this marker up to decide
 * whether *this* delivery already posted its plan comment, so a retry after a
 * later step failed reuses exactly its own comment while a genuine replan still
 * posts a new one and re-runs its split. Mirrors the SCM idempotent-comment marker
 * (`swarm-delivery`, `src/integrations/scm/github/client.ts`), and shares its
 * `<!-- swarm-… -->` frame so comment loop prevention recognises both
 * (`isSwarmGeneratedBody`, `src/scm/swarm-origin.ts`).
 */
export function planDeliveryMarker(deliveryId: string): string {
	return swarmMarker('planning-delivery', deliveryId);
}

/**
 * Wrap the raw plan in a comment body that marks it as SWARM's proposed plan.
 * The trailing hint depends on `autoAdvance`: when off (the default), it
 * tells the human to move the item to "ToDo" themselves to start
 * Implementation; when on, it says the item is moving there on its own, so a
 * human doesn't sit waiting for an action the phase already took.
 *
 * `deliveryId` (the run-row id, when known) appends a {@link planDeliveryMarker}
 * so a retry of the same delivery can find *this* comment again; omitted when no
 * run row is available (direct/test invocations), which simply forgoes the
 * idempotency checkpoint and always posts.
 */
export function planCommentBody(
	plan: string,
	autoAdvance = DEFAULT_AUTO_ADVANCE,
	deliveryId?: string,
): string {
	const hint = autoAdvance
		? `${SWARM_GENERATED_SIGNATURE} (Planning phase). This item is moving to **ToDo** automatically to begin implementation._`
		: `${SWARM_GENERATED_SIGNATURE} (Planning phase). Move this item to **ToDo** to begin implementation._`;
	const lines = ['## 🗺️ Proposed implementation plan', '', plan.trim(), '', '---', hint];
	if (deliveryId) lines.push('', planDeliveryMarker(deliveryId));
	return lines.join('\n');
}

/**
 * The patch to apply to the original item so it becomes the split's smaller
 * first task — or `undefined` when it already carries both, so no needless write
 * is made.
 *
 * `title` is the phase-1 title the naming convention produced, not the agent's own
 * (issue #594): the original is renamed on **every** split, even one whose response
 * omits `mainTask`, because a split that renames its children and leaves the parent
 * card generic is exactly the unscannable board the convention exists to fix. The
 * description is still the agent's, and only patched when it actually re-scoped one.
 */
function buildMainTaskPatch(
	workItem: WorkItem,
	title: string,
	mainTask: ProposedSplit['mainTask'],
): UpdateWorkItemPatch | undefined {
	const patch: UpdateWorkItemPatch = {};
	if (title !== workItem.title) patch.title = title;
	if (mainTask && mainTask.description !== workItem.description) {
		patch.description = mainTask.description;
	}
	return patch.title === undefined && patch.description === undefined ? undefined : patch;
}

/**
 * Labels every child of a split is created with (issue #594): the original task's
 * own labels, then the project's automation label, then {@link SPLIT_CHILD_LABEL},
 * deduplicated with the first occurrence winning.
 *
 * Inheriting the parent's labels keeps a phase readable as what it is — a `bug`
 * split into four phases produces four `bug` cards, not one `bug` and three
 * untyped ones — and carries the automation gate across even when the parent is
 * labelled with something this project no longer gates on. One label is
 * deliberately **not** inherited: {@link PLANNED_LABEL}, a statement about the
 * *parent* card's own lifecycle that would be false the moment it was copied, and
 * that a child earns only once its plan is really saved (issue #436). Since that
 * label became the Planning gate (issue #737) the exclusion also stops a child
 * whose preparation fails from being permanently un-plannable: it would carry
 * `planned` with no plan behind it, and no move to Planning would ever fix that.
 */
function splitChildLabels(parent: WorkItem, automationLabel: string | undefined): string[] {
	const inherited = parent.labels
		.map((label) => label.name)
		.filter((name) => name !== PLANNED_LABEL);
	return [
		...new Set([...inherited, ...(automationLabel ? [automationLabel] : []), SPLIT_CHILD_LABEL]),
	];
}

/**
 * Log a failed planning run's captured output before the phase throws, so the
 * worker (SWARM-17) that marks the job failed has the agent's own stdout/stderr
 * to diagnose *why* — the thrown Error carries only a message. Output is already
 * bounded by {@link MAX_AGENT_OUTPUT_BYTES}, so this can't blow up the log.
 */
function logAgentFailure(taskId: string, workItemId: string, agent: AgentCliResult): void {
	logger.error('Phase failed - Planning — agent output', {
		taskId,
		workItemId,
		cli: agent.cli,
		exitCode: agent.exitCode,
		timedOut: agent.timedOut,
		durationMs: agent.durationMs,
		outputTruncated: agent.outputTruncated,
		stdout: agent.stdout,
		stderr: agent.stderr,
	});
}

/**
 * Read and validate the plan the agent was told to write. Throws (after logging
 * the agent's captured output) when the file is missing or empty — a planning
 * run that didn't yield a plan is a failed job, not a soft miss
 * (ai/CODING_STANDARDS.md "Error handling"). Split out of {@link runPlanningPhase}
 * to keep that function's branching within the complexity budget.
 */
function readPlanOrThrow(
	worktreePath: string,
	cli: AgentCli,
	taskId: string,
	workItem: WorkItem,
	agent: AgentCliResult,
): string {
	const planPath = join(worktreePath, PROPOSED_PLAN_FILENAME);
	if (!existsSync(planPath)) {
		logAgentFailure(taskId, workItem.id, agent);
		throw new Error(
			`Planning agent (${cli}) did not write ${PROPOSED_PLAN_FILENAME} for task '${taskId}'`,
		);
	}
	const plan = readFileSync(planPath, 'utf8').trim();
	if (plan.length === 0) {
		logAgentFailure(taskId, workItem.id, agent);
		throw new Error(
			`Planning agent (${cli}) wrote an empty ${PROPOSED_PLAN_FILENAME} for task '${taskId}'`,
		);
	}
	return plan;
}

/**
 * Apply a split: re-scope the original item into the smaller first task and rename
 * it to phase 1 of the split's shared naming convention (issue #594), then spawn
 * each sibling task in Planning — named as its own phase of that same convention,
 * tagged as a split child and carrying the parent's labels plus the project's
 * `automationLabel` (issues #131, #594) so SWARM's own
 * siblings pass the dispatch gate, with a comment explaining the split, and with the parent-written
 * plan embedded as a validated preplanned marker in its issue body
 * ({@link embedPreplanMarker}) before it enters Planning. It is created in Backlog
 * solely for that ordering: both the plan and the {@link PLANNED_LABEL} that gates
 * Planning are in place before either its Planning move or a delayed creation
 * webhook is handled, so the trigger skips the redundant Planning dispatch
 * (docs/OPTIMIZATION.md §3).
 * Returns the spawned siblings' IDs (in order) and whether the original was
 * patched. Split out of {@link runPlanningPhase} for the same complexity-budget
 * reason as {@link readPlanOrThrow}.
 *
 * The marker is embedded via a follow-up `updateWorkItem` (not at creation)
 * because it binds the sibling's own backing-issue URL, which only exists once
 * the item is created. Publishing the visible preplan comment, marker
 * creation/update and the subsequent Planning move are wrapped in a try/catch: a
 * failure is logged and swallowed so the sibling is still created, remains in
 * Backlog, and receives an honest fallback comment, rather than failing the whole
 * parent run mid-loop (which a retry would then duplicate it). The
 * `createWorkItem` and split comment are deliberately outside the catch — those
 * are the split itself, not the optimization, so their failures must still surface.
 *
 * Ordering inside the try is deliberate (issues #431, #737), and every step is
 * before the Planning move for the same reason — that move is the event the board
 * dispatches on, so anything the dispatch must already see has to precede it. The
 * plan is published as a readable comment *before* the marker is written, so a
 * failed publication leaves no marker: the child stays in Backlog and a later human
 * move to Planning runs a normal Planning agent that posts its own visible plan.
 * Writing the marker first would instead leave a child holding a plan nobody can
 * read. {@link PLANNED_LABEL} is then attached third ({@link markSplitChildPlanned})
 * — after the marker, so a child whose plan was never saved is never labelled
 * (issue #436), and before the move, so the card the dispatch re-reads already
 * carries the label that gate keys on.
 *
 * **The split is resumable, so an interrupted one does not duplicate (issue #543).**
 * `createWorkItem` is the only write here that no provider contract makes idempotent,
 * and it runs before the plan comment whose {@link planDeliveryMarker} short-circuits
 * a replayed delivery — so a split that died between children (a `createWorkItem`
 * throwing on child 2 of 3, which putting the call on the wire made a live failure
 * mode) used to have its retry create child 1 a second time. Every child is therefore
 * created carrying a {@link splitChildMarker} keyed on this delivery and the child's
 * index, and each iteration looks that marker up before creating anything
 * ({@link acquireSplitChild}): a child this delivery already made is *adopted* and its
 * preparation resumed, while a genuine replan — a new run row, hence a new delivery id
 * — matches nothing and performs its own split.
 *
 * Resuming re-runs the rest of the child's preparation rather than trying to work out
 * how far the previous attempt got. Every one of those writes is idempotent by
 * contract (`updateWorkItem` rewrites the same description, `moveWorkItem` re-asserts
 * the same status, `addLabel`/`addBlockedBy` absorb a repeat) — except the two
 * *comments*, which are guarded by their own markers on the resume path only
 * ({@link publishPreplanComment}, {@link postSplitChildNote}). Deliberately no state is
 * inferred from the adopted card's own fields: the DB-free path's narrow card frame
 * carries no description (`src/pm/transport-delivery.ts`), so anything read off one
 * would behave differently on the two paths, and this is pipeline semantics that must
 * not.
 *
 * The board *writes* keep their order exactly (issues #431, #436, #536); the only new
 * call is the lookup that precedes each creation.
 *
 * **Children are created in the parent's repository (issue #1085).** `repository` is
 * the run's scoped `project.repo` — the repository the parent's artifact lives in, and
 * the one this plan was written against — and both the creation and the marker lookup
 * are handed it. Left to the provider's default, a multi-repository project filed every
 * child in its first entry, where Implementation then checked out the wrong codebase.
 *
 * **Each child is blocked only by what it really depends on (issue #1176).** The
 * planner declares, per child, the earlier phases it needs to land first
 * (`dependsOn`, {@link splitChildDependencies}); a child it judged independent gets
 * no edge and can be implemented in parallel with the rest. Only earlier phases can
 * be named, so the edges never form a cycle and a prerequisite's card always exists —
 * and sits ahead on the board — before the child it blocks.
 *
 * **Guard 3 — the outward direction (issue #890).** {@link linkBlockedBy} is only the
 * *inward* half of the split's dependency wiring: it links the phases to the earlier
 * ones they depend on and looks no further than the cards this split just made. An
 * item entering Planning can already be a recorded prerequisite for other board work
 * (`ai/RULES.md` §5), and those dependents are blocked by the *original* — which the
 * split re-scopes into phase 1 while moving the rest of its substance into fresh
 * children. Left alone, closing phase 1 reads as unblocked while phases 2..N are
 * still open, and the dependency gate then starts dependent work out of order: the
 * failure issue #330 exists to prevent, reached through the split path. So the item's
 * dependents are read once *before* the first child exists
 * ({@link readSplitDependents}) and handed an edge on every spawned child once the
 * last one does ({@link carryDependentsForward}), on the same best-effort
 * swallow-and-log contract as the inward half.
 *
 * **Guard 4 — what the item itself was waiting for (issue #1508).** A child carries
 * part of the original's substance, so it waits for everything the original was
 * natively blocked by — {@link linkBlockedBy} only ever names phases of this split, so
 * an independent child (`dependsOn: []`) used to start Implementation the moment it
 * was advanced, while phase 1 kept every outside prerequisite to itself. The item's
 * open recorded blockers are read once before the first child exists
 * ({@link readSplitBlockers}, {@link resolveInheritedBlockers}) and recorded on each
 * child before it can be advanced ({@link linkInheritedBlockers}). Closed blockers,
 * prose-only prerequisites (issue #643) and blockers the item itself natively blocks
 * (a cycle, issue #639) are not carried. Unlike guards 2 and 3 this one is not purely
 * best-effort: a child whose inheritance could not be read or recorded is not
 * auto-advanced, because the gate would then read it as having no prerequisites.
 *
 * **Auto-advance reaches the children too (issue #911).** With `autoAdvance` on, a
 * child that really holds its plan is moved on to {@link NEXT_STATUS} with the source
 * task — per child, after its `blocked-by` edges are written and before its note is
 * posted ({@link advanceSplitChild}) — and the ids that moved are returned so the
 * worker can self-enqueue each one's next phase. Doing it here rather than beside the
 * parent's own move inherits this function's replay protection: `applySplit` runs
 * *before* the plan comment whose {@link planDeliveryMarker} short-circuits a replayed
 * delivery, so "the plan comment exists" already implies "every child was processed",
 * where advancing next to the parent's move would be skipped on a retry that had
 * already posted the comment. It also has to stay here for the split note to stay
 * honest: {@link postSplitChildNote} reports the child's *real* final column, so an
 * advance deferred past the parent's own writes would leave the note predicting one.
 * What that ordering costs is that the two writes after the plan comment — the parent's
 * move and its `planned` label — can fail with children already advanced, and the
 * retry's short-circuit then skips this function and reports none of them; that gap is
 * closed on the other side, by {@link recoverAdvancedSplitChildren}. With `autoAdvance`
 * off nothing changes: the children stay in Planning, exactly as the source task stays
 * where it is.
 */
async function applySplit(
	pm: PMProvider,
	parent: WorkItem,
	split: ProposedSplit,
	automationLabel: string | undefined,
	deliveryId: string | undefined,
	autoAdvance: boolean,
	repository: string,
): Promise<{ subTaskItemIds: string[]; mainTaskUpdated: boolean; advancedItemIds: string[] }> {
	// One shared name for the whole split, applied to the original and every child
	// (issue #594), so the phases of one issue are recognisable as a set on the board.
	const naming = resolveSplitNaming({
		declaredSharedName: split.sharedName,
		parentTitle: parent.title,
		mainTaskTitle: split.mainTask?.title,
		subTaskTitles: split.subTasks.map((sub) => sub.title),
	});
	const mainPatch = buildMainTaskPatch(parent, naming.mainTaskTitle, split.mainTask);
	if (mainPatch) {
		await pm.updateWorkItem(parent.id, mainPatch);
	}
	const childLabels = splitChildLabels(parent, automationLabel);
	// One id/timestamp for the whole split, so every child's marker is stamped
	// with the operation it came from (provenance; see PreplanContract). The id is
	// the *delivery's* when there is one, which is what makes every marker this
	// split writes match again on a retry of the same delivery (issue #543); a
	// direct invocation with no run row falls back to a random id and simply gets
	// no replay protection, exactly as it gets none from the plan comment's marker.
	const splitId = deliveryId ?? randomUUID();
	const generatedAt = new Date().toISOString();
	const subTaskItemIds: string[] = [];
	// The children `autoAdvance` really took to NEXT_STATUS, reported up so the
	// worker self-enqueues each one's next phase (issue #911).
	const advancedItemIds: string[] = [];
	// Phase 1 is the re-scoped original (with whatever rename patch just applied);
	// each sibling is the next phase. `phases` accumulates them, so phase N's
	// dependencies — always earlier phases (ProposedSplitSchema) — are already cards
	// by the time phase N is created (issue #1176).
	const firstTask: WorkItem = mainPatch ? { ...parent, ...mainPatch } : parent;
	const totalPhases = split.subTasks.length + 1;
	const phases: WorkItem[] = [firstTask];
	// Read before the loop, so the clean run's reverse read cannot see the children
	// this split is about to chain behind the parent (guard 3, issue #890).
	const incomingDependents = await readSplitDependents(pm, parent);
	// The parent's own blockers, read once: what every child inherits (guard 4, issue
	// #1508) and what the dependents' cycle check consults (guard 3). Both need them
	// before any child can be advanced or a dependent pointed at one.
	const parentBlockers = await readSplitBlockers(pm, parent);
	const inherited = await resolveInheritedBlockers(pm, parent, parentBlockers, incomingDependents);
	for (const [childIndex, sub] of split.subTasks.entries()) {
		const blockers = splitChildDependencies(sub, childIndex + 2).map((phaseNumber) => ({
			phaseNumber,
			item: phases[phaseNumber - 1],
		}));
		const { sibling, advanced } = await spawnSplitChild(pm, {
			parent,
			firstTask,
			blockers,
			sub,
			title: naming.subTaskTitles[childIndex],
			childIndex,
			totalPhases,
			splitId,
			generatedAt,
			labels: childLabels,
			deliveryId,
			autoAdvance,
			repository,
			inherited,
			phases,
		});
		subTaskItemIds.push(sibling.id);
		if (advanced) advancedItemIds.push(sibling.id);
		phases.push(sibling);
	}
	// `phases` is now every phase in order — phase 1 plus each spawned child — which
	// is what the dependents have to end up blocked by (guard 3, issue #890): they
	// waited on the whole of the original, whatever the phases owe each other.
	await carryDependentsForward(pm, {
		parent,
		phases,
		dependents: incomingDependents,
		parentBlockers,
		splitId,
	});
	return { subTaskItemIds, mainTaskUpdated: mainPatch !== undefined, advancedItemIds };
}

/**
 * The phase numbers split child `sub` — phase `phaseNumber` — is blocked by (issue
 * #1176): exactly the earlier phases the planner declared in its `dependsOn`,
 * deduplicated and in phase order, and none at all for a child it declared
 * independent with `[]`. A child whose `dependsOn` is absent gets every earlier
 * phase — the conservative reading of a decision the planner did not state, and the
 * only one that can never let a phase start ahead of something it needed.
 */
function splitChildDependencies(
	sub: ProposedSplit['subTasks'][number],
	phaseNumber: number,
): number[] {
	if (sub.dependsOn === undefined) {
		return Array.from({ length: phaseNumber - 1 }, (_, index) => index + 1);
	}
	return [...new Set(sub.dependsOn)].sort((a, b) => a - b);
}

/** One child's slice of {@link applySplit}'s state, for {@link spawnSplitChild}. */
interface SpawnSplitChildOptions {
	parent: WorkItem;
	/** Phase 1 — the re-scoped original, named in the child's note as what it was split from. */
	firstTask: WorkItem;
	/** The earlier phases this child really depends on ({@link splitChildDependencies}). */
	blockers: readonly SplitPhaseBlocker[];
	sub: ProposedSplit['subTasks'][number];
	/** This phase's board title, in the split's shared naming convention (issue #594). */
	title: string;
	childIndex: number;
	totalPhases: number;
	splitId: string;
	generatedAt: string;
	/** The labels every child of this split is created with ({@link splitChildLabels}). */
	labels: readonly string[];
	/** This delivery's id, or `undefined` when the run has no run row to key markers on. */
	deliveryId: string | undefined;
	/**
	 * The run's effective `autoAdvance`. When on, a *prepared* child is moved on to
	 * {@link NEXT_STATUS} with the source task ({@link advanceSplitChild}, issue #911).
	 */
	autoAdvance: boolean;
	/** The repository every child is created in — the parent's ({@link acquireSplitChild}). */
	repository: string;
	/** The parent's open recorded blockers every child inherits (guard 4, issue #1508). */
	inherited: InheritedBlockers;
	/** The phases placed so far — phase 1 first — none of which a child may inherit. */
	phases: readonly WorkItem[];
}

/**
 * Place one planned phase on the board: find-or-create its card, prepare it, and
 * report the outcome — the whole per-child body of {@link applySplit}, extracted for
 * the same complexity-budget reason as {@link readPlanOrThrow}. Returns the child,
 * which the caller chains the *next* phase behind.
 *
 * Everything the ordering of these writes buys is documented on {@link applySplit};
 * what lives here is the failure contract. The preparation block is best-effort
 * (issue #436): a failure inside it is logged and swallowed, leaving the child created
 * and in Backlog with an honest note, because failing the parent run mid-loop is what
 * a retry would have to clean up. The find-or-create ahead of it is not — see
 * {@link acquireSplitChild}.
 */
async function spawnSplitChild(
	pm: PMProvider,
	options: SpawnSplitChildOptions,
): Promise<{ sibling: WorkItem; advanced: boolean }> {
	const {
		parent,
		firstTask,
		blockers,
		sub,
		title,
		childIndex,
		totalPhases,
		splitId,
		generatedAt,
		labels,
		deliveryId,
		autoAdvance,
		repository,
		inherited,
		phases,
	} = options;
	// Only a delivery with an identity can be replayed, so only one stamps its
	// children — and `description` is the human description *plus* that stamp, the
	// exact string the preplan contract is then hashed over and re-embedded with.
	const marker = deliveryId ? splitChildMarker(splitId, childIndex) : undefined;
	const description = marker ? `${sub.description.trimEnd()}\n\n${marker}` : sub.description;
	const { sibling, resumed } = await acquireSplitChild(pm, {
		marker,
		title,
		description,
		labels,
		parentId: parent.id,
		childIndex,
		repository,
	});
	let prepared = false;
	let preplanPublished = false;
	let planned = false;
	try {
		const contract = buildPreplanContract({
			splitId,
			childIndex,
			parentUrl: parent.url,
			itemUrl: sibling.url,
			humanDescription: description,
			plan: sub.plan,
			generatedAt,
		});
		await publishPreplanComment(pm, sibling, contract, childIndex + 2, totalPhases, resumed);
		preplanPublished = true;
		await pm.updateWorkItem(sibling.id, {
			description: embedPreplanMarker(description, contract),
		});
		// Labelled the moment the plan is really saved, and *before* the move to
		// Planning that dispatches on it (issues #436, #737): the label must not
		// outlive a failed marker write, and it must not arrive after the event it
		// gates. See `markSplitChildPlanned` for what each failure branch costs.
		planned = await markSplitChildPlanned(pm, sibling, splitId, childIndex);
		await pm.moveWorkItem(sibling.id, SIBLING_START_STATUS);
		prepared = true;
	} catch (error) {
		logger.warn('Planning — failed to prepare split child; leaving it in Backlog', {
			parentId: parent.id,
			siblingId: sibling.id,
			splitId,
			childIndex,
			preplanPublished,
			planned,
			resumed,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	// Guard 2 (issue #330): record the native blocked-by relationship for each
	// earlier phase this one really depends on (issue #1176), so the worker defers
	// this phase's Implementation until they all close — and nothing at all for an
	// independent child, which may then run in parallel. Best-effort — a provider that
	// can't model dependencies, or a transient API failure, must not fail the whole
	// split; the note below (guard 1) still names the blockers.
	await linkBlockedBy(
		pm,
		sibling,
		blockers.map(({ item }) => item),
		splitId,
		childIndex,
	);
	// Guard 4 (issue #1508): the split item's own open prerequisites, recorded on the
	// child in the same window as guard 2 — before any advance. Unlike guard 2, a
	// failure here holds the advance below, so the gate never reads the child as
	// having no prerequisites when it really has some it was not given.
	const outside = await linkInheritedBlockers(pm, sibling, {
		inherited,
		phases,
		splitId,
		childIndex,
	});
	// Auto-advance is the run's policy, applied to every card the run produced and
	// not just the source task (issue #911) — but only to a child that really holds
	// its plan: one deliberately left in Backlog by a failed preparation owes a
	// Planning run, and advancing it would dispatch Implementation on an unplanned
	// card. After both blocker passes, so its blockers are recorded before the status
	// the Implementation dispatch keys on; before the note, so the note reports the
	// child's real final state instead of predicting one.
	const advanceAllowed = prepared && autoAdvance;
	if (advanceAllowed && !outside.complete) {
		logger.warn(
			"Planning — not auto-advancing a split child: the split item's prerequisites could not all be recorded on it",
			{
				parentId: parent.id,
				siblingId: sibling.id,
				splitId,
				childIndex,
				action:
					"record the split item's open blocked-by relationships on this card, then move it to ToDo",
			},
		);
	}
	const advanced =
		advanceAllowed && outside.complete
			? await advanceSplitChild(pm, sibling, splitId, childIndex)
			: false;
	const preparation: ChildPreparation = { prepared, preplanPublished, planned, advanced };
	await postSplitChildNote(pm, sibling, {
		firstTask,
		blockers,
		outside,
		phaseNumber: childIndex + 2,
		totalPhases,
		preparation,
		marker: deliveryId
			? splitChildNoteMarker(splitId, childIndex, splitChildOutcome(preparation))
			: undefined,
		resumed,
	});
	return { sibling, advanced };
}

/** What {@link acquireSplitChild} needs to find-or-create one child. */
interface AcquireSplitChildOptions {
	/**
	 * This delivery's marker for this child, embedded in `description`. Absent when
	 * the run has no delivery identity, which skips the lookup entirely.
	 */
	marker: string | undefined;
	title: string;
	/** The child's issue body — human description plus `marker`, when there is one. */
	description: string;
	/** The labels to create it with ({@link splitChildLabels}). */
	labels: readonly string[];
	parentId: string;
	childIndex: number;
	/**
	 * The repository the child belongs in: the run's own scoped `project.repo`, which is
	 * the parent's (issue #1085). Both the lookup and the creation are given it, so the
	 * retry looks where the first attempt created.
	 */
	repository: string;
}

/**
 * Get this delivery's card for one planned phase: adopt the one it already created
 * when the delivery is being retried, else create it (issue #543).
 *
 * The lookup is a *narrow* board read — one marker in, at most one card out — so it
 * is served on the DB-free path as well (`findWorkItemByDescriptionMarker`,
 * `src/pm/transport-delivery.ts`) and the phase behaves identically on both. It runs
 * unconditionally rather than only when something already suspects a retry, because
 * nothing here can tell a first attempt from a replay: the plan comment's absence is
 * exactly what both look like, which is how the duplicate got made in the first place.
 *
 * A failed lookup **fails the split**, unlike the best-effort preparation writes
 * below. It is the guard itself: swallowing it would fall through to `createWorkItem`
 * and produce precisely the duplicate card it exists to prevent, and a retry of a
 * failed split costs nothing but a retry.
 *
 * The marker is written *by* the creation rather than recorded after it, which is what
 * makes a lost response safe: an attempt whose `createWorkItem` threw on a 502 the
 * board had already applied still left a card carrying the marker, so the retry adopts
 * it. The one case this cannot see is a creation that failed *inside* the provider
 * after minting the backing artifact but before it reached the board (GitHub Projects
 * creates the Issue, then adds it — `createWorkItem`, `src/integrations/pm/…`): that
 * orphan is not on the board to be found, so the retry makes a new card. Narrowing
 * that further is the provider's own job, not the phase's.
 */
async function acquireSplitChild(
	pm: PMProvider,
	options: AcquireSplitChildOptions,
): Promise<{ sibling: WorkItem; resumed: boolean }> {
	const { marker, title, description, labels, parentId, childIndex, repository } = options;
	if (marker) {
		const existing = await pm.findWorkItemByDescriptionMarker(marker, repository);
		if (existing) {
			logger.info('Planning — resuming a split child this delivery already created', {
				parentId,
				siblingId: existing.id,
				childIndex,
			});
			return { sibling: existing, resumed: true };
		}
	}
	const sibling = await pm.createWorkItem({
		title,
		description,
		status: SIBLING_CREATION_STATUS,
		// The original task's own labels plus the configured automation label — not a
		// hard-coded `swarm` (issue #131): a sibling SWARM created must be opted into
		// SWARM's own pipeline, whatever label this project gates on, and must keep the
		// parent's type/automation metadata visible on every phase (issue #594). See
		// `splitChildLabels` for the one label that is deliberately not inherited;
		// PLANNED_LABEL is applied by the caller, once the child really holds its plan
		// (issue #436) and before the move that dispatches on it (issue #737).
		labels: [...labels],
		// Beside its parent, not in whatever repository the provider defaults to: on a
		// multi-repository project those differ, and a child filed in the wrong one is
		// implemented against the wrong codebase (issue #1085).
		repository,
	});
	return { sibling, resumed: false };
}

/** What {@link postSplitChildNote} needs to compose and dedupe one child's note. */
interface SplitChildNoteOptions {
	firstTask: WorkItem;
	blockers: readonly SplitPhaseBlocker[];
	/** What the child inherited from the item it was split from (guard 4, issue #1508). */
	outside: OutsidePrerequisites;
	phaseNumber: number;
	totalPhases: number;
	preparation: ChildPreparation;
	/** This note's idempotency marker; absent when the run has no delivery identity. */
	marker: string | undefined;
	/** Whether the child was adopted from an earlier attempt of this delivery. */
	resumed: boolean;
}

/**
 * Post the split-explanation comment ({@link splitChildCommentBody}) on one child,
 * skipping it when a resumed delivery already posted the same note (issue #543).
 *
 * The lookup runs **only** on the resume path: a child that was just created has no
 * comments at all, so on the normal path it could only ever miss — at the cost of a
 * fully paginated comment read per child — and this keeps the happy path's board
 * traffic exactly what it was. Failing the phase over the lookup is right here for the
 * same reason it is in {@link acquireSplitChild}: the alternative is the duplicate.
 */
async function postSplitChildNote(
	pm: PMProvider,
	child: WorkItem,
	options: SplitChildNoteOptions,
): Promise<void> {
	const { firstTask, blockers, outside, phaseNumber, totalPhases, preparation, marker, resumed } =
		options;
	if (resumed && marker && (await pm.findComment(child.id, marker))) {
		logger.debug('Planning — split note already posted for this delivery; skipping', {
			siblingId: child.id,
			phaseNumber,
		});
		return;
	}
	await pm.addComment(
		child.id,
		splitChildCommentBody(
			firstTask,
			blockers,
			phaseNumber,
			totalPhases,
			preparation,
			marker,
			outside,
		),
	);
}

/**
 * Mark a split child that now holds its parent's plan {@link PLANNED_LABEL}
 * (issues #426, #436, #737). Such a child is planned by construction — its
 * parent-written plan is embedded as a validated preplan marker — so the
 * provider-visible marker is accurate as soon as the child holds that plan.
 * Returns whether the label really landed, so the child's split note can report
 * its state honestly.
 *
 * **Written before the card is moved to Planning, and that order is the point.**
 * Since issue #737 the label *is* the Planning gate: `pm-status` dispatches a
 * Planning run for any card entering that status unless it already carries
 * `planned`. The Planning move is the event that dispatches, so labelling after it
 * would race every single split child into a dispatch this exists to avoid — which
 * is exactly what the acceptance criterion "a split child still costs no Planning
 * agent run" rules out. Labelling first closes the window: the card is already
 * `planned` by the time the move it triggers is re-read.
 *
 * The two failures either side of that move are not equivalent, and this is the
 * canonical statement of the difference:
 *
 * - **Marker embed failed** — the parent's plan is lost with the unwritten marker,
 *   so nothing is labelled and the child stays in Backlog. It really is un-planned
 *   and owes a full Planning agent run, which a later move to Planning dispatches
 *   normally.
 * - **Planning move failed** — the embedded marker is valid and the label is
 *   already on, so the child keeps its plan and sits in Backlog as `planned`. A
 *   later move to Planning dispatches nothing at all, which is the right answer:
 *   the card is planned, and no agent is ever spent on it. (Before #737 that card
 *   stayed *unlabeled* forever, because the thing suppressing its dispatch was the
 *   marker rather than a label anything wrote.) An operator who wants it re-planned
 *   removes `planned` and moves it Backlog → Planning, like any other card.
 *
 * Still best-effort, exactly like {@link linkBlockedBy}: a failure is logged and
 * swallowed so a refused label can never abort the split mid-loop. What a swallowed
 * failure costs was re-decided when the label became load-bearing (issue #737), and
 * it is affordable: the child moves to Planning unlabeled, that move dispatches a
 * Planning run, and the run finds the child's still-valid preplan marker and reuses
 * it — so it spends no agent, and its {@link applyPlannedLabel} re-applies the
 * label as a hard step. The cost is one dispatch and a second copy of the same plan
 * in the card's comments; the plan itself is never competed with, and the marker
 * heals. That is why this stayed swallowed rather than becoming a hard step that
 * would fail an otherwise-complete parent Planning run over a label.
 */
async function markSplitChildPlanned(
	pm: PMProvider,
	item: WorkItem,
	splitId: string,
	childIndex: number,
): Promise<boolean> {
	try {
		await pm.addLabel(item.id, PLANNED_LABEL);
		return true;
	} catch (error) {
		logger.warn('Planning — failed to label a prepared split child planned', {
			itemId: item.id,
			splitId,
			childIndex,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

/**
 * Move a prepared split child on to {@link NEXT_STATUS} — the status the run's
 * `autoAdvance` sends the source task to (issue #911). Without it the children of
 * an auto-advancing split are the only cards the phase produces that nothing ever
 * picks up: the `planned` label is exactly what stops a card entering Planning from
 * dispatching a Planning run (issue #737), so a child parked there has no run, no
 * outstanding plan work, and no path forward but an operator dragging it to ToDo.
 *
 * **Written after {@link linkBlockedBy}, and that order is the point.** This is the
 * status the Implementation dispatch keys on, and the gate that defers it reads the
 * card's *recorded* blockers — so advancing before the edges exist is how a phase 3
 * card starts ahead of phase 1. Advancing after them means the dispatch defers on its
 * prerequisites and re-checks token-free until they close, which is what an advanced
 * child is supposed to do.
 *
 * Best-effort like {@link markSplitChildPlanned}: a refused move is logged and
 * swallowed, leaving the child exactly where a run with `autoAdvance` off leaves it —
 * in Planning, holding its plan — and the split note then reports Planning rather
 * than ToDo. Failing an otherwise-complete parent Planning run over one child's
 * status write would cost a retry of the whole split.
 */
async function advanceSplitChild(
	pm: PMProvider,
	item: WorkItem,
	splitId: string,
	childIndex: number,
): Promise<boolean> {
	try {
		await pm.moveWorkItem(item.id, NEXT_STATUS);
		return true;
	} catch (error) {
		logger.warn(
			'Planning — failed to auto-advance a prepared split child; leaving it in Planning',
			{
				itemId: item.id,
				splitId,
				childIndex,
				error: error instanceof Error ? error.message : String(error),
			},
		);
		return false;
	}
}

/**
 * Recover the children an *earlier attempt of this same delivery* already advanced to
 * {@link NEXT_STATUS}, for the one path that would otherwise lose them.
 *
 * A retry that finds its own plan comment skips {@link applySplit} entirely
 * ({@link planDeliveryMarker}), so it reports no child ids at all — while the parent's
 * own move and `planned` label, the two writes that run *after* that comment, are
 * precisely what such a retry exists to complete. A child the failed attempt had
 * already moved is therefore sitting in "ToDo" with its self-enqueue riding on a result
 * that no longer names it: `advancedItemIds` comes back empty, the worker synthesizes
 * no job for it, and the move that would have produced a webhook was SWARM's own, so
 * loop prevention drops it (`PMRouterAdapter.isSelfAuthored`). That is the parked card
 * issue #911 exists to remove, re-created one column further along.
 *
 * **The advance is recovered from the split note's own outcome token, not from the
 * card's status** ({@link splitChildNoteMarker}). Reading the status back would infer
 * pipeline state from a card field the DB-free path's narrow frame does not carry
 * (`src/pm/transport-delivery.ts`), which is the thing {@link applySplit} documents it
 * must never do — and it could not tell SWARM's own advance from a human's. The note is
 * written by the attempt that made the move, *after* it, so an `advanced` note exists
 * only where the move really landed; a child whose advance was refused carries a
 * `ready` note instead and is correctly left where it is.
 *
 * Both reads are the *narrow* form served on the DB-free path as well
 * ({@link acquireSplitChild}), and the request count is a function of the split's own
 * size, never the board's — bounded for good by {@link MAX_SPLIT_CHILDREN}, the same cap
 * {@link ProposedSplitSchema} enforces before any child is created, so the scan covers
 * *every* index a split can legally hold rather than a prefix of one. A failed lookup
 * **fails the phase**, like {@link acquireSplitChild}'s and unlike the best-effort
 * preparation writes: swallowing it returns the stranded child this exists to prevent,
 * permanently, where a retry costs only a retry. A split that somehow runs past the cap
 * fails the phase for the same reason, rather than reporting the prefix it did read as a
 * complete answer — a partial success here is indistinguishable, to the worker, from a
 * split whose later children were never advanced.
 */
async function recoverAdvancedSplitChildren(
	pm: PMProvider,
	deliveryId: string,
	repository: string,
): Promise<string[]> {
	const advancedItemIds: string[] = [];
	for (let childIndex = 0; childIndex < MAX_SPLIT_CHILDREN; childIndex++) {
		const child = await pm.findWorkItemByDescriptionMarker(
			splitChildMarker(deliveryId, childIndex),
			repository,
		);
		// Children are created in order with dense indices, so the first gap is the end
		// of the split — and a delivery that never split has no child `0` to find, which
		// costs this path exactly one lookup.
		if (!child) return advancedItemIds;
		if (await pm.findComment(child.id, splitChildNoteMarker(deliveryId, childIndex, 'advanced'))) {
			advancedItemIds.push(child.id);
		}
	}
	// Every legal index held a card, so the gap that normally ends the scan is one index
	// past the cap. One extra lookup — reached only by a split of exactly the maximum
	// size, which is to say never in practice — separates "the largest legal split,
	// completely recovered" from "a split this build's contract says cannot exist".
	if (
		await pm.findWorkItemByDescriptionMarker(
			splitChildMarker(deliveryId, MAX_SPLIT_CHILDREN),
			repository,
		)
	) {
		throw new Error(
			`Planning delivery ${deliveryId} has more than ${MAX_SPLIT_CHILDREN} split children; ` +
				`cannot recover which of them were advanced without leaving one parked in "${NEXT_STATUS}".`,
		);
	}
	return advancedItemIds;
}

/**
 * Publish a split child's parent-written plan as a normal, human-readable comment
 * (issue #431). The hidden `swarm-preplan:v1` marker that carries the same plan is
 * invisible in GitHub's rendered issue, so an operator asked to sequence the child
 * could not review its plan at the point the workflow asks them to act on it. This
 * publishes a rendered copy; the marker remains authoritative for validation and
 * for letting a run that *is* dispatched reuse the plan instead of spending an
 * agent. This publication is also what the criterion "Planning still publishes what
 * a preplanned child needs on the board" names (issue #737): the plan a human reads
 * is posted here, at split time, and the card's resulting status is the Planning
 * move {@link spawnSplitChild} makes right after — neither depends on the child's
 * own Planning dispatch, which the `planned` label now stops.
 *
 * **The duplicate check runs on the resume path only** (issue #543). A child that
 * `pm.createWorkItem` just made has no comments at all, so on the normal path a
 * lookup could only ever miss — at the cost of a `resolveItem` + a fully paginated
 * `listComments` per child — and a *failed* lookup would strand the child in Backlog
 * over a duplicate that cannot happen. A child **adopted** from an earlier attempt of
 * this delivery ({@link acquireSplitChild}) is the case where it can: that attempt may
 * have got as far as publishing this very comment, and posting the whole plan a second
 * time is not something a reader can be expected to sort out. The marker keyed on the
 * delivery and the child's index ({@link preplanCommentMarker}) is what makes the two
 * recognisable as the same comment.
 *
 * Throws on a provider failure — the caller's catch turns that into the honest
 * Backlog fallback rather than a marker whose plan nobody can read. That covers the
 * lookup too: a resumed child whose comment read fails is left in Backlog, which is
 * the same conservative answer a failed publication gets.
 */
async function publishPreplanComment(
	pm: PMProvider,
	child: WorkItem,
	contract: PreplanContract,
	phaseNumber: number,
	totalPhases: number,
	resumed: boolean,
): Promise<void> {
	if (resumed) {
		const marker = preplanCommentMarker(contract.splitId, contract.childIndex);
		if (await pm.findComment(child.id, marker)) {
			logger.debug('Planning — preplan already published for this delivery; skipping', {
				siblingId: child.id,
				phaseNumber,
			});
			return;
		}
	}
	await pm.addComment(child.id, preplanCommentBody(contract, phaseNumber, totalPhases));
}

/**
 * Record `item` as blocked by each of `blockers` — the earlier phases it really
 * depends on (issues #330, #1176), which may be none — behind the
 * provider-agnostic PMProvider dependency capability. No-op when the
 * provider can't model dependencies; per-link failures are logged and swallowed
 * so one bad link never aborts the split mid-loop (a retry would duplicate the
 * siblings) — the split comment still lists the blockers.
 *
 * This is the **inward** half of the split's dependency wiring: it looks only at the
 * phases this split created. The outward half — the work that was already waiting on
 * the item being split — is {@link carryDependentsForward} (issue #890).
 */
async function linkBlockedBy(
	pm: PMProvider,
	item: WorkItem,
	blockers: readonly WorkItem[],
	splitId: string,
	childIndex: number,
): Promise<void> {
	if (!pm.supportsDependencies) return;
	for (const blocker of blockers) {
		try {
			await pm.addBlockedBy(item.id, blocker.id);
		} catch (error) {
			logger.warn('Planning — failed to record blocked-by dependency; comment still lists it', {
				itemId: item.id,
				blockerId: blocker.id,
				splitId,
				childIndex,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/**
 * Read the items the item being split already blocks (issue #890) — `[]` for a
 * provider that models no dependencies, and `[]` with a logged warning when the read
 * fails, on the same swallow-and-log contract as {@link linkBlockedBy}.
 *
 * **Called before the first child is created, and that ordering is load-bearing.**
 * Every child that depends on phase 1 is recorded as blocked by it, so once the child
 * loop has run the split's own children can be dependents of the parent too — and
 * carrying *those* forward would hand child 2 an edge on child 3, a permanent deadlock inside the
 * split. Reading first makes a clean run structurally incapable of seeing them;
 * {@link carryDependentsForward}'s phase filter is what covers a *resumed* run, whose
 * children an earlier attempt already created and chained.
 */
async function readSplitDependents(pm: PMProvider, parent: WorkItem): Promise<WorkItemDependent[]> {
	if (!pm.supportsDependencies) return [];
	try {
		return await pm.listDependents(parent.id);
	} catch (error) {
		logger.warn('Planning — could not read the split item dependents; carrying none forward', {
			parentId: parent.id,
			error: error instanceof Error ? error.message : String(error),
		});
		return [];
	}
}

/**
 * Read the item being split's own blockers, once per split (issue #1508) — `[]` for a
 * provider that models no dependencies, `undefined` with a logged warning when the
 * read fails. Both passes that consume it treat `undefined` conservatively: no child
 * is auto-advanced as if it inherited nothing ({@link resolveInheritedBlockers}), and
 * no dependent is carried forward without its cycle check ({@link
 * carryDependentsForward}).
 */
async function readSplitBlockers(
	pm: PMProvider,
	parent: WorkItem,
): Promise<WorkItemBlocker[] | undefined> {
	if (!pm.supportsDependencies) return [];
	try {
		return await pm.listBlockers(parent.id);
	} catch (error) {
		logger.warn(
			'Planning — could not read the split item blockers; its children inherit none and are not auto-advanced',
			{
				parentId: parent.id,
				error: error instanceof Error ? error.message : String(error),
			},
		);
		return undefined;
	}
}

/** One of the split item's prerequisites, resolved to the board card a child is blocked by. */
interface InheritedBlocker {
	/** The blocker's provider-native work-item id — what {@link PMProvider.addBlockedBy} takes. */
	id: string;
	blocker: WorkItemBlocker;
}

/**
 * The split item's prerequisites every child inherits (guard 4, issue #1508), and
 * whether that set is known to be complete.
 */
interface InheritedBlockers {
	blockers: readonly InheritedBlocker[];
	/**
	 * `false` when the item's blockers could not be read, or one of them could not be
	 * resolved to a board card — either way a child may be missing a prerequisite, so
	 * it must not be auto-advanced as though it had none.
	 */
	complete: boolean;
}

/**
 * Pick the split item's blockers a child must inherit and resolve each to a board
 * card: the **open**, **recorded** ones (a closed blocker gates nothing, and a
 * prose-only prerequisite never gates, issue #643), minus any the item natively
 * blocks — the gate's own cycle backstop (issue #639), applied before an edge is
 * written rather than after. That is exactly the set the dependency gate would hold
 * the item itself on.
 *
 * A blocker that already carries its card id (Linear, Jira) is used as is; GitHub
 * Projects' blockers are *issues*, possibly in another repository, so the card is
 * found through the same whole-URL lookup {@link resolveDependentItemId} uses — the
 * owner/repo it carries is what lets a cross-repository blocker on a shared board
 * resolve. A blocker on no card, or whose lookup fails, cannot be recorded by any
 * contract method, so it marks the inheritance incomplete and is logged.
 */
async function resolveInheritedBlockers(
	pm: PMProvider,
	parent: WorkItem,
	parentBlockers: readonly WorkItemBlocker[] | undefined,
	dependents: readonly WorkItemDependent[],
): Promise<InheritedBlockers> {
	if (!parentBlockers) return { blockers: [], complete: false };
	const open = partitionBlockersBySource(openBlockers(parentBlockers)).gating;
	const { gating, suppressed } = partitionCyclicBlockers(open, dependents);
	for (const blocker of suppressed) {
		logger.warn(
			'Planning — a blocker of the split item is natively blocked by it; not handing it to the children',
			{ parentId: parent.id, reference: blocker.reference },
		);
	}
	const blockers: InheritedBlocker[] = [];
	let complete = true;
	for (const blocker of gating) {
		const id = await resolveBlockerItemId(pm, parent, blocker);
		if (!id) {
			complete = false;
			continue;
		}
		if (id !== parent.id && !blockers.some((entry) => entry.id === id)) {
			blockers.push({ id, blocker });
		}
	}
	return { blockers, complete };
}

/**
 * The board card behind one of the split item's blockers, or `undefined` — logged —
 * when there is none or the lookup failed ({@link resolveInheritedBlockers}).
 */
async function resolveBlockerItemId(
	pm: PMProvider,
	parent: WorkItem,
	blocker: WorkItemBlocker,
): Promise<string | undefined> {
	if (blocker.id) return blocker.id;
	try {
		const id = blocker.url ? (await pm.findWorkItemByUrlSuffix(blocker.url))?.id : undefined;
		if (id) return id;
		logger.warn(
			'Planning — a blocker of the split item is not on the board, so its children cannot inherit it',
			{
				parentId: parent.id,
				reference: blocker.reference,
				url: blocker.url,
				action: 'add the issue to the board and record it as a blocker of each split child',
			},
		);
	} catch (error) {
		logger.warn('Planning — could not resolve a blocker of the split item to a board card', {
			parentId: parent.id,
			reference: blocker.reference,
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return undefined;
}

/** What {@link linkInheritedBlockers} needs for one child. */
interface LinkInheritedBlockersOptions {
	inherited: InheritedBlockers;
	/** The split's phases placed so far; none of them is ever inherited. */
	phases: readonly WorkItem[];
	splitId: string;
	childIndex: number;
}

/**
 * Record `child` as blocked by every prerequisite it inherits from the split item
 * (guard 4, issue #1508), and report what landed. Every write is an `addBlockedBy`,
 * idempotent by contract, so a repeated delivery of the same split re-asserts the
 * same edges and creates none twice. A blocker that turns out to be the child itself
 * or one of the split's own phases is skipped — an edge on either is a deadlock.
 *
 * Per-link failures are logged and swallowed, like {@link linkBlockedBy}, so the split
 * still completes — but they make the result incomplete, which is what keeps the
 * child from being auto-advanced ({@link spawnSplitChild}).
 */
async function linkInheritedBlockers(
	pm: PMProvider,
	child: WorkItem,
	options: LinkInheritedBlockersOptions,
): Promise<OutsidePrerequisites> {
	const { inherited, phases, splitId, childIndex } = options;
	if (!pm.supportsDependencies) return NO_OUTSIDE_PREREQUISITES;
	const recorded: WorkItemBlocker[] = [];
	let complete = inherited.complete;
	for (const { id, blocker } of inherited.blockers) {
		if (id === child.id || phases.some((phase) => phase.id === id)) continue;
		try {
			await pm.addBlockedBy(child.id, id);
			recorded.push(blocker);
		} catch (error) {
			complete = false;
			logger.warn("Planning — failed to record one of the split item's blockers on a child", {
				itemId: child.id,
				blockerId: id,
				reference: blocker.reference,
				splitId,
				childIndex,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { recorded, complete };
}

/** What {@link carryDependentsForward} needs for one split's outward pass. */
interface CarryDependentsForwardOptions {
	parent: WorkItem;
	/** Every phase in order — phase 1 (the re-scoped original) first, then each child. */
	phases: readonly WorkItem[];
	/** The parent's dependents, as {@link readSplitDependents} read them. */
	dependents: readonly WorkItemDependent[];
	/** The parent's blockers, as {@link readSplitBlockers} read them; `undefined` when that failed. */
	parentBlockers: readonly WorkItemBlocker[] | undefined;
	splitId: string;
}

/**
 * Drop any dependent that is one of the split's own phases. A clean run never sees
 * one ({@link readSplitDependents} runs first), but a **resumed** delivery does: the
 * children an earlier attempt created already carry their blocked-by edge on the
 * parent, so the parent's reverse read reports them. The failure this prevents is a
 * phase blocked by its own sibling — a deadlock no re-run can unpick — which is why
 * it is checked here as well as avoided by the ordering.
 */
function withoutSplitPhases(
	dependents: readonly WorkItemDependent[],
	phases: readonly WorkItem[],
): WorkItemDependent[] {
	const phaseUrls = new Set(phases.map((phase) => phase.url).filter(Boolean));
	const phaseIds = new Set(phases.map((phase) => phase.id));
	return dependents.filter(
		(dependent) =>
			!(dependent.url && phaseUrls.has(dependent.url)) &&
			!(dependent.id && phaseIds.has(dependent.id)),
	);
}

/**
 * The dependents that may be handed an edge, with any half of a **pre-existing
 * cycle** removed: an item the split's phases are themselves blocked by must not be
 * pointed back at them (issue #890, mirroring the gate's own backstop, issue #639).
 * Only recorded relationships are consulted — prose never decides a board write
 * (issue #643).
 *
 * `undefined` when the blocker read failed ({@link readSplitBlockers}), which the
 * caller treats as "carry nothing". Deliberately the one *conservative* failure in
 * this pass: a failed read is not evidence that there is no cycle, and a spurious
 * cycle edge is a durable board defect a human has to unpick, whereas skipping leaves
 * exactly today's behaviour for the next delivery to redo.
 */
function withoutCyclicDependents(
	parent: WorkItem,
	dependents: readonly WorkItemDependent[],
	blockers: readonly WorkItemBlocker[] | undefined,
): WorkItemDependent[] | undefined {
	if (!blockers) {
		logger.warn(
			'Planning — the split item blockers could not be read; carrying no dependents forward',
			{ parentId: parent.id },
		);
		return undefined;
	}
	const { carried, suppressed } = partitionCyclicDependents(
		dependents,
		partitionBlockersBySource(blockers).gating,
	);
	for (const dependent of suppressed) {
		logger.warn(
			'Planning — dependent is itself a recorded blocker of the split item; not pointing it at the new phases',
			{ parentId: parent.id, reference: dependent.reference },
		);
	}
	return carried;
}

/**
 * The dependent's provider-native work-item id, which {@link PMProvider.addBlockedBy}
 * takes on both sides. Linear and Jira fill {@link WorkItemDependent.id} from their
 * own reverse read; GitHub Projects cannot — its reverse read answers with *issues*,
 * not board items — so the card is resolved from the dependent's `url` through the
 * narrow one-card lookup both the same-host and DB-free paths serve
 * (`findWorkItemByUrlSuffix`, `src/pm/transport-delivery.ts`).
 *
 * The **whole** URL is passed rather than a trimmed tail: every provider parses that
 * argument against its own URL grammar and confirms the match against the card's own
 * url, so the owner/repo (or site, or workspace) it carries is what stops a
 * same-numbered card from another repository on a shared org board from answering.
 *
 * `undefined` when the dependent is on no board card at all — an `ai/RULES.md` §5
 * anomaly: the issue-level dependency is real, but no contract method can record an
 * edge without a card on both sides, so the caller logs it and moves on.
 */
async function resolveDependentItemId(
	pm: PMProvider,
	dependent: WorkItemDependent,
): Promise<string | undefined> {
	if (dependent.id) return dependent.id;
	if (!dependent.url) return undefined;
	return (await pm.findWorkItemByUrlSuffix(dependent.url))?.id;
}

/**
 * Record one dependent as blocked by every phase the split *spawned*. Phase 1 is
 * skipped deliberately: every dependent in this list is already recorded as blocked
 * by the original item, which is what put it in the list, so re-adding that edge
 * would be an idempotent no-op board write per dependent — and leaving it exactly as
 * it stands is what "the pre-existing edge is left in place" means.
 *
 * Best-effort throughout, like {@link linkBlockedBy}: a failed identity resolution or
 * a failed single write is logged and swallowed, so the remaining phases and the
 * remaining dependents are still processed and the split still completes.
 */
async function linkDependentToPhases(
	pm: PMProvider,
	dependent: WorkItemDependent,
	options: CarryDependentsForwardOptions,
): Promise<void> {
	const { parent, phases, splitId } = options;
	let dependentId: string | undefined;
	try {
		dependentId = await resolveDependentItemId(pm, dependent);
	} catch (error) {
		logger.warn('Planning — could not resolve a dependent board card; skipping it', {
			parentId: parent.id,
			splitId,
			reference: dependent.reference,
			error: error instanceof Error ? error.message : String(error),
		});
		return;
	}
	if (!dependentId) {
		logger.warn('Planning — a dependent is not on the board, so its edges cannot be recorded', {
			parentId: parent.id,
			splitId,
			reference: dependent.reference,
			url: dependent.url,
			action: 'add the issue to the board so its blocked-by relationships can be recorded',
		});
		return;
	}
	// A dependent that resolves to one of the split's own phases is dropped whole, not
	// merely spared a self-edge: an edge on any *sibling* would be as much of a
	// deadlock as an edge on itself.
	if (phases.some((phase) => phase.id === dependentId)) {
		logger.debug('Planning — a dependent resolved to one of the split phases; skipping it', {
			parentId: parent.id,
			splitId,
			reference: dependent.reference,
		});
		return;
	}
	for (const phase of phases.slice(1)) {
		try {
			await pm.addBlockedBy(dependentId, phase.id);
		} catch (error) {
			logger.warn('Planning — failed to carry a dependent forward onto a split phase', {
				dependentId,
				reference: dependent.reference,
				phaseId: phase.id,
				splitId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/**
 * Carry the split item's **incoming** dependencies forward: every issue recorded as
 * blocked by the item being split ends up blocked by every phase the split produced,
 * so work that was waiting for the whole of the original keeps waiting for all of it
 * instead of being released the moment phase 1 closes (issue #890). Guard 3 on
 * {@link applySplit}; run once, after the last child exists, since the edges cannot
 * be recorded before their targets do.
 *
 * Provider-agnostic and best-effort, exactly like {@link linkBlockedBy}: a provider
 * that models no dependencies does nothing, an item with no dependents costs nothing
 * beyond the one read that established that, and every failure is logged and
 * swallowed rather than aborting a split mid-loop. Idempotent by construction — every
 * write is an `addBlockedBy`, which the contract makes a no-op on repeat, and nothing
 * here posts a comment or applies a label — so a retried delivery leaves the
 * dependents in exactly the state a single clean run does.
 */
async function carryDependentsForward(
	pm: PMProvider,
	options: CarryDependentsForwardOptions,
): Promise<void> {
	const { parent, phases, dependents, parentBlockers, splitId } = options;
	if (!pm.supportsDependencies || dependents.length === 0) return;
	const external = withoutSplitPhases(dependents, phases);
	if (external.length === 0) return;
	const carried = withoutCyclicDependents(parent, external, parentBlockers);
	if (!carried || carried.length === 0) return;
	for (const dependent of carried) {
		await linkDependentToPhases(pm, dependent, options);
	}
	logger.info('Planning — carried the split item dependents forward onto every phase', {
		parentId: parent.id,
		splitId,
		dependents: carried.length,
		phases: phases.length - 1,
	});
}

/** One planning artifact captured before the verification run, for restoration. */
interface CapturedArtifact {
	path: string;
	/** Its bytes before the run, or `undefined` when the file did not exist. */
	before: string | undefined;
}

/**
 * Put captured planning artifacts back the way the planning agent left them
 * (issue #818). This is what makes the verification pass genuinely best-effort:
 * a killed verifier can leave `proposed_split.json` half-written, and
 * `readProposedSplit` throws on malformed JSON — which would fail an otherwise
 * complete Planning run. Full rollbacks also remove an artifact the verifier
 * created; a restore failure is logged and swallowed, since a failed rollback
 * must not become the exception that fails the phase.
 */
function restorePlanningArtifacts(
	artifacts: readonly CapturedArtifact[],
	taskId: string,
	workItemId: string,
	removeCreated = false,
): void {
	for (const { path, before } of artifacts) {
		try {
			if (before === undefined) {
				if (removeCreated && existsSync(path)) unlinkSync(path);
				continue;
			}
			if (existsSync(path) && readFileSync(path, 'utf8') === before) continue;
			writeFileSync(path, before);
		} catch (error) {
			logger.warn('Planning — failed to restore a planning artifact after verification', {
				taskId,
				workItemId,
				path,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}

/**
 * Stamp every `subTasks[].plan` of {@link PROPOSED_SPLIT_FILENAME} with the note
 * recording that the fact-check pass checked it (issue #831), so a split child's
 * Preplan reads as verified even when nothing in it needed correcting.
 *
 * Written back to the worktree rather than returned, for the same reason the
 * pass corrects those plans in place: the split is re-read from disk *inside*
 * `verifyAndApplyPlanningResult`, so the children are built from the annotated
 * bytes with no extra plumbing. The parsed JSON is mutated rather than a
 * re-serialized `ProposedSplit`, so a field the schema does not model survives;
 * the shape itself has already been validated by the caller.
 *
 * Best-effort like everything else in this pass: a failure here is logged and
 * leaves the split exactly as the verifier wrote it, note or not.
 */
function annotateSplitPlans(
	splitPath: string,
	corrected: boolean,
	taskId: string,
	workItemId: string,
): void {
	if (!existsSync(splitPath)) return;
	try {
		const split = JSON.parse(readFileSync(splitPath, 'utf8')) as {
			subTasks?: { plan?: unknown }[];
		};
		if (!Array.isArray(split.subTasks)) return;
		for (const subTask of split.subTasks) {
			if (typeof subTask?.plan === 'string') {
				subTask.plan = appendPlanVerifiedNote(subTask.plan, corrected);
			}
		}
		writeFileSync(splitPath, `${JSON.stringify(split, null, 2)}\n`);
	} catch (error) {
		logger.warn('Planning — failed to record the fact-check on the split-child plans', {
			taskId,
			workItemId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

interface PlanVerificationOptions {
	worktreePath: string;
	cli: AgentCli;
	model?: string;
	reasoning?: ReasoningLevel;
	taskId: string;
	workItem: WorkItem;
	timeoutMs?: number;
	signal?: AbortSignal;
	autoSplit: boolean;
	runAgent: (opts: Parameters<typeof runAgentCli>[0]) => Promise<AgentCliResult>;
	/** The plan already read from disk, returned unchanged when nothing was corrected. */
	plan: string;
}

/**
 * The opt-in autonomous fact-check pass (`verifyPlan`, issue #818): a second,
 * independent agent run in the same still-read-only planning worktree, launched
 * after `proposed_plan.md` exists and before anything is posted as a comment or
 * applied to the board. It corrects the plan's wrong concrete claims **in place**
 * — in `proposed_plan.md` and, when the run proposed a split, in every
 * `subTasks[].plan` of `proposed_split.json`, which is the only fact-check those
 * sibling plans will ever get (a split child's Planning run merely replays them).
 *
 * A completed pass also records itself on every plan it checked, whether or not
 * it corrected anything ({@link appendPlanVerifiedNote}, issue #831): a clean
 * pass corrects nothing by design, so the note is the only thing that tells a
 * reader of the posted plan that it was fact-checked at all.
 *
 * Best-effort, following the swallow-and-log contract of the other post-plan
 * helpers here (`markSplitChildPlanned`, `linkBlockedBy`): a non-zero exit, a
 * timeout, a throw, or invalid output is logged as a warning and Planning
 * proceeds with the original, unverified plan. Cancellation is rethrown so it
 * settles through the phase's existing cancellation path.
 */
async function runPlanVerification(
	options: PlanVerificationOptions,
): Promise<{ verification: PlanVerification; plan: string }> {
	const {
		worktreePath,
		cli,
		model,
		reasoning,
		taskId,
		workItem,
		timeoutMs,
		signal,
		autoSplit,
		runAgent,
		plan,
	} = options;
	const workItemId = workItem.id;
	const read = (path: string) => (existsSync(path) ? readFileSync(path, 'utf8') : undefined);

	const planPath = join(worktreePath, PROPOSED_PLAN_FILENAME);
	const splitPath = join(worktreePath, PROPOSED_SPLIT_FILENAME);
	const scopePath = join(worktreePath, PROPOSED_SCOPE_FILENAME);
	const planBefore = read(planPath);
	const splitBefore = read(splitPath);
	// Captured even though the prompt forbids the verifier from touching the scope
	// file at all: nothing at the tool level enforces that instruction, and
	// `readProposedScope` throws on a malformed file, so the rollback must not
	// depend on the verifier actually obeying it.
	const scopeBefore = read(scopePath);
	const captured: CapturedArtifact[] = [
		{ path: planPath, before: planBefore },
		{ path: splitPath, before: splitBefore },
		{ path: scopePath, before: scopeBefore },
	];
	const scopeOnly = captured.slice(2);
	let verificationAborted = false;

	try {
		const agent = await runAgent({
			cli,
			model,
			reasoning,
			// Deliberately no `sessionId`/`resumeSessionId`: the pass must be a fresh
			// process with no memory of how the plan was authored, and reusing the
			// planning run's assigned session id would collide with it anyway.
			cwd: worktreePath,
			args: [buildPlanVerificationPrompt(splitBefore !== undefined)],
			maxOutputBytes: MAX_AGENT_OUTPUT_BYTES,
			logContext: { taskId, phase: 'planning', step: 'verify-plan', workItemId },
			timeoutMs,
			signal,
		});

		if (agent.aborted || signal?.aborted) {
			verificationAborted = true;
			restorePlanningArtifacts(captured, taskId, workItemId, true);
			throw agentRunError(
				agent,
				`Plan verification agent (${cli}) was cancelled`,
				` for task '${taskId}'`,
			);
		}

		if (agent.exitCode !== 0) {
			// `runAgentCli` reports a timeout as a killed process rather than a throw,
			// so this arm covers it too.
			logger.warn(
				'Planning — plan verification did not complete; continuing with the unverified plan',
				{
					taskId,
					workItemId,
					exitCode: agent.exitCode,
					timedOut: agent.timedOut,
				},
			);
			restorePlanningArtifacts(captured, taskId, workItemId, true);
			return { verification: { ran: false, corrected: false }, plan };
		}

		const planAfter = read(planPath);
		const splitAfter = read(splitPath);
		const verifiedPlan = planAfter?.trim() ? planAfter.trim() : plan;
		try {
			if (autoSplit && !/##\s*scope\s*gate/i.test(verifiedPlan)) {
				throw new Error('Verifier removed the required "## Scope gate" section');
			}
			if (splitBefore !== undefined) readProposedSplit(worktreePath);
		} catch (error) {
			logger.warn('Planning — plan verification produced invalid output; continuing unverified', {
				taskId,
				workItemId,
				error: error instanceof Error ? error.message : String(error),
			});
			restorePlanningArtifacts(captured, taskId, workItemId, true);
			return { verification: { ran: false, corrected: false }, plan };
		}
		const corrected = verifiedPlan !== plan || splitAfter !== splitBefore;
		// The plan/split files are left exactly as the verifier wrote them — that is
		// the correction this whole pass exists to make — but the scope file is never
		// allowed to end a *successful* run changed either, since the verifier is
		// never allowed to touch it. Reverting it never counts as a correction.
		restorePlanningArtifacts(scopeOnly, taskId, workItemId);
		// Only now, once the run has really completed and its output survived
		// validation, is the pass recorded on the plans it checked (issue #831) —
		// after `corrected` is settled, so the note never counts as a correction of
		// its own. Every rollback path above returns `ran: false` and leaves no note,
		// which is what keeps "verified clean" distinguishable from "verification
		// failed, unverified plan used" in the comment that gets posted.
		annotateSplitPlans(splitPath, corrected, taskId, workItemId);
		logger.info('Planning — plan verification finished', {
			taskId,
			workItemId,
			corrected,
			durationMs: agent.durationMs,
		});
		return {
			verification: { ran: true, corrected },
			plan: appendPlanVerifiedNote(corrected ? verifiedPlan : plan, corrected),
		};
	} catch (error) {
		if (verificationAborted || signal?.aborted) throw error;
		logger.warn('Planning — plan verification failed; continuing with the unverified plan', {
			taskId,
			workItemId,
			error: error instanceof Error ? error.message : String(error),
		});
		restorePlanningArtifacts(captured, taskId, workItemId, true);
		return { verification: { ran: false, corrected: false }, plan };
	}
}

/**
 * Run the Planning phase for one work item. Provisions a detached worktree, runs
 * the planning agent to produce `proposed_plan.md`, and posts it as a comment on
 * the linked Issue. Whether the item then moves to "ToDo" is `autoAdvance`
 * (default `false`) — a human moves it themselves after reviewing the plan
 * unless the project opted into automatic advancement.
 *
 * When `autoSplit` (default `true`) is on and the agent judged the item too large,
 * it also writes `proposed_split.json`: the original item is re-scoped into the
 * smaller first task (`proposed_plan.md` is that task's plan) and the remaining
 * work is spawned as sibling items. Each sibling enters Planning only after its
 * validated preplan marker is written and it is tagged {@link PLANNED_LABEL} on top
 * of {@link SPLIT_CHILD_LABEL}, and gets a comment explaining the split. That label
 * is what stops a second Planning agent run (issue #737); the human then starts
 * implementation by moving it to ToDo in order. The original (first task) still
 * honors `autoAdvance` as usual, unless it is itself a split-child.
 *
 * With `autoSplit` on, the run also enforces a deterministic scope gate (issue
 * #268): the agent must write a validated {@link PROPOSED_SCOPE_FILENAME}, and an
 * unsplit single task declaring more than `maxConcerns` (default `1`) independent
 * concerns fails Planning with an actionable request to narrow or split, rather
 * than auto-advancing an oversized plan to Implementation.
 *
 * When `verifyPlan` (default `false`, issue #818) is on, a second independent
 * agent then fact-checks the plan against the repository in the same read-only
 * worktree — before the plan is posted or the split applied — and corrects any
 * wrong concrete claim in place. See {@link runPlanVerification}: that pass is
 * best-effort and never fails the phase.
 *
 * Throws if the agent exits non-zero, produces no plan, or fails the scope gate —
 * a planning run that didn't yield a usable, right-sized plan is a failed job,
 * not a soft miss (ai/CODING_STANDARDS.md "Error handling"), and the throw lets
 * the worker mark the job failed. The worktree is always removed, success or
 * failure.
 */
/**
 * Acquire the read-only (detached-HEAD) checkout for the planning run. When
 * resuming a Claude session (`resumeSessionId`) it reuses the existing worktree
 * so the agent can `--resume` in place; if that worktree is gone (`reuse`
 * returns undefined) it falls through to a fresh detached provision. `resumed`
 * reports whether a session worktree was actually reused, so the caller only
 * threads the resume session id through when its checkout is really in place.
 */
async function acquirePlanningWorktree(
	worktrees: GitWorktreeManager,
	taskId: string,
	baseBranch: string,
	resumeSessionId: string | undefined,
	recoveryMode?: RecoveryMode,
	runId?: string,
): Promise<{ handle: WorktreeHandle; resumed: boolean }> {
	const res = await acquireResumableWorktree(
		worktrees,
		taskId,
		'planning',
		baseBranch,
		true,
		resumeSessionId,
		() => worktrees.provision(taskId, { detach: true, runId }),
		false,
		recoveryMode,
		runId,
	);
	return { handle: res.handle, resumed: res.resumed };
}

/**
 * Synthetic agent result for a preplanned run that skipped the CLI entirely:
 * exit 0, no output, no usage, zero duration. The worker records it as a
 * completed run that consumed no model quota (`src/worker/consumer.ts`), which
 * is exactly the saving docs/OPTIMIZATION.md §3 is after.
 */
function skippedAgentResult(cli: AgentCli): AgentCliResult {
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

/**
 * Mark the item `planned` — the enforced completion step of a successful Planning
 * run (issue #384). Applied on every successful completion (the normal agent run
 * and the preplanned split-child reuse alike), so every issue that finishes
 * planning ends up labeled through its own run. Never reached on a failed or
 * incomplete run, since every failure path throws before this. Not gated on
 * `autoAdvance`: planning *completion* is the trigger, not the Status move. A
 * hard step, not best-effort — the criteria require labeling to be enforced, so
 * a failure propagates (the run is marked failed) rather than being swallowed.
 * Idempotent at the provider, so re-running Planning on an already-labeled issue
 * is safe.
 *
 * Since issue #737 this write is also what closes the loop on the card: the label
 * is the Planning gate, so a completed run is the reason a second move into
 * Planning starts nothing. Re-planning is therefore an explicit operator act —
 * remove `planned`, move the card Backlog → Planning — rather than something a
 * stray re-drag does by accident.
 */
async function applyPlannedLabel(
	pm: PMProvider,
	workItem: WorkItem,
	taskId: string,
): Promise<void> {
	await pm.addLabel(workItem.id, PLANNED_LABEL);
	logger.debug('Planning — applied planned label', {
		taskId,
		workItemId: workItem.id,
		label: PLANNED_LABEL,
	});
}

/**
 * Complete a Planning run for a split child that already carries a valid
 * preplanned plan — post that plan as the plan comment (exactly what a normal
 * run would post) and honor the status behavior, without provisioning a worktree
 * or launching the agent. `effectiveAutoAdvance` is already forced off for a
 * split child, so this never moves the child to "ToDo" (issue #178: the child
 * remains in Planning and never auto-advances).
 */
async function completePreplannedRun(
	pm: PMProvider,
	workItem: WorkItem,
	plan: string,
	effectiveAutoAdvance: boolean,
	cli: AgentCli,
	taskId: string,
	deliveryId: string | undefined,
): Promise<PlanningPhaseResult> {
	// Look up *this* delivery's own comment (by its unique marker), not any comment
	// under the shared heading, so a retry reuses its comment while a replan posts
	// afresh. Skipped when no run row is available — then we always post.
	let commentId = deliveryId
		? await pm.findComment(workItem.id, planDeliveryMarker(deliveryId))
		: undefined;
	if (!commentId) {
		commentId = await pm.addComment(
			workItem.id,
			planCommentBody(plan, effectiveAutoAdvance, deliveryId),
		);
	}
	const movedTo = effectiveAutoAdvance ? NEXT_STATUS : undefined;
	if (movedTo) {
		await pm.moveWorkItem(workItem.id, movedTo);
	}
	// Make labeling the final required success action (issue #384):
	// if labeling throws, the comment and status move have already occurred, but the phase
	// remains marked as failed, and subsequent retries find this delivery's comment via its marker.
	await applyPlannedLabel(pm, workItem, taskId);
	logger.info('Phase finished - Planning (preplanned — agent skipped)', {
		taskId,
		workItemId: workItem.id,
		commentId,
		movedTo,
	});
	return { plan, commentId, agent: skippedAgentResult(cli), movedTo, preplanned: true };
}

/**
 * Try to reuse a preplanned plan for split children, skipping the agent run.
 */
async function tryPreplannedPlanning(
	workItem: WorkItem,
	isSplitChild: boolean,
	effectiveAutoAdvance: boolean,
	pm: PMProvider,
	cli: AgentCli,
	taskId: string,
	deliveryId: string | undefined,
): Promise<PlanningPhaseResult | undefined> {
	const preplan = evaluatePreplan(workItem);
	if (isPreplanSkip(preplan)) {
		if (isSplitChild) {
			logger.info('Phase started - Planning — reusing preplanned split-child plan', {
				taskId,
				workItemId: workItem.id,
				splitId: preplan.contract.splitId,
			});
			return completePreplannedRun(
				pm,
				workItem,
				preplan.contract.plan,
				effectiveAutoAdvance,
				cli,
				taskId,
				deliveryId,
			);
		}
		logger.warn('Planning — valid preplan marker on a non-split-child item; ignoring', {
			taskId,
			workItemId: workItem.id,
			splitId: preplan.contract.splitId,
		});
	} else if (preplan.fallbackReason) {
		logger.info('Planning — preplanned marker rejected, running agent normally', {
			taskId,
			workItemId: workItem.id,
			reason: preplan.fallbackReason,
		});
	}
	return undefined;
}

interface VerifyAndApplyPlanningResultOptions {
	project: ProjectConfig;
	workItem: WorkItem;
	taskId: string;
	pm: PMProvider;
	autoSplit: boolean;
	maxConcerns: number;
	effectiveAutoAdvance: boolean;
	plan: string;
	agent: AgentCliResult;
	handlePath: string;
	cli: AgentCli;
	/** Run-row id used as this delivery's idempotency marker; undefined when no run row. */
	deliveryId: string | undefined;
}

/** What {@link applySplitOrRecoverAdvanced} needs to settle this delivery's split. */
interface ApplySplitOrRecoverAdvancedOptions {
	pm: PMProvider;
	project: ProjectConfig;
	workItem: WorkItem;
	/** The split the agent proposed, or `undefined` when it proposed none. */
	split: ProposedSplit | undefined;
	plan: string;
	effectiveAutoAdvance: boolean;
	/** This delivery's id, or `undefined` when the run has no run row to key markers on. */
	deliveryId: string | undefined;
}

/**
 * Settle the split half of a Planning run: apply this delivery's split and post its
 * plan comment, or — when that comment is already there — recover what the attempt
 * that posted it advanced. Extracted from {@link verifyAndApplyPlanningResult} for the
 * same complexity-budget reason as {@link spawnSplitChild}, and as one function rather
 * than two because the branches are the two answers to a single question.
 *
 * **The lookup is for *this* delivery's own comment, by its unique marker** — not any
 * comment under the shared heading — so a retry of this delivery reuses its comment and
 * skips the split it already performed, while a genuine replan (a fresh run row, hence
 * a new marker) posts its new plan and runs its split. Skipped when no run row is
 * available (direct/test invocations): then we always post.
 *
 * It covers only a delivery that got as far as posting. One that died *inside* the
 * split has no comment to find, so it re-enters {@link applySplit} — which resumes from
 * its own per-child markers rather than creating a second card per phase (issue #543).
 *
 * One that died *after* posting, on either of the parent writes the caller makes next,
 * is the case {@link recoverAdvancedSplitChildren} exists for: the short-circuit is what
 * keeps its children from being re-advanced, and that is exactly why this run would
 * otherwise report none of the ones already sitting in "ToDo" (issue #911).
 */
async function applySplitOrRecoverAdvanced(options: ApplySplitOrRecoverAdvancedOptions): Promise<{
	commentId: string;
	splitResult: Awaited<ReturnType<typeof applySplit>> | undefined;
	/** Only ever populated on the short-circuit path, where `splitResult` is not. */
	recoveredItemIds: string[] | undefined;
}> {
	const { pm, project, workItem, split, plan, effectiveAutoAdvance, deliveryId } = options;
	const existing = deliveryId
		? await pm.findComment(workItem.id, planDeliveryMarker(deliveryId))
		: undefined;
	if (existing) {
		return {
			commentId: existing,
			splitResult: undefined,
			recoveredItemIds:
				effectiveAutoAdvance && deliveryId
					? await recoverAdvancedSplitChildren(pm, deliveryId, project.repo)
					: undefined,
		};
	}
	const splitResult = split
		? await applySplit(
				pm,
				workItem,
				split,
				resolveAutomationLabel(project.pipeline),
				// The delivery's own identity, threaded in so the split's per-child
				// markers match again on a retry that got this far (issue #543).
				deliveryId,
				// The same auto-advance policy the source task's move obeys, applied to
				// every child the split prepared (issue #911).
				effectiveAutoAdvance,
				// The run's own repository, which is the parent's: Planning is dispatched
				// only for a card whose artifact is in the repository the run is scoped to
				// (`resolveTaskIdForItem`, `../triggers/handlers/pm-status.ts`), and spelled
				// as the project config names it (issue #1085).
				project.repo,
			)
		: undefined;
	return {
		commentId: await pm.addComment(
			workItem.id,
			planCommentBody(plan, effectiveAutoAdvance, deliveryId),
		),
		splitResult,
		recoveredItemIds: undefined,
	};
}

/**
 * Verify scope, process splits, post comments, advance status, and apply the planned label.
 */
async function verifyAndApplyPlanningResult(options: VerifyAndApplyPlanningResultOptions) {
	const {
		project,
		workItem,
		taskId,
		pm,
		autoSplit,
		maxConcerns,
		effectiveAutoAdvance,
		plan,
		agent,
		handlePath,
		cli,
		deliveryId,
	} = options;

	// Validate human-readable scope gate exists in the plan (issue #268)
	if (autoSplit) {
		if (!/##\s*scope\s*gate/i.test(plan)) {
			logAgentFailure(taskId, workItem.id, agent);
			throw new Error(
				`Planning agent (${cli}) did not include the required "## Scope gate" section in ${PROPOSED_PLAN_FILENAME}. ` +
					`Ensure the plan opens with this section describing the scope.`,
			);
		}
	}

	// The agent may have decided to split (only honored when autoSplit is on).
	// The re-scope/rename and sibling spawns happen before the first task is
	// greenlit below, so autoAdvance never fires ahead of the siblings existing.
	const split = autoSplit ? readProposedSplit(handlePath) : undefined;

	// Deterministic scope gate (issue #268), only when splitting is enabled: the
	// planner must have recorded a validated scope declaration, and an unsplit
	// single task that declares too many independent concerns is rejected here —
	// before anything is posted or advanced — rather than reaching Implementation.
	const planningScope = autoSplit ? readProposedScope(handlePath) : undefined;
	if (planningScope && !split) {
		enforceSingleTaskBudget(planningScope, maxConcerns, taskId, workItem);
	}

	const { commentId, splitResult, recoveredItemIds } = await applySplitOrRecoverAdvanced({
		pm,
		project,
		workItem,
		split,
		plan,
		effectiveAutoAdvance,
		deliveryId,
	});

	const movedTo = effectiveAutoAdvance ? NEXT_STATUS : undefined;
	if (movedTo) {
		await pm.moveWorkItem(workItem.id, movedTo);
	}

	// Make labeling the final required success action (issue #384):
	// if labeling throws, the comment and status move have already occurred, but the phase
	// remains marked as failed, and subsequent retries find this delivery's comment via its marker.
	await applyPlannedLabel(pm, workItem, taskId);

	// Exactly one of the two is ever populated: this run either applied the split (and
	// knows what it advanced) or short-circuited on its own plan comment (and recovered
	// what the earlier attempt advanced). Both are reported the same way, so the id of a
	// child in "ToDo" reaches the worker on whichever attempt finally completes.
	const advancedItemIds = splitResult?.advancedItemIds ?? recoveredItemIds ?? [];

	return {
		commentId,
		movedTo,
		// Kept to its existing shape: `advancedItemIds` is reported separately rather
		// than widened into `split`, which `PhaseRunResult` and the wire frame mirror.
		split: splitResult && {
			subTaskItemIds: splitResult.subTaskItemIds,
			mainTaskUpdated: splitResult.mainTaskUpdated,
		},
		// This run's own advances, or — when its split was short-circuited — the ones an
		// earlier attempt of the same delivery made and could not report. Only when
		// non-empty, so a run that advanced nothing but its own item reports nothing
		// rather than an empty array on the wire.
		advancedItemIds: advancedItemIds.length ? advancedItemIds : undefined,
		planningScope,
	};
}

export async function runPlanningPhase(
	options: RunPlanningPhaseOptions,
): Promise<PlanningPhaseResult> {
	const {
		project,
		workItem,
		taskId,
		pm,
		cli = DEFAULT_PLANNING_CLI,
		model,
		reasoning,
		customPrompt,
		sessionId,
		resumeSessionId,
		runId,
		recoveryMode,
		autoAdvance = DEFAULT_AUTO_ADVANCE,
		autoSplit = DEFAULT_AUTO_SPLIT,
		maxConcerns = DEFAULT_MAX_CONCERNS,
		verifyPlan = DEFAULT_VERIFY_PLAN,
		heldOnDependencies,
		timeoutMs,
		signal,
		runAgent = runAgentCli,
		graft = graftEnvironment,
	} = options;
	// A spawned split-child never auto-advances to "ToDo" on its own — the human
	// sequences the siblings — so its own Planning run forces autoAdvance off,
	// whatever the project config says (see SPLIT_CHILD_LABEL).
	const isSplitChild = workItem.labels.some((l) => l.name === SPLIT_CHILD_LABEL);
	const effectiveAutoAdvance = autoAdvance && !isSplitChild;

	const preplannedResult = await tryPreplannedPlanning(
		workItem,
		isSplitChild,
		effectiveAutoAdvance,
		pm,
		cli,
		taskId,
		runId,
	);
	if (preplannedResult) {
		return preplannedResult;
	}

	// Dependency gate (issue #889 — the same gate Implementation has run since #330):
	// never plan a task whose prerequisites are unfinished. Planning reads the tree at
	// the run's base branch, so a plan written while the blocker's PR is unmerged names
	// files, signatures and migrations the blocker is about to change — it is stale the
	// moment it is published, and nothing re-plans it. Checked before the worktree, the
	// graft and the agent (and Planning moves no status of its own until it has a plan),
	// so a blocked run defers having spent zero model tokens; the worker re-checks it
	// cheaply until the blocker closes. Provider-agnostic, recorded-relationships-only
	// and cycle-safe — all three are properties of the shared gate.
	//
	// Deliberately *after* the preplanned short-circuit above: that path replays a plan
	// the parent Planning run already wrote and published, reading no repository and
	// spending no agent, and a split child is natively blocked by the earlier phases it
	// depends on — so gating it would defer (and eventually fail) the very dispatch that
	// re-applies a `planned` label whose write failed (see `markSplitChildPlanned`). A human who
	// removes `planned` to force a genuine re-plan does hit the gate, which is right.
	await assertDependenciesSatisfied(pm, workItem, heldOnDependencies);

	const worktrees = options.worktrees ?? new GitWorktreeManager(project);

	logger.info(`Phase started - Planning — running ${describeAgent(cli, model, reasoning)}`, {
		taskId,
		workItemId: workItem.id,
		cli,
		model,
		reasoning,
	});

	// Read-only checkout: detached HEAD, no task branch (see ProvisionOptions.detach).
	// Claude 2.1.207 also reattaches after recreating this exact path, but a missing
	// checkout intentionally takes the safer from-scratch path requested by #155.
	const { handle, resumed } = await acquirePlanningWorktree(
		worktrees,
		taskId,
		project.baseBranch,
		resumeSessionId,
		recoveryMode,
		runId,
	);
	let preserveForResume = false;
	try {
		graft(project.repoRoot, handle.path);

		const agent = await runAgent({
			cli,
			model,
			reasoning,
			...sessionRunArgs({ sessionId, resumeSessionId }, resumed),
			cwd: handle.path,
			args: [buildPlanningPrompt(workItem, autoSplit, customPrompt, maxConcerns)],
			maxOutputBytes: MAX_AGENT_OUTPUT_BYTES,
			logContext: { taskId, phase: 'planning', workItemId: workItem.id },
			timeoutMs,
			signal,
			env: taskResourceEnv(project, taskId),
		});

		if (agentRunFailed(agent)) {
			logAgentFailure(taskId, workItem.id, agent);
			const error = agentRunError(
				agent,
				`Planning agent (${cli}) exited with code ${agent.exitCode}`,
				` for task '${taskId}'`,
			);
			// A session this attempt re-entered stays for the retry a logged-out CLI's
			// failure carries (issue #1502).
			preserveForResume =
				shouldPreserveForResume(error) || shouldPreserveForLoginRetry(error, resumed);
			throw error;
		}

		const plan = readPlanOrThrow(handle.path, cli, taskId, workItem, agent);

		// Opt-in autonomous fact-check (issue #818). Runs in the same still-read-only
		// worktree, before anything is posted or applied to the board — and, like the
		// split-child preparation below, best-effort: a failed verification leaves the
		// original plan intact rather than failing an otherwise-complete Planning run.
		// `proposed_split.json` is corrected in place, so the split children built from
		// it below pick the corrections up with no extra plumbing.
		const verified = verifyPlan
			? await runPlanVerification({
					worktreePath: handle.path,
					cli,
					model,
					reasoning,
					taskId,
					workItem,
					timeoutMs,
					signal,
					autoSplit,
					runAgent,
					plan,
				})
			: undefined;
		const finalPlan = verified?.plan ?? plan;

		const result = await verifyAndApplyPlanningResult({
			project,
			workItem,
			taskId,
			pm,
			autoSplit,
			maxConcerns,
			effectiveAutoAdvance,
			plan: finalPlan,
			agent,
			handlePath: handle.path,
			cli,
			deliveryId: runId,
		});

		logger.info('Phase finished - Planning', {
			taskId,
			workItemId: workItem.id,
			commentId: result.commentId,
			movedTo: result.movedTo,
			splitInto: result.split?.subTaskItemIds.length,
			advancedItemIds: result.advancedItemIds,
			verified: verified?.verification.ran,
			corrected: verified?.verification.corrected,
		});

		return {
			plan: finalPlan,
			commentId: result.commentId,
			agent,
			movedTo: result.movedTo,
			split: result.split,
			advancedItemIds: result.advancedItemIds,
			planningScope: result.planningScope,
			verification: verified?.verification,
		};
	} finally {
		await cleanupUnlessPreserved(worktrees, taskId, preserveForResume, 'planning phase', runId);
	}
}
