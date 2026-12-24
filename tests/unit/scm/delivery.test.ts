import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CI_FAILING_TEST_NAME_MAX, CI_FAILING_TESTS_MAX } from '@/scm/ci-diagnosis.js';
import {
	advancedBaseHead,
	assertCheckoutHoldsHead,
	assertRemoteFastForwardable,
	CiResponseHandoffSchema,
	ConflictHandoffSchema,
	commitPreparedTree,
	DeliveryDeferredError,
	DeliveryDivergedError,
	deliveryIdentity,
	HANDOFF_FILENAMES,
	ImplementationHandoffSchema,
	isUnretryableDeliveryFailure,
	loadDeliveryProgress,
	lsRemoteBranchHead,
	NothingToDeliverError,
	pushDeliveredBranch,
	pushLeaseArgs,
	readHandoff,
	saveDeliveryProgress,
	shouldDeferDeliveryFailure,
	UnretryableDeliveryError,
	validatePreparedTree,
} from '@/scm/delivery.js';

const roots: string[] = [];
const fixtureGitEnvironment = Object.fromEntries(
	Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
);

function fixtureGit(cwd: string, args: string[]): string {
	return execFileSync('git', args, {
		cwd,
		encoding: 'utf8',
		env: fixtureGitEnvironment,
	});
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('SCM delivery hand-offs', () => {
	describe("Respond-to-CI's no-fix diagnosis (issue #1488)", () => {
		const noFix = { outcome: 'no-fix', body: 'The base branch is red.' };

		it('accepts a cause and failing tests, and leaves both optional', () => {
			expect(
				CiResponseHandoffSchema.parse({
					...noFix,
					cause: 'base-branch',
					failingTests: ['tests/unit/a.test.ts'],
				}),
			).toMatchObject({ cause: 'base-branch', failingTests: ['tests/unit/a.test.ts'] });
			const bare = CiResponseHandoffSchema.parse(noFix);
			expect(bare.cause).toBeUndefined();
			expect(bare.failingTests).toBeUndefined();
		});

		it('reads an unknown cause as none instead of rejecting the hand-off', () => {
			for (const cause of ['cosmic-rays', 'base_branch', '', 7, null]) {
				const parsed = CiResponseHandoffSchema.parse({ ...noFix, cause });
				expect(parsed.outcome).toBe('no-fix');
				expect(parsed.cause).toBeUndefined();
			}
		});

		it('cuts failing tests to the cap, drops blank names and truncates long ones', () => {
			const tests = Array.from({ length: CI_FAILING_TESTS_MAX + 10 }, (_, i) => `t${i}`);
			const capped = CiResponseHandoffSchema.parse({ ...noFix, failingTests: tests });
			expect(capped.failingTests).toEqual(tests.slice(0, CI_FAILING_TESTS_MAX));

			const long = 'x'.repeat(CI_FAILING_TEST_NAME_MAX + 100);
			const cleaned = CiResponseHandoffSchema.parse({
				...noFix,
				failingTests: ['', '  ', 'a.test.ts', 42, long],
			});
			expect(cleaned.failingTests).toHaveLength(2);
			expect(cleaned.failingTests?.[0]).toBe('a.test.ts');
			expect(cleaned.failingTests?.[1]).toHaveLength(CI_FAILING_TEST_NAME_MAX);

			expect(
				CiResponseHandoffSchema.parse({ ...noFix, failingTests: 'a.test.ts' }).failingTests,
			).toBeUndefined();
		});
	});

	it('validates implementation evidence before delivery', () => {
		const root = mkdtempSync(join(tmpdir(), 'swarm-delivery-'));
		roots.push(root);
		writeFileSync(
			join(root, 'handoff.json'),
			JSON.stringify({
				summary: 'Prepared change',
				commitSubject: 'feat: prepare change',
				verification: [{ command: 'npm test', outcome: 'passed' }],
				limitations: [],
				readyForDelivery: true,
			}),
		);
		expect(readHandoff(root, 'handoff.json', ImplementationHandoffSchema).readyForDelivery).toBe(
			true,
		);
	});

	it('rejects missing verification evidence', () => {
		expect(() =>
			ImplementationHandoffSchema.parse({
				summary: 'Prepared change',
				commitSubject: 'feat: prepare change',
				verification: [],
				readyForDelivery: true,
			}),
		).toThrow();
	});

	/**
	 * Issue #924. Both incidents reached a *finished* merge and lost it to this
	 * schema, so the fixtures are the hand-offs those two runs actually wrote.
	 */
	describe('the conflict hand-off can report a verification honestly', () => {
		const resolved = (verification: unknown) => ({
			status: 'resolved',
			body: 'Merged main; resolved every conflict.',
			verification,
		});

		it('accepts a failure the agent proved predates the merge', () => {
			const handoff = ConflictHandoffSchema.parse(
				resolved([
					{ command: 'npm run lint', outcome: 'passed' },
					{
						command: 'npm test',
						outcome: 'pre-existing-failure',
						detail:
							'5 pre-existing failures (sessions.test.ts x4, sign-in.test.ts x1), reproduced identically on unmerged pristine issue-54 head in a separate scratch clone; 674 of 679 tests pass',
					},
				]),
			);
			expect(handoff.verification[1]).toMatchObject({ outcome: 'pre-existing-failure' });
		});

		it('accepts a failure the agent attributes to the merge, so the phase can refuse it by name', () => {
			expect(
				ConflictHandoffSchema.parse(
					resolved([
						{ command: 'npm test', outcome: 'failed', detail: 'the merged tree does not build' },
					]),
				).verification[0],
			).toMatchObject({ outcome: 'failed' });
		});

		it.each(['pre-existing-failure', 'failed'])('requires detail on a %s outcome', (outcome) => {
			expect(() =>
				ConflictHandoffSchema.parse(resolved([{ command: 'npm test', outcome }])),
			).toThrow(/detail is required/);
		});

		// The literal defect of PR #56's hand-off. `outcome` is an enum, so its shape
		// is its semantics and the prose belongs in `detail` — normalizing it here
		// would make "passed" and "passed: but actually 4 tests fail" the same value.
		it('still rejects prose written into outcome', () => {
			expect(() =>
				ConflictHandoffSchema.parse(
					resolved([
						{
							command: 'npm test',
							outcome:
								'passed: reproduced the identical 4 sessions.test.ts failures, confirming they pre-exist on main',
						},
					]),
				),
			).toThrow();
		});

		it('still accepts an all-passed hand-off unchanged, with no detail', () => {
			expect(
				ConflictHandoffSchema.parse(resolved([{ command: 'npm test', outcome: 'passed' }]))
					.verification,
			).toEqual([{ command: 'npm test', outcome: 'passed' }]);
		});

		// A hand-off that *writes* the slot blank used to fail as a raw `too_small` on
		// `verification[n].detail`, which names neither the command nor the outcome that
		// wanted it — and took a resolved, staged and verified merge down with it.
		describe('a blank detail is an absent one (issue #1037)', () => {
			const failingOutcomes = ['pre-existing-failure', 'failed'];

			it.each(failingOutcomes)('reads an empty detail on a %s outcome as missing', (outcome) => {
				const parse = () =>
					ConflictHandoffSchema.parse(resolved([{ command: 'npm test', outcome, detail: '' }]));
				expect(parse).toThrow(/detail is required/);
				expect(parse).not.toThrow(/at least 1 character/);
			});

			it.each(failingOutcomes)('reads a whitespace-only detail on %s the same way', (outcome) => {
				const parse = () =>
					ConflictHandoffSchema.parse(resolved([{ command: 'npm test', outcome, detail: '   ' }]));
				expect(parse).toThrow(/detail is required/);
				expect(parse).not.toThrow(/at least 1 character/);
			});

			// The `asText` interaction (issue #861): a list slot that joins to nothing is
			// the one way this could regress silently.
			it('reads a list that joins to nothing the same way', () => {
				const parse = () =>
					ConflictHandoffSchema.parse(
						resolved([{ command: 'npm test', outcome: 'failed', detail: [] }]),
					);
				expect(parse).toThrow(/detail is required/);
				expect(parse).not.toThrow(/at least 1 character/);
			});

			// The live incident's shape: every command passed, two entries carried a blank
			// detail, and the finished merge was discarded over it.
			it('no longer discards an all-passed hand-off that wrote detail blank', () => {
				expect(
					ConflictHandoffSchema.parse(
						resolved([
							{ command: 'npm run lint', outcome: 'passed', detail: '' },
							{ command: 'npm test', outcome: 'passed', detail: '' },
						]),
					).verification,
				).toEqual([
					{ command: 'npm run lint', outcome: 'passed' },
					{ command: 'npm test', outcome: 'passed' },
				]);
			});

			it('still joins a detail the agent split across a list', () => {
				expect(
					ConflictHandoffSchema.parse(
						resolved([
							{
								command: 'npm test',
								outcome: 'failed',
								detail: ['the merged tree', 'does not build'],
							},
						]),
					).verification[0],
				).toMatchObject({ detail: 'the merged tree does not build' });
			});

			it('still rejects a detail that is neither text nor a list of text', () => {
				expect(() =>
					ConflictHandoffSchema.parse(
						resolved([{ command: 'npm test', outcome: 'failed', detail: { note: 'x' } }]),
					),
				).toThrow();
			});
		});
	});

	it('persists and reloads step-level progress under a stable identity', () => {
		const root = mkdtempSync(join(tmpdir(), 'swarm-delivery-'));
		roots.push(root);
		const deliveryId = deliveryIdentity(['review', 'acme/widgets', '42', 'abc']);
		saveDeliveryProgress(root, {
			deliveryId,
			pushed: true,
			commitSha: 'abc1234',
			followUpEnqueued: false,
		});
		expect(loadDeliveryProgress(root, deliveryId)).toEqual({
			deliveryId,
			pushed: true,
			commitSha: 'abc1234',
			followUpEnqueued: false,
		});
		expect(readFileSync(join(root, '.swarm_delivery.json'), 'utf8')).not.toContain('token');
	});

	it('commits with the selected persona rather than ambient git config', async () => {
		const root = mkdtempSync(join(tmpdir(), 'swarm-delivery-'));
		roots.push(root);
		fixtureGit(root, ['init']);
		fixtureGit(root, ['config', 'user.name', 'Ambient User']);
		fixtureGit(root, ['config', 'user.email', 'ambient@example.com']);
		writeFileSync(join(root, 'change.txt'), 'prepared\n');
		const sha = await commitPreparedTree(root, 'feat: deliver', {
			name: 'swarm-implementer',
			email: 'swarm-implementer@users.noreply.github.com',
		});
		const identity = fixtureGit(root, ['show', '-s', '--format=%an <%ae>|%cn <%ce>', sha]).trim();
		expect(identity).toBe(
			'swarm-implementer <swarm-implementer@users.noreply.github.com>|swarm-implementer <swarm-implementer@users.noreply.github.com>',
		);
	});

	it('commits deliverable changes when hand-off artifacts are ignored', async () => {
		const root = mkdtempSync(join(tmpdir(), 'swarm-delivery-'));
		roots.push(root);
		fixtureGit(root, ['init']);
		writeFileSync(
			join(root, '.gitignore'),
			['implementation_handoff.json', '.swarm_delivery.json'].join('\n'),
		);
		writeFileSync(join(root, 'change.txt'), 'prepared\n');
		writeFileSync(join(root, 'implementation_handoff.json'), '{}\n');
		writeFileSync(join(root, '.swarm_delivery.json'), '{}\n');

		const sha = await commitPreparedTree(root, 'feat: deliver', {
			name: 'swarm-implementer',
			email: 'swarm-implementer@users.noreply.github.com',
		});
		const committed = fixtureGit(root, ['show', '--format=', '--name-only', sha]);
		expect(committed.trim().split('\n')).toEqual(['.gitignore', 'change.txt']);
	});

	// The Tier 2 checkpoint (issue #299) is a scratch artifact only because it is
	// registered in `HANDOFF_FILENAMES`. Assert that against real git rather than
	// inheriting it from the entry: it is the acceptance criterion that a
	// checkpoint can never reach a commit, and therefore never a pushed branch.
	it('keeps a checkpoint file out of the delivered commit', async () => {
		const root = mkdtempSync(join(tmpdir(), 'swarm-delivery-'));
		roots.push(root);
		fixtureGit(root, ['init']);
		writeFileSync(join(root, '.gitignore'), `${HANDOFF_FILENAMES.checkpoint}\n`);
		writeFileSync(join(root, 'change.txt'), 'prepared\n');
		writeFileSync(join(root, HANDOFF_FILENAMES.checkpoint), '{"phase":"implementation"}\n');

		const sha = await commitPreparedTree(root, 'feat: deliver', {
			name: 'swarm-implementer',
			email: 'swarm-implementer@users.noreply.github.com',
		});
		const committed = fixtureGit(root, ['show', '--format=', '--name-only', sha]);
		expect(committed.trim().split('\n')).toEqual(['.gitignore', 'change.txt']);
		expect(fixtureGit(root, ['ls-files'])).not.toContain(HANDOFF_FILENAMES.checkpoint);
	});

	it('refuses to deliver a tree where the checkpoint has been force-added', async () => {
		const root = mkdtempSync(join(tmpdir(), 'swarm-delivery-'));
		roots.push(root);
		fixtureGit(root, ['init']);
		writeFileSync(join(root, '.gitignore'), `${HANDOFF_FILENAMES.checkpoint}\n`);
		writeFileSync(join(root, 'change.txt'), 'prepared\n');
		writeFileSync(join(root, HANDOFF_FILENAMES.checkpoint), '{"phase":"implementation"}\n');
		fixtureGit(root, ['add', '--force', '--', HANDOFF_FILENAMES.checkpoint]);

		// Asserted on the `Unsafe delivery: ` prefix operators key on plus the
		// distinctive clause, not the full sentence, so the remedy can be reworded
		// without churning this test.
		const error = await validatePreparedTree(root).catch((e) => e);
		expect(error.message).toContain('Unsafe delivery: ');
		expect(error.message).toContain(`scratch artifact ${HANDOFF_FILENAMES.checkpoint} is tracked`);
	});
});

/**
 * The push guard (issue #558). Run against real repositories rather than a stub
 * git, because the whole question is what git *actually* reports for a rejected
 * push and whether the two histories really have diverged.
 */
/** A bare origin plus a clone of it, both with one shared commit on `main`. */
function makeRemoteAndClone(): { origin: string; clone: string } {
	const root = mkdtempSync(join(tmpdir(), 'swarm-push-'));
	roots.push(root);
	const origin = join(root, 'origin.git');
	const seed = join(root, 'seed');
	const clone = join(root, 'clone');
	execFileSync('git', ['init', '--bare', '-b', 'main', origin], { env: fixtureGitEnvironment });
	execFileSync('git', ['clone', origin, seed], { env: fixtureGitEnvironment });
	writeFileSync(join(seed, 'README.md'), 'seed\n');
	fixtureGit(seed, ['add', '.']);
	fixtureGit(seed, ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-m', 'seed']);
	fixtureGit(seed, ['push', 'origin', 'main']);
	execFileSync('git', ['clone', origin, clone], { env: fixtureGitEnvironment });
	return { origin, clone };
}

/** Commit `content` on `branch` in `cwd` and return the new sha. */
function commitOn(cwd: string, branch: string, content: string): string {
	fixtureGit(cwd, ['checkout', '-q', '-B', branch]);
	writeFileSync(join(cwd, 'work.txt'), content);
	fixtureGit(cwd, ['add', '.']);
	fixtureGit(cwd, ['-c', 'user.email=t@e.com', '-c', 'user.name=T', 'commit', '-m', content]);
	return fixtureGit(cwd, ['rev-parse', 'HEAD']).trim();
}

/** A second clone of `origin` that pushes `branch`, so the first one's is diverged. */
function pushFromAnotherClone(origin: string, branch: string, content: string): string {
	const other = mkdtempSync(join(tmpdir(), 'swarm-push-other-'));
	roots.push(other);
	execFileSync('git', ['clone', origin, other], { env: fixtureGitEnvironment });
	const sha = commitOn(other, branch, content);
	fixtureGit(other, ['push', 'origin', branch]);
	return sha;
}

/** A delivery whose `pushBranch` is a real `git push` of `<sha>:refs/heads/<branch>`. */
const realPush = {
	pushBranch: async (cwd: string, branch: string, expectedSha: string) => {
		execFileSync('git', ['push', 'origin', `${expectedSha}:refs/heads/${branch}`], {
			cwd,
			env: fixtureGitEnvironment,
			stdio: 'pipe',
		});
	},
};

describe('pushDeliveredBranch', () => {
	it('pushes a fast-forward delivery unchanged', async () => {
		const { clone } = makeRemoteAndClone();
		const sha = commitOn(clone, 'issue-1', 'first\n');

		await expect(pushDeliveredBranch(realPush, clone, 'issue-1', sha)).resolves.toBeUndefined();
	});

	// The incident's inner loop: the branch on origin carries someone else's commit,
	// so this push is rejected identically however many times it is retried.
	it('names the divergence and fails terminally when the branch cannot fast-forward', async () => {
		const { origin, clone } = makeRemoteAndClone();
		const remoteSha = pushFromAnotherClone(origin, 'issue-1', 'delivered by the first attempt\n');
		const localSha = commitOn(clone, 'issue-1', 'a second implementation of the same task\n');

		const error = await pushDeliveredBranch(realPush, clone, 'issue-1', localSha).catch((e) => e);

		expect(error).toBeInstanceOf(DeliveryDivergedError);
		// The message is the whole point: it names both heads so an operator can act
		// without reproducing the push.
		expect(error.message).toContain(remoteSha);
		expect(error.message).toContain(localSha);
		// Terminal, not deferrable — a retry would repeat the identical rejection.
		// Asserted with delivery progress actually recorded in the checkout, since
		// that is the condition that would otherwise turn any failure into a deferral.
		expect(error).not.toBeInstanceOf(DeliveryDeferredError);
		saveDeliveryProgress(clone, {
			deliveryId: 'd1',
			commitSha: localSha,
			pushed: false,
			followUpEnqueued: false,
		});
		expect(shouldDeferDeliveryFailure(new Error('transient API failure'), clone)).toBe(true);
		expect(shouldDeferDeliveryFailure(error, clone)).toBe(false);
	});

	// Only a *proven* divergence is terminal. A rejection whose remote head is still
	// an ancestor (a hook, a protected branch, a race that has resolved) stays the
	// deferrable failure it was, so a transient condition keeps its retry.
	it('rethrows a rejection that is not a divergence', async () => {
		const { clone } = makeRemoteAndClone();
		const sha = commitOn(clone, 'issue-1', 'first\n');
		await realPush.pushBranch(clone, 'issue-1', sha);
		const rejected = {
			pushBranch: async () => {
				throw new Error('Command failed: git push\n ! [rejected] issue-1 -> issue-1 (fetch first)');
			},
		};

		const error = await pushDeliveredBranch(rejected, clone, 'issue-1', sha).catch((e) => e);

		expect(error).not.toBeInstanceOf(DeliveryDivergedError);
		expect(error.message).toContain('[rejected]');
		// ...and it keeps its retry: with progress recorded, it still defers.
		saveDeliveryProgress(clone, {
			deliveryId: 'd1',
			commitSha: sha,
			pushed: false,
			followUpEnqueued: false,
		});
		expect(shouldDeferDeliveryFailure(error, clone)).toBe(true);
	});

	// Issue #1334: a fresh attempt replaces an abandoned pull request's branch, but only
	// the head it observed. Pushed to the origin's *path* — a URL remote, as every
	// provider pushes to — so the lease cannot lean on a remote-tracking ref.
	describe('with a lease over an abandoned head', () => {
		function leasePush(origin: string) {
			return {
				pushBranch: async (
					cwd: string,
					branch: string,
					expectedSha: string,
					replacingSha?: string,
				) => {
					execFileSync(
						'git',
						[
							'push',
							...pushLeaseArgs(branch, replacingSha),
							origin,
							`${expectedSha}:refs/heads/${branch}`,
						],
						{ cwd, env: fixtureGitEnvironment, stdio: 'pipe' },
					);
				},
			};
		}

		it('replaces the abandoned head it was leased over', async () => {
			const { origin, clone } = makeRemoteAndClone();
			const abandoned = pushFromAnotherClone(origin, 'issue-1', 'the abandoned attempt\n');
			fixtureGit(clone, ['checkout', '-q', 'main']);
			const fresh = commitOn(clone, 'fresh', 'a fresh attempt from the base\n');

			await pushDeliveredBranch(leasePush(origin), clone, 'issue-1', fresh, abandoned);

			expect(fixtureGit(origin, ['rev-parse', 'refs/heads/issue-1']).trim()).toBe(fresh);
		});

		it('refuses, terminally, when the branch moved after the head was observed', async () => {
			const { origin, clone } = makeRemoteAndClone();
			const abandoned = pushFromAnotherClone(origin, 'issue-1', 'the abandoned attempt\n');
			// Someone kept working on the old branch after the head was observed.
			const other = mkdtempSync(join(tmpdir(), 'swarm-push-other-'));
			roots.push(other);
			execFileSync('git', ['clone', '-q', '-b', 'issue-1', origin, other], {
				env: fixtureGitEnvironment,
			});
			const theirs = commitOn(other, 'issue-1', 'someone kept working on it\n');
			fixtureGit(other, ['push', '-q', 'origin', 'issue-1']);
			fixtureGit(clone, ['checkout', '-q', 'main']);
			const fresh = commitOn(clone, 'fresh', 'a fresh attempt from the base\n');

			const error = await pushDeliveredBranch(
				leasePush(origin),
				clone,
				'issue-1',
				fresh,
				abandoned,
			).catch((e) => e);

			expect(error).toBeInstanceOf(DeliveryDivergedError);
			expect(fixtureGit(origin, ['rev-parse', 'refs/heads/issue-1']).trim()).toBe(theirs);
		});

		// The pull request was merged or closed with its branch deleted, and no fetch
		// pruned the clone's remote-tracking ref, so a lease taken from it is stale. Git
		// refuses that lease (`stale info`); the plain retry recreates the branch.
		it('still delivers when the abandoned branch was deleted after its head was observed', async () => {
			const { origin, clone } = makeRemoteAndClone();
			const abandoned = pushFromAnotherClone(origin, 'issue-1', 'the abandoned attempt\n');
			fixtureGit(clone, ['fetch', '-q', 'origin']);
			fixtureGit(origin, ['update-ref', '-d', 'refs/heads/issue-1']);
			fixtureGit(clone, ['fetch', '-q', 'origin']);
			expect(fixtureGit(clone, ['rev-parse', 'refs/remotes/origin/issue-1']).trim()).toBe(
				abandoned,
			);
			fixtureGit(clone, ['checkout', '-q', 'main']);
			const fresh = commitOn(clone, 'fresh', 'a fresh attempt from the base\n');
			const push = leasePush(origin);
			const pushBranch = vi.fn(push.pushBranch);

			await pushDeliveredBranch({ pushBranch }, clone, 'issue-1', fresh, abandoned);

			expect(fixtureGit(origin, ['rev-parse', 'refs/heads/issue-1']).trim()).toBe(fresh);
			expect(pushBranch).toHaveBeenCalledTimes(2);
			expect(pushBranch).toHaveBeenLastCalledWith(clone, 'issue-1', fresh);
		});

		it('passes no lease at all to an ordinary push', async () => {
			const pushBranch = vi.fn(async () => {});
			await pushDeliveredBranch({ pushBranch }, '/cwd', 'issue-1', 'sha');
			expect(pushBranch).toHaveBeenCalledExactlyOnceWith('/cwd', 'issue-1', 'sha');
			expect(pushLeaseArgs('issue-1', undefined)).toEqual([]);
		});
	});

	it('rethrows a push failure that is not a rejection at all', async () => {
		const { clone } = makeRemoteAndClone();
		const failing = {
			pushBranch: async () => {
				throw new Error('fatal: could not read from remote repository');
			},
		};

		await expect(pushDeliveredBranch(failing, clone, 'issue-1', 'deadbeef')).rejects.toThrow(
			'could not read from remote repository',
		);
	});
});

describe('lsRemoteBranchHead', () => {
	it('reads the head origin holds, and null once origin deleted the branch', async () => {
		const { origin, clone } = makeRemoteAndClone();
		const head = pushFromAnotherClone(origin, 'issue-1', 'the abandoned attempt\n');
		// A branch whose name merely ends the same way is not the branch asked for.
		pushFromAnotherClone(origin, 'feature/issue-1', 'unrelated\n');

		await expect(lsRemoteBranchHead(clone, 'issue-1')).resolves.toBe(head);

		fixtureGit(clone, ['fetch', '-q', 'origin']);
		fixtureGit(origin, ['update-ref', '-d', 'refs/heads/issue-1']);
		fixtureGit(clone, ['fetch', '-q', 'origin']);

		// The tracking ref outlives the branch; the remote does not.
		expect(fixtureGit(clone, ['rev-parse', 'refs/remotes/origin/issue-1']).trim()).toBe(head);
		await expect(lsRemoteBranchHead(clone, 'issue-1')).resolves.toBeNull();
	});

	it('throws when origin cannot be asked', async () => {
		const { clone } = makeRemoteAndClone();
		fixtureGit(clone, ['remote', 'set-url', 'origin', join(clone, 'no-such-remote')]);

		await expect(lsRemoteBranchHead(clone, 'issue-1')).rejects.toThrow();
	});
});

/**
 * The two pre-flight asserts for a branch that moved under a writing phase (issue
 * #850) — the report phase 1/2's PR-scoped hold cannot cover. Real repositories
 * again: the whole question is what git says about ancestry, and about a commit its
 * object store no longer has.
 */
describe('assertCheckoutHoldsHead', () => {
	it('reports an unchanged head without asking git anything else', async () => {
		const { clone } = makeRemoteAndClone();
		const dispatched = commitOn(clone, 'issue-1', 'the commit the reviewer saw\n');

		await expect(assertCheckoutHoldsHead(clone, 'issue-1', dispatched)).resolves.toBe('unchanged');
	});

	// Phase 1/2's own wake-up: a Resolve-conflicts merge landed while this dispatch
	// waited on the hold, so the response belongs on the newer tip.
	it('reports the newer tip when the branch advanced past the dispatched head', async () => {
		const { clone } = makeRemoteAndClone();
		const dispatched = commitOn(clone, 'issue-1', 'the commit the reviewer saw\n');
		const advanced = commitOn(clone, 'issue-1', 'a merge that landed while we waited\n');

		await expect(assertCheckoutHoldsHead(clone, 'issue-1', dispatched)).resolves.toEqual({
			advancedTo: advanced,
		});
	});

	it('refuses terminally when the dispatched commit was rewritten off the branch', async () => {
		const { clone } = makeRemoteAndClone();
		const dispatched = commitOn(clone, 'issue-1', 'the commit the reviewer saw\n');
		fixtureGit(clone, ['reset', '-q', '--hard', 'HEAD~1']);
		const rebased = commitOn(clone, 'issue-1', 'a rebased replacement for it\n');

		const error = await assertCheckoutHoldsHead(clone, 'issue-1', dispatched).catch((e) => e);

		expect(error).toBeInstanceOf(UnretryableDeliveryError);
		expect(error).not.toBeInstanceOf(DeliveryDeferredError);
		// The message is the whole report an operator gets, so it names the branch, what
		// the dispatch was pinned to, and what is there instead.
		expect(error.message).toContain("Branch 'issue-1'");
		expect(error.message).toContain(dispatched);
		expect(error.message).toContain(rebased);
	});

	// The likelier shape of the same failure: a force-pushed commit this checkout was
	// never given. `merge-base --is-ancestor` cannot tell that from a broken
	// repository, which is why presence is probed on its own.
	it('refuses terminally when the dispatched commit is not in the object store at all', async () => {
		const { clone } = makeRemoteAndClone();
		commitOn(clone, 'issue-1', 'the branch as it stands now\n');

		await expect(assertCheckoutHoldsHead(clone, 'issue-1', 'f'.repeat(40))).rejects.toBeInstanceOf(
			UnretryableDeliveryError,
		);
	});

	// Fails open: the ref is unresolvable, which is no evidence at all that the branch
	// was rewritten — only a name git resolved and found missing is that.
	it('reports an unchanged head when the dispatched ref is not an object name', async () => {
		const { clone } = makeRemoteAndClone();
		commitOn(clone, 'issue-1', 'the branch as it stands now\n');

		await expect(assertCheckoutHoldsHead(clone, 'issue-1', 'not-a-sha')).resolves.toBe('unchanged');
	});

	// Fails open: a blip must not fail a phase that would otherwise have succeeded.
	it('reports an unchanged head when git cannot answer at all', async () => {
		const root = mkdtempSync(join(tmpdir(), 'swarm-no-repo-'));
		roots.push(root);

		await expect(assertCheckoutHoldsHead(root, 'issue-1', 'f'.repeat(40))).resolves.toBe(
			'unchanged',
		);
	});
});

describe('assertRemoteFastForwardable', () => {
	it('passes a checkout the remote branch is still an ancestor of', async () => {
		const { clone } = makeRemoteAndClone();
		const pushed = commitOn(clone, 'issue-1', 'first\n');
		fixtureGit(clone, ['push', '-q', 'origin', `${pushed}:refs/heads/issue-1`]);
		commitOn(clone, 'issue-1', 'and the fix on top of it\n');

		await expect(assertRemoteFastForwardable(clone, 'issue-1')).resolves.toBeUndefined();
	});

	it('refuses before any commit exists once origin has moved past the checkout', async () => {
		const { origin, clone } = makeRemoteAndClone();
		const remoteSha = pushFromAnotherClone(origin, 'issue-1', 'pushed by a human mid-run\n');
		const head = commitOn(clone, 'issue-1', 'the tree this phase would have committed\n');

		const error = await assertRemoteFastForwardable(clone, 'issue-1').catch((e) => e);

		expect(error).toBeInstanceOf(DeliveryDivergedError);
		expect(error).not.toBeInstanceOf(DeliveryDeferredError);
		expect(error.message).toContain(remoteSha);
		expect(error.message).toContain(head);
	});

	// One wording whichever side catches it: an operator reading the PR comment should
	// not have to tell the pre-commit refusal from the rejected push.
	it('reports the divergence in the same words a rejected push does', async () => {
		const { origin, clone } = makeRemoteAndClone();
		const remoteSha = pushFromAnotherClone(origin, 'issue-1', 'pushed by a human mid-run\n');
		const head = commitOn(clone, 'issue-1', 'a delivery that can never fast-forward\n');
		const shared =
			`Branch 'issue-1' has diverged: origin/issue-1 is at ${remoteSha}, which is not an ` +
			'ancestor of ';

		const refused = await assertRemoteFastForwardable(clone, 'issue-1').catch((e) => e);
		const rejected = await pushDeliveredBranch(realPush, clone, 'issue-1', head).catch((e) => e);

		expect(refused.message).toContain(shared);
		expect(rejected.message).toContain(shared);
		for (const message of [refused.message, rejected.message]) {
			expect(message).toContain('so this push can never fast-forward.');
			expect(message).toContain(head);
		}
	});

	// Fails open on both halves of "git could not answer": an unfetchable branch and a
	// directory that is no repository at all.
	it('passes when the remote branch cannot be read', async () => {
		const { clone } = makeRemoteAndClone();
		commitOn(clone, 'issue-1', 'never pushed anywhere\n');
		const root = mkdtempSync(join(tmpdir(), 'swarm-no-repo-'));
		roots.push(root);

		await expect(assertRemoteFastForwardable(clone, 'issue-1')).resolves.toBeUndefined();
		await expect(assertRemoteFastForwardable(root, 'issue-1')).resolves.toBeUndefined();
	});
});

/**
 * The base-side twin (issue #1001): the pull request's own branch is what
 * `assertRemoteFastForwardable` watches, and this watches the branch it is going
 * to be merged *into*, which a Resolve-conflicts run reads once and then spends
 * minutes resolving against.
 */
describe('advancedBaseHead', () => {
	it('reports nothing while the delivered commit still contains the base tip', async () => {
		const { clone } = makeRemoteAndClone();
		const delivered = commitOn(clone, 'issue-1', 'built on top of the base as it stands\n');

		await expect(advancedBaseHead(clone, 'main', delivered)).resolves.toBeNull();
	});

	// The incident: a merge landed on the base 15 seconds after the run read it, and
	// the delivered merge of the older base left the pull request conflicting again.
	it('names the base head a delivered commit does not contain', async () => {
		const { origin, clone } = makeRemoteAndClone();
		const delivered = commitOn(clone, 'issue-1', 'resolved against the base we read\n');
		const advanced = pushFromAnotherClone(origin, 'main', 'another pull request merging\n');

		await expect(advancedBaseHead(clone, 'main', delivered)).resolves.toBe(advanced);
	});

	// Fails open, exactly as `assertRemoteFastForwardable` does: a fetch blip must not
	// fail a phase whose merge is otherwise good.
	it('passes when the base branch cannot be read at all', async () => {
		const { clone } = makeRemoteAndClone();
		const delivered = commitOn(clone, 'issue-1', 'never mind the remote\n');
		const root = mkdtempSync(join(tmpdir(), 'swarm-no-repo-'));
		roots.push(root);

		await expect(advancedBaseHead(clone, 'no-such-branch', delivered)).resolves.toBeNull();
		await expect(advancedBaseHead(root, 'main', delivered)).resolves.toBeNull();
	});
});

/**
 * The classification rule (issue #839). Real git fixtures rather than stubs,
 * because the question is what git actually reports about an index — and the
 * regression this guards is that *every* prepared-tree refusal is raised while
 * the delivery sidecar already exists, which is what used to turn it into a
 * deferral.
 */
describe('unretryable delivery refusals (issue #839)', () => {
	/** A repository whose index holds two unresolved conflicts. */
	function repoWithUnmergedIndex(): string {
		const root = mkdtempSync(join(tmpdir(), 'swarm-refusal-'));
		roots.push(root);
		fixtureGit(root, ['init', '-b', 'main']);
		fixtureGit(root, ['config', 'user.email', 't@e.com']);
		fixtureGit(root, ['config', 'user.name', 'T']);
		writeFileSync(join(root, 'a.txt'), 'base\n');
		writeFileSync(join(root, 'b.txt'), 'base\n');
		fixtureGit(root, ['add', '.']);
		fixtureGit(root, ['commit', '-m', 'base']);
		fixtureGit(root, ['checkout', '-q', '-b', 'feature']);
		writeFileSync(join(root, 'a.txt'), 'feature\n');
		writeFileSync(join(root, 'b.txt'), 'feature\n');
		fixtureGit(root, ['commit', '-am', 'feature']);
		fixtureGit(root, ['checkout', '-q', 'main']);
		writeFileSync(join(root, 'a.txt'), 'main\n');
		writeFileSync(join(root, 'b.txt'), 'main\n');
		fixtureGit(root, ['commit', '-am', 'main']);
		fixtureGit(root, ['checkout', '-q', 'feature']);
		try {
			fixtureGit(root, ['merge', 'main']);
		} catch {
			// Expected: the merge conflicts, which is the state under test.
		}
		return root;
	}

	/** Record delivery progress, the condition that used to force a deferral. */
	function withSidecar(root: string): string {
		saveDeliveryProgress(root, {
			deliveryId: 'd1',
			pushed: false,
			followUpEnqueued: false,
		});
		return root;
	}

	// The incident's exact tree: the agent wrote clean resolved text over both
	// conflicted files and never staged them, so nothing is left of the conflict
	// markers but the index is still unmerged.
	it('refuses an unstaged conflict resolution terminally, sidecar or not', async () => {
		const root = repoWithUnmergedIndex();
		writeFileSync(join(root, 'a.txt'), 'resolved by hand\n');
		writeFileSync(join(root, 'b.txt'), 'resolved by hand\n');
		expect(fixtureGit(root, ['diff', '--name-only', '--diff-filter=U']).trim().split('\n')).toEqual(
			['a.txt', 'b.txt'],
		);

		const error = await validatePreparedTree(root).catch((e) => e);

		expect(error).toBeInstanceOf(UnretryableDeliveryError);
		// Both paths on one line, comma-joined — the raw git newlines used to render
		// the operator's comment as two stray lines.
		expect(error.message).toContain('unresolved conflicts in a.txt, b.txt');
		expect(error.message).toContain("'git add'");
		// The sidecar exists by the time this is raised in every pushing phase, which
		// is what makes this a regression test rather than a tautology.
		expect(shouldDeferDeliveryFailure(error, withSidecar(root))).toBe(false);
	});

	// The guard on "a rule the next such refusal falls under": a fifth refusal
	// added to either function as a plain `Error` fails here.
	describe('every prepared-tree refusal is terminal', () => {
		const cases: {
			name: string;
			clause: string;
			remedy?: RegExp;
			prepare: (root: string) => void;
		}[] = [
			{
				name: 'an unresolved index',
				clause: 'unresolved conflicts in',
				prepare: () => {},
			},
			{
				name: 'a working tree with no changes at all',
				clause: 'working tree holds no changes at all',
				prepare: (root) => {
					fixtureGit(root, ['merge', '--abort']);
				},
			},
			{
				name: 'a tracked scratch artifact',
				clause: `scratch artifact ${HANDOFF_FILENAMES.checkpoint} is tracked`,
				prepare: (root) => {
					fixtureGit(root, ['merge', '--abort']);
					writeFileSync(join(root, HANDOFF_FILENAMES.checkpoint), '{}\n');
					fixtureGit(root, ['add', '--force', '--', HANDOFF_FILENAMES.checkpoint]);
				},
			},
			{
				name: 'a tree holding nothing but hand-off artifacts',
				clause: 'nothing to deliver',
				// No "re-run" (issue #1335): the same tree yields the same nothing, so the
				// caller states what clears it — Implementation does, with the card's fate.
				remedy: /Nothing was committed or pushed\.$/,
				prepare: (root) => {
					fixtureGit(root, ['merge', '--abort']);
					writeFileSync(join(root, HANDOFF_FILENAMES.implementation), '{}\n');
				},
			},
		];

		for (const { name, clause, remedy = /re-run (this|the) phase\./, prepare } of cases) {
			it(`refuses ${name}`, async () => {
				const root = repoWithUnmergedIndex();
				prepare(root);

				// `commitPreparedTree` runs `validatePreparedTree` first, so one call
				// covers refusals raised by either function.
				const error = await commitPreparedTree(root, 'feat: deliver', {
					name: 'swarm-implementer',
					email: 'swarm-implementer@users.noreply.github.com',
				}).catch((e) => e);

				expect(error).toBeInstanceOf(UnretryableDeliveryError);
				expect(error).not.toBeInstanceOf(DeliveryDeferredError);
				expect(error.message).toContain('Unsafe delivery: ');
				// Each case reaches its *own* refusal, so the four are really covered.
				expect(error.message).toContain(clause);
				// Each message says what clears it — it is the whole report the
				// operator gets, since the error class does not survive the wire.
				expect(error.message).toMatch(remedy);
				expect(shouldDeferDeliveryFailure(error, withSidecar(root))).toBe(false);
			});
		}

		// Its own class, so Implementation can tell "the agent changed nothing" apart
		// from every other refusal (issue #1335) — still terminal like the rest.
		it('raises a tree holding nothing but hand-off artifacts as NothingToDeliverError', async () => {
			const root = repoWithUnmergedIndex();
			fixtureGit(root, ['merge', '--abort']);
			writeFileSync(join(root, HANDOFF_FILENAMES.implementation), '{}\n');

			const error = await commitPreparedTree(root, 'feat: deliver', {
				name: 'swarm-implementer',
				email: 'swarm-implementer@users.noreply.github.com',
			}).catch((e) => e);

			expect(error).toBeInstanceOf(NothingToDeliverError);
			expect(error.name).toBe('NothingToDeliverError');
			expect(error.message).not.toMatch(/re-run/i);
			expect(isUnretryableDeliveryFailure(error)).toBe(true);
			expect(shouldDeferDeliveryFailure(error, withSidecar(root))).toBe(false);
		});
	});

	// #558's carve-out is now one member of the rule rather than beside it.
	it('classifies a diverged push under the same rule', () => {
		expect(new DeliveryDivergedError('diverged')).toBeInstanceOf(UnretryableDeliveryError);
		expect(isUnretryableDeliveryFailure(new DeliveryDivergedError('diverged'))).toBe(true);
		expect(isUnretryableDeliveryFailure(new Error('502 from the API'))).toBe(false);
		expect(isUnretryableDeliveryFailure('not an error at all')).toBe(false);
	});

	it('still defers a transient failure with progress recorded', () => {
		const root = withSidecar(repoWithUnmergedIndex());

		expect(shouldDeferDeliveryFailure(new Error('502 from the API'), root)).toBe(true);
		expect(shouldDeferDeliveryFailure(new Error('secondary rate limit'), root)).toBe(true);
	});

	// Wrapping a refusal on the way out of a phase must not re-open the retry loop.
	it('sees a refusal through a wrapping error', async () => {
		const root = repoWithUnmergedIndex();
		const refusal = await validatePreparedTree(root).catch((e) => e);
		withSidecar(root);

		expect(shouldDeferDeliveryFailure(new Error('wrapped', { cause: refusal }), root)).toBe(false);
		expect(
			shouldDeferDeliveryFailure(
				new Error('outer', { cause: new Error('inner', { cause: refusal }) }),
				root,
			),
		).toBe(false);
	});

	// A `cause` cycle must not hang the walk.
	it('terminates on a self-referential cause chain', () => {
		const root = withSidecar(repoWithUnmergedIndex());
		const looping = new Error('loops');
		looping.cause = looping;

		expect(shouldDeferDeliveryFailure(looping, root)).toBe(true);
	});
});
