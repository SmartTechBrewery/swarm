import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockProjectConfig } from '../../helpers/factories.js';

// The module under test wraps `execFile` in `promisify`. `execFile` is
// callback-style and our mock carries no custom-promisify symbol, so
// `promisify` resolves with whatever we pass as the callback's second arg —
// i.e. `{ stdout, stderr }`. `gitHandler` lets each test decide the outcome of
// every git invocation; `gitCalls` records the exact argv for assertions.
const {
	claimWorktreeLeaseMock,
	releaseWorktreeLeaseMock,
	tryClaimWorktreeLeaseMock,
	isWorktreeLeasedMock,
	readWorktreeLeaseMock,
	takeOverWorktreeLeaseMock,
	hasResumableDeferredRunMock,
	hasLiveRunForTaskMock,
	hasExecutingDispatchForTaskMock,
	runWorktreeCleanupCommandMock,
} = vi.hoisted(() => ({
	claimWorktreeLeaseMock: vi.fn(),
	releaseWorktreeLeaseMock: vi.fn(),
	tryClaimWorktreeLeaseMock: vi.fn(),
	isWorktreeLeasedMock: vi.fn(),
	readWorktreeLeaseMock: vi.fn(),
	takeOverWorktreeLeaseMock: vi.fn(),
	hasResumableDeferredRunMock: vi.fn(),
	hasLiveRunForTaskMock: vi.fn(),
	hasExecutingDispatchForTaskMock: vi.fn(),
	runWorktreeCleanupCommandMock: vi.fn(async () => 'succeeded'),
}));

// The cleanup command's own process handling is covered by its own suite
// (`tests/unit/worktree/task-resources.test.ts`); here only *when* the manager asks
// for it, and with what, is under test (issue #1484).
vi.mock('@/worktree/task-resources.js', () => ({
	runWorktreeCleanupCommand: runWorktreeCleanupCommandMock,
}));

vi.mock('@/worktree/worktree-lease.js', () => ({
	claimWorktreeLease: claimWorktreeLeaseMock,
	releaseWorktreeLease: releaseWorktreeLeaseMock,
	tryClaimWorktreeLease: tryClaimWorktreeLeaseMock,
	isWorktreeLeased: isWorktreeLeasedMock,
	readWorktreeLease: readWorktreeLeaseMock,
	takeOverWorktreeLease: takeOverWorktreeLeaseMock,
}));

// Consumed by the reclaim gate (`src/worktree/reclaim.ts`) to detect a resumable
// deferred/failed run pinning a colliding checkout, and by the lease-liveness
// check (`src/worktree/lease-liveness.ts`) to tell a live lease from an orphan.
vi.mock('@/db/repositories/runsRepository.js', () => ({
	hasResumableDeferredRun: hasResumableDeferredRunMock,
	hasLiveRunForTask: hasLiveRunForTaskMock,
}));

vi.mock('@/db/repositories/dispatchesRepository.js', () => ({
	hasExecutingDispatchForTask: hasExecutingDispatchForTaskMock,
}));

type GitOutcome =
	| { stdout?: string; stderr?: string }
	| Error
	| Promise<{ stdout?: string; stderr?: string }>;
let gitHandler: (args: string[]) => GitOutcome;
const gitCalls: string[][] = [];
const gitOpts: unknown[] = [];

vi.mock('node:child_process', () => ({
	execFile: (
		_cmd: string,
		args: string[],
		opts: unknown,
		cb: (err: Error | null, result?: { stdout: string; stderr: string }) => void,
	) => {
		gitCalls.push(args);
		gitOpts.push(opts);
		const outcome = gitHandler(args);
		if (outcome instanceof Error) {
			cb(outcome);
		} else if (outcome instanceof Promise) {
			outcome.then(
				(res) => cb(null, { stdout: res.stdout ?? '', stderr: res.stderr ?? '' }),
				(err) => cb(err),
			);
		} else {
			cb(null, { stdout: outcome.stdout ?? '', stderr: outcome.stderr ?? '' });
		}
	},
}));

// Filesystem presence is fully controlled per test via `existingPaths`;
// `realpaths` overrides symlink resolution for the symlink-robustness test
// (default: identity).
let existingPaths: Set<string>;
let realpaths: Map<string, string>;
vi.mock('node:fs', () => ({
	existsSync: (p: string) => existingPaths.has(p),
	realpathSync: (p: string) => {
		const real = realpaths.get(p);
		if (real !== undefined) return real;
		if (existingPaths.has(p)) return p;
		throw Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
	},
}));

import { logger } from '@/lib/logger.js';
import { GitWorktreeManager } from '@/worker/git-worktree-manager.js';
import { BranchUnavailableError, CommitUnavailableError } from '@/worktree/commit-availability.js';
import { BlockedRecoveryError } from '@/worktree/reclaim.js';
import { storeBackedWorktreeRuntime, type WorktreeRuntime } from '@/worktree/worktree-runtime.js';

const REPO_ROOT = '/Users/dev/swarm/swarm';
const WORKTREE_14 = `${REPO_ROOT}/.swarm-workspaces/task-14`;
/** The head SHA shape Review detaches at — a commit, never a branch name. */
const HEAD_SHA = 'bbe9b84c4a32486778d136f4d9c0c0cbe13bbd7e';

/**
 * A git world for the detach-at-a-head-SHA path (issue #1018): `origin/<sha>` never
 * resolves, and whether the *commit* resolves is the question the provisioner now
 * asks. `present` is that answer, as a value or as a function for a world the
 * targeted fetch changes mid-provision.
 */
function detachWorld(world: {
	present: boolean | (() => boolean);
}): (args: string[]) => GitOutcome {
	const present = (): boolean =>
		typeof world.present === 'function' ? world.present() : world.present;
	return (args) => {
		if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
		if (args[0] === 'rev-parse' && args[1] === '--verify') {
			if (args[3] === `${HEAD_SHA}^{commit}`) {
				if (!present()) throw new Error('fatal: Needed a single revision');
				return { stdout: `${HEAD_SHA}\n` };
			}
			// Every other ref read here is `refs/remotes/origin/<sha>`, which never resolves.
			throw new Error('fatal: unknown revision');
		}
		return { stdout: '' };
	};
}

function makeManager(overrides = {}) {
	return new GitWorktreeManager(createMockProjectConfig({ repoRoot: REPO_ROOT, ...overrides }));
}

/**
 * A git world for the existing-branch (`createBranch: false`) path, described by
 * where `refs/heads/issue-14` and `refs/remotes/origin/issue-14` point (issue
 * #829). Both are read with the same `rev-parse --verify --quiet` argv, so the
 * handler keys on the ref (`args[3]`) rather than the subcommand — as does the
 * unrelated `refs/remotes/origin/main` read that resolves the base. `contains`
 * is the answer `merge-base --is-ancestor <remote> <local>` gives: whether the
 * local ref already holds the remote tip.
 */
function existingBranchWorld(refs: {
	local?: string;
	remote?: string;
	contains?: boolean;
}): (args: string[]) => GitOutcome {
	const shas: Record<string, string | undefined> = {
		'refs/heads/issue-14': refs.local,
		'refs/remotes/origin/issue-14': refs.remote,
	};
	return (args) => {
		if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
		if (args[0] === 'rev-parse' && args[1] === '--verify')
			return { stdout: `${shas[args[3]] ?? ''}\n` };
		if (args[0] === 'merge-base' && !refs.contains) throw new Error('fatal: not an ancestor');
		return { stdout: '' };
	};
}

describe('GitWorktreeManager', () => {
	beforeEach(() => {
		gitCalls.length = 0;
		gitOpts.length = 0;
		gitHandler = (args) => {
			if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
			return { stdout: '' };
		};
		claimWorktreeLeaseMock.mockReset();
		releaseWorktreeLeaseMock.mockReset();
		runWorktreeCleanupCommandMock.mockClear();
		// Reclaim-gate defaults: the lease is free to acquire, no live lease, and no
		// resumable run pins the checkout — so a collision reclaims unless a test
		// says otherwise.
		tryClaimWorktreeLeaseMock.mockReset().mockResolvedValue(true);
		isWorktreeLeasedMock.mockReset().mockResolvedValue(false);
		hasResumableDeferredRunMock.mockReset().mockResolvedValue(false);
		// Lease-liveness defaults (issue #427): nothing owns a held lease, and a
		// take-over of one succeeds — only the tests that contend say otherwise.
		hasLiveRunForTaskMock.mockReset().mockResolvedValue(false);
		hasExecutingDispatchForTaskMock.mockReset().mockResolvedValue(false);
		readWorktreeLeaseMock.mockReset().mockResolvedValue('stale-token');
		takeOverWorktreeLeaseMock.mockReset().mockResolvedValue(true);
		// Default world: the repo root exists and is a git repo; no worktrees yet.
		existingPaths = new Set([REPO_ROOT]);
		realpaths = new Map();
	});

	describe('worktreePath', () => {
		it('resolves to <repoRoot>/<worktreeRoot>/task-<id>', () => {
			expect(makeManager().worktreePath('14')).toBe(WORKTREE_14);
		});
	});

	describe('reuse', () => {
		it('does not adopt an existing worktree when its delivery-progress guard rejects it', async () => {
			existingPaths.add(WORKTREE_14);

			await expect(
				makeManager().reuse('14', 'issue-14', false, () => false),
			).resolves.toBeUndefined();
			expect(claimWorktreeLeaseMock).not.toHaveBeenCalled();
		});
	});

	describe('provision', () => {
		it('sanity-checks, fetches, then creates a fresh branch off the fetched base by default', async () => {
			const handle = await makeManager().provision('14');

			expect(gitCalls).toEqual([
				['rev-parse', '--is-inside-work-tree'],
				// The sanity check also confirms this is the *assigned* repo (issue #535).
				['remote', 'get-url', 'origin'],
				['fetch', 'origin'],
				// The base is read through the remote-tracking ref the fetch just moved,
				// not the local branch of that name, which the fetch never advances.
				['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/main'],
				['branch', '--list', 'issue-14'],
				['worktree', 'add', '-b', 'issue-14', WORKTREE_14, 'origin/main'],
			]);
			expect(handle).toEqual({
				taskId: '14',
				path: WORKTREE_14,
				branch: 'issue-14',
				detached: false,
			});
		});

		it('checks out baseBranch in detached HEAD when detach is set (planning phase)', async () => {
			const handle = await makeManager().provision('14', { detach: true });

			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', '--detach', WORKTREE_14, 'origin/main']);
			expect(handle).toEqual({
				taskId: '14',
				path: WORKTREE_14,
				branch: 'main',
				detached: true,
			});
		});

		it('detach takes precedence over createBranch and ignores an explicit branch', async () => {
			await makeManager().provision('14', {
				detach: true,
				createBranch: true,
				branch: 'ignored',
				baseBranch: 'develop',
			});
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'--detach',
				WORKTREE_14,
				'origin/develop',
			]);
		});

		it('checks out an existing branch when createBranch is false (review phase)', async () => {
			const handle = await makeManager().provision('14', {
				createBranch: false,
				branch: 'issue-14-some-feature',
			});

			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', WORKTREE_14, 'issue-14-some-feature']);
			expect(handle.branch).toBe('issue-14-some-feature');
		});

		// Issue #558. `git worktree remove` leaves the branch behind, and the reap
		// deliberately keeps one `origin` also has (a PR may depend on it) — so an
		// operator who cleaned up a preserved checkout by hand must not find the next
		// attempt failing differently on the leftover ref.
		it('checks the task branch out when it survived the reap, instead of failing on -b', async () => {
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'branch' && args[1] === '--list') return { stdout: '  issue-14\n' };
				// `origin` has it too, so the reap keeps it.
				if (args[0] === 'ls-remote') return { stdout: 'abc123\trefs/heads/issue-14\n' };
				return { stdout: '' };
			};

			const handle = await makeManager().provision('14');

			expect(gitCalls).not.toContainEqual(['branch', '-D', 'issue-14']);
			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', WORKTREE_14, 'issue-14']);
			expect(handle).toEqual({
				taskId: '14',
				path: WORKTREE_14,
				branch: 'issue-14',
				detached: false,
			});
		});

		// Issue #558. A checkout preserved for its own retry holds the branch, and git
		// allows one checkout per branch — which used to make every *other* phase
		// needing that branch (Respond-to-review on the open PR) unrunnable on sight.
		it('provisions a detached checkout when another worktree holds the branch', async () => {
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'list')
					return {
						stdout: [
							`worktree ${REPO_ROOT}`,
							'branch refs/heads/main',
							'',
							`worktree ${WORKTREE_14}`,
							'branch refs/heads/issue-14',
							'',
						].join('\n'),
					};
				return { stdout: '' };
			};

			const handle = await makeManager().provision('99', {
				createBranch: false,
				branch: 'issue-14',
			});

			// Detached at the remote tip: for a branch a PR is open on, `origin` is the
			// authority, and starting from a stale local ref is what produces a push
			// that can never fast-forward.
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'--detach',
				`${REPO_ROOT}/.swarm-workspaces/task-99`,
				'origin/issue-14',
			]);
			// The handle still names the branch the delivery targets: commits are made
			// on the detached HEAD and pushed as `<sha>:refs/heads/<branch>`.
			expect(handle).toMatchObject({ branch: 'issue-14', detached: true });
		});

		// Issue #1334. A fresh attempt after the task's pull request was closed must not
		// resume that pull request's work, whatever this host or `origin` holds of it.
		it('resets an existing task branch onto the base for a fresh attempt', async () => {
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'branch' && args[1] === '--list') return { stdout: '  issue-14\n' };
				if (args[0] === 'ls-remote') return { stdout: 'abc123\trefs/heads/issue-14\n' };
				return { stdout: '' };
			};

			const handle = await makeManager().provision('14', {
				branch: 'issue-14',
				resetBranch: true,
			});

			// Neither reaped nor checked out as it stands: cut again from the base.
			expect(gitCalls).not.toContainEqual(['branch', '--list', 'issue-14']);
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'-B',
				'issue-14',
				WORKTREE_14,
				'origin/main',
			]);
			expect(handle).toEqual({
				taskId: '14',
				path: WORKTREE_14,
				branch: 'issue-14',
				detached: false,
			});
		});

		it('starts a fresh attempt detached at the base when another worktree holds the branch', async () => {
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'list')
					return { stdout: `worktree ${WORKTREE_14}\nbranch refs/heads/issue-14\n` };
				return { stdout: '' };
			};

			const handle = await makeManager().provision('99', {
				branch: 'issue-14',
				resetBranch: true,
			});

			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'--detach',
				`${REPO_ROOT}/.swarm-workspaces/task-99`,
				'origin/main',
			]);
			expect(handle).toMatchObject({ branch: 'issue-14', detached: true });
		});

		it('detaches at the local branch when origin has no matching ref', async () => {
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'list')
					return { stdout: `worktree ${WORKTREE_14}\nbranch refs/heads/issue-14\n` };
				if (args[0] === 'rev-parse' && args[1] === '--verify') throw new Error('unknown revision');
				return { stdout: '' };
			};

			await makeManager().provision('99', { createBranch: false, branch: 'issue-14' });

			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'--detach',
				`${REPO_ROOT}/.swarm-workspaces/task-99`,
				'issue-14',
			]);
		});

		// Issue #829. The remote is the authority for a branch a PR is open on — a rule
		// #558 applied only when another worktree held the branch. A never-pushed local
		// `issue-825` that was a *sibling* of the PR's real head was checked out as-is,
		// so Respond-to-review started on content the PR never had, its own mandated
		// `git pull --ff-only` correctly refused, and the phase died reporting a missing
		// hand-off.
		it('detaches at the remote tip when the local branch has diverged from origin', async () => {
			gitHandler = existingBranchWorld({ local: 'e69ee045', remote: '33f9803f' });

			const handle = await makeManager().provision('14', {
				createBranch: false,
				branch: 'issue-14',
			});

			expect(gitCalls).toContainEqual(['merge-base', '--is-ancestor', '33f9803f', 'e69ee045']);
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'--detach',
				WORKTREE_14,
				'origin/issue-14',
			]);
			// The handle still names the branch the delivery targets: commits are pushed
			// as `<sha>:refs/heads/<branch>` off the detached HEAD.
			expect(handle).toMatchObject({ branch: 'issue-14', detached: true });
		});

		// The state a #558 detached push leaves behind: `<sha>:refs/heads/<branch>`
		// advances `origin`, never this host's local ref.
		it('detaches at the remote tip when the local branch is merely behind origin', async () => {
			gitHandler = existingBranchWorld({ local: 'aaa1111', remote: 'bbb2222' });

			await makeManager().provision('14', { createBranch: false, branch: 'issue-14' });

			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'--detach',
				WORKTREE_14,
				'origin/issue-14',
			]);
		});

		it('checks the branch out as-is when local and origin already match', async () => {
			gitHandler = existingBranchWorld({ local: '33f9803f', remote: '33f9803f' });

			await makeManager().provision('14', { createBranch: false, branch: 'issue-14' });

			expect(gitCalls.some((c) => c[0] === 'merge-base')).toBe(false);
			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', WORKTREE_14, 'issue-14']);
		});

		// The deliberate carve-out: a local branch ahead of origin is not diverged. It
		// pushes as a fast-forward and carries committed-but-unpushed work (an
		// Implementation retry's), which detaching would silently drop.
		it('keeps a local branch that is ahead of origin, rather than discarding unpushed work', async () => {
			gitHandler = existingBranchWorld({ local: 'ccc3333', remote: 'bbb2222', contains: true });

			await makeManager().provision('14', { createBranch: false, branch: 'issue-14' });

			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', WORKTREE_14, 'issue-14']);
		});

		it('checks the branch out as-is when origin has no ref of that name', async () => {
			gitHandler = existingBranchWorld({ local: 'e69ee045' });

			await makeManager().provision('14', { createBranch: false, branch: 'issue-14' });

			expect(gitCalls.some((c) => c[0] === 'merge-base')).toBe(false);
			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', WORKTREE_14, 'issue-14']);
		});

		// A fresh clone / federated worker has no local ref yet, and `git worktree add
		// <path> <branch>` DWIMs a tracking branch off `origin/<branch>` — already the
		// remote's tip, so nothing to adapt.
		it("leaves git's DWIM alone when no local branch exists yet", async () => {
			gitHandler = existingBranchWorld({ remote: '33f9803f' });

			await makeManager().provision('14', { createBranch: false, branch: 'issue-14' });

			expect(gitCalls.some((c) => c[0] === 'merge-base')).toBe(false);
			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', WORKTREE_14, 'issue-14']);
		});

		it('honours explicit branch and baseBranch overrides', async () => {
			await makeManager().provision('14', { branch: 'hotfix', baseBranch: 'develop' });
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'-b',
				'hotfix',
				WORKTREE_14,
				'origin/develop',
			]);
		});

		// A fetch only advances `refs/remotes/origin/*`, so cutting from the bare branch
		// name started every task off whatever this host last pulled — many commits
		// behind the real base on a host that had not pulled, which surfaced as merge
		// conflicts the pipeline then spent a Resolve-conflicts phase on.
		it('cuts the branch from the remote-tracking base, not the local branch of that name', async () => {
			await makeManager().provision('14');

			expect(gitCalls).toContainEqual([
				'rev-parse',
				'--verify',
				'--quiet',
				'refs/remotes/origin/main',
			]);
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'-b',
				'issue-14',
				WORKTREE_14,
				'origin/main',
			]);
		});

		it('falls back to the literal base when origin has no ref of that name', async () => {
			// What the Review phase passes: a head SHA, which names no remote branch.
			// Prefixing it with `origin/` would make every review provision fail.
			gitHandler = detachWorld({ present: true });

			await makeManager().provision('14', { detach: true, baseBranch: HEAD_SHA });

			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', '--detach', WORKTREE_14, HEAD_SHA]);
			// The commit was already here, so nothing beyond the ordinary fetch was asked
			// of the remote.
			expect(gitCalls.filter((c) => c[0] === 'fetch')).toEqual([['fetch', 'origin']]);
		});

		// Issue #1018. `rev-parse --verify <40-hex>` answers a well-formed SHA back
		// whether or not the object is present, which is how a head SHA produced on
		// another machine reached `git worktree add` and died there as
		// `fatal: invalid reference`.
		it('fetches a detach base commit this clone does not have, then provisions at it', async () => {
			let present = false;
			gitHandler = (args) => {
				if (args[0] === 'fetch' && args[2] === HEAD_SHA) {
					present = true;
					return { stdout: '' };
				}
				return detachWorld({ present: () => present })(args);
			};

			const handle = await makeManager().provision('14', {
				detach: true,
				baseBranch: HEAD_SHA,
			});

			expect(gitCalls.filter((c) => c[0] === 'fetch')).toEqual([
				['fetch', 'origin'],
				['fetch', 'origin', HEAD_SHA],
			]);
			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', '--detach', WORKTREE_14, HEAD_SHA]);
			expect(handle).toMatchObject({ branch: HEAD_SHA, detached: true });
		});

		it('fails naming the commit and the failed fetch when the commit cannot be obtained', async () => {
			gitHandler = (args) => {
				if (args[0] === 'fetch') throw new Error('git fetch origin failed: Connection refused');
				return detachWorld({ present: false })(args);
			};

			const err = await makeManager()
				.provision('14', { detach: true, baseBranch: HEAD_SHA })
				.catch((e: unknown) => e);

			expect(err).toBeInstanceOf(CommitUnavailableError);
			const message = (err as Error).message;
			// The cause the operator never saw: the fetch, and why it failed.
			expect(message).toContain(HEAD_SHA);
			expect(message).toContain('Connection refused');
			expect(message).toContain(REPO_ROOT);
			// Never git's own symptom, which sent operators to check the PR and the SHA.
			expect(message).not.toContain('invalid reference');
			// The checkout was never attempted, so nothing was left half-created.
			expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'add')).toBe(false);
			expect(releaseWorktreeLeaseMock).toHaveBeenCalled();
		});

		it('names a failed fetch when the checkout itself fails afterwards', async () => {
			gitHandler = (args) => {
				if (args[0] === 'fetch') throw new Error('Could not resolve host: github.com');
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'add') {
					throw new Error('fatal: invalid reference: origin/main');
				}
				return { stdout: '' };
			};

			await expect(makeManager().provision('14')).rejects.toThrow(
				/Could not resolve host: github.com/,
			);
		});

		// Issue #1401, shape 1: Resolve-conflicts on a worker whose fetch timed out. The
		// PR branch is on origin, but this clone has never seen it, so the checkout
		// fails on git's `invalid reference` — a fact about the machine, not the run.
		it('raises a branch-unavailable failure when an existing branch cannot be checked out after a failed fetch', async () => {
			// Neither `refs/heads/issue-14` nor `refs/remotes/origin/issue-14` exists here.
			const failures: Record<string, string> = {
				fetch: 'ssh: connect to host github.com port 22: Operation timed out',
				'rev-parse refs/heads/issue-14': 'fatal: Needed a single revision',
				'rev-parse refs/remotes/origin/issue-14': 'fatal: Needed a single revision',
				'worktree add': 'fatal: invalid reference: issue-14',
			};
			gitHandler = (args) => {
				const failure =
					failures[args[0]] ??
					failures[`${args[0]} ${args[1]}`] ??
					failures[`${args[0]} ${args[3]}`];
				if (failure) throw new Error(failure);
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				return { stdout: '' };
			};

			const err = await makeManager()
				.provision('14', { createBranch: false, branch: 'issue-14' })
				.catch((e: unknown) => e);

			expect(err).toBeInstanceOf(BranchUnavailableError);
			// The subclass is what routes it through #1018's deferral and re-routing.
			expect(err).toBeInstanceOf(CommitUnavailableError);
			const message = (err as Error).message;
			expect(message).toContain("Branch 'issue-14'");
			expect(message).toContain('port 22: Operation timed out');
			expect(message).toContain('invalid reference: issue-14');
			expect(message).toContain(REPO_ROOT);
			expect(message).toContain('another enrolled worker');
			expect(releaseWorktreeLeaseMock).toHaveBeenCalled();
		});

		it('keeps a plain error when the existing branch is in this clone and the checkout fails anyway', async () => {
			gitHandler = (args) => {
				if (args[0] === 'fetch') throw new Error('Could not resolve host: github.com');
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'add') {
					throw new Error('fatal: could not create work tree dir');
				}
				return { stdout: '' };
			};

			const err = await makeManager()
				.provision('14', { createBranch: false, branch: 'issue-14' })
				.catch((e: unknown) => e);

			expect(err).toBeInstanceOf(Error);
			expect(err).not.toBeInstanceOf(CommitUnavailableError);
			expect((err as Error).message).toMatch(/Could not resolve host: github.com/);
		});

		it('exposes the failed provision fetch to the phase, and clears it after a fetch that succeeds', async () => {
			let fetchFails = true;
			gitHandler = (args) => {
				if (args[0] === 'fetch' && fetchFails) throw new Error('Could not resolve hostname');
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				return { stdout: '' };
			};
			const manager = makeManager();
			expect(manager.provisionFetchError).toBeUndefined();

			await manager.provision('14', { createBranch: false, branch: 'issue-14' });
			expect(manager.provisionFetchError).toMatch(/Could not resolve hostname/);

			fetchFails = false;
			await manager.provision('15', { createBranch: false, branch: 'issue-15' });
			expect(manager.provisionFetchError).toBeUndefined();
		});

		it('skips the fetch when fetch is false', async () => {
			await makeManager().provision('14', { fetch: false });
			expect(gitCalls.some((c) => c[0] === 'fetch')).toBe(false);
		});

		it('continues (best-effort) when git fetch fails', async () => {
			gitHandler = (args) => (args[0] === 'fetch' ? new Error('no remote') : { stdout: '' });
			const handle = await makeManager().provision('14');
			expect(handle.path).toBe(WORKTREE_14);
			expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'add')).toBe(true);
		});

		it('throws when createBranch is false and no branch is given', async () => {
			await expect(makeManager().provision('14', { createBranch: false })).rejects.toThrow(
				/without an explicit 'branch'/,
			);
			expect(gitCalls.some((c) => c[1] === 'add')).toBe(false);
		});

		it('reclaims a safe stale checkout on collision and re-provisions (issue #367)', async () => {
			existingPaths.add(WORKTREE_14);
			const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });
			const handle = await new GitWorktreeManager(project).provision('14');

			// Atomically acquired the lease, removed the stale checkout, then re-added.
			expect(tryClaimWorktreeLeaseMock).toHaveBeenCalledWith('project-1', '14', expect.any(String));
			expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', WORKTREE_14]);
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'-b',
				'issue-14',
				WORKTREE_14,
				'origin/main',
			]);
			expect(handle.path).toBe(WORKTREE_14);
			expect(releaseWorktreeLeaseMock).not.toHaveBeenCalled();
		});

		it('reclaims through the original provision options (existing branch checkout)', async () => {
			existingPaths.add(WORKTREE_14);
			await makeManager().provision('14', { createBranch: false, branch: 'issue-14-feature' });
			expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', WORKTREE_14]);
			expect(gitCalls.at(-1)).toEqual(['worktree', 'add', WORKTREE_14, 'issue-14-feature']);
		});

		it('blocks (live-leased) without removing when the lease cannot be acquired', async () => {
			existingPaths.add(WORKTREE_14);
			tryClaimWorktreeLeaseMock.mockResolvedValue(false);

			const err = await makeManager()
				.provision('14')
				.catch((e) => e);
			expect(err).toBeInstanceOf(BlockedRecoveryError);
			expect(err.reason).toBe('live-leased');
			expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
			expect(gitCalls.some((c) => c[1] === 'add')).toBe(false);
			// Never acquired, so nothing to release.
			expect(releaseWorktreeLeaseMock).not.toHaveBeenCalled();
		});

		it('reports real provisioning contention when no checkout exists yet', async () => {
			tryClaimWorktreeLeaseMock.mockResolvedValue(false);

			const err = await makeManager()
				.provision('14')
				.catch((error) => error);
			expect(err).toBeInstanceOf(BlockedRecoveryError);
			expect(err.message).toContain('provisioning');
			expect(err.message).toContain('did not acquire the task lease');
			expect(err.message).not.toContain('existing checkout');
			// Never send the operator to wait for a provisioner that may not exist, or
			// to go clearing lease files by hand: the lease is bounded (issue #717).
			expect(err.message).not.toMatch(/wait for/i);
			expect(err.message).toMatch(/outlives its expiry/);
		});

		describe('stale-lease take-over (issue #427)', () => {
			const RUN_ID = 'run-abc';
			// Clean, on a branch, whose upstream is 2 commits behind local HEAD —
			// keyed by `<subcommand> <first arg>` so the handler stays a lookup.
			const UNPUSHED_BRANCH_STDOUT: Record<string, string> = {
				'symbolic-ref --short': 'issue-14\n',
				'rev-parse --abbrev-ref': 'origin/issue-14\n',
				'rev-list --count': '2\n',
			};

			it('adopts an ownerless lease and reclaims the safe checkout behind it', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });

				const handle = await new GitWorktreeManager(project).provision('14', { runId: RUN_ID });

				// Compare-and-set against the token actually observed, not a guess.
				expect(takeOverWorktreeLeaseMock).toHaveBeenCalledWith(
					'project-1',
					'14',
					'stale-token',
					expect.any(String),
				);
				expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', WORKTREE_14]);
				expect(gitCalls.at(-1)).toEqual([
					'worktree',
					'add',
					'-b',
					'issue-14',
					WORKTREE_14,
					'origin/main',
				]);
				expect(handle.path).toBe(WORKTREE_14);
				expect(releaseWorktreeLeaseMock).not.toHaveBeenCalled();
			});

			it('provisions fresh for a bare orphan lease with no checkout on disk', async () => {
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);

				const handle = await makeManager().provision('14', { runId: RUN_ID });

				expect(takeOverWorktreeLeaseMock).toHaveBeenCalled();
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
				expect(gitCalls.at(-1)).toEqual([
					'worktree',
					'add',
					'-b',
					'issue-14',
					WORKTREE_14,
					'origin/main',
				]);
				expect(handle.path).toBe(WORKTREE_14);
			});

			it('claims outright when the lease expired between the failed claim and the read', async () => {
				tryClaimWorktreeLeaseMock.mockResolvedValueOnce(false).mockResolvedValue(true);
				readWorktreeLeaseMock.mockResolvedValue(null);

				const handle = await makeManager().provision('14', { runId: RUN_ID });

				expect(takeOverWorktreeLeaseMock).not.toHaveBeenCalled();
				expect(handle.path).toBe(WORKTREE_14);
			});

			it('still blocks (live-leased) when another run for the task is running', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				hasLiveRunForTaskMock.mockResolvedValue(true);

				const err = await makeManager()
					.provision('14', { runId: RUN_ID })
					.catch((e) => e);
				expect(err).toBeInstanceOf(BlockedRecoveryError);
				expect(err.reason).toBe('live-leased');
				expect(takeOverWorktreeLeaseMock).not.toHaveBeenCalled();
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
				expect(releaseWorktreeLeaseMock).not.toHaveBeenCalled();
			});

			it('still blocks (live-leased) when an executing dispatch owns the task', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				hasExecutingDispatchForTaskMock.mockResolvedValue(true);

				const err = await makeManager()
					.provision('14', { runId: RUN_ID })
					.catch((e) => e);
				expect(err.reason).toBe('live-leased');
				expect(takeOverWorktreeLeaseMock).not.toHaveBeenCalled();
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
			});

			it('blocks (live-leased) when a concurrent claimant won the take-over race', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				takeOverWorktreeLeaseMock.mockResolvedValue(false);

				const err = await makeManager()
					.provision('14', { runId: RUN_ID })
					.catch((e) => e);
				expect(err.reason).toBe('live-leased');
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
			});

			it('retains a dirty checkout behind an adopted stale lease', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				gitHandler = (args) =>
					args[0] === 'status' && args[1] === '--porcelain'
						? { stdout: ' M file.ts\n' }
						: { stdout: '' };

				const err = await makeManager()
					.provision('14', { runId: RUN_ID })
					.catch((e) => e);
				expect(err).toBeInstanceOf(BlockedRecoveryError);
				expect(err.reason).toBe('dirty');
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
				// The adopted lease is handed back under our own token.
				expect(releaseWorktreeLeaseMock).toHaveBeenCalledWith('swarm', '14', expect.any(String));
			});

			it('retains a checkout with unpushed commits behind an adopted stale lease', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				gitHandler = (args) => ({
					stdout: UNPUSHED_BRANCH_STDOUT[`${args[0]} ${args[1] ?? ''}`.trim()] ?? '',
				});

				const err = await makeManager()
					.provision('14', { runId: RUN_ID })
					.catch((e) => e);
				expect(err.reason).toBe('unpushed');
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
				expect(releaseWorktreeLeaseMock).toHaveBeenCalled();
			});

			it('does not consult liveness at all without a runId', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);

				const err = await makeManager()
					.provision('14')
					.catch((e) => e);
				expect(err.reason).toBe('live-leased');
				expect(hasLiveRunForTaskMock).not.toHaveBeenCalled();
				expect(hasExecutingDispatchForTaskMock).not.toHaveBeenCalled();
				expect(takeOverWorktreeLeaseMock).not.toHaveBeenCalled();
			});
		});

		describe("a run's own checkout from an earlier attempt (issue #1140)", () => {
			const RUN_ID = 'run-abc';
			const DIRTY_STDOUT: Record<string, string> = {
				'symbolic-ref --short': 'issue-14\n',
				'status --porcelain': ' M file.ts\n',
			};
			const UNPUSHED_STDOUT: Record<string, string> = {
				'symbolic-ref --short': 'issue-14\n',
				'rev-parse --abbrev-ref': 'origin/issue-14\n',
				'rev-list --count': '2\n',
			};
			let warn: ReturnType<typeof vi.spyOn>;

			beforeEach(() => {
				warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
			});

			afterEach(() => {
				warn.mockRestore();
			});

			/** The store-backed runtime, attributing the task's artifacts to `owner`. */
			function managerOwnedBy(owner: string, overrides: Partial<WorktreeRuntime> = {}) {
				const runtime: WorktreeRuntime = {
					...storeBackedWorktreeRuntime,
					isOwnedByRun: vi.fn(async (_projectId: string, _taskId: string, runId: string) => {
						return runId === owner;
					}),
					...overrides,
				};
				const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });
				return { manager: new GitWorktreeManager(project, runtime), runtime };
			}

			function worldFrom(stdout: Record<string, string>): (args: string[]) => GitOutcome {
				return (args) => ({ stdout: stdout[`${args[0]} ${args[1] ?? ''}`.trim()] ?? '' });
			}

			it('reclaims its own dirty checkout and re-provisions, reading ownership before the lease', async () => {
				// The incident: this run's own pin, a dirty tree, and the same runId.
				existingPaths.add(WORKTREE_14);
				existingPaths.add(`${WORKTREE_14}/swarm_checkpoint.json`);
				gitHandler = worldFrom(DIRTY_STDOUT);
				const { manager, runtime } = managerOwnedBy(RUN_ID);

				const handle = await manager.provision('14', { runId: RUN_ID });

				// Claiming the lease clears this run's own pin, so ownership is read first.
				expect(vi.mocked(runtime.isOwnedByRun).mock.invocationCallOrder[0]).toBeLessThan(
					tryClaimWorktreeLeaseMock.mock.invocationCallOrder[0],
				);
				expect(runtime.isOwnedByRun).toHaveBeenCalledWith('project-1', '14', RUN_ID);
				expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', WORKTREE_14]);
				expect(gitCalls).toContainEqual(['branch', '-D', 'issue-14']);
				expect(gitCalls).toContainEqual([
					'worktree',
					'add',
					'-b',
					'issue-14',
					WORKTREE_14,
					'origin/main',
				]);
				expect(handle.path).toBe(WORKTREE_14);
				expect(releaseWorktreeLeaseMock).not.toHaveBeenCalled();
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining("this run's own checkout"),
					expect.objectContaining({
						projectId: 'project-1',
						taskId: '14',
						runId: RUN_ID,
						path: WORKTREE_14,
						hasCheckpoint: true,
					}),
				);
			});

			it('reclaims its own checkout with unpushed commits behind its own stale lease', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				gitHandler = worldFrom(UNPUSHED_STDOUT);
				const { manager } = managerOwnedBy(RUN_ID);

				await manager.provision('14', { runId: RUN_ID });

				expect(takeOverWorktreeLeaseMock).toHaveBeenCalled();
				expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', WORKTREE_14]);
				expect(warn).toHaveBeenCalledWith(
					expect.any(String),
					expect.objectContaining({ hasCheckpoint: false }),
				);
			});

			it("still retains another run's dirty checkout", async () => {
				existingPaths.add(WORKTREE_14);
				gitHandler = worldFrom(DIRTY_STDOUT);
				const { manager } = managerOwnedBy('run-other');

				const err = await manager.provision('14', { runId: RUN_ID }).catch((e) => e);

				expect(err).toBeInstanceOf(BlockedRecoveryError);
				expect(err.reason).toBe('dirty');
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
				expect(releaseWorktreeLeaseMock).toHaveBeenCalled();
			});

			it("still blocks (resumable-owner) on another run's pin, even behind its own stale lease", async () => {
				existingPaths.add(WORKTREE_14);
				gitHandler = worldFrom(DIRTY_STDOUT);
				hasResumableDeferredRunMock.mockResolvedValue(true);
				const { manager } = managerOwnedBy(RUN_ID);

				const err = await manager.provision('14', { runId: RUN_ID }).catch((e) => e);

				expect(err.reason).toBe('resumable-owner');
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
				expect(releaseWorktreeLeaseMock).toHaveBeenCalled();
			});

			it('keeps the full gate without a runId', async () => {
				existingPaths.add(WORKTREE_14);
				gitHandler = worldFrom(DIRTY_STDOUT);
				const { manager, runtime } = managerOwnedBy(RUN_ID);

				const err = await manager.provision('14').catch((e) => e);

				expect(err.reason).toBe('dirty');
				expect(runtime.isOwnedByRun).not.toHaveBeenCalled();
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
			});

			it('still blocks (live-leased) while a live owner holds the lease', async () => {
				existingPaths.add(WORKTREE_14);
				tryClaimWorktreeLeaseMock.mockResolvedValue(false);
				gitHandler = worldFrom(DIRTY_STDOUT);
				const { manager } = managerOwnedBy(RUN_ID, { hasLiveOwner: vi.fn(async () => true) });

				const err = await manager.provision('14', { runId: RUN_ID }).catch((e) => e);

				expect(err.reason).toBe('live-leased');
				expect(takeOverWorktreeLeaseMock).not.toHaveBeenCalled();
				expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
				expect(releaseWorktreeLeaseMock).not.toHaveBeenCalled();
			});
		});

		it('blocks (resumable-owner) and releases the held lease without removing', async () => {
			existingPaths.add(WORKTREE_14);
			hasResumableDeferredRunMock.mockResolvedValue(true);
			const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });

			const err = await new GitWorktreeManager(project).provision('14').catch((e) => e);
			expect(err).toBeInstanceOf(BlockedRecoveryError);
			expect(err.reason).toBe('resumable-owner');
			expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
			expect(releaseWorktreeLeaseMock).toHaveBeenCalledWith('project-1', '14', expect.any(String));
		});

		it('blocks (dirty) and releases the held lease without removing', async () => {
			existingPaths.add(WORKTREE_14);
			gitHandler = (args) =>
				args[0] === 'status' && args[1] === '--porcelain'
					? { stdout: ' M file.ts\n' }
					: { stdout: '' };

			const err = await makeManager()
				.provision('14')
				.catch((e) => e);
			expect(err).toBeInstanceOf(BlockedRecoveryError);
			expect(err.reason).toBe('dirty');
			expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
			expect(releaseWorktreeLeaseMock).toHaveBeenCalled();
		});

		it('blocks (unpushed) and releases the held lease without removing', async () => {
			existingPaths.add(WORKTREE_14);
			// Clean, on a branch, whose upstream is 2 commits behind local HEAD.
			gitHandler = (args) => {
				if (args[0] === 'status' && args[1] === '--porcelain') return { stdout: '' };
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') {
					return { stdout: 'origin/issue-14\n' };
				}
				if (args[0] === 'rev-list' && args[1] === '--count') return { stdout: '2\n' };
				return { stdout: '' };
			};

			const err = await makeManager()
				.provision('14')
				.catch((e) => e);
			expect(err).toBeInstanceOf(BlockedRecoveryError);
			expect(err.reason).toBe('unpushed');
			expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
			expect(releaseWorktreeLeaseMock).toHaveBeenCalled();
		});

		it('releases the reclaim lease if re-provisioning fails after removal', async () => {
			existingPaths.add(WORKTREE_14);
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'add') {
					return Object.assign(new Error('exit 128'), { stderr: 'boom' });
				}
				return { stdout: '' };
			};
			const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });

			await expect(new GitWorktreeManager(project).provision('14')).rejects.toThrow(/boom/);
			expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', WORKTREE_14]);
			expect(releaseWorktreeLeaseMock).toHaveBeenCalledWith('project-1', '14', expect.any(String));
		});

		it('throws when the repo root does not exist', async () => {
			existingPaths = new Set();
			await expect(makeManager().provision('14')).rejects.toThrow(/repo root does not exist/);
			expect(gitCalls).toHaveLength(0);
		});

		it('throws when the repo root is not a git repository', async () => {
			gitHandler = (args) =>
				args[0] === 'rev-parse' ? new Error('fatal: not a git repository') : { stdout: '' };
			await expect(makeManager().provision('14')).rejects.toThrow(/Not a git repository/);
		});

		it('surfaces git stderr when worktree add fails', async () => {
			gitHandler = (args) => {
				if (args[1] === 'add') return Object.assign(new Error('exit 128'), { stderr: 'boom' });
				return { stdout: '' };
			};
			await expect(makeManager().provision('14')).rejects.toThrow(/git worktree add.*boom/);
		});

		it('deletes an orphaned local branch (no matching ref on origin) before retrying worktree add', async () => {
			gitHandler = (args) => {
				if (args[0] === 'branch' && args[1] === '--list') return { stdout: '  issue-14\n' };
				if (args[0] === 'ls-remote') return { stdout: '' };
				return { stdout: '' };
			};
			const handle = await makeManager().provision('14');

			expect(gitCalls).toContainEqual(['branch', '--list', 'issue-14']);
			expect(gitCalls).toContainEqual(['ls-remote', '--heads', 'origin', 'issue-14']);
			expect(gitCalls).toContainEqual(['branch', '-D', 'issue-14']);
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'-b',
				'issue-14',
				WORKTREE_14,
				'origin/main',
			]);
			expect(handle.branch).toBe('issue-14');
		});

		it('leaves a local branch alone (and lets worktree add fail) when origin already has a matching ref', async () => {
			gitHandler = (args) => {
				if (args[0] === 'branch' && args[1] === '--list') return { stdout: '  issue-14\n' };
				if (args[0] === 'ls-remote') return { stdout: 'abc123\trefs/heads/issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'add') {
					return Object.assign(new Error('exit 128'), {
						stderr: "fatal: a branch named 'issue-14' already exists",
					});
				}
				return { stdout: '' };
			};

			await expect(makeManager().provision('14')).rejects.toThrow(/already exists/);
			expect(gitCalls.some((c) => c[0] === 'branch' && c[1] === '-D')).toBe(false);
		});

		it('leaves a local branch alone when the remote check itself fails (cannot verify)', async () => {
			gitHandler = (args) => {
				if (args[0] === 'branch' && args[1] === '--list') return { stdout: '  issue-14\n' };
				if (args[0] === 'ls-remote') return new Error('could not resolve host');
				if (args[0] === 'worktree' && args[1] === 'add') {
					return Object.assign(new Error('exit 128'), {
						stderr: "fatal: a branch named 'issue-14' already exists",
					});
				}
				return { stdout: '' };
			};

			await expect(makeManager().provision('14')).rejects.toThrow(/already exists/);
			expect(gitCalls.some((c) => c[0] === 'branch' && c[1] === '-D')).toBe(false);
		});

		it('skips the orphaned-branch check entirely for detached or existing-branch checkouts', async () => {
			await makeManager().provision('14', { detach: true });
			expect(gitCalls.some((c) => c[0] === 'branch')).toBe(false);

			gitCalls.length = 0;
			await makeManager().provision('14', { createBranch: false, branch: 'issue-14-x' });
			expect(gitCalls.some((c) => c[0] === 'branch')).toBe(false);
		});

		it('claims a worktree lease after successful provision', async () => {
			const project = createMockProjectConfig({ id: 'project-1' });
			const manager = new GitWorktreeManager(project);
			await manager.provision('14');
			expect(claimWorktreeLeaseMock).toHaveBeenCalledWith('project-1', '14', expect.any(String));
		});

		it('concurrent provisions: only one succeeds and a failed loser cannot release the winner lease', async () => {
			existingPaths.add(WORKTREE_14);
			const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });
			const manager = new GitWorktreeManager(project);

			let activeLeaseToken: string | null = null;

			tryClaimWorktreeLeaseMock.mockImplementation(async (_projId, _tId, token) => {
				if (activeLeaseToken && activeLeaseToken !== token) {
					return false;
				}
				activeLeaseToken = token;
				return true;
			});

			releaseWorktreeLeaseMock.mockImplementation(async (_projId, _tId, token) => {
				if (token && activeLeaseToken === token) {
					activeLeaseToken = null;
				}
			});

			let resolveGitAddA!: () => void;
			const gitAddAPromise = new Promise<void>((resolve) => {
				resolveGitAddA = resolve;
			});

			let callCount = 0;
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'worktree' && args[1] === 'add') {
					callCount++;
					if (callCount === 1) {
						return gitAddAPromise.then(() => ({ stdout: '' }));
					}
				}
				return { stdout: '' };
			};

			const promiseA = manager.provision('14');

			await new Promise((r) => setTimeout(r, 10));
			const tokenA = activeLeaseToken;
			expect(tokenA).not.toBeNull();

			const promiseB = manager.provision('14');

			await expect(promiseB).rejects.toThrow(BlockedRecoveryError);
			expect(activeLeaseToken).toBe(tokenA);

			resolveGitAddA();
			const handleA = await promiseA;

			expect(handleA.path).toBe(WORKTREE_14);
			expect(activeLeaseToken).toBe(tokenA);
		});

		it('reclaims a safe pushed checkout and deletes the local branch ref before re-provisioning', async () => {
			existingPaths.add(WORKTREE_14);
			const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });
			const manager = new GitWorktreeManager(project);

			// The reclaim deletes the branch ref the removed checkout was on, so
			// `branch --list` must stop reporting it afterwards — otherwise the
			// provision that follows would (correctly) check the surviving branch out
			// instead of cutting it fresh (issue #558).
			let branchDeleted = false;
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref')
					return { stdout: 'origin/issue-14\n' };
				if (args[0] === 'rev-list' && args[1] === '--count') return { stdout: '0\n' };
				if (args[0] === 'branch' && args[1] === '-D') {
					branchDeleted = true;
					return { stdout: '' };
				}
				if (args[0] === 'branch' && args[1] === '--list')
					return { stdout: branchDeleted ? '' : '  issue-14\n' };
				if (args[0] === 'ls-remote') return { stdout: 'abc123\trefs/heads/issue-14\n' };
				return { stdout: '' };
			};

			const handle = await manager.provision('14');
			expect(handle.path).toBe(WORKTREE_14);
			expect(gitCalls).toContainEqual(['branch', '-D', 'issue-14']);
			expect(gitCalls.at(-1)).toEqual([
				'worktree',
				'add',
				'-b',
				'issue-14',
				WORKTREE_14,
				'origin/main',
			]);
		});

		it('detached HEAD: blocks reclaim/retention if HEAD has unpushed commits, succeeds if reachable', async () => {
			const project = createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT });
			const manager = new GitWorktreeManager(project);

			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') {
					throw new Error('not a symbolic ref');
				}
				if (args[0] === 'branch' && args[1] === '-r' && args[2] === '--contains') {
					return { stdout: '' };
				}
				return { stdout: '' };
			};

			let hasUnpushed = await manager.hasUnpushedWork('14');
			expect(hasUnpushed).toBe(true);

			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') {
					throw new Error('not a symbolic ref');
				}
				if (args[0] === 'branch' && args[1] === '-r' && args[2] === '--contains') {
					return { stdout: '  origin/main\n  origin/issue-14\n' };
				}
				return { stdout: '' };
			};

			hasUnpushed = await manager.hasUnpushedWork('14');
			expect(hasUnpushed).toBe(false);

			existingPaths.add(WORKTREE_14);
			gitHandler = (args) => {
				if (args[0] === 'symbolic-ref') {
					throw new Error('not a symbolic ref');
				}
				if (args[0] === 'branch' && args[1] === '-r' && args[2] === '--contains') {
					return { stdout: '' };
				}
				return { stdout: '' };
			};

			const err = await manager.provision('14').catch((e) => e);
			expect(err).toBeInstanceOf(BlockedRecoveryError);
			expect(err.reason).toBe('unpushed');
			expect(gitCalls.some((c) => c[0] === 'worktree' && c[1] === 'remove')).toBe(false);
		});
	});

	describe('cleanup', () => {
		it('force-removes the worktree when it exists', async () => {
			existingPaths.add(WORKTREE_14);
			await makeManager().cleanup('14');
			expect(gitCalls).toEqual([['worktree', 'remove', '--force', WORKTREE_14]]);
		});

		it('is a no-op when the worktree is already gone', async () => {
			await makeManager().cleanup('14');
			expect(gitCalls).toHaveLength(0);
		});

		it('releases the worktree lease unconditionally', async () => {
			existingPaths.add(WORKTREE_14);
			const project = createMockProjectConfig({ id: 'project-1' });
			const manager = new GitWorktreeManager(project);
			await manager.cleanup('14');
			expect(releaseWorktreeLeaseMock).toHaveBeenCalledWith('project-1', '14');

			// Also when the path does not exist
			existingPaths.delete(WORKTREE_14);
			releaseWorktreeLeaseMock.mockClear();
			await manager.cleanup('14');
			expect(releaseWorktreeLeaseMock).toHaveBeenCalledWith('project-1', '14');
		});

		// Issue #1484: what the run created outside the checkout is released before the
		// checkout goes, from inside it, under the task's own identity.
		it("runs the repository's cleanup command in the checkout before removing it", async () => {
			existingPaths.add(WORKTREE_14);
			runWorktreeCleanupCommandMock.mockImplementationOnce(async () => {
				expect(gitCalls).toHaveLength(0);
				return 'succeeded';
			});
			await makeManager({
				id: 'project-1',
				worktreeCleanupCommand: 'npm run test:db:down',
			}).cleanup('14');
			expect(runWorktreeCleanupCommandMock).toHaveBeenCalledWith(
				expect.objectContaining({
					command: 'npm run test:db:down',
					taskId: '14',
					cwd: WORKTREE_14,
					project: expect.objectContaining({ id: 'project-1' }),
				}),
			);
			expect(gitCalls).toEqual([['worktree', 'remove', '--force', WORKTREE_14]]);
		});

		it('runs no command when the repository declares none, or the checkout is gone', async () => {
			existingPaths.add(WORKTREE_14);
			await makeManager().cleanup('14');
			existingPaths.delete(WORKTREE_14);
			await makeManager({ worktreeCleanupCommand: 'npm run test:db:down' }).cleanup('14');
			expect(runWorktreeCleanupCommandMock).not.toHaveBeenCalled();
		});
	});

	describe('preserve', () => {
		// Issue #1484: a deferred, timed-out or cancelled run keeps its checkout, but
		// the run is over — its outside resources are released now, not at removal.
		it('runs the cleanup command for a preserved checkout, then records the preservation', async () => {
			existingPaths.add(WORKTREE_14);
			const preserve = vi.fn(async () => {});
			const runtime = { preserve } as unknown as WorktreeRuntime;
			const manager = new GitWorktreeManager(
				createMockProjectConfig({
					id: 'project-1',
					repoRoot: REPO_ROOT,
					worktreeCleanupCommand: 'npm run test:db:down',
				}),
				runtime,
			);
			await manager.preserve('14', 'run-1');
			expect(runWorktreeCleanupCommandMock).toHaveBeenCalledWith(
				expect.objectContaining({ command: 'npm run test:db:down', cwd: WORKTREE_14 }),
			);
			expect(preserve).toHaveBeenCalledWith('project-1', '14', 'run-1');
			expect(gitCalls).toHaveLength(0);
		});
	});

	/**
	 * The abandoned sweep's half of the lease lifecycle (issue #955). It force-removes
	 * checkouts holding real work, so "nothing is using this" has to still be true at
	 * the removal — which is why it *takes* the lease rather than reading it, and keeps
	 * holding it across the removal. The runtime is a fake here rather than the mocked
	 * store-backed one, because what is under test is which runtime operations the
	 * manager performs, and in what order.
	 */
	describe('claimForSweep', () => {
		function fakeRuntime(overrides: Partial<WorktreeRuntime> = {}) {
			const order: string[] = [];
			const runtime: WorktreeRuntime = {
				claim: vi.fn(async () => {}),
				tryClaim: vi.fn(async () => {
					order.push('tryClaim');
					return true;
				}),
				release: vi.fn(async () => {
					order.push('release');
				}),
				read: vi.fn(async () => null),
				takeOver: vi.fn(async () => true),
				isLeased: vi.fn(async () => false),
				hasLiveOwner: vi.fn(async () => false),
				isResumablePinned: vi.fn(async () => false),
				isOwnedByRun: vi.fn(async () => false),
				isCancellationRequested: vi.fn(async () => false),
				preserve: vi.fn(async () => {}),
				clearPreservation: vi.fn(async () => {}),
				...overrides,
			};
			const manager = new GitWorktreeManager(
				createMockProjectConfig({ id: 'project-1', repoRoot: REPO_ROOT }),
				runtime,
			);
			return { manager, runtime, order };
		}

		it('claims the lease and hands back the token the removal must be released under', async () => {
			const { manager, runtime } = fakeRuntime();

			const claim = await manager.claimForSweep('14');

			expect(claim.safe).toBe(true);
			expect(runtime.tryClaim).toHaveBeenCalledWith(
				'project-1',
				'14',
				claim.safe ? claim.token : undefined,
			);
			expect(runtime.release).not.toHaveBeenCalled();
		});

		it('blocks as live-leased when the lease has a live owner, and releases nothing', async () => {
			const { manager, runtime } = fakeRuntime({
				tryClaim: vi.fn(async () => false),
				read: vi.fn(async () => 'someone-elses-token'),
				hasLiveOwner: vi.fn(async () => true),
			});

			const claim = await manager.claimForSweep('14');

			expect(claim).toMatchObject({ safe: false, reason: 'live-leased' });
			expect(runtime.takeOver).not.toHaveBeenCalled();
			// Never ours, so releasing it would be handing away someone else's lease.
			expect(runtime.release).not.toHaveBeenCalled();
		});

		// Without the take-over an age-based sweep could never do its job: a checkout
		// untouched for ten days is one whose lease lapsed nine and a half days ago.
		it('takes over an orphaned lease, so a long-abandoned checkout is still sweepable', async () => {
			const { manager, runtime } = fakeRuntime({
				tryClaim: vi.fn(async () => false),
				read: vi.fn(async () => 'orphan-token'),
				hasLiveOwner: vi.fn(async () => false),
			});

			const claim = await manager.claimForSweep('14');

			expect(claim.safe).toBe(true);
			expect(runtime.takeOver).toHaveBeenCalledWith(
				'project-1',
				'14',
				'orphan-token',
				claim.safe ? claim.token : undefined,
			);
		});

		// The race F1 named, at the moment it is decided: the provisioner got there
		// first, so the sweep is told the checkout is live instead of deleting it.
		it('blocks when another provisioner won the race for the same lease', async () => {
			const { manager, runtime } = fakeRuntime({
				tryClaim: vi.fn(async () => false),
				read: vi.fn(async () => 'orphan-token'),
				hasLiveOwner: vi.fn(async () => false),
				takeOver: vi.fn(async () => false),
			});

			expect(await manager.claimForSweep('14')).toMatchObject({
				safe: false,
				reason: 'live-leased',
			});
			expect(runtime.release).not.toHaveBeenCalled();
		});

		it('gives the lease back when a resumable run pins the checkout', async () => {
			const { manager, runtime } = fakeRuntime({
				isResumablePinned: vi.fn(async () => true),
			});

			expect(await manager.claimForSweep('14')).toMatchObject({
				safe: false,
				reason: 'resumable-owner',
			});
			// Under our own token: a lease another provisioner has since taken over is
			// not this sweep's to drop.
			expect(runtime.release).toHaveBeenCalledWith('project-1', '14', expect.any(String));
		});

		it('honours an injected pin lookup, as the sweep passes one', async () => {
			const { manager } = fakeRuntime();
			const isResumablePinned = vi.fn(async () => true);

			expect(await manager.claimForSweep('14', isResumablePinned)).toMatchObject({
				safe: false,
				reason: 'resumable-owner',
			});
			expect(isResumablePinned).toHaveBeenCalledWith('project-1', '14');
		});

		// The whole point of the split from `cleanup`: releasing first would hand the
		// lease to a provisioner whose fresh checkout this removal would then destroy.
		it('removeCheckoutUnderLease force-removes without releasing the lease', async () => {
			const { manager, runtime, order } = fakeRuntime();
			existingPaths.add(WORKTREE_14);
			gitHandler = (args) => {
				if (args[0] === 'worktree' && args[1] === 'remove') order.push('remove');
				return { stdout: '' };
			};

			const claim = await manager.claimForSweep('14');
			await manager.removeCheckoutUnderLease('14');
			await manager.releaseSweepClaim('14', claim.safe ? claim.token : '');

			expect(gitCalls).toContainEqual(['worktree', 'remove', '--force', WORKTREE_14]);
			expect(order).toEqual(['tryClaim', 'remove', 'release']);
			expect(runtime.clearPreservation).toHaveBeenCalledWith('project-1', '14');
		});

		it('removeCheckoutUnderLease is a no-op for a checkout already gone', async () => {
			const { manager } = fakeRuntime();

			await manager.removeCheckoutUnderLease('14');

			expect(gitCalls).toHaveLength(0);
		});
	});

	describe('isClean', () => {
		it('returns true when git status --porcelain is empty', async () => {
			gitHandler = (args) => {
				if (args[0] === 'status' && args[1] === '--porcelain') {
					return { stdout: '' };
				}
				return { stdout: '' };
			};
			const manager = makeManager();
			const result = await manager.isClean('14');
			expect(result).toBe(true);
			const lastCallIndex = gitCalls.findIndex((c) => c[0] === 'status');
			expect(gitOpts[lastCallIndex]).toEqual({ cwd: WORKTREE_14 });
		});

		it('excludes SWARM scratch artifacts so they do not block reclaim', async () => {
			gitHandler = (args) => {
				if (args[0] === 'status' && args[1] === '--porcelain') return { stdout: '' };
				return { stdout: '' };
			};
			const result = await makeManager().isClean('14');
			expect(result).toBe(true);
			expect(gitCalls.find((args) => args[0] === 'status')).toEqual([
				'status',
				'--porcelain',
				'--',
				'.',
				':(exclude)implementation_handoff.json',
				':(exclude)review_handoff.json',
				':(exclude)respond_to_review_handoff.json',
				':(exclude)respond_to_ci_handoff.json',
				':(exclude)resolve_conflicts_handoff.json',
				':(exclude)swarm_checkpoint.json',
				':(exclude)swarm_pull_request.md',
				':(exclude).swarm_delivery.json',
			]);
		});

		it('returns false when git status --porcelain is non-empty', async () => {
			gitHandler = (args) => {
				if (args[0] === 'status' && args[1] === '--porcelain') {
					return { stdout: ' M package.json\n?? untracked.txt\n' };
				}
				return { stdout: '' };
			};
			const manager = makeManager();
			const result = await manager.isClean('14');
			expect(result).toBe(false);
		});

		it('returns false and does not throw when the git command errors', async () => {
			gitHandler = (args) => {
				if (args[0] === 'status' && args[1] === '--porcelain') {
					return new Error('git status failed');
				}
				return { stdout: '' };
			};
			const manager = makeManager();
			const result = await manager.isClean('14');
			expect(result).toBe(false);
		});
	});

	describe('list', () => {
		it('returns tracked worktrees excluding the main checkout', async () => {
			gitHandler = () => ({
				stdout: [
					`worktree ${REPO_ROOT}`,
					'HEAD abc123',
					'branch refs/heads/main',
					'',
					`worktree ${WORKTREE_14}`,
					'HEAD def456',
					'branch refs/heads/issue-14',
					'',
				].join('\n'),
			});
			expect(await makeManager().list()).toEqual([WORKTREE_14]);
		});

		it('excludes the main checkout even when repoRoot sits under a symlink', async () => {
			// repoRoot is given via a symlinked path (e.g. /tmp), but git reports the
			// realpath (/private/tmp). Canonicalizing both sides must still match, so
			// the main checkout is not leaked into the list.
			const SYMLINKED_ROOT = '/tmp/swarm/swarm';
			const REAL_ROOT = '/private/tmp/swarm/swarm';
			const REAL_WORKTREE = '/private/tmp/swarm/swarm/.swarm-workspaces/task-14';
			existingPaths = new Set([SYMLINKED_ROOT]);
			realpaths = new Map([[SYMLINKED_ROOT, REAL_ROOT]]);
			gitHandler = () => ({
				stdout: [
					`worktree ${REAL_ROOT}`,
					'HEAD abc123',
					'branch refs/heads/main',
					'',
					`worktree ${REAL_WORKTREE}`,
					'HEAD def456',
					'branch refs/heads/issue-14',
					'',
				].join('\n'),
			});
			expect(await makeManager({ repoRoot: SYMLINKED_ROOT }).list()).toEqual([REAL_WORKTREE]);
		});
	});

	// A remote worker resolves `repoRoot` from its own environment and reuses that
	// one path for every project it is enrolled in, so "is a git repo" is no longer
	// enough — it has to be the *assigned* repo (issue #535 review).
	describe('repo identity', () => {
		function handlerWithRemote(url: string | Error) {
			return (args: string[]) => {
				if (args[0] === 'remote') return url instanceof Error ? url : { stdout: `${url}\n` };
				if (args[0] === 'symbolic-ref') return { stdout: 'issue-14\n' };
				return { stdout: '' };
			};
		}

		it('refuses to provision in a checkout of a different repository', async () => {
			gitHandler = handlerWithRemote('git@github.com:someone-else/other-repo.git');

			await expect(makeManager().provision('14')).rejects.toThrow(
				/is a checkout of 'someone-else\/other-repo'/,
			);
		});

		it.each([
			['scp-style ssh', 'git@github.com:SmartTechBrewery/swarm.git'],
			['ssh url', 'ssh://git@github.com/SmartTechBrewery/swarm.git'],
			['https url', 'https://github.com/SmartTechBrewery/swarm'],
			['mixed case', 'https://github.com/smarttechbrewery/Swarm.git'],
		])('accepts the assigned repository via %s', async (_form, url) => {
			gitHandler = handlerWithRemote(url);

			await expect(makeManager().provision('14')).resolves.toMatchObject({ taskId: '14' });
		});

		it('skips verification when the checkout has no origin remote', async () => {
			// A local-only clone cannot be identified; refusing it would break every
			// fixture and every checkout that has not been pushed anywhere yet.
			gitHandler = handlerWithRemote(new Error('fatal: No such remote'));

			await expect(makeManager().provision('14')).resolves.toMatchObject({ taskId: '14' });
		});
	});
});
