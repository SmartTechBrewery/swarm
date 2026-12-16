import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// The worktree's files are read via node:fs; presence + contents are controlled per
// test. `.swarm_delivery.json` is the sidecar deterministic delivery writes itself,
// so it is backed by whatever the phase wrote rather than by a per-test flag.
let handoffFileExists: boolean;
let handoffFileContents: string;
let blockedReasonFileExists: boolean;
let blockedReasonFileContents: string;
let checkpointFileExists: boolean;
let checkpointFileContents: string;
let progressFileContents: string | undefined;
vi.mock('node:fs', () => ({
	existsSync: (path: unknown) => {
		const name = String(path);
		if (name.endsWith('blocked_reason.md')) return blockedReasonFileExists;
		if (name.endsWith('swarm_checkpoint.json')) return checkpointFileExists;
		if (name.endsWith('.swarm_delivery.json')) return progressFileContents !== undefined;
		return handoffFileExists;
	},
	readFileSync: (path: unknown) => {
		const name = String(path);
		if (name.endsWith('blocked_reason.md')) return blockedReasonFileContents;
		if (name.endsWith('swarm_checkpoint.json')) return checkpointFileContents;
		if (name.endsWith('.swarm_delivery.json')) return progressFileContents;
		return handoffFileContents;
	},
	writeFileSync: (path: unknown, data: unknown) => {
		if (String(path).endsWith('.swarm_delivery.json')) progressFileContents = String(data);
	},
}));

// The one delivery step that shells out to real `git`. The worktree here is a
// fixture path, not a checkout, so the commit is stubbed; `implementation-delivery.test.ts`
// exercises commit/push/PR against real repositories.
const DELIVERED_SHA = 'c0ffee1234567890c0ffee1234567890c0ffee12';
// The abandoned branch's head on `origin` (issue #1334), asked of the remote.
const ABANDONED_SHA = 'abad0ned00000000000000000000000000000000';
// What a remote-tracking ref that outlived the branch's deletion still reads.
const STALE_TRACKING_SHA = '57a1e000000000000000000000000000000000000';
vi.mock('@/scm/delivery.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/scm/delivery.js')>()),
	commitPreparedTree: vi.fn(async () => DELIVERED_SHA),
	renameCheckedOutBranch: vi.fn(async () => {}),
	lsRemoteBranchHead: vi.fn(async (): Promise<string | null> => ABANDONED_SHA),
	resolveCommitSha: vi.fn(async (): Promise<string | undefined> => STALE_TRACKING_SHA),
}));

// A checkpoint continuation's gate verdict. The gate itself (validation, lease
// release, blocked reasons) is covered in `resume.test.ts` against real fixtures;
// here it is stubbed so this file can assert what the *phase* does with it.
const { executeRecoveryGateMock } = vi.hoisted(() => ({ executeRecoveryGateMock: vi.fn() }));
vi.mock('@/pipeline/resume.js', async (importOriginal) => ({
	...(await importOriginal<typeof import('@/pipeline/resume.js')>()),
	executeRecoveryGate: executeRecoveryGateMock,
}));

import type { AgentCliResult, RunAgentCliOptions } from '@/harness/agent-cli.js';
import { AgentRunError } from '@/harness/agent-failure.js';
import { logger } from '@/lib/logger.js';
import type { Checkpoint } from '@/pipeline/checkpoint.js';
import {
	BLOCKED_REASON_FILENAME,
	buildImplementationPrompt,
	freshAttemptCommentBody,
	freshAttemptMarker,
	implementationCommentBody,
	implementationDeliveryMarker,
	runImplementationPhase,
} from '@/pipeline/implementation.js';
import { PULL_REQUEST_DESCRIPTION_STRUCTURE } from '@/pipeline/prompts/implementation.js';
import type { WorkItemBlocker, WorkItemDependent } from '@/pm/types.js';
import {
	commitPreparedTree,
	deliveryIdentity,
	HANDOFF_FILENAMES,
	lsRemoteBranchHead,
	renameCheckedOutBranch,
	resolveCommitSha,
	type ScmDeliveryProvider,
} from '@/scm/delivery.js';
import { isSwarmGeneratedBody } from '@/scm/swarm-origin.js';
import type { GitWorktreeManager, WorktreeHandle } from '@/worker/git-worktree-manager.js';
import {
	createMockProjectConfig,
	createMockPullRequestContext,
	createMockPullRequestReview,
	createMockWorkItem,
} from '../../helpers/factories.js';

const WORKTREE_PATH = '/Users/dev/swarm/swarm/.swarm-workspaces/task-19';
const PR_URL = 'https://github.com/SmartTechBrewery/swarm/pull/99';

/** The hand-off a successful implementation run leaves for SWARM to deliver. */
const HANDOFF = JSON.stringify({
	summary: 'Adds the implementation phase.',
	commitSubject: 'feat: add the implementation phase',
	verification: [{ command: 'npm test', outcome: 'passed' }],
	limitations: [],
	readyForDelivery: true,
});

function agentResult(overrides: Partial<AgentCliResult> = {}): AgentCliResult {
	return {
		cli: 'claude',
		exitCode: 0,
		signal: null,
		stdout: '',
		stderr: '',
		durationMs: 42,
		timedOut: false,
		aborted: false,
		outputTruncated: false,
		...overrides,
	};
}

/** What an involuntarily stopped implementation run left behind. */
const CONTINUATION: Checkpoint = {
	phase: 'implementation',
	completed: ['Added `ProjectConfigSchema.retryPolicy` and its validation tests'],
	remaining: ['Update the README table', 'Run lint, type-check, and the focused tests'],
	decisions: [],
	workingTree: { modified: ['src/config/schema.ts'], added: [], deleted: [] },
};

/**
 * The deterministic delivery seam. Production resolves the project's registered
 * SCM provider here; every phase run goes through it, so a test that does not
 * inject one would reach the registry.
 */
function makeDelivery() {
	return {
		commitIdentity: { name: 'swarm-implementer', email: 'implementer@users.noreply.github.com' },
		findPullRequest: vi.fn(
			async (_branch: string) => undefined as { number: number; url: string } | undefined,
		),
		createPullRequest: vi.fn(async () => ({ number: 99, url: PR_URL })),
		pushBranch: vi.fn(
			async (_cwd: string, _branch: string, _expectedSha: string, _replacingSha?: string) => {},
		),
		submitReview: vi.fn(async () => 0),
		readPullRequestContext: vi.fn(async () => createMockPullRequestContext()),
		readReview: vi.fn(async () => createMockPullRequestReview()),
		postComment: vi.fn(async () => 0),
	} satisfies ScmDeliveryProvider;
}

function makeDeps() {
	const handle: WorktreeHandle = {
		taskId: '19',
		path: WORKTREE_PATH,
		branch: 'issue-19',
		detached: false,
	};
	const worktrees = {
		provision: vi.fn(async () => handle),
		worktreePath: vi.fn(() => handle.path),
		reuse: vi.fn(async () => handle),
		cleanup: vi.fn(async () => {}),
	};
	const pm = {
		type: 'github-projects' as const,
		getWorkItem: vi.fn(),
		listWorkItems: vi.fn(),
		findWorkItemByUrlSuffix: vi.fn(async () => undefined),
		findWorkItemForArtifact: vi.fn(async () => undefined),
		findWorkItemByDescriptionMarker: vi.fn(async () => undefined),
		addComment: vi.fn<(id: string, text: string) => Promise<string>>(async () => 'comment-1'),
		findComment: vi.fn(async () => undefined),
		moveWorkItem: vi.fn(async () => {}),
		closeWorkItem: vi.fn(async () => {}),
		createWorkItem: vi.fn(async () => createMockWorkItem({ id: 'PVTI_sibling' })),
		updateWorkItem: vi.fn(async () => {}),
		addLabel: vi.fn(async () => {}),
		supportsDependencies: true,
		supportsAssignees: true,
		listBlockers: vi.fn<() => Promise<WorkItemBlocker[]>>(async () => []),
		listDependents: vi.fn<() => Promise<WorkItemDependent[]>>(async () => []),
		addBlockedBy: vi.fn<(id: string, blockerId: string) => Promise<void>>(async () => {}),
		resolveItemRepository: vi.fn(async () => ({ status: 'unrouted' }) as const),
	};
	return {
		project: createMockProjectConfig(),
		workItem: createMockWorkItem({ id: 'PVTI_item19', title: 'Add implementation phase' }),
		taskId: '19',
		pm,
		worktrees: worktrees as unknown as GitWorktreeManager,
		runAgent: vi.fn<(opts: RunAgentCliOptions) => Promise<AgentCliResult>>(async () =>
			agentResult(),
		),
		graft: vi.fn(() => []),
		getToken: vi.fn(async () => 'implementer-token'),
		delivery: makeDelivery(),
	};
}

describe('runImplementationPhase', () => {
	beforeEach(() => {
		handoffFileExists = true;
		handoffFileContents = HANDOFF;
		blockedReasonFileExists = false;
		blockedReasonFileContents = '';
		checkpointFileExists = false;
		checkpointFileContents = '';
		progressFileContents = undefined;
	});

	it('defers (throws DependencyBlockedError) when the item is blocked by an open prerequisite', async () => {
		const deps = makeDeps();
		deps.pm.listBlockers.mockResolvedValueOnce([
			{
				reference: '#319',
				url: 'https://github.com/o/r/issues/319',
				title: 'Session auth',
				open: true,
				source: 'dependency',
			},
		]);

		await expect(runImplementationPhase(deps)).rejects.toMatchObject({
			name: 'DependencyBlockedError',
		});

		// Nothing was started: no "In progress" move, no worktree, no credentials, no agent —
		// so the deferral spends zero model tokens.
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(deps.getToken).not.toHaveBeenCalled();
		expect(deps.runAgent).not.toHaveBeenCalled();
	});

	it('does not report the In progress pickup for a run already aborted (issue #912)', async () => {
		// A cancellation that landed while the phase was doing its pre-agent work (the
		// dependency gate above is a round trip). Reporting a pickup for a run that is
		// already dying leaves the card in the phase's column with nothing to pick it
		// up — dependency recheck skips a card whose status already matches the phase.
		const deps = makeDeps();
		const controller = new AbortController();
		controller.abort();

		await runImplementationPhase({ ...deps, signal: controller.signal });

		expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_item19', 'inProgress');
	});

	it('proceeds normally when the item has only closed (satisfied) blockers', async () => {
		const deps = makeDeps();
		deps.pm.listBlockers.mockResolvedValueOnce([
			{
				reference: '#319',
				url: 'https://github.com/o/r/issues/319',
				title: 'Session auth',
				open: false,
				source: 'dependency',
			},
		]);
		await expect(runImplementationPhase(deps)).resolves.toBeDefined();
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
	});

	it('moves the item to inReview after successful delivery when Review is enabled', async () => {
		const deps = makeDeps();
		const result = await runImplementationPhase(deps);

		// Implementer credentials are the point of the persona split.
		expect(deps.getToken).toHaveBeenCalledWith(deps.project, 'implementer');

		// Reports pickup by moving to In progress before doing any other work.
		expect(deps.pm.moveWorkItem).toHaveBeenNthCalledWith(1, 'PVTI_item19', 'inProgress');

		// Task-branch checkout: provisioned with defaults (createBranch), NOT detached.
		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'issue-19',
			runId: undefined,
		});

		// Claude Code is run with the worktree as CWD, the implementation prompt,
		// and the implementer token in GH_TOKEN so gh (incl. `gh pr create`) acts
		// as the implementer persona, not the worker host's own gh auth login.
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.cli).toBe('claude');
		expect(runArgs.cwd).toBe(WORKTREE_PATH);
		expect(runArgs.args?.[0]).toContain('Add implementation phase');
		// …plus the task's deterministic resource name (issue #1484).
		expect(runArgs.env).toEqual({
			GH_TOKEN: 'implementer-token',
			SWARM_RESOURCE_NAME: 'swarm-swarm-19',
		});

		// Env is grafted into the worktree before the agent runs.
		expect(deps.graft).toHaveBeenCalledWith(deps.project.repoRoot, WORKTREE_PATH);

		// SWARM — not the agent — pushes the delivered commit and opens the PR.
		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(WORKTREE_PATH, 'issue-19', DELIVERED_SHA);
		expect(deps.delivery.createPullRequest).toHaveBeenCalledTimes(1);

		// The PR link is posted on the linked item, then the item advances to inReview.
		expect(deps.pm.addComment).toHaveBeenCalledTimes(1);
		expect(deps.pm.addComment.mock.calls[0][0]).toBe('PVTI_item19');
		expect(deps.pm.addComment.mock.calls[0][1]).toContain(PR_URL);
		expect(deps.pm.moveWorkItem).toHaveBeenNthCalledWith(2, 'PVTI_item19', 'inReview');
		expect(deps.pm.moveWorkItem).toHaveBeenCalledTimes(2);

		// Worktree is always cleaned up.
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');

		expect(result).toMatchObject({
			prUrl: PR_URL,
			branch: 'issue-19',
			commentId: 'comment-1',
			movedTo: 'inReview',
		});
	});

	it('does not report the In progress pickup for a run already aborted (issue #912)', async () => {
		// A cancellation that landed while the phase was doing its pre-agent work (the
		// dependency gate is a transported round trip on a federated worker). Reporting
		// the pickup now would leave the card in this phase's column with no run behind
		// it and nothing that would ever move it out.
		const deps = makeDeps();
		const signal = AbortSignal.abort();

		await runImplementationPhase({ ...deps, signal });

		expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_item19', 'inProgress');
	});

	it('names the worktree path in the prompt for Antigravity but not for Claude (issue #226)', async () => {
		// agy --print runs from its own scratch dir, not the worktree cwd, so the
		// Antigravity prompt must name the absolute path; Claude inherits cwd and
		// keeps the "current working directory" phrasing.
		const claudeDeps = makeDeps();
		await runImplementationPhase(claudeDeps);
		const claudePrompt = claudeDeps.runAgent.mock.calls[0][0].args?.[0] ?? '';
		expect(claudePrompt).toContain('worktree whose root is your current working directory');
		expect(claudePrompt).not.toContain(WORKTREE_PATH);

		const agyDeps = makeDeps();
		await runImplementationPhase({ ...agyDeps, cli: 'antigravity' });
		const agyPrompt = agyDeps.runAgent.mock.calls[0][0].args?.[0] ?? '';
		expect(agyPrompt).toContain(`worktree at the absolute path ${WORKTREE_PATH}`);
		expect(agyPrompt).not.toContain('worktree whose root is your current working directory');
	});

	it('keeps the item in progress after successful delivery when Review is disabled', async () => {
		const deps = makeDeps();
		deps.project = createMockProjectConfig({
			pipeline: { review: { enabled: false }, respondToReview: { enabled: false } },
		});
		const result = await runImplementationPhase(deps);

		expect(deps.pm.moveWorkItem).toHaveBeenCalledTimes(1);
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item19', 'inProgress');
		expect(deps.pm.addComment.mock.calls[0][1]).toContain('Automated Review is disabled');
		expect(result).toMatchObject({ movedTo: undefined });
	});

	it('provisions the existing task branch when its preserved worktree is gone', async () => {
		const deps = makeDeps();
		vi.mocked(deps.worktrees.reuse).mockResolvedValueOnce(undefined);
		await runImplementationPhase({ ...deps, resumeExistingBranch: true });

		expect(deps.worktrees.reuse).toHaveBeenCalledWith('19', 'issue-19', false);
		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			createBranch: false,
			branch: 'issue-19',
			runId: undefined,
		});
	});

	// The collision gate needs the run's own id to tell a foreign live lease from
	// its own dead attempt's orphan (issue #427).
	it('threads the run id into provisioning', async () => {
		const deps = makeDeps();
		await runImplementationPhase({ ...deps, runId: 'run-19' });

		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'issue-19',
			runId: 'run-19',
		});
	});

	it('reuses a preserved task worktree for a fresh-session implementation retry', async () => {
		const deps = makeDeps();
		await runImplementationPhase({
			...deps,
			resumeExistingBranch: true,
			sessionId: '11111111-1111-4111-8111-111111111111',
		});

		expect(deps.worktrees.reuse).toHaveBeenCalledWith('19', 'issue-19', false);
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(deps.runAgent).toHaveBeenCalledWith(
			expect.objectContaining({
				sessionId: '11111111-1111-4111-8111-111111111111',
				resumeSessionId: undefined,
			}),
		);
	});

	it('creates the task branch for a fresh retry deferred before provisioning', async () => {
		const deps = makeDeps();
		await runImplementationPhase({ ...deps, resumeExistingBranch: false });

		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'issue-19',
			runId: undefined,
		});
	});

	it('records branch provisioning only after worktree acquisition succeeds', async () => {
		const deps = makeDeps();
		const onBranchProvisioned = vi.fn(async () => {});

		await runImplementationPhase({ ...deps, onBranchProvisioned });

		expect(onBranchProvisioned).toHaveBeenCalledOnce();
		expect(vi.mocked(deps.worktrees.provision).mock.invocationCallOrder[0]).toBeLessThan(
			onBranchProvisioned.mock.invocationCallOrder[0],
		);
	});

	it('forwards timeoutMs, signal, and maxOutputBytes to the agent runner', async () => {
		const deps = makeDeps();
		const signal = new AbortController().signal;
		await runImplementationPhase({ ...deps, timeoutMs: 60_000, signal });
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.timeoutMs).toBe(60_000);
		expect(runArgs.signal).toBe(signal);
		expect(runArgs.maxOutputBytes).toBeGreaterThan(0);
	});

	it('grafts the environment before running the agent', async () => {
		const deps = makeDeps();
		const order: string[] = [];
		deps.graft = vi.fn(() => {
			order.push('graft');
			return [];
		});
		deps.runAgent = vi.fn(async () => {
			order.push('agent');
			return agentResult();
		});
		await runImplementationPhase(deps);
		expect(order).toEqual(['graft', 'agent']);
	});

	it('fails before provisioning any worktree when the implementer token is missing', async () => {
		const deps = makeDeps();
		deps.getToken = vi.fn(async () => {
			throw new Error("No GitHub implementer token configured for project 'swarm'");
		});
		await expect(runImplementationPhase(deps)).rejects.toThrow(/No GitHub implementer token/);
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('cleans up the worktree and never runs the agent when graft throws', async () => {
		const deps = makeDeps();
		deps.graft = vi.fn(() => {
			throw new Error('graft failed: node_modules missing');
		});
		await expect(runImplementationPhase(deps)).rejects.toThrow(/graft failed/);
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});

	it('honours a cli override (e.g. antigravity)', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ cli: 'antigravity' }));
		await runImplementationPhase({ ...deps, cli: 'antigravity' });
		expect(deps.runAgent.mock.calls[0][0].cli).toBe('antigravity');
	});

	it('posts and moves in order: pickup move, then comment, then the final status move', async () => {
		const deps = makeDeps();
		const order: string[] = [];
		deps.pm.addComment.mockImplementation(async () => {
			order.push('comment');
			return 'comment-1';
		});
		deps.pm.moveWorkItem.mockImplementation(async () => {
			order.push('move');
		});
		await runImplementationPhase(deps);
		expect(order).toEqual(['move', 'comment', 'move']);
	});

	it('throws and still cleans up when the agent exits non-zero', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ exitCode: 1 }));
		await expect(runImplementationPhase(deps)).rejects.toThrow(/exited with code 1/);
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		// The pickup move already happened before the agent ran; only the final
		// (In review) move never fires.
		expect(deps.pm.moveWorkItem).toHaveBeenCalledTimes(1);
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item19', 'inProgress');
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});

	it('notes the timeout in the error when the agent timed out', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ exitCode: null, timedOut: true }));
		await expect(runImplementationPhase(deps)).rejects.toThrow(/timed out/);
	});

	it('throws and cleans up when the agent wrote no hand-off', async () => {
		handoffFileExists = false;
		const deps = makeDeps();
		await expect(runImplementationPhase(deps)).rejects.toThrow(
			new RegExp(`did not write required hand-off ${HANDOFF_FILENAMES.implementation}`),
		);
		// Nothing was delivered, so nothing is reported and the checkout is released.
		expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});

	it('reports a CLI that timed itself out, not the hand-off it never got to write', async () => {
		// The shared gate on the other side of the hand-off/delivery split from
		// resolve-conflicts (issue #1000): agy exits **0** at its own print cap, so the
		// exit code alone used to pass this run through to `readHandoff` and report the
		// missing file — an agent-quality headline for a bounded transient failure.
		const AGY_PRINT_TIMEOUT =
			'[agy] print timeout after 5m0s with turn in progress; returning partial output';
		handoffFileExists = false;
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({
				cli: 'antigravity',
				exitCode: 0,
				stderr: `${AGY_PRINT_TIMEOUT}\n`,
				cliSelfTimeout: AGY_PRINT_TIMEOUT,
			}),
		);

		const error = await runImplementationPhase(deps).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(error).toBeInstanceOf(AgentRunError);
		expect((error as AgentRunError).failure).toEqual({
			kind: 'timeout',
			cliSelfTimeout: AGY_PRINT_TIMEOUT,
		});
		expect((error as AgentRunError).message).toContain(AGY_PRINT_TIMEOUT);
		expect((error as AgentRunError).message).not.toMatch(/did not write required hand-off/);
		expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
	});

	it('surfaces an agent-written blocker instead of a generic missing-hand-off error', async () => {
		handoffFileExists = false;
		blockedReasonFileExists = true;
		blockedReasonFileContents = 'Wait for PR #147 to merge, then retry this task.';
		const deps = makeDeps();

		await expect(runImplementationPhase(deps)).rejects.toThrow(
			"Implementation blocked for task '19': Wait for PR #147 to merge, then retry this task.",
		);
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});

	it('throws and cleans up when the hand-off is not valid JSON', async () => {
		handoffFileContents = '   \n  ';
		const deps = makeDeps();
		await expect(runImplementationPhase(deps)).rejects.toThrow(
			new RegExp(`Invalid hand-off ${HANDOFF_FILENAMES.implementation}`),
		);
		expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});

	// The hand-off *is* the delivery contract: a run that reports no verification, or
	// that never declared itself ready, must not be committed and pushed.
	it.each([
		['no verification', { verification: [] }],
		['no commit subject', { commitSubject: '' }],
		['readyForDelivery unset', { readyForDelivery: false }],
	])('throws and cleans up when the hand-off has %s', async (_label, override) => {
		handoffFileContents = JSON.stringify({ ...JSON.parse(HANDOFF), ...override });
		const deps = makeDeps();
		await expect(runImplementationPhase(deps)).rejects.toThrow(
			new RegExp(`Invalid hand-off ${HANDOFF_FILENAMES.implementation}`),
		);
		expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});

	// Once the PR is open the delivery is half-done, so the failure is deferred and
	// the checkout preserved — the retry finishes the reporting instead of
	// re-implementing (and re-pushing) the task.
	it('defers and keeps the worktree when posting the comment throws after the PR is open', async () => {
		const deps = makeDeps();
		deps.pm.addComment.mockRejectedValue(new Error('GraphQL 502'));
		await expect(runImplementationPhase(deps)).rejects.toMatchObject({
			name: 'DeliveryDeferredError',
		});
		// The pickup move already happened; only the final (In review) move never fires.
		expect(deps.pm.moveWorkItem).toHaveBeenCalledTimes(1);
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item19', 'inProgress');
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('threads sessionId (not resumeSessionId) and provisions fresh on a first run', async () => {
		const deps = makeDeps();
		await runImplementationPhase({ ...deps, sessionId: 'sess-19' });

		expect(deps.worktrees.reuse).not.toHaveBeenCalled();
		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'issue-19',
			runId: undefined,
		});
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.sessionId).toBe('sess-19');
		expect(runArgs.resumeSessionId).toBeUndefined();
	});

	it('resumes the Claude session in place: reuses the worktree and threads resumeSessionId, not sessionId', async () => {
		const deps = makeDeps();
		await runImplementationPhase({ ...deps, sessionId: 'sess-19', resumeSessionId: 'sess-19' });

		expect(deps.worktrees.reuse).toHaveBeenCalledWith('19', 'issue-19', false);
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.resumeSessionId).toBe('sess-19');
		expect(runArgs.sessionId).toBeUndefined();
	});

	it('falls back to a fresh provision when the session worktree is gone', async () => {
		const deps = makeDeps();
		vi.mocked(deps.worktrees.reuse).mockResolvedValueOnce(undefined);
		await runImplementationPhase({ ...deps, sessionId: 'sess-19', resumeSessionId: 'sess-19' });

		expect(deps.worktrees.reuse).toHaveBeenCalledWith('19', 'issue-19', false);
		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'issue-19',
			runId: undefined,
		});
		// Nothing to resume: the fresh checkout gets the first-run sessionId instead.
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.resumeSessionId).toBeUndefined();
		expect(runArgs.sessionId).toBe('sess-19');
	});

	/**
	 * Acceptance criterion 5 of issue #591, on the call site where a lost
	 * continuation costs the most: Implementation is the only phase that *writes*
	 * checkpoints, and it acquires its worktree through its own
	 * `acquireImplementationWorktree` rather than the shared
	 * `acquireResumableWorktree` the other five use — so the warning covering them
	 * covers nothing here. Task #553 lost a checkpointed session exactly this way,
	 * with no log line tying the restart to the checkout still on disk.
	 */
	describe('starting over is never silent (issue #591)', () => {
		let warn: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
		});

		afterEach(() => {
			warn.mockRestore();
		});

		it('warns — naming task, phase and run — when a checkpointed checkout is abandoned', async () => {
			const deps = makeDeps();
			// The checkout survived and still holds this phase's hand-off, but nothing
			// asked to recover it: no recovery mode, no resume id, no branch flag — so
			// acquisition skips reuse entirely and falls through to provisioning.
			checkpointFileExists = true;
			checkpointFileContents = JSON.stringify(CONTINUATION);

			await runImplementationPhase({ ...deps, runId: 'run-19' });

			const startingOver = warn.mock.calls.filter(([message]) =>
				/starting over/i.test(String(message)),
			);
			expect(startingOver).toHaveLength(1);
			expect(startingOver[0][1]).toMatchObject({
				taskId: '19',
				phase: 'implementation',
				runId: 'run-19',
				worktreePath: WORKTREE_PATH,
				hasCheckpoint: true,
				checkpointPhase: 'implementation',
			});
		});

		it('stays quiet at warn for an ordinary first run, whose task has no checkout at all', async () => {
			const deps = makeDeps();
			// `existsSync` is mocked per-test; the worktree path falls to this flag.
			handoffFileExists = false;

			await runImplementationPhase({ ...deps, runId: 'run-19' }).catch(() => {});

			expect(
				warn.mock.calls.filter(([message]) => /starting over/i.test(String(message))),
			).toHaveLength(0);
		});
	});

	it('continues from a checkpoint on a fresh session, on a different CLI (issue #502)', async () => {
		const deps = makeDeps();
		executeRecoveryGateMock.mockResolvedValueOnce({
			reuseHandle: { taskId: '19', path: WORKTREE_PATH, branch: 'issue-19', detached: false },
			checkpoint: CONTINUATION,
		});

		await runImplementationPhase({
			...deps,
			// The stopped run was a `claude` one that captured `prior-19`; this
			// continuation carries no session, so it may run on any engine.
			cli: 'codex',
			sessionId: 'fresh-19',
			resumeSessionId: 'prior-19',
			recoveryMode: 'checkpoint',
		});

		// The gate validated the checkpoint against *this* phase.
		expect(executeRecoveryGateMock).toHaveBeenCalledWith(
			expect.anything(),
			'19',
			'checkpoint',
			'prior-19',
			'implementation',
			'issue-19',
		);
		// The adopted checkout is used as-is.
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(deps.worktrees.reuse).not.toHaveBeenCalled();

		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.cwd).toBe(WORKTREE_PATH);
		// A fresh session and no resume id, despite `resumeSessionId` being known.
		expect(runArgs.sessionId).toBe('fresh-19');
		expect(runArgs.resumeSessionId).toBeUndefined();
		// The prompt carries the recorded remainder instead of the CLI's own context.
		expect(runArgs.args?.[0]).toContain('--- CONTINUING FROM A CHECKPOINT ---');
		expect(runArgs.args?.[0]).toContain('Update the README table');
		expect(runArgs.args?.[0]).toContain('Complete only the remainder');
	});

	it('leaves the prompt and session threading alone without a checkpoint continuation', async () => {
		const deps = makeDeps();
		await runImplementationPhase({ ...deps, sessionId: 'sess-19' });
		expect(executeRecoveryGateMock).not.toHaveBeenCalled();
		expect(deps.runAgent.mock.calls[0][0].args?.[0]).not.toContain('CONTINUING FROM A CHECKPOINT');
	});

	it('preserves the worktree (skips cleanup) when a session run fails on a rate limit', async () => {
		const deps = makeDeps();
		// A rate-limited run that captured a session id (any CLI) — the resumable case.
		deps.runAgent = vi.fn(async () =>
			agentResult({
				exitCode: 1,
				stdout: "You've hit your session limit · resets 1:40pm (Europe/Warsaw)\n",
				sessionId: 'sess-19',
			}),
		);
		await expect(runImplementationPhase({ ...deps, sessionId: 'sess-19' })).rejects.toThrow(
			/rate limited/,
		);
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('preserves the worktree (skips cleanup) when a session run times out', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({ exitCode: null, timedOut: true, sessionId: 'sess-19' }),
		);
		await expect(runImplementationPhase({ ...deps, sessionId: 'sess-19' })).rejects.toThrow(
			/timed out/,
		);
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('still cleans up a rate-limited failure that had no session to resume', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({
				exitCode: 1,
				stdout: "You've hit your session limit · resets 1:40pm (Europe/Warsaw)\n",
			}),
		);
		await expect(runImplementationPhase(deps)).rejects.toThrow(/rate limited/);
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});

	it('preserves the worktree for a checkpoint continuation when a sessionless stop left one', async () => {
		checkpointFileExists = true;
		checkpointFileContents = JSON.stringify(CONTINUATION);
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({
				exitCode: 1,
				stdout: "You've hit your session limit · resets 1:40pm (Europe/Warsaw)\n",
			}),
		);
		await expect(runImplementationPhase(deps)).rejects.toThrow(/rate limited/);
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('cleans up when a sessionless stop left an invalid checkpoint', async () => {
		checkpointFileExists = true;
		checkpointFileContents = JSON.stringify({ nonsense: true });
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({
				exitCode: 1,
				stdout: "You've hit your session limit · resets 1:40pm (Europe/Warsaw)\n",
			}),
		);
		await expect(runImplementationPhase(deps)).rejects.toThrow(/rate limited/);
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('19');
	});
});

// Issue #1241: a repository's branch name pattern decides the task branch once, and a
// decided name is reused rather than rendered again.
describe('runImplementationPhase — branch name pattern', () => {
	beforeEach(() => {
		handoffFileExists = true;
		blockedReasonFileExists = false;
		blockedReasonFileContents = '';
		checkpointFileExists = false;
		checkpointFileContents = '';
		progressFileContents = undefined;
		vi.mocked(renameCheckedOutBranch).mockClear();
	});

	function handoffWith(fields: Record<string, unknown>): string {
		return JSON.stringify({ ...JSON.parse(HANDOFF), ...fields });
	}

	function patternDeps(branchPattern: string, taskId: string) {
		const deps = makeDeps();
		const handle: WorktreeHandle = {
			taskId,
			path: WORKTREE_PATH,
			branch: `issue-${taskId}`,
			detached: false,
		};
		vi.mocked(deps.worktrees.provision).mockResolvedValue(handle);
		return {
			...deps,
			taskId,
			project: createMockProjectConfig({ branchPattern }),
			workItem: createMockWorkItem({ id: 'PVTI_vt', title: 'Pierwsza strona testowa' }),
			onBranchNamed: vi.fn(async (_branch: string) => {}),
		};
	}

	it('names the branch from the implementer’s friendly name at delivery', async () => {
		handoffFileContents = handoffWith({ friendlyName: 'Pierwsza strona testowa' });
		const deps = patternDeps('{issue_key}/{friendly_name}', 'VT-1538');

		const result = await runImplementationPhase(deps);

		// Checked out on the provisional legacy shape until the implementer has chosen.
		expect(deps.worktrees.provision).toHaveBeenCalledWith('VT-1538', {
			branch: 'issue-VT-1538',
			runId: undefined,
		});
		expect(deps.runAgent.mock.calls[0]?.[0].args?.[0]).toContain('friendlyName (');
		const branch = 'VT-1538/pierwsza-strona-testowa';
		expect(renameCheckedOutBranch).toHaveBeenCalledWith(WORKTREE_PATH, branch);
		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(WORKTREE_PATH, branch, DELIVERED_SHA);
		expect(deps.delivery.createPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ branch }),
		);
		expect(deps.onBranchNamed).toHaveBeenCalledExactlyOnceWith(branch);
		expect(result.branch).toBe(branch);
	});

	it('falls back to the commit subject’s type and the card title', async () => {
		handoffFileContents = handoffWith({ commitSubject: 'fix(filters): refresh main filters' });
		const deps = patternDeps('{work_type}/{issue_key}-{friendly_name}', 'VT-1234');
		deps.workItem = createMockWorkItem({ id: 'PVTI_vt', title: 'Main filters refresh' });

		const result = await runImplementationPhase(deps);

		expect(result.branch).toBe('fix/VT-1234-main-filters-refresh');
	});

	it('reuses a stored branch verbatim and never renders or reports another', async () => {
		handoffFileContents = handoffWith({ friendlyName: 'something else entirely' });
		const deps = patternDeps('{issue_key}/{friendly_name}', 'VT-1538');
		const stored = 'VT-1538/pierwsza-strona-testowa';
		vi.mocked(deps.worktrees.provision).mockResolvedValue({
			taskId: 'VT-1538',
			path: WORKTREE_PATH,
			branch: stored,
			detached: false,
		});

		const result = await runImplementationPhase({ ...deps, taskBranch: stored });

		expect(deps.worktrees.provision).toHaveBeenCalledWith('VT-1538', {
			branch: stored,
			runId: undefined,
		});
		// The already-delivered probe asks about the stored name.
		expect(deps.delivery.findPullRequest).toHaveBeenCalledWith(stored);
		expect(deps.runAgent.mock.calls[0]?.[0].args?.[0]).not.toContain('friendlyName (');
		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(WORKTREE_PATH, stored, DELIVERED_SHA);
		expect(deps.onBranchNamed).not.toHaveBeenCalled();
		expect(result.branch).toBe(stored);
	});

	it('keeps the name a resumed delivery already recorded', async () => {
		handoffFileContents = handoffWith({ friendlyName: 'a different name' });
		const deps = patternDeps('{issue_key}/{friendly_name}', 'VT-1538');
		await runImplementationPhase(deps);
		const recorded = JSON.parse(progressFileContents ?? '{}');
		expect(recorded.branch).toBe('VT-1538/a-different-name');

		// A later attempt resuming that checkout's delivery, with a hand-off that would now
		// render differently, still pushes the recorded name.
		handoffFileContents = handoffWith({ friendlyName: 'renamed later' });
		progressFileContents = JSON.stringify({ ...recorded, pushed: false });
		const resumed = patternDeps('{issue_key}/{friendly_name}', 'VT-1538');
		const result = await runImplementationPhase({ ...resumed, resumeDelivery: true });

		expect(result.branch).toBe('VT-1538/a-different-name');
	});

	it('decides and reports a pattern with no implementer part at provisioning', async () => {
		handoffFileContents = HANDOFF;
		const deps = patternDeps('feature/{issue_key}-impl', '19');
		vi.mocked(deps.worktrees.provision).mockResolvedValue({
			taskId: '19',
			path: WORKTREE_PATH,
			branch: 'feature/19-impl',
			detached: false,
		});

		const result = await runImplementationPhase(deps);

		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'feature/19-impl',
			runId: undefined,
		});
		expect(deps.onBranchNamed).toHaveBeenCalledExactlyOnceWith('feature/19-impl');
		expect(deps.runAgent.mock.calls[0]?.[0].args?.[0]).not.toContain('friendlyName (');
		expect(result.branch).toBe('feature/19-impl');
	});
});

describe('runImplementationPhase — commit subject pattern (issue #1242)', () => {
	beforeEach(() => {
		handoffFileExists = true;
		blockedReasonFileExists = false;
		checkpointFileExists = false;
		progressFileContents = undefined;
		vi.mocked(commitPreparedTree).mockClear();
	});

	const NEW_HANDOFF = JSON.stringify({
		summary: 'Adds the starting page.',
		subject: 'add the starting page of the SWARM test bed',
		workType: 'feat',
		verification: [{ command: 'npm test', outcome: 'passed' }],
		limitations: [],
		readyForDelivery: true,
	});

	function subjectDeps(commitSubjectPattern?: string) {
		const deps = makeDeps();
		return {
			...deps,
			taskId: 'VT-1538',
			project: createMockProjectConfig(
				commitSubjectPattern === undefined ? {} : { commitSubjectPattern },
			),
			workItem: createMockWorkItem({ id: 'PVTI_vt', title: 'Pierwsza strona testowa' }),
			onCommitSubjectNamed: vi.fn(async (_subject: string) => {}),
		};
	}

	function committedSubject(): unknown {
		return vi.mocked(commitPreparedTree).mock.calls[0]?.[1];
	}

	it('commits with today’s conventional subject, and keeps the card title, when no pattern is set', async () => {
		handoffFileContents = NEW_HANDOFF;
		const deps = subjectDeps();

		await runImplementationPhase(deps);

		expect(committedSubject()).toBe('feat: add the starting page of the SWARM test bed');
		expect(deps.delivery.createPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'Pierwsza strona testowa' }),
		);
		expect(deps.onCommitSubjectNamed).toHaveBeenCalledExactlyOnceWith(
			'feat: add the starting page of the SWARM test bed',
		);
	});

	it('renders the repository’s pattern for the commit and titles the pull request with it', async () => {
		handoffFileContents = NEW_HANDOFF;
		const deps = subjectDeps('{issue_key} {Subject}');

		await runImplementationPhase(deps);

		const subject = 'VT-1538 Add the starting page of the SWARM test bed';
		expect(committedSubject()).toBe(subject);
		expect(deps.delivery.createPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ title: subject }),
		);
		expect(deps.onCommitSubjectNamed).toHaveBeenCalledExactlyOnceWith(subject);
		expect(JSON.parse(progressFileContents ?? '{}').commitSubject).toBe(subject);
	});

	it('reads the summary and type out of a pre-#1242 hand-off’s whole commitSubject', async () => {
		handoffFileContents = HANDOFF;
		const deps = subjectDeps('{issue_key} {Subject}');

		await runImplementationPhase(deps);

		expect(committedSubject()).toBe('VT-1538 Add the implementation phase');
	});

	it('reuses a stored subject verbatim and never reports another', async () => {
		handoffFileContents = NEW_HANDOFF;
		const deps = subjectDeps('{issue_key} {Subject}');

		await runImplementationPhase({ ...deps, commitSubject: 'VT-1538 Add the first page' });

		expect(committedSubject()).toBe('VT-1538 Add the first page');
		expect(deps.delivery.createPullRequest).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'VT-1538 Add the first page' }),
		);
		expect(deps.onCommitSubjectNamed).not.toHaveBeenCalled();
	});

	it('names the branch and the commit by one work type', async () => {
		handoffFileContents = JSON.stringify({ ...JSON.parse(NEW_HANDOFF), workType: 'fix' });
		const deps = subjectDeps();
		deps.project = createMockProjectConfig({ branchPattern: '{work_type}/{issue_key}' });

		const result = await runImplementationPhase(deps);

		expect(result.branch).toBe('fix/VT-1538');
		expect(committedSubject()).toBe('fix: add the starting page of the SWARM test bed');
	});
});

describe('runImplementationPhase — fresh attempt after an abandoned pull request (issue #1334)', () => {
	const OLD_PR_URL = 'https://github.com/SmartTechBrewery/swarm/pull/42';

	beforeEach(() => {
		handoffFileExists = true;
		handoffFileContents = JSON.stringify({
			summary: 'Adds the starting page.',
			subject: 'add the starting page of the SWARM test bed',
			workType: 'feat',
			verification: [{ command: 'npm test', outcome: 'passed' }],
			limitations: [],
			readyForDelivery: true,
		});
		blockedReasonFileExists = false;
		checkpointFileExists = false;
		progressFileContents = undefined;
		vi.mocked(commitPreparedTree).mockClear();
		vi.mocked(lsRemoteBranchHead).mockReset().mockResolvedValue(ABANDONED_SHA);
		vi.mocked(resolveCommitSha).mockReset().mockResolvedValue(STALE_TRACKING_SHA);
	});

	function freshDeps() {
		const deps = makeDeps();
		return {
			...deps,
			project: createMockProjectConfig({ commitSubjectPattern: '{issue_key} {Subject}' }),
			taskBranch: 'issue-19',
			commitSubject: '19 Old subject from the abandoned PR',
			deliveredPullRequestUrl: OLD_PR_URL,
			onCommitSubjectNamed: vi.fn(async (_subject: string) => {}),
		};
	}

	function commentBodies(deps: ReturnType<typeof makeDeps>): string[] {
		return deps.pm.addComment.mock.calls.map(([, body]) => body);
	}

	it('resets the branch, re-renders the subject, pushes under a lease and says so on the card', async () => {
		const deps = freshDeps();

		const result = await runImplementationPhase({ ...deps, resumeExistingBranch: true });

		expect(deps.delivery.findPullRequest).toHaveBeenCalledWith('issue-19');
		expect(deps.worktrees.reuse).not.toHaveBeenCalled();
		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'issue-19',
			runId: undefined,
			resetBranch: true,
		});
		expect(lsRemoteBranchHead).toHaveBeenCalledWith(WORKTREE_PATH, 'issue-19');
		expect(resolveCommitSha).not.toHaveBeenCalled();
		expect(deps.runAgent).toHaveBeenCalledTimes(1);

		const subject = '19 Add the starting page of the SWARM test bed';
		expect(vi.mocked(commitPreparedTree).mock.calls[0]?.[1]).toBe(subject);
		expect(deps.onCommitSubjectNamed).toHaveBeenCalledExactlyOnceWith(subject);
		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(
			WORKTREE_PATH,
			'issue-19',
			DELIVERED_SHA,
			ABANDONED_SHA,
		);
		expect(JSON.parse(progressFileContents ?? '{}').replacingSha).toBe(ABANDONED_SHA);
		expect(deps.delivery.createPullRequest).toHaveBeenCalledTimes(1);
		expect(result.prUrl).toBe(PR_URL);

		const bodies = commentBodies(deps);
		expect(bodies).toHaveLength(2);
		expect(bodies[0]).toContain(OLD_PR_URL);
		expect(bodies[0]).toContain(ABANDONED_SHA);
		expect(bodies[0]).toContain(freshAttemptMarker(OLD_PR_URL));
		expect(isSwarmGeneratedBody(bodies[0] ?? '')).toBe(true);
		// The new pull request's link is a comment of its own, not the abandoned one's.
		expect(bodies[1]).toContain(PR_URL);
		const markers = (deps.pm.findComment.mock.calls as unknown as [string, string][]).map(
			([, marker]) => marker,
		);
		expect(markers).toContain(freshAttemptMarker(OLD_PR_URL));
		expect(markers).not.toContain(
			implementationDeliveryMarker(
				deliveryIdentity(['implementation', deps.project.repo, '19', 'issue-19']),
			),
		);
	});

	it('posts the notice once, however many attempts the fresh start takes', async () => {
		const deps = freshDeps();
		deps.pm.findComment.mockImplementation((async (_id: string, marker: string) =>
			marker === freshAttemptMarker(OLD_PR_URL) ? 'notice-1' : undefined) as never);

		await runImplementationPhase(deps);

		expect(commentBodies(deps).some((body) => body.includes('fresh attempt'))).toBe(false);
	});

	// The remote-tracking ref still reads the deleted branch's last head, since no
	// fetch prunes it; only the remote itself knows the branch is gone.
	it('pushes ordinarily and says the branch was gone when origin no longer has it', async () => {
		vi.mocked(lsRemoteBranchHead).mockResolvedValue(null);
		const deps = freshDeps();

		await runImplementationPhase(deps);

		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(WORKTREE_PATH, 'issue-19', DELIVERED_SHA);
		expect(JSON.parse(progressFileContents ?? '{}').replacingSha).toBeUndefined();
		expect(commentBodies(deps)[0]).toContain('was absent on origin');
		expect(commentBodies(deps)[0]).not.toContain(STALE_TRACKING_SHA);
	});

	it('falls back to the remote-tracking ref when origin cannot be asked', async () => {
		vi.mocked(lsRemoteBranchHead).mockRejectedValue(new Error('could not read from remote'));
		const deps = freshDeps();

		await runImplementationPhase(deps);

		expect(resolveCommitSha).toHaveBeenCalledWith(WORKTREE_PATH, 'refs/remotes/origin/issue-19');
		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(
			WORKTREE_PATH,
			'issue-19',
			DELIVERED_SHA,
			STALE_TRACKING_SHA,
		);
	});

	it('still runs the attempt when the card refuses the notice', async () => {
		const deps = freshDeps();
		deps.pm.addComment.mockRejectedValueOnce(new Error('board unavailable'));

		await expect(runImplementationPhase(deps)).resolves.toMatchObject({ prUrl: PR_URL });
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
	});

	it('adopts a delivered pull request that is still open, with no reset and no notice', async () => {
		const deps = freshDeps();
		deps.delivery.findPullRequest.mockResolvedValue({ number: 42, url: OLD_PR_URL });

		const result = await runImplementationPhase(deps);

		expect(result.prUrl).toBe(OLD_PR_URL);
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.delivery.findPullRequest).toHaveBeenCalledTimes(1);
		expect(deps.worktrees.provision).toHaveBeenCalledWith('19', {
			branch: 'issue-19',
			runId: undefined,
		});
		expect(commentBodies(deps).some((body) => body.includes('fresh attempt'))).toBe(false);
	});

	it('resumes the branch as before when no pull request was ever delivered', async () => {
		const deps = freshDeps();

		await runImplementationPhase({
			...deps,
			deliveredPullRequestUrl: undefined,
			resumeExistingBranch: true,
		});

		expect(deps.worktrees.reuse).toHaveBeenCalledWith('19', 'issue-19', false);
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(lsRemoteBranchHead).not.toHaveBeenCalled();
		expect(resolveCommitSha).not.toHaveBeenCalled();
		expect(vi.mocked(commitPreparedTree).mock.calls[0]?.[1]).toBe(
			'19 Old subject from the abandoned PR',
		);
		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(WORKTREE_PATH, 'issue-19', DELIVERED_SHA);
	});

	it('resumes its own deferred delivery in place, under the lease it recorded', async () => {
		progressFileContents = JSON.stringify({
			deliveryId: 'placeholder',
			branch: 'issue-19',
			commitSubject: '19 Add the starting page of the SWARM test bed',
			replacingSha: 'recorded0000000000000000000000000000000',
			commitSha: DELIVERED_SHA,
			pushed: false,
			followUpEnqueued: false,
		});
		const deps = freshDeps();
		// The sidecar is keyed by the delivery id; take the phase's own.
		const progress = JSON.parse(progressFileContents);
		progress.deliveryId = deliveryIdentity(['implementation', deps.project.repo, '19', 'issue-19']);
		progressFileContents = JSON.stringify(progress);

		await runImplementationPhase({ ...deps, resumeDelivery: true });

		expect(deps.worktrees.reuse).toHaveBeenCalled();
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.delivery.pushBranch).toHaveBeenCalledWith(
			WORKTREE_PATH,
			'issue-19',
			DELIVERED_SHA,
			'recorded0000000000000000000000000000000',
		);
		expect(commentBodies(deps).some((body) => body.includes('fresh attempt'))).toBe(false);
	});
});

describe('freshAttemptCommentBody', () => {
	it('names the abandoned pull request, the base, the branch and its old head', () => {
		const body = freshAttemptCommentBody({
			abandonedPullRequestUrl: 'https://github.com/o/r/pull/7',
			baseBranch: 'main',
			branch: 'issue-7',
			abandonedHead: 'deadbeef',
		});
		expect(body).toContain(
			'The previous pull request (https://github.com/o/r/pull/7) is no longer open, so this is a fresh attempt from `main`. Task branch `issue-7` was reset; its previous head was `deadbeef`.',
		);
		expect(body).toContain(freshAttemptMarker('https://github.com/o/r/pull/7'));
	});
});

describe('runImplementationPhase — pull request description (issue #1277)', () => {
	beforeEach(() => {
		handoffFileExists = true;
		handoffFileContents = HANDOFF;
		blockedReasonFileExists = false;
		checkpointFileExists = false;
		progressFileContents = undefined;
	});

	function createdBody(deps: ReturnType<typeof makeDeps>): unknown {
		const calls = deps.delivery.createPullRequest.mock.calls as unknown as Array<
			[{ body: string }]
		>;
		return calls[0]?.[0].body;
	}

	it('ends a GitHub issue’s pull request with the line that closes it', async () => {
		const deps = makeDeps();
		deps.project = createMockProjectConfig({ scm: 'github' });

		await runImplementationPhase(deps);

		expect(createdBody(deps)).toBe('Adds the implementation phase.\n\nCloses: #10');
	});

	it('links a Jira card on Azure DevOps rather than writing GitHub’s closing syntax', async () => {
		const deps = makeDeps();
		deps.project = createMockProjectConfig({
			scm: 'azure-devops',
			repo: 'core3pl/KV-TMS/ai-sdlc',
		});
		deps.workItem = createMockWorkItem({
			id: 'PVTI_vt',
			title: 'Add robots.txt',
			url: 'https://core3.atlassian.net/browse/VT-1557',
			taskRef: undefined,
			taskRepository: undefined,
			key: 'VT-1557',
		});

		await runImplementationPhase({ ...deps, taskId: 'VT-1557' });

		const body = createdBody(deps);
		expect(body).toBe(
			'Adds the implementation phase.\n\nWork item: [VT-1557](https://core3.atlassian.net/browse/VT-1557)',
		);
		expect(body).not.toContain('Closes');
	});

	it('hands an over-long summary to Azure DevOps with the work-item line still last', async () => {
		const deps = makeDeps();
		deps.project = createMockProjectConfig({
			scm: 'azure-devops',
			repo: 'core3pl/KV-TMS/ai-sdlc',
		});
		deps.workItem = createMockWorkItem({
			id: 'PVTI_vt',
			url: 'https://core3.atlassian.net/browse/VT-1557',
			taskRef: undefined,
			taskRepository: undefined,
			key: 'VT-1557',
		});
		const summary = `## Summary\n\n${'x'.repeat(4500)}`;
		handoffFileContents = JSON.stringify({ ...JSON.parse(HANDOFF), summary });

		await runImplementationPhase({ ...deps, taskId: 'VT-1557' });

		// The Azure adapter truncates the prose before this line (writes.test.ts), so
		// the composed body must keep it as its own final paragraph.
		expect(createdBody(deps)).toBe(
			`${summary}\n\nWork item: [VT-1557](https://core3.atlassian.net/browse/VT-1557)`,
		);
	});

	// Issue #1321: the structure is SWARM's own; a project adjusts the description
	// through its Custom prompt, which follows the structure in the prompt.
	it('hands the agent the built-in structure, with the Custom prompt after it', async () => {
		const deps = makeDeps();

		await runImplementationPhase({
			...deps,
			customPrompt: 'Write the pull request description in Polish.',
		});

		const prompt = deps.runAgent.mock.calls[0]?.[0].args?.[0] ?? '';
		expect(prompt).toContain(PULL_REQUEST_DESCRIPTION_STRUCTURE);
		expect(prompt.indexOf('Write the pull request description in Polish.')).toBeGreaterThan(
			prompt.indexOf('--- END PULL REQUEST DESCRIPTION ---'),
		);
	});
});

describe('buildImplementationPrompt', () => {
	const context = {
		repo: 'SmartTechBrewery/swarm',
		taskId: '19',
		branch: 'issue-19',
		baseBranch: 'main',
	};

	it('instructs implementing, committing, pushing, opening a PR that closes the issue, and recording the URL', () => {
		const prompt = buildImplementationPrompt(
			createMockWorkItem({ title: 'T', description: 'D' }),
			context,
		);
		expect(prompt).toContain(HANDOFF_FILENAMES.implementation);
		expect(prompt).toContain(BLOCKED_REASON_FILENAME);
		// SWARM appends the work-item line itself (issue #1277).
		expect(prompt).not.toContain('Closes #19');
		expect(prompt).toContain('git push -u origin issue-19');
		expect(prompt).toContain('gh pr create');
		expect(prompt).toContain('main');
		expect(prompt).toContain('T');
		expect(prompt).toContain('D');
	});

	// Issue #1277: `summary` is the pull request description, in SWARM's structure.
	it('asks for the summary as the built-in description structure, with every section', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem(), context);
		expect(prompt).toContain('--- PULL REQUEST DESCRIPTION ---');
		expect(prompt).toContain(PULL_REQUEST_DESCRIPTION_STRUCTURE);
		for (const heading of ['## Changes', '## Why this way', '## Verification', '## Out of scope']) {
			expect(prompt).toContain(heading);
		}
		expect(prompt).toContain('Every section is mandatory');
		expect(prompt).toContain('`verification` array');
		expect(prompt).not.toContain('PR-ready text');
	});

	// Issue #1321: the structure is English, and the language — headings included —
	// is whatever the project's instructions ask for, which come after it.
	it('takes the language from the project instructions, which follow the structure', () => {
		const prompt = buildImplementationPrompt(
			createMockWorkItem(),
			context,
			'Prefer small commits.',
		);
		expect(prompt).toContain(
			"Write the whole description, headings included, in the language the project's\n  instructions ask for, and in English when they do not.",
		);
		expect(prompt).not.toContain('Write in the language of the structure');
		const template = prompt.indexOf('--- PULL REQUEST DESCRIPTION ---');
		const instructions = prompt.indexOf('--- PROJECT INSTRUCTIONS ---');
		expect(template).toBeGreaterThan(-1);
		expect(instructions).toBeGreaterThan(template);
		expect(prompt.slice(instructions)).toContain('Prefer small commits.');
	});

	// Issue #1242: SWARM renders the commit subject; the agent supplies its parts only.
	it('asks for a summary and a work type rather than a formatted commit subject', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem(), context);
		expect(prompt).toContain('subject (a one-line summary of the change in the imperative mood');
		expect(prompt).toContain('workType (exactly one of feat, fix,');
		expect(prompt).not.toContain('commitSubject');
		expect(prompt).not.toContain('conventional-commit subject');
	});

	it('sizes the summary to what the repository’s pattern leaves of its limit', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem(), {
			...context,
			taskId: 'VT-1538',
			commitSubjectNaming: { commitSubjectPattern: '{issue_key} {Subject}' },
		});
		// 72 minus "VT-1538 " (8 characters).
		expect(prompt).toContain('at most 64 characters');
	});

	it('tells the agent to read the linked issue and its posted plan first', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem(), context);
		expect(prompt).toContain('gh issue view 19');
	});

	it('specifies non-interactive gh pr create flags and keeps the PR-URL file uncommitted', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem(), context);
		expect(prompt).toContain('--base main');
		expect(prompt).toContain('--head issue-19');
		expect(prompt).toMatch(/Do NOT `git add`\/commit/);
		expect(prompt).toContain('Do NOT invoke the `solve-issue` skill');
		expect(prompt).toContain('After step 7, STOP immediately and exit');
		expect(prompt).toContain('Do not wait for a review');
	});

	it('defines a focused completion bar instead of demanding speculative coverage', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem(), context);
		expect(prompt).toContain('Definition of enough');
		expect(prompt).toContain('smallest durable change');
		expect(prompt).toContain('Do not add speculative features, broad refactors');
		expect(prompt).toContain('focused tests for changed stable behavior');
	});

	it('falls back to a placeholder when the work item has no description', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem({ description: '' }), context);
		expect(prompt).toContain('(no description provided)');
	});

	it('carries the GH identity guard so the implementer persona token is not overridden', () => {
		const prompt = buildImplementationPrompt(createMockWorkItem(), context);
		expect(prompt).toContain('GH_TOKEN');
		expect(prompt).toContain('gh auth switch');
	});

	it('describes the worktree as the current working directory when no path is named', () => {
		// Claude/Codex inherit `cwd`, so the default phrasing stays true and no
		// absolute path is named (issue #226).
		const prompt = buildImplementationPrompt(createMockWorkItem(), context);
		expect(prompt).toContain('worktree whose root is your current working directory');
	});

	it('names the exact absolute worktree path and requires all writes there when one is given', () => {
		// Antigravity's `agy --print` runs from its own scratch dir, not `cwd`
		// (issue #226): the prompt must name the worktree path and point every edit
		// and hand-off file at it, so SWARM's delivery validation finds the hand-off.
		const worktreePath = '/Users/dev/swarm/swarm/.swarm-workspaces/task-19';
		const prompt = buildImplementationPrompt(createMockWorkItem(), { ...context, worktreePath });
		expect(prompt).toContain(`worktree at the absolute path ${worktreePath}`);
		expect(prompt).toContain(`inside\n${worktreePath}. SWARM only reads files from there.`);
		expect(prompt).toContain(HANDOFF_FILENAMES.implementation);
		expect(prompt).toContain(BLOCKED_REASON_FILENAME);
		// The "current working directory" claim would be false there, so it's dropped.
		expect(prompt).not.toContain('worktree whose root is your current working directory');
	});
});

describe('implementationCommentBody', () => {
	it('wraps the PR URL with a header and, by default, an already-moved note', () => {
		const body = implementationCommentBody('https://github.com/SmartTechBrewery/swarm/pull/99');
		expect(body).toContain('Implementation complete');
		expect(body).toContain('https://github.com/SmartTechBrewery/swarm/pull/99');
		expect(body).toContain('In review');
		expect(body).toMatch(/has moved to/);
	});

	it('reports that the item remains in progress when Review is disabled', () => {
		const body = implementationCommentBody(
			'https://github.com/SmartTechBrewery/swarm/pull/99',
			false,
		);
		expect(body).toContain('Automated Review is disabled');
		expect(body).toContain('remains **In progress**');
	});

	it('is recognizable as SWARM-generated in both variants (issue #443)', () => {
		// Comment loop prevention keys on this marker, so an unmarked body would come
		// back through the webhook as human input.
		expect(isSwarmGeneratedBody(implementationCommentBody('https://x/pull/9'))).toBe(true);
		expect(isSwarmGeneratedBody(implementationCommentBody('https://x/pull/9', false))).toBe(true);
	});
});
