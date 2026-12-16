import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// A checkpoint continuation's gate verdict. The gate itself (validation, lease
// release, blocked reasons) is covered in `resume.test.ts` against real fixtures;
// here it is stubbed so this file can assert what the *phase* does with it.
const { acquireResumableWorktreeMock } = vi.hoisted(() => ({
	acquireResumableWorktreeMock: vi.fn(),
}));
vi.mock('@/pipeline/resume.js', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@/pipeline/resume.js')>();
	// Delegates by default, so every existing test keeps the real acquisition path.
	acquireResumableWorktreeMock.mockImplementation(actual.acquireResumableWorktree);
	return { ...actual, acquireResumableWorktree: acquireResumableWorktreeMock };
});

import type { AgentCliResult, RunAgentCliOptions } from '@/harness/agent-cli.js';
import { logger } from '@/lib/logger.js';
import type { Checkpoint } from '@/pipeline/checkpoint.js';
import type { FollowUpReviewInput } from '@/pipeline/follow-up-review.js';
import {
	buildRespondToReviewPrompt,
	RESPOND_OUTCOME_FILENAME,
	resolvePushedHeadSha,
	runRespondToReviewPhase,
} from '@/pipeline/respond-to-review.js';
import {
	DeliveryDeferredError,
	DeliveryDivergedError,
	type DeliveryProgress,
	type ScmDeliveryProvider,
	UnretryableDeliveryError,
} from '@/scm/delivery.js';
import {
	PULL_REQUEST_CONTEXT_FILENAME,
	ScmReadUnsupportedError,
} from '@/scm/pull-request-context.js';
import type { GitWorktreeManager, WorktreeHandle } from '@/worker/git-worktree-manager.js';
import {
	BranchSyncUnavailableError,
	CommitUnavailableError,
} from '@/worktree/commit-availability.js';
import {
	createMockProjectConfig,
	createMockPullRequestContext,
	createMockPullRequestReview,
	createMockWorkItem,
} from '../../helpers/factories.js';

const PR_BRANCH = 'issue-21';

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const testGitEnvironment = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

function fixtureGit(path: string, ...args: string[]): string {
	return execFileSync('git', args, { cwd: path, env: testGitEnvironment, encoding: 'utf8' });
}

/**
 * A minimal real git repo on the PR branch, with a real `origin` behind it —
 * deterministic delivery's `commitPreparedTree` shells out to `git`
 * (`src/scm/delivery.ts`), and since issue #850 the phase also asks git whether the
 * checkout still holds the dispatched head and whether `origin/<branch>` can still
 * be fast-forwarded, so a bare repo with no remote would only ever exercise those
 * two checks' fail-open paths. Returns the commit the branch is at: the head a
 * dispatch for this PR would be pinned to.
 */
function initGitRepo(path: string): string {
	const origin = mkdtempSync(join(tmpdir(), 'swarm-respond-review-origin-'));
	roots.push(origin);
	execFileSync('git', ['init', '--bare', '-q', '-b', PR_BRANCH, origin], {
		env: testGitEnvironment,
	});
	const git = (...args: string[]) => fixtureGit(path, ...args);
	git('init', '-q', '-b', PR_BRANCH);
	git('config', 'user.email', 'test@example.com');
	git('config', 'user.name', 'Test');
	git('remote', 'add', 'origin', origin);
	writeFileSync(join(path, 'README.md'), 'initial\n');
	git('add', '.');
	git('commit', '-q', '--no-verify', '-m', 'initial commit');
	git('push', '-q', 'origin', PR_BRANCH);
	writeFileSync(join(path, 'fix.txt'), 'addressed the review\n');
	return git('rev-parse', 'HEAD').trim();
}

/** Commit `content` on the checked-out branch, advancing its head past the dispatch. */
function commitOnBranch(path: string, name: string, content: string): string {
	writeFileSync(join(path, name), content);
	fixtureGit(path, 'add', name);
	fixtureGit(path, 'commit', '-q', '--no-verify', '-m', content);
	return fixtureGit(path, 'rev-parse', 'HEAD').trim();
}

/**
 * A commit this checkout holds but its branch does not contain — what is left of a
 * reviewed head after the branch was rebased or force-pushed over it.
 */
function commitOffBranch(path: string): string {
	fixtureGit(path, 'checkout', '-q', '--detach');
	const sha = commitOnBranch(path, 'rewritten.txt', 'rewritten out of the branch\n');
	fixtureGit(path, 'checkout', '-q', PR_BRANCH);
	return sha;
}

/** A commit pushed to `origin/<branch>` that this checkout does not have — a human co-pushing. */
function coPushToOrigin(path: string): string {
	fixtureGit(path, 'checkout', '-q', '--detach');
	const sha = commitOnBranch(path, 'co-push.txt', 'pushed by a human mid-run\n');
	fixtureGit(path, 'push', '-q', 'origin', `${sha}:refs/heads/${PR_BRANCH}`);
	fixtureGit(path, 'checkout', '-q', PR_BRANCH);
	return sha;
}

/** The hand-off a response run leaves behind; `overrides` merge over a `fixed` default. */
function responseHandoff(overrides: Record<string, unknown> = {}) {
	return {
		outcome: 'fixed',
		body: 'Addressed the review point by point.',
		commitSubject: 'fix: address review feedback',
		verification: [{ command: 'npm test', outcome: 'passed' }],
		...overrides,
	};
}

/**
 * The hand-off for any of the three outcomes: only `fixed` carries a commit, so
 * the other two must report neither a subject nor verification.
 */
function nonFixedHandoff(outcome: string) {
	return outcome === 'fixed'
		? responseHandoff()
		: responseHandoff({ outcome, commitSubject: undefined, verification: [] });
}

function writeHandoff(path: string, contents: unknown): void {
	writeFileSync(
		join(path, RESPOND_OUTCOME_FILENAME),
		typeof contents === 'string' ? contents : JSON.stringify(contents),
	);
}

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

/** What an involuntarily stopped run of this phase left behind. */
const CONTINUATION: Checkpoint = {
	phase: 'respond-to-review',
	completed: ['Read the review and fixed the first finding'],
	remaining: ['Address the second finding', 'Re-run the focused tests'],
	decisions: [],
	workingTree: { modified: ['src/pipeline/review.ts'], added: [], deleted: [] },
};

function makeDeps() {
	const path = mkdtempSync(join(tmpdir(), 'swarm-respond-review-'));
	roots.push(path);
	const headSha = initGitRepo(path);
	writeHandoff(path, responseHandoff());
	// The PR's existing task branch — not detached, SWARM pushes fixes here.
	const handle: WorktreeHandle = {
		taskId: 'respond-21',
		path,
		branch: PR_BRANCH,
		detached: false,
	};
	const worktrees = {
		provision: vi.fn(async () => handle),
		worktreePath: vi.fn(() => handle.path),
		cleanup: vi.fn(async () => {}),
	};
	return {
		path,
		project: createMockProjectConfig(),
		prNumber: '99',
		prBranch: PR_BRANCH,
		reviewId: '4242',
		// The head the reviewed dispatch is pinned to: this checkout's own tip.
		headSha,
		taskId: 'respond-21',
		worktrees: worktrees as unknown as GitWorktreeManager,
		runAgent: vi.fn<(opts: RunAgentCliOptions) => Promise<AgentCliResult>>(async () =>
			agentResult(),
		),
		graft: vi.fn(() => []),
		getToken: vi.fn(async () => 'implementer-token'),
		// SWARM pushes the fix and posts the reply; production resolves the project's
		// own registered provider here.
		delivery: {
			commitIdentity: { name: 'implementer', email: 'implementer@users.noreply.github.com' },
			findPullRequest: vi.fn(async () => undefined),
			createPullRequest: vi.fn(async () => ({ number: 99, url: 'https://x/pull/99' })),
			pushBranch: vi.fn(async (_cwd: string, _branch: string, _expectedSha: string) => {}),
			submitReview: vi.fn(async () => 0),
			readPullRequestContext: vi.fn(async () => createMockPullRequestContext()),
			readReview: vi.fn(async () => createMockPullRequestReview()),
			postComment: vi.fn(
				async (_input: { prNumber: number; body: string; deliveryId: string }) => 7,
			),
		} satisfies ScmDeliveryProvider,
		// The follow-up Review a pushed fix owes (issue #241). Injected so no test
		// reaches the real dispatch-row write and queue enqueue.
		scheduleFollowUpReview: vi.fn<(input: FollowUpReviewInput) => Promise<void>>(
			async () => undefined,
		),
	};
}

describe('runRespondToReviewPhase', () => {
	it('provisions a worktree on the PR branch, runs Claude Code as the implementer, and delivers the response', async () => {
		const deps = makeDeps();
		const result = await runRespondToReviewPhase(deps);

		// Implementer credentials, same reason as Implementation/Review.
		expect(deps.getToken).toHaveBeenCalledWith(deps.project, 'implementer');

		// The existing task branch, not a fresh cut and not detached — SWARM commits
		// and pushes to the PR from here.
		expect(deps.worktrees.provision).toHaveBeenCalledWith('respond-21', {
			createBranch: false,
			branch: PR_BRANCH,
		});

		// Claude Code runs with the worktree as CWD, the respond prompt, and the
		// implementer token in GH_TOKEN so its gh reads act as that persona rather
		// than the worker host's own gh auth login.
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.cli).toBe('claude');
		expect(runArgs.cwd).toBe(deps.path);
		expect(runArgs.args?.[0]).toContain(PULL_REQUEST_CONTEXT_FILENAME);
		expect(runArgs.args?.[0]).toContain('review 4242');
		// …plus the task's deterministic resource name (issue #1484).
		expect(runArgs.env).toEqual({
			GH_TOKEN: 'implementer-token',
			SWARM_RESOURCE_NAME: 'swarm-swarm-respond-21',
		});

		// Env is grafted into the worktree before the agent runs.
		expect(deps.graft).toHaveBeenCalledWith(deps.project.repoRoot, deps.path);

		// SWARM — not the agent — pushes the fix commit and posts the reply.
		expect(deps.delivery.pushBranch).toHaveBeenCalledTimes(1);
		expect(deps.delivery.pushBranch.mock.calls[0][1]).toBe(PR_BRANCH);
		expect(deps.delivery.postComment).toHaveBeenCalledTimes(1);
		expect(deps.delivery.postComment.mock.calls[0][0]).toMatchObject({
			prNumber: 99,
			body: 'Addressed the review point by point.',
		});

		// Worktree is always cleaned up.
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');

		expect(result.outcome).toBe('fixed');
		expect(result.agent.exitCode).toBe(0);
	});

	describe('reading the review through SWARM (issue #1240)', () => {
		it('reads the pull request and the review before the agent runs and writes both for it', async () => {
			const deps = makeDeps();
			await runRespondToReviewPhase(deps);

			expect(deps.delivery.readPullRequestContext).toHaveBeenCalledWith(99);
			expect(deps.delivery.readReview).toHaveBeenCalledWith(99, '4242');
			const agentAt = deps.runAgent.mock.invocationCallOrder[0];
			expect(deps.delivery.readPullRequestContext.mock.invocationCallOrder[0]).toBeLessThan(
				agentAt,
			);
			expect(deps.delivery.readReview.mock.invocationCallOrder[0]).toBeLessThan(agentAt);

			const written = readFileSync(join(deps.path, PULL_REQUEST_CONTEXT_FILENAME), 'utf8');
			expect(written).toContain('# Pull request #99: Add the widget');
			expect(written).toContain('## Review being answered');
			expect(written).toContain('- Review id: 4242');
			expect(written).toContain('#### src/widget.ts:12 · swarm-reviewer');
		});

		it.each([
			['a plain read error', new Error('HTTP 404 Not Found')],
			[
				'an unsupported provider',
				new ScmReadUnsupportedError('reading a pull request review is not yet supported on GitLab'),
			],
		])('fails the run naming the review, PR, repository and provider on %s', async (_label, error) => {
			const deps = { ...makeDeps(), project: createMockProjectConfig({ scm: 'gitlab' }) };
			deps.delivery.readReview.mockRejectedValueOnce(error);

			const run = runRespondToReviewPhase(deps);
			await expect(run).rejects.toThrow(
				`Respond-to-review could not read review 4242 on pull request #99 in ${deps.project.repo} from SCM provider 'gitlab': ${error.message}`,
			);
			await expect(run).rejects.not.toBeInstanceOf(DeliveryDeferredError);
			expect(deps.runAgent).not.toHaveBeenCalled();
			expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
			expect(deps.delivery.postComment).not.toHaveBeenCalled();
			expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
		});
	});

	it('continues from a checkpoint on a fresh session, on a different CLI (issue #502)', async () => {
		const deps = makeDeps();
		acquireResumableWorktreeMock.mockResolvedValueOnce({
			handle: { taskId: 'respond-21', path: deps.path, branch: PR_BRANCH, detached: false },
			resumed: false,
			deliveryResumed: false,
			checkpoint: CONTINUATION,
		});

		await runRespondToReviewPhase({
			...deps,
			// The stopped run captured 'prior-21' on claude; this continuation carries
			// no session, so it may run on any engine.
			cli: 'codex',
			sessionId: 'fresh-21',
			resumeSessionId: 'prior-21',
			recoveryMode: 'checkpoint',
		});

		// The mode and this phase's own name reached the recovery gate.
		expect(acquireResumableWorktreeMock).toHaveBeenCalledWith(
			expect.anything(),
			'respond-21',
			'respond-to-review',
			PR_BRANCH,
			false,
			'prior-21',
			expect.any(Function),
			false,
			'checkpoint',
			// The run id the start-over warning names when a continuation is lost
			// (issue #591); this case has none.
			undefined,
		);

		const runArgs = deps.runAgent.mock.calls[0][0];
		// A fresh session and no resume id, despite `resumeSessionId` being known.
		expect(runArgs.sessionId).toBe('fresh-21');
		expect(runArgs.resumeSessionId).toBeUndefined();
		// The prompt carries the recorded remainder instead of the CLI's own context.
		expect(runArgs.args?.[0]).toContain('--- CONTINUING FROM A CHECKPOINT ---');
		expect(runArgs.args?.[0]).toContain('Address the second finding');
		expect(runArgs.args?.[0]).toContain('Complete only the remainder');
	});

	it('forwards timeoutMs, signal, and maxOutputBytes to the agent runner', async () => {
		const deps = makeDeps();
		const signal = new AbortController().signal;
		await runRespondToReviewPhase({ ...deps, timeoutMs: 60_000, signal });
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
		await runRespondToReviewPhase(deps);
		expect(order).toEqual(['graft', 'agent']);
	});

	it('cleans up the worktree and never runs the agent when graft throws', async () => {
		const deps = makeDeps();
		deps.graft = vi.fn(() => {
			throw new Error('graft failed: node_modules missing');
		});
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(/graft failed/);
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
	});

	it('does not clean up when provisioning itself fails (nothing to remove)', async () => {
		const deps = makeDeps();
		deps.worktrees.provision = vi.fn(async () => {
			throw new Error("git worktree add failed: invalid reference: 'issue-21'");
		});
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(/invalid reference/);
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('fails before provisioning any worktree when the implementer token is missing', async () => {
		const deps = makeDeps();
		deps.getToken = vi.fn(async () => {
			throw new Error("No GitHub implementer token configured for project 'swarm'");
		});
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(/No GitHub implementer token/);
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('honours a cli override (e.g. antigravity)', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ cli: 'antigravity' }));
		await runRespondToReviewPhase({ ...deps, cli: 'antigravity' });
		expect(deps.runAgent.mock.calls[0][0].cli).toBe('antigravity');
	});

	describe('merge automation is Review-only (issue #235, provider-neutral since issue #253)', () => {
		it.each([
			'fixed',
			'pushed-back',
			'no-findings',
		])('never surfaces mergeOutcome for a %s outcome, even when the setting is on', async (outcome) => {
			const deps = makeDeps();
			deps.project = createMockProjectConfig({
				autoMerge: true,
			});
			writeHandoff(deps.path, nonFixedHandoff(outcome));

			const result = await runRespondToReviewPhase(deps);

			expect(result.outcome).toBe(outcome);
			expect(result).not.toHaveProperty('mergeOutcome');
		});
	});

	it('throws and still cleans up when the agent exits non-zero', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ exitCode: 1 }));
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(/exited with code 1/);
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
	});

	it('notes the timeout in the error when the agent timed out', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ exitCode: null, timedOut: true }));
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(/timed out/);
	});

	it('throws and cleans up when the agent wrote no hand-off', async () => {
		const deps = makeDeps();
		rmSync(join(deps.path, RESPOND_OUTCOME_FILENAME));
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(
			new RegExp(`did not write required hand-off ${RESPOND_OUTCOME_FILENAME}`),
		);
		expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
		expect(deps.delivery.postComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
	});

	// Issue #1401, shape 2: the worker's provisioning fetch failed, the checkout came
	// from stale local refs, and the agent stopped at its mandated `git pull` without
	// writing a hand-off. That is this machine failing to reach origin.
	it('reports a missing hand-off after a failed provision fetch as this worker failing to reach origin', async () => {
		const deps = makeDeps();
		rmSync(join(deps.path, RESPOND_OUTCOME_FILENAME));
		const fetchError =
			'ssh: Could not resolve hostname github-personal: nodename nor servname provided, or not known';
		Object.assign(deps.worktrees, { provisionFetchError: fetchError });

		const err = await runRespondToReviewPhase(deps).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(BranchSyncUnavailableError);
		expect(err).toBeInstanceOf(CommitUnavailableError);
		const message = (err as Error).message;
		expect(message).toContain(fetchError);
		expect(message).toContain(`branch '${PR_BRANCH}'`);
		expect(message).toContain(RESPOND_OUTCOME_FILENAME);
		expect(message).not.toContain('did not write required hand-off');
		expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
	});

	it('still reads a written hand-off when the provision fetch had failed', async () => {
		const deps = makeDeps();
		Object.assign(deps.worktrees, { provisionFetchError: 'Could not resolve host' });
		await expect(runRespondToReviewPhase(deps)).resolves.toMatchObject({ outcome: 'fixed' });
	});

	it('throws and cleans up when the hand-off is not valid JSON', async () => {
		const deps = makeDeps();
		writeHandoff(deps.path, '   \n  ');
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(
			new RegExp(`Invalid hand-off ${RESPOND_OUTCOME_FILENAME}`),
		);
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
	});

	it('throws and cleans up when the outcome is not recognized', async () => {
		const deps = makeDeps();
		writeHandoff(deps.path, responseHandoff({ outcome: 'done!' }));
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(
			new RegExp(`Invalid hand-off ${RESPOND_OUTCOME_FILENAME}`),
		);
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
	});

	// A `fixed` outcome is a promise that a verified change is waiting in the tree.
	// Delivering one that names neither a commit subject nor a passing command would
	// push an unattributed, unverified commit to the PR.
	it.each([
		['no commit subject', { commitSubject: undefined }],
		['no verification', { verification: [] }],
	])('refuses a fixed hand-off with %s', async (_label, override) => {
		const deps = makeDeps();
		writeHandoff(deps.path, responseHandoff(override));
		await expect(runRespondToReviewPhase(deps)).rejects.toThrow(
			/fixed requires commitSubject and verification/,
		);
		expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
	});

	// Issue #1242: every commit SWARM makes for a task carries the one subject
	// Implementation decided for it.
	describe('the fix commit’s subject (issue #1242)', () => {
		const headSubject = (path: string) => fixtureGit(path, 'log', '-1', '--format=%s').trim();

		it('commits with the subject Implementation stored for the task', async () => {
			const deps = makeDeps();

			await runRespondToReviewPhase({ ...deps, commitSubject: 'VT-1538 Add the starting page' });

			expect(headSubject(deps.path)).toBe('VT-1538 Add the starting page');
		});

		it('needs no subject of the agent’s own when one is stored', async () => {
			const deps = makeDeps();
			writeHandoff(deps.path, responseHandoff({ commitSubject: undefined }));

			const result = await runRespondToReviewPhase({ ...deps, commitSubject: '21 Add the page' });

			expect(result.outcome).toBe('fixed');
			expect(headSubject(deps.path)).toBe('21 Add the page');
		});

		it('renders the agent’s subject through the repository’s pattern when none is stored', async () => {
			const deps = makeDeps();

			await runRespondToReviewPhase({
				...deps,
				project: createMockProjectConfig({ commitSubjectPattern: '{issue_key} {Subject}' }),
			});

			expect(headSubject(deps.path)).toBe('21 Address review feedback');
		});
	});

	it.each([
		'fixed',
		'pushed-back',
		'no-findings',
	])('returns the %j outcome the hand-off carries and posts its reply', async (outcome) => {
		const deps = makeDeps();
		writeHandoff(deps.path, nonFixedHandoff(outcome));

		const result = await runRespondToReviewPhase(deps);

		expect(result.outcome).toBe(outcome);
		// Only a fix has anything to push; the reply is posted either way.
		expect(deps.delivery.pushBranch).toHaveBeenCalledTimes(outcome === 'fixed' ? 1 : 0);
		expect(deps.delivery.postComment).toHaveBeenCalledTimes(1);
	});

	/**
	 * A branch that moved under the response (issue #850). Phase 1/2's PR-scoped hold
	 * is what prevents the concurrency; these cover what the hold cannot — a fail-open
	 * hold read, a human pushing mid-run, or a rewritten branch — so they run against
	 * the fixture's real git repository and its real `origin`.
	 */
	describe('a branch that moved under the response (issue #850)', () => {
		let warn: ReturnType<typeof vi.spyOn>;

		beforeEach(() => {
			warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
		});

		afterEach(() => {
			warn.mockRestore();
		});

		/** The warnings this phase logs about a head that moved, and nothing else. */
		function movedHeadWarnings(): unknown[][] {
			return warn.mock.calls.filter(([message]) =>
				/advanced past the reviewed head/.test(String(message)),
			);
		}

		it('says nothing and changes nothing when the checkout still holds the reviewed head', async () => {
			const deps = makeDeps();

			const result = await runRespondToReviewPhase(deps);

			expect(result.outcome).toBe('fixed');
			expect(movedHeadWarnings()).toHaveLength(0);
			expect(deps.delivery.pushBranch).toHaveBeenCalledTimes(1);
		});

		// Exactly what phase 1/2's hold produces when it wakes a response behind a
		// Resolve-conflicts merge: the response belongs on the newer tip.
		it('warns with both SHAs and responds on the newer tip when the branch advanced', async () => {
			const deps = makeDeps();
			const advanced = commitOnBranch(deps.path, 'merged.txt', 'a merge landed while we waited\n');

			const result = await runRespondToReviewPhase(deps);

			expect(result.outcome).toBe('fixed');
			expect(movedHeadWarnings()).toHaveLength(1);
			expect(movedHeadWarnings()[0][1]).toMatchObject({
				prBranch: PR_BRANCH,
				reviewedHeadSha: deps.headSha,
				checkoutHead: advanced,
			});
			expect(deps.runAgent).toHaveBeenCalledTimes(1);
			expect(deps.delivery.pushBranch).toHaveBeenCalledTimes(1);
		});

		// The reviewed commit was rewritten out of the branch, so nothing the agent could
		// write against this checkout answers the review that dispatched it — whether the
		// commit is merely off the branch or has been collected entirely.
		const rewritten: [string, (path: string) => string][] = [
			['the reviewed commit is off the branch', (path) => commitOffBranch(path)],
			['the reviewed commit is gone entirely', () => 'f'.repeat(40)],
		];

		it.each(
			rewritten,
		)('fails terminally before the agent runs when %s', async (_label, reviewedHead) => {
			const deps = makeDeps();
			const headSha = reviewedHead(deps.path);

			const error = await runRespondToReviewPhase({ ...deps, headSha }).catch((e) => e);

			expect(error).toBeInstanceOf(UnretryableDeliveryError);
			// Not a deferral: there is no delivery progress to resume, and a retry would
			// re-validate identical state (issue #839).
			expect(error).not.toBeInstanceOf(DeliveryDeferredError);
			expect(error.message).toContain(PR_BRANCH);
			expect(error.message).toContain(headSha);
			expect(error.message).toContain(deps.headSha);
			// Before a single agent token is spent.
			expect(deps.runAgent).not.toHaveBeenCalled();
			expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
			expect(deps.worktrees.cleanup).toHaveBeenCalledWith('respond-21');
		});

		// An unresolvable dispatched ref proves nothing about the branch, so the check
		// stands aside and the agent still answers the review.
		it('runs the agent anyway when the reviewed head is not a resolvable ref', async () => {
			const deps = makeDeps();

			const result = await runRespondToReviewPhase({ ...deps, headSha: 'not-a-sha' });

			expect(result.outcome).toBe('fixed');
			expect(deps.runAgent).toHaveBeenCalledTimes(1);
			expect(movedHeadWarnings()).toHaveLength(0);
		});

		it('refuses to commit at all once origin has moved past the checkout', async () => {
			const deps = makeDeps();
			const coPushed = coPushToOrigin(deps.path);

			const error = await runRespondToReviewPhase(deps).catch((e) => e);

			expect(error).toBeInstanceOf(DeliveryDivergedError);
			expect(error).not.toBeInstanceOf(DeliveryDeferredError);
			expect(error.message).toContain(coPushed);
			// The refusal replaces the doomed commit rather than following it: nothing was
			// committed on top of the stale checkout, and nothing was pushed.
			expect(fixtureGit(deps.path, 'rev-parse', 'HEAD').trim()).toBe(deps.headSha);
			expect(deps.delivery.pushBranch).not.toHaveBeenCalled();
		});

		// A resumed delivery re-runs no agent, and the attempt that prepared the checkout
		// it resumes already asked this question.
		it('skips the pre-agent check entirely on a resumed delivery', async () => {
			const deps = makeDeps();
			const headSha = commitOffBranch(deps.path);
			acquireResumableWorktreeMock.mockResolvedValueOnce({
				handle: { taskId: 'respond-21', path: deps.path, branch: PR_BRANCH, detached: false },
				resumed: true,
				deliveryResumed: true,
				checkpoint: undefined,
			});

			const result = await runRespondToReviewPhase({ ...deps, headSha, resumeDelivery: true });

			expect(result.outcome).toBe('fixed');
			expect(deps.runAgent).not.toHaveBeenCalled();
			expect(deps.delivery.pushBranch).toHaveBeenCalledTimes(1);
			// No agent to hand the review to, so nothing is read.
			expect(deps.delivery.readPullRequestContext).not.toHaveBeenCalled();
			expect(deps.delivery.readReview).not.toHaveBeenCalled();
		});

		// A blip must never fail a response that would otherwise have succeeded —
		// `pushDeliveredBranch` stays the backstop for a real divergence.
		it('proceeds when git cannot say where the checkout is', async () => {
			const deps = makeDeps();
			writeHandoff(deps.path, nonFixedHandoff('pushed-back'));
			// An unborn HEAD: `rev-parse HEAD` has no answer to give.
			fixtureGit(deps.path, 'checkout', '-q', '--orphan', 'unborn');

			const result = await runRespondToReviewPhase(deps);

			expect(result.outcome).toBe('pushed-back');
			expect(deps.runAgent).toHaveBeenCalledTimes(1);
			expect(deps.delivery.postComment).toHaveBeenCalledTimes(1);
		});

		it('proceeds when the remote cannot be reached before committing', async () => {
			const deps = makeDeps();
			fixtureGit(deps.path, 'remote', 'remove', 'origin');

			const result = await runRespondToReviewPhase(deps);

			expect(result.outcome).toBe('fixed');
			expect(deps.delivery.pushBranch).toHaveBeenCalledTimes(1);
		});
	});

	describe('board status reports', () => {
		// PR_BRANCH is `issue-21`, and the mock project's branchPrefix is `issue-`,
		// so the phase resolves the backing issue as #21 and matches this card.
		function makePm(
			items: Array<{ id: string; url: string }> = [
				{ id: 'ITEM_21', url: 'https://github.com/SmartTechBrewery/swarm/issues/21' },
			],
		) {
			const workItems = items.map(({ id, url }) => createMockWorkItem({ id, url }));
			return {
				type: 'github-projects' as const,
				getWorkItem: vi.fn(),
				listWorkItems: vi.fn(async () => workItems),
				// The narrow lookup the phase actually calls — the same suffix match the
				// real adapter runs, so a DB-free worker can serve it as one board read.
				findWorkItemByUrlSuffix: vi.fn(async (urlSuffix: string) =>
					workItems.find((item) => item.url.endsWith(urlSuffix)),
				),
				findWorkItemForArtifact: vi.fn(async () => undefined),
				findWorkItemByDescriptionMarker: vi.fn(async () => undefined),
				moveWorkItem: vi.fn(async (_id: string, _status: string) => {}),
				closeWorkItem: vi.fn(async (_id: string) => {}),
				addComment: vi.fn(async () => 'c1'),
				findComment: vi.fn(async () => undefined),
				createWorkItem: vi.fn(async () => createMockWorkItem({ id: 'PVTI_sibling' })),
				updateWorkItem: vi.fn(async () => {}),
				addLabel: vi.fn(async () => {}),
				supportsDependencies: false,
				supportsAssignees: false,
				listBlockers: vi.fn(async () => []),
				listDependents: vi.fn(async () => []),
				addBlockedBy: vi.fn(async () => {}),
				resolveItemRepository: vi.fn(async () => ({ status: 'unrouted' }) as const),
			};
		}

		it('reports In progress before the agent runs and In review after a successful response', async () => {
			const deps = makeDeps();
			const pm = makePm();
			const order: string[] = [];
			pm.moveWorkItem.mockImplementation(async (_id: string, status: string) => {
				order.push(`move:${status}`);
			});
			deps.runAgent = vi.fn(async () => {
				order.push('agent');
				return agentResult();
			});

			const result = await runRespondToReviewPhase({ ...deps, pm });

			expect(pm.moveWorkItem).toHaveBeenNthCalledWith(1, 'ITEM_21', 'inProgress');
			expect(pm.moveWorkItem).toHaveBeenNthCalledWith(2, 'ITEM_21', 'inReview');
			// In progress before the agent, In review after — a real status report.
			expect(order).toEqual(['move:inProgress', 'agent', 'move:inReview']);
			expect(result.movedTo).toBe('inReview');
		});

		it('does not report the In progress pickup for a run already aborted (issue #912)', async () => {
			// The Implementation mirror: a run cancelled before it started must not
			// report itself into the phase's column, where the card would sit with no
			// run behind it (issue #912).
			const deps = makeDeps();
			const pm = makePm();
			const controller = new AbortController();
			controller.abort();

			await runRespondToReviewPhase({ ...deps, pm, signal: controller.signal });

			expect(pm.moveWorkItem).not.toHaveBeenCalledWith('ITEM_21', 'inProgress');
		});

		it('does not report to the board when no pm provider is injected', async () => {
			const deps = makeDeps();
			const result = await runRespondToReviewPhase(deps);
			expect(result.movedTo).toBeUndefined();
		});

		it('skips reports (best-effort) when the board has no item for the PR issue', async () => {
			const deps = makeDeps();
			const pm = makePm([
				{ id: 'ITEM_OTHER', url: 'https://github.com/SmartTechBrewery/swarm/issues/7' },
			]);

			const result = await runRespondToReviewPhase({ ...deps, pm });

			expect(pm.moveWorkItem).not.toHaveBeenCalled();
			expect(result.movedTo).toBeUndefined();
			// The response itself still succeeded.
			expect(result.outcome).toBe('fixed');
		});

		it('never fails the response when a board move throws (best-effort)', async () => {
			const deps = makeDeps();
			const pm = makePm();
			pm.moveWorkItem.mockRejectedValue(new Error('board unreachable'));

			const result = await runRespondToReviewPhase({ ...deps, pm });

			expect(result.outcome).toBe('fixed');
			expect(result.movedTo).toBeUndefined();
			expect(deps.runAgent).toHaveBeenCalledTimes(1);
		});

		it('never fails the response when resolving the card throws (best-effort)', async () => {
			const deps = makeDeps();
			const pm = makePm();
			// The same skip applies whether the provider is the in-process adapter or a
			// DB-free worker's transport delegate answering over the delivery API.
			pm.findWorkItemByUrlSuffix.mockRejectedValue(new Error('graphql 502'));

			const result = await runRespondToReviewPhase({ ...deps, pm });

			expect(result.outcome).toBe('fixed');
			expect(pm.moveWorkItem).not.toHaveBeenCalled();
			expect(result.movedTo).toBeUndefined();
		});

		// The card↔task link is durable and provider-neutral (issue #498): the control
		// plane resolves it from `runs.work_item_id` and injects it, so the phase never
		// has to guess a provider-shaped URL for a board that isn't GitHub Projects.
		it('uses the injected board item id without consulting the URL-suffix lookup', async () => {
			const deps = makeDeps();
			// A board whose cards carry no GitHub URL at all — the URL-suffix fallback
			// could never resolve this card.
			const pm = makePm([{ id: 'ITEM_JIRA', url: 'https://swarm.example.test/browse/PROJ-7' }]);

			const result = await runRespondToReviewPhase({ ...deps, pm, boardItemId: 'ITEM_JIRA' });

			expect(pm.findWorkItemByUrlSuffix).not.toHaveBeenCalled();
			expect(pm.moveWorkItem).toHaveBeenNthCalledWith(1, 'ITEM_JIRA', 'inProgress');
			expect(pm.moveWorkItem).toHaveBeenNthCalledWith(2, 'ITEM_JIRA', 'inReview');
			expect(result.movedTo).toBe('inReview');
		});

		it('falls back to the legacy URL-suffix lookup when no board item id is injected', async () => {
			const deps = makeDeps();
			const pm = makePm();

			const result = await runRespondToReviewPhase({ ...deps, pm, boardItemId: undefined });

			expect(pm.findWorkItemByUrlSuffix).toHaveBeenCalledWith('/issues/21');
			expect(pm.moveWorkItem).toHaveBeenNthCalledWith(1, 'ITEM_21', 'inProgress');
			expect(result.movedTo).toBe('inReview');
		});

		it('gives a board-key task branch no legacy URL-suffix fallback (issue #1226)', async () => {
			// A board key names no SCM issue, so there is no `/issues/<n>` to guess: the
			// card is found through the injected `runs.work_item_id` link alone.
			const deps = makeDeps();
			const pm = makePm();

			const result = await runRespondToReviewPhase({
				...deps,
				prBranch: 'issue-VT-1538',
				pm,
				boardItemId: undefined,
			});

			expect(pm.findWorkItemByUrlSuffix).not.toHaveBeenCalled();
			expect(pm.moveWorkItem).not.toHaveBeenCalled();
			expect(result.outcome).toBe('fixed');
		});

		it('leaves the card at In progress (no In review move) when the agent fails', async () => {
			const deps = makeDeps();
			const pm = makePm();
			deps.runAgent = vi.fn(async () => agentResult({ exitCode: 1 }));

			await expect(runRespondToReviewPhase({ ...deps, pm })).rejects.toThrow(/exited with code 1/);

			// Picked up (In progress) but never returned to In review — mirrors
			// Implementation's leave-in-progress-on-failure behavior.
			expect(pm.moveWorkItem).toHaveBeenCalledExactlyOnceWith('ITEM_21', 'inProgress');
		});
	});
});

describe('buildRespondToReviewPrompt', () => {
	const context = {
		repo: 'SmartTechBrewery/swarm',
		prNumber: '99',
		prBranch: PR_BRANCH,
		reviewId: '4242',
	};

	it('instructs syncing the branch, reading the pinned review, replying point by point, and recording the outcome', () => {
		const prompt = buildRespondToReviewPrompt(context);
		expect(prompt).toContain(`git pull --ff-only origin ${PR_BRANCH}`);
		// Explicit remote/branch on the push — the checkout may have no upstream
		// configured (e.g. a human-created PR branch), so a bare `git push` could fail.
		expect(prompt).toContain(`git push origin ${PR_BRANCH}`);
		// The review is read through SWARM (issue #1240), never through a provider CLI.
		expect(prompt).toContain(PULL_REQUEST_CONTEXT_FILENAME);
		expect(prompt).toContain('Review being answered');
		expect(prompt).toContain('review 4242');
		expect(prompt).not.toContain('gh api');
		expect(prompt).not.toContain('gh pr view');
		expect(prompt).not.toContain('on GitHub');
		expect(prompt).toContain('gh pr comment 99 --repo SmartTechBrewery/swarm');
		expect(prompt).toContain(RESPOND_OUTCOME_FILENAME);
	});

	it('offers both paths — fix the code or push back with rationale — and forbids merging or self-review', () => {
		const prompt = buildRespondToReviewPrompt(context);
		expect(prompt).toContain('Do NOT invoke the `solve-issue` skill');
		expect(prompt).toContain('fix the code');
		expect(prompt).toContain('push back');
		expect(prompt).toContain('`fixed`');
		expect(prompt).toContain('`pushed-back`');
		expect(prompt).toContain('`no-findings`');
		expect(prompt).toMatch(/Do NOT `git add`\/commit/);
		expect(prompt).toContain('Do not merge the PR');
		expect(prompt).toContain('do not submit a review of your own');
	});

	it('instructs fixing valid nits and always replying, even on an approval with nothing to fix', () => {
		const prompt = buildRespondToReviewPrompt(context);
		expect(prompt).toMatch(/minor\/nit suggestions/);
		expect(prompt).toMatch(/ALWAYS reply on the PR/);
		expect(prompt).toMatch(/post a short comment thanking the reviewer/);
		expect(prompt).toMatch(/never skip this step, even when there is nothing to fix/);
	});

	it('carries the GH identity guard so the implementer persona token is not overridden', () => {
		const prompt = buildRespondToReviewPrompt(context);
		expect(prompt).toContain('GH_TOKEN');
		expect(prompt).toContain('gh auth switch');
	});
});

describe('resolvePushedHeadSha (issue #241)', () => {
	const REVIEWED_HEAD_SHA = 'reviewed0000000000000000000000000000000';

	function progress(overrides: Partial<DeliveryProgress> = {}): DeliveryProgress {
		return { deliveryId: 'd1', pushed: false, followUpEnqueued: false, ...overrides };
	}

	it('returns the pushed commit for a fixed outcome whose head advanced', () => {
		const result = resolvePushedHeadSha(
			'fixed',
			progress({ commitSha: 'newsha1', pushed: true }),
			REVIEWED_HEAD_SHA,
		);
		expect(result).toBe('newsha1');
	});

	it.each([
		'pushed-back',
		'no-findings',
	] as const)('returns undefined for a %s outcome even if a commit were somehow recorded', (outcome) => {
		expect(
			resolvePushedHeadSha(
				outcome,
				progress({ commitSha: 'newsha1', pushed: true }),
				REVIEWED_HEAD_SHA,
			),
		).toBeUndefined();
	});

	it('returns undefined when the fix commit was never pushed (failed delivery)', () => {
		expect(
			resolvePushedHeadSha(
				'fixed',
				progress({ commitSha: 'newsha1', pushed: false }),
				REVIEWED_HEAD_SHA,
			),
		).toBeUndefined();
	});

	it('returns undefined when no commit was recorded at all', () => {
		expect(resolvePushedHeadSha('fixed', progress(), REVIEWED_HEAD_SHA)).toBeUndefined();
	});

	it('returns undefined for an unchanged head (the pushed commit matches what was reviewed)', () => {
		expect(
			resolvePushedHeadSha(
				'fixed',
				progress({ commitSha: REVIEWED_HEAD_SHA, pushed: true }),
				REVIEWED_HEAD_SHA,
			),
		).toBeUndefined();
	});
});
