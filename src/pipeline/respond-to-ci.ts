/**
 * Respond-to-CI phase (ai/ARCHITECTURE.md "Pipeline phases" — respond-to-ci).
 *
 * A PR's check suite completes with a failure → the worker runs this: provision
 * a worktree on the PR's existing task branch, spin up Claude Code as the
 * implementer to read the failing checks, and fix the build — pushing a fix
 * commit — or, if the failure isn't something a code change should address
 * (flaky/infra), report that it left the code alone. Mirrors Cascade's
 * respond-to-ci agent. Deciding *which* event triggers this (a `check_suite`
 * `completed` whose aggregate state shows a failed check, on a same-repo PR) is
 * the `pr-review` trigger handler's job (`src/triggers/handlers/review.ts`), not
 * this phase's: it receives a build to fix, already vetted, plus the per-PR
 * attempt cap that stops a never-sticking fix from looping.
 *
 * The checkout is the PR branch itself (`provision`'s `createBranch: false`
 * seam) — like Respond-to-review and unlike Review's detached throwaway, the
 * implementer commits and pushes here. That checkout target must already exist
 * as a *local* branch: `git worktree add <path> <branch>` doesn't DWIM
 * remote-only branches, so this phase leans on the Implementation phase having
 * created `issue-<n>` in the same `repoRoot` and its cleanup leaving the branch
 * behind (see `runImplementationPhase`'s re-run note). The local branch can be
 * *stale* — origin moves on the second CI-fix round or when a human co-pushes —
 * so the prompt's first step fast-forwards it; a diverged branch fails that sync
 * (and the job) rather than fixing code the failing CI never ran against.
 *
 * Same token plumbing as Implementation, for the same reason: the implementer
 * persona's token is resolved and handed to the agent as `GH_TOKEN` (mirroring
 * `runReviewPhase`'s reviewer-token plumbing) so every `gh` call — the PR
 * comment included — acts as that persona, not whatever `gh auth` session
 * happens to be ambient on the worker's host. (An earlier version of this
 * comment claimed the ambient credentials already *were* the implementer
 * persona; confirmed live on the Implementation phase that assumption was
 * false — see `runImplementationPhase`'s header.) No PM interaction: the item
 * already sits at "In review", and pushing a fix doesn't change board
 * status — the fresh check suite the fix triggers (→ Review on green, or another
 * CI-fix round on red) is what moves things next.
 *
 * This is the phase's orchestration only, same as the other phases. It composes
 * `GitWorktreeManager` (SWARM-14), `graftEnvironment` (SWARM-15) and
 * `runAgentCli` (SWARM-16), and takes the PR coordinates as inputs rather than
 * reaching for a queue or webhook payload.
 */

import { getPersonaToken } from '@/config/provider.js';
import type { ProjectConfig } from '@/config/schema.js';
import {
	type AgentCli,
	type AgentCliResult,
	describeAgent,
	runAgentCli,
} from '@/harness/agent-cli.js';
import { agentRunError, agentRunFailed } from '@/harness/agent-failure.js';
import type { ReasoningLevel } from '@/harness/models.js';
import { requireProjectSCMProvider } from '@/integrations/scm/registry.js';
import { logger } from '@/lib/logger.js';
import { fixCommitSubject } from '@/pipeline/commit-subject-pattern.js';
import { buildRespondToCiPrompt } from '@/pipeline/prompts/respond-to-ci.js';
import {
	acquireResumableWorktree,
	cleanupUnlessPreserved,
	sessionRunArgs,
	shouldPreserveFailedCheckout,
} from '@/pipeline/resume.js';
import type { RecoveryMode } from '@/queue/jobs.js';
import { type CiDiagnosis, ciDiagnosisFromHandoff } from '@/scm/ci-diagnosis.js';
import {
	assertCheckoutHoldsHead,
	assertRemoteFastForwardable,
	CiResponseHandoffSchema,
	commitPreparedTree,
	DeliveryDeferredError,
	deliveryIdentity,
	HANDOFF_FILENAMES,
	loadDeliveryProgress,
	pushDeliveredBranch,
	readHandoff,
	resumedDeliveryAgent,
	type ScmDeliveryProvider,
	saveDeliveryProgress,
	shouldDeferDeliveryFailure,
} from '@/scm/delivery.js';
import { GitWorktreeManager } from '@/worker/git-worktree-manager.js';
import { assertBranchSyncReachedOrigin } from '@/worktree/commit-availability.js';
import { graftEnvironment } from '@/worktree/graft.js';
import { taskResourceEnv } from '../worktree/task-resources.js';
import { taskIdFromTaskBranch } from './task-branch.js';

/** The file the CI-fix agent is instructed to write its outcome to, at the worktree root. */
export const RESPOND_CI_OUTCOME_FILENAME = HANDOFF_FILENAMES.respondToCi;

// The static respond-to-CI prompt now lives in
// `src/pipeline/prompts/respond-to-ci.ts` (issue #135); re-exported so existing
// importers of `@/pipeline/respond-to-ci.js` keep resolving it unchanged.
export { buildRespondToCiPrompt };

/**
 * The outcomes the agent may report. `fixed` means it left a verified change for
 * SWARM to commit and push; `no-fix` means it investigated but changed no code —
 * the failure was flaky/infra or otherwise not something a code change should
 * address. Derived from {@link CiResponseHandoffSchema} rather than declared
 * beside it, so the hand-off the agent writes to
 * {@link RESPOND_CI_OUTCOME_FILENAME} is the single place the vocabulary is
 * stated and enforced; anything else is a failed run, not a third outcome.
 */
export type RespondCiOutcome = ReturnType<typeof CiResponseHandoffSchema.parse>['outcome'];

/** Claude Code is SWARM's implementer agent — the persona that fixes the build. */
export const DEFAULT_RESPOND_CI_CLI: AgentCli = 'claude';

/**
 * Cap on captured agent output, so a chatty/runaway fix run can't grow the
 * worker's memory without bound. The outcome is read from
 * {@link RESPOND_CI_OUTCOME_FILENAME}, not from stdout, so truncating the
 * captured stream costs nothing here.
 */
const MAX_AGENT_OUTPUT_BYTES = 1_000_000;

export interface RunRespondToCiPhaseOptions {
	/** The SWARM project whose repo the PR belongs to. */
	project: ProjectConfig;
	/** The number of the PR whose check suite failed. */
	prNumber: string;
	/**
	 * The PR's head branch (`pull_request.head.ref`) — the existing task branch
	 * the worktree checks out and the agent pushes the fix to.
	 */
	prBranch: string;
	/**
	 * The head commit whose checks failed (`check_suite.head_sha`) — pins the
	 * agent to the exact commit CI ran against when it inspects the failing runs.
	 */
	headSha: string;
	/**
	 * Task identifier for the worktree path (`task-<taskId>`). Passed explicitly
	 * rather than derived from `prNumber`: naming the task is the dequeuing
	 * worker's job, not this phase's. The review handler dispatches this as
	 * `` `${prNumber}-ci` ``, distinct from Review's own `taskId: prNumber` —
	 * a CI-fix and a still-running review of an earlier SHA on the same PR must
	 * not contend for one worktree path (they did, before that suffix was
	 * added; see git history).
	 */
	taskId: string;
	/** Worktree manager for the project — provisions and cleans up the checkout. */
	worktrees?: GitWorktreeManager;
	/** Which agent CLI to run. Defaults to Claude Code. */
	cli?: AgentCli;
	/** Model for the agent's session (e.g. 'sonnet', 'opus'). Omit for the CLI's own default. */
	model?: string;
	/** Reasoning level for the agent's session. Omit for the CLI/model default (issue #180). */
	reasoning?: ReasoningLevel;
	/**
	 * Project's optional custom prompt for this phase (`agents.respondToCi.prompt`,
	 * issue #135) — appended to the static SWARM prompt as a supplement-only
	 * section. Omit for today's prompt exactly.
	 */
	customPrompt?: string;
	/**
	 * Session id to assign to a fresh run (`sessionId`) or resume from on a retry
	 * (`resumeSessionId`). When resuming, the preserved PR-branch checkout is
	 * reused so the agent continues its prior session (and any partial fixes) in place.
	 */
	sessionId?: string;
	resumeSessionId?: string;
	/** The database run id. */
	runId?: string;
	/** Mode for recovering a cancelled preserved worktree. */
	recoveryMode?: RecoveryMode;
	/** Resume deterministic delivery from a preserved worktree without rerunning the agent. */
	resumeDelivery?: boolean;
	/**
	 * The commit subject Implementation decided for this pull request's task (issue
	 * #1242), resolved control-plane side from the task's run record — where the DB is,
	 * so a federated worker needs none. A `fixed` response commits with it, so every
	 * commit of the task reads the same; omitted for a pull request opened before
	 * subjects were stored, when the agent's own subject is used ({@link fixCommitSubject}).
	 */
	commitSubject?: string;
	/** Kill the agent run after this many ms. Omit for no timeout. */
	timeoutMs?: number;
	/** External cancellation — aborting kills the agent run. */
	signal?: AbortSignal;
	/** Injectable agent runner — defaults to {@link runAgentCli}; overridden in tests. */
	runAgent?: (opts: Parameters<typeof runAgentCli>[0]) => Promise<AgentCliResult>;
	/** Injectable env-grafting step — defaults to {@link graftEnvironment}; overridden in tests. */
	graft?: typeof graftEnvironment;
	/**
	 * Provider-neutral deterministic SCM delivery seam. Omit to have the phase
	 * resolve the project's own registered provider.
	 */
	delivery?: ScmDeliveryProvider;
	/**
	 * Injectable implementer-token resolver — defaults to {@link getPersonaToken}.
	 * Supplied by the DB-free worker, which injects the operator's own token rather
	 * than reaching into a secret store it cannot read (ADR-003 §2).
	 */
	getToken?: typeof getPersonaToken;
}

export interface RespondToCiPhaseResult {
	/** The outcome the agent reported, read from {@link RESPOND_CI_OUTCOME_FILENAME}. */
	outcome: RespondCiOutcome;
	/**
	 * The same value as {@link RespondToCiPhaseResult.outcome}, under the name the
	 * worker's shared `PhaseRunResult` reads it by (issue #841) — a `no-fix` run
	 * hands the pull request back to Review, which is scheduled at the composition
	 * root (`scheduleCiRecoveryIfNoFix`, `src/worker/consumer.ts`) rather than here.
	 * A distinct name is required: `PhaseRunResult` cannot reuse `outcome`, because
	 * `RespondToReviewPhaseResult.outcome` is a different union.
	 */
	ciOutcome: RespondCiOutcome;
	/**
	 * What the agent found, recorded only on a `no-fix` run (issue #1488): its cause,
	 * the failing tests and its explanation, keyed on the dispatched head. Persisted
	 * as `runs.ci_diagnosis`; absent from a `fixed` run.
	 */
	ciDiagnosis?: CiDiagnosis;
	/** The agent run's result (exit code, duration, captured output). */
	agent: AgentCliResult;
}

/**
 * Log a failed CI-fix run's captured output before the phase throws, so the
 * worker that marks the job failed has the agent's own stdout/stderr to
 * diagnose *why* — the thrown Error carries only a message. Output is already
 * bounded by {@link MAX_AGENT_OUTPUT_BYTES}.
 */
function logAgentFailure(taskId: string, prNumber: string, agent: AgentCliResult): void {
	logger.error('Phase failed - Respond-to-CI — agent output', {
		taskId,
		prNumber,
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
 * Run the Respond-to-CI phase for one failing check suite. Provisions a worktree
 * on the PR's existing branch, runs the implementer agent to fix the build —
 * pushing a fix or reporting that no change was warranted — and validates the
 * outcome it handed back.
 *
 * Throws if the agent exits non-zero (including the prompt's deliberate
 * diverged-branch bail-out) or if it produced no recognizable outcome — a fix
 * run that didn't verifiably answer the failure is a failed job, not a soft miss
 * (ai/CODING_STANDARDS.md "Error handling"). The worktree is always removed once
 * provisioned, success or failure; a pushed fix and the PR comment live on
 * GitHub and are unaffected.
 */
export async function runRespondToCiPhase(
	options: RunRespondToCiPhaseOptions,
): Promise<RespondToCiPhaseResult> {
	const {
		project,
		prNumber,
		prBranch,
		headSha,
		taskId,
		cli = DEFAULT_RESPOND_CI_CLI,
		model,
		reasoning,
		customPrompt,
		sessionId,
		resumeSessionId,
		runId,
		recoveryMode,
		resumeDelivery = false,
		commitSubject: storedCommitSubject,
		timeoutMs,
		signal,
		runAgent = runAgentCli,
		graft = graftEnvironment,
	} = options;
	const worktrees = options.worktrees ?? new GitWorktreeManager(project);
	const agentToken = await (options.getToken ?? getPersonaToken)(project, 'implementer');

	logger.info(`Phase started - Respond-to-CI — running ${describeAgent(cli, model, reasoning)}`, {
		taskId,
		prNumber,
		prBranch,
		headSha,
		cli,
		model,
		reasoning,
	});

	// Resolved first: a missing implementer credential fails the job before any
	// worktree exists to clean up. Never returned or passed on — it goes straight
	// into the subprocess env below.
	// The existing task branch, not a fresh one — the agent commits and pushes to
	// the PR here (see the module header for the local-branch precondition). On a
	// resume retry, reuse the preserved checkout so partial fixes and the agent's
	// session carry over.
	const { handle, resumed, deliveryResumed, checkpoint } = await acquireResumableWorktree(
		worktrees,
		taskId,
		'respond-to-ci',
		prBranch,
		false,
		resumeSessionId,
		() => worktrees.provision(taskId, { createBranch: false, branch: prBranch, runId }),
		resumeDelivery,
		recoveryMode,
		runId,
	);
	let preserveForResume = false;
	try {
		graft(project.repoRoot, handle.path);

		// The dispatch was pinned to `headSha`, and the PR-scoped hold that keeps another
		// phase off this branch can still be outrun — a fail-open hold read, a human
		// pushing mid-run (issue #850). A branch that *advanced* is that hold's own
		// wake-up (a Resolve-conflicts merge landing while this dispatch waited), so the
		// fix belongs on the newer tip and must not fail; a branch that no longer
		// contains the checked commit fails here, before an agent token is spent.
		// Skipped on a resumed delivery: it re-runs no agent, and the attempt that
		// prepared the checkout it resumes already asked this.
		if (!deliveryResumed) {
			const held = await assertCheckoutHoldsHead(handle.path, prBranch, headSha);
			if (held !== 'unchanged')
				logger.warn(
					'respond-to-ci: the PR branch advanced past the checked head — fixing on the newer tip',
					{
						taskId,
						prNumber,
						prBranch,
						checkedHeadSha: headSha,
						checkoutHead: held.advancedTo,
					},
				);
		}

		const agent = deliveryResumed
			? resumedDeliveryAgent(cli)
			: await runAgent({
					cli,
					model,
					reasoning,
					...sessionRunArgs({ sessionId, resumeSessionId }, resumed, recoveryMode),
					cwd: handle.path,
					args: [
						buildRespondToCiPrompt(
							{ repo: project.repo, prNumber, prBranch, headSha, checkpoint },
							customPrompt,
						),
					],
					// `gh` reads GH_TOKEN ahead of any ambient `gh auth` login, so every gh
					// call the agent makes (incl. the PR comment) acts as the implementer
					// persona, not the worker host's own logged-in account.
					maxOutputBytes: MAX_AGENT_OUTPUT_BYTES,
					logContext: { taskId, phase: 'respond-to-ci', prNumber, headSha },
					timeoutMs,
					signal,
					env: { GH_TOKEN: agentToken, ...taskResourceEnv(project, taskId) },
				});

		if (agentRunFailed(agent)) {
			logAgentFailure(taskId, prNumber, agent);
			const error = agentRunError(
				agent,
				`Respond-to-ci agent (${cli}) exited with code ${agent.exitCode}`,
				` for PR #${prNumber}`,
			);
			// Either tier may claim this checkout: Tier 1's resumable session, or — when it
			// cannot apply — the Tier 2 checkpoint the agent left in the worktree.
			preserveForResume = shouldPreserveFailedCheckout(
				error,
				handle.path,
				'respond-to-ci',
				resumed,
				checkpoint !== undefined,
			);
			throw error;
		}

		// A worker that cannot reach origin checks the branch out from stale local refs,
		// and the agent then stops at its mandated `git pull` without a hand-off (issue
		// #1401): report that as this machine's access to the remote — deferred and
		// re-routed — not as a missing hand-off.
		assertBranchSyncReachedOrigin({
			worktreePath: handle.path,
			handoffFilename: RESPOND_CI_OUTCOME_FILENAME,
			branch: prBranch,
			taskId,
			repoRoot: project.repoRoot,
			fetchError: worktrees.provisionFetchError,
		});
		const handoff = readHandoff(handle.path, RESPOND_CI_OUTCOME_FILENAME, CiResponseHandoffSchema);
		// One subject for every commit of the task (issue #1242): the stored one when
		// there is one, otherwise the agent's own, through the repository's pattern.
		const fixSubject = fixCommitSubject({
			stored: storedCommitSubject,
			agentSubject: handoff.commitSubject,
			naming: project,
			issueKey: taskIdFromTaskBranch(prBranch, project),
		});
		if (handoff.outcome === 'fixed' && (!fixSubject || (handoff.verification?.length ?? 0) === 0)) {
			throw new Error(
				'Invalid respond-to-CI hand-off: fixed requires commitSubject and verification',
			);
		}
		const delivery =
			options.delivery ??
			(await requireProjectSCMProvider(project).deliveryProvider(project, 'implementer'));
		const deliveryId = deliveryIdentity(['respond-to-ci', project.repo, prNumber, headSha]);
		const progress = loadDeliveryProgress(handle.path, deliveryId);
		saveDeliveryProgress(handle.path, progress);
		if (handoff.outcome === 'fixed' && !progress.commitSha) {
			// Never build a commit that can never be pushed (issue #850): origin may have
			// moved since the checkout was provisioned, and asking before the commit exists
			// is what makes the report replace the doomed commit rather than follow it.
			await assertRemoteFastForwardable(handle.path, prBranch);
			progress.commitSha = await commitPreparedTree(
				handle.path,
				fixSubject as string,
				delivery.commitIdentity,
			);
			saveDeliveryProgress(handle.path, progress);
		}
		if (progress.commitSha && !progress.pushed) {
			await pushDeliveredBranch(delivery, handle.path, prBranch, progress.commitSha);
			progress.pushed = true;
			saveDeliveryProgress(handle.path, progress);
		}
		if (!progress.commentId) {
			progress.commentId = await delivery.postComment({
				prNumber: Number(prNumber),
				body: handoff.body,
				deliveryId,
			});
			saveDeliveryProgress(handle.path, progress);
		}
		const outcome = handoff.outcome;

		logger.info('Phase finished - Respond-to-CI', { taskId, prNumber, prBranch, outcome });

		return {
			outcome,
			ciOutcome: outcome,
			...(outcome === 'no-fix' ? { ciDiagnosis: ciDiagnosisFromHandoff(headSha, handoff) } : {}),
			agent,
		};
	} catch (error) {
		// `shouldDeferDeliveryFailure` (not a bare progress check): a refusal that is a
		// property of the prepared tree, or of a branch that cannot fast-forward, settles
		// terminally rather than spending the retry budget re-validating identical state
		// (#558, generalised by #839).
		if (shouldDeferDeliveryFailure(error, handle.path)) {
			preserveForResume = true;
			throw new DeliveryDeferredError('CI-response delivery deferred for retry', { cause: error });
		}
		throw error;
	} finally {
		await cleanupUnlessPreserved(
			worktrees,
			taskId,
			preserveForResume,
			'respond-to-ci phase',
			runId,
		);
	}
}
