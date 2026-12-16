/**
 * Provisions and tears down the per-task git worktrees SWARM runs agents inside
 * (PROJECT.md §4, ai/ARCHITECTURE.md "Worktree lifecycle"). Each task gets an
 * isolated checkout under `<repoRoot>/<worktreeRoot>/task-<id>/` so the automated
 * agent and the human developer can work the same repository at once without
 * stepping on each other's index — the worktree shares the main repo's `.git`, so
 * creation is near-instant and costs no network.
 *
 * Scope (SWARM-14): the git worktree add/remove lifecycle plus the sanity-check +
 * fetch that precede it (§4.2 steps 1, 2, 5). Environment grafting — symlinking
 * `node_modules`, `.env`, and build caches into the worktree (§4.2 step 3) — is a
 * separate task (SWARM-15); `provision` exposes a seam for it (see the note there)
 * rather than implementing it here.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ProjectConfig } from '../config/schema.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { provisionalTaskBranch } from '../pipeline/task-branch.js';
import { HANDOFF_FILENAMES, SCRATCH_PATHSPECS } from '../scm/delivery.js';
import { normalizeRepoSlug, resolveOriginRepoSlug } from '../scm/repo-slug.js';
import { BranchUnavailableError, CommitUnavailableError } from '../worktree/commit-availability.js';
import {
	BlockedRecoveryError,
	evaluateWorktreeLiveness,
	evaluateWorktreeReclaim,
	type LivenessDecision,
	type ReclaimDecision,
} from '../worktree/reclaim.js';
import { runWorktreeCleanupCommand } from '../worktree/task-resources.js';
import { storeBackedWorktreeRuntime, type WorktreeRuntime } from '../worktree/worktree-runtime.js';

const execFileAsync = promisify(execFile);

/**
 * Canonicalize a path for equality comparison. `git worktree list --porcelain`
 * reports realpaths (symlinks resolved), so plain `resolve` on our side can miss
 * a match when a component is symlinked (classic case: macOS `/tmp` →
 * `/private/tmp`) — which would leak the main checkout into `list()`. Falls back
 * to `resolve` for a path that doesn't exist on disk yet.
 */
function canonicalize(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

/**
 * Actionable text for a blocked collision — names why the existing checkout is
 * protected and how an operator resolves it, so the reason reaches the run row,
 * the board/PR comment, and the logs rather than an opaque "already exists".
 */
function collisionMessage(taskId: string, path: string, detail: string): string {
	return (
		`Worktree collision for task '${taskId}' at ${path}: the existing checkout ${detail}, ` +
		'so SWARM will not reclaim it automatically. Inspect it, push or discard any work, then ' +
		'remove it (`git worktree remove` or `swarm worktrees prune`) before re-running.'
	);
}

/**
 * Actionable text for a provision blocked at the *lease* gate with no checkout on
 * disk yet. It deliberately does not tell the operator to wait for a provisioner to
 * finish (issue #717): the lease may have no process behind it at all, and that
 * advice sent operators hunting a live owner that did not exist — then restarting
 * the daemon, since no control-plane action reaches a `.swarm-state` file on a
 * worker host. Every liveness answer behind this gate is bounded now
 * (`LEASE_TTL_MS`, `../worktree/host-local-runtime.ts`; `LEASE_TTL_SEC`,
 * `../worktree/worktree-lease.ts`), so re-running is the instruction that is
 * actually true on both runtimes. The expiry is described rather than quoted: this
 * module is runtime-agnostic, and a third copy of the TTL is one that can drift
 * from both of them.
 */
function provisionContentionMessage(taskId: string, path: string, detail: string): string {
	return (
		`Worktree provisioning for task '${taskId}' did not acquire the task lease for ${path}: ` +
		`${detail}. Re-run the task: a lease a running phase holds is released when that phase ` +
		'finishes, and one left behind by a dead owner stops being honoured once it outlives its ' +
		'expiry, so the next attempt takes it over — no worker restart, and no deleting files under ' +
		'.swarm-state by hand.'
	);
}

/** A provisioned worktree — the handle callers hold onto for the task's lifetime. */
export interface WorktreeHandle {
	/** The task identifier this worktree was provisioned for (usually the issue number). */
	taskId: string;
	/** Absolute path to the worktree checkout. */
	path: string;
	/**
	 * The branch checked out in the worktree. For a `detach`ed worktree there is no
	 * branch — this holds the ref the detached HEAD was placed at: the base branch
	 * for a deliberately detached checkout ({@link ProvisionOptions.detach}), or the
	 * branch the delivery still targets when provisioning had to detach to reach the
	 * right commit — because another worktree holds that branch (issue #558) or
	 * because the local ref had diverged from `origin/<branch>` (issue #829). See
	 * `resolveBranchCheckout`.
	 */
	branch: string;
	/** True when the worktree is in detached HEAD (see {@link ProvisionOptions.detach}). */
	detached: boolean;
}

/** Options for {@link GitWorktreeManager.provision}. */
export interface ProvisionOptions {
	/**
	 * Branch to check out in the worktree. Defaults to the task's provisional
	 * branch (`provisionalTaskBranch` — the repository's branch name pattern, or
	 * `issue-<n>` on the legacy prefix) when creating a branch; **required** when
	 * `createBranch` is false (there's no sensible default for an existing checkout
	 * target).
	 */
	branch?: string;
	/**
	 * When true (the default), cut `branch` fresh off `baseBranch` — the
	 * implementation-phase flow. When false, check out an existing `branch` (e.g.
	 * a PR branch for the review / respond-to-review phases).
	 */
	createBranch?: boolean;
	/**
	 * Ref the new branch is cut from when `createBranch` is true. Defaults to the
	 * project's `baseBranch`.
	 *
	 * Read through `origin/<baseBranch>` when that remote-tracking ref exists, so the
	 * branch starts from the fetched base rather than from whatever this host last
	 * pulled into its local branch. A value that names no remote branch — the Review
	 * phase passes a head SHA — is used verbatim.
	 */
	baseBranch?: string;
	/**
	 * Check out `baseBranch` in **detached HEAD** instead of on a branch — for a
	 * read-only phase (Planning: explore the code, write `proposed_plan.md`, throw
	 * the checkout away) that must not create or hold a task branch. It sidesteps
	 * two problems a branch would cause here: `git worktree add <path> main` refuses
	 * because `main` is already checked out in the primary tree, and cutting a fresh
	 * `issue-<n>` branch would both collide with the implementation phase (which
	 * wants that branch) and leave an orphan branch that breaks a re-run. Detached
	 * HEAD claims no branch, so cleanup is just `worktree remove` with nothing to
	 * delete. Takes precedence over `createBranch`; `branch` is ignored when set.
	 */
	detach?: boolean;
	/**
	 * Run `git fetch origin` before creating the worktree so the branch is cut
	 * from up-to-date refs (§4.2 step 1). Defaults to true; the fetch is
	 * best-effort — a failure (e.g. no remote yet) is logged, not fatal.
	 *
	 * What the fetch updates is `refs/remotes/origin/*` only, which is why the base
	 * is resolved through `origin/<baseBranch>` rather than the local branch of that
	 * name: fetching and then cutting from the local ref leaves the fetch with no
	 * effect on where the branch starts.
	 */
	fetch?: boolean;
	/**
	 * The run this provisioning belongs to. Used only by the collision gate, to
	 * tell a lease held by a *different* live run from an orphan left behind by a
	 * crashed or already-settled one — including this run's own dead previous
	 * attempt (issue #427). Omitting it keeps the strictly fail-closed behaviour:
	 * any held lease blocks.
	 */
	runId?: string;
	/**
	 * Cut `branch` afresh from the base even when a local or remote branch of that
	 * name already exists (issue #1334) — for an Implementation that starts over after
	 * its earlier pull request was closed, and must not resume that pull request's
	 * finished work. The local branch ref is reset to the base (`worktree add -B`);
	 * when another worktree holds the branch, the base is checked out detached
	 * instead, which still delivers, since the push names the branch explicitly.
	 * Ignored with {@link detach} or `createBranch: false`.
	 */
	resetBranch?: boolean;
}

/**
 * Why the provision-time lease gate let this attempt through, or did not
 * (issue #427). `contended` and `live-owner` both block; they are distinguished
 * only so the blocked message names the reason the gate actually found.
 */
type ProvisionLeaseOutcome = 'acquired' | 'live-owner' | 'contended';

/**
 * What {@link GitWorktreeManager.claimForSweep} found: either the sweep now *holds*
 * the task lease — `token` is what it releases under, and what it must keep holding
 * across the removal — or the checkout is in use, reported with the same reasons
 * {@link LivenessDecision} carries so a caller need not learn a second vocabulary.
 */
export type SweepClaim = { safe: true; token: string } | Extract<LivenessDecision, { safe: false }>;

/** Manages the git-worktree lifecycle for one SWARM project. Construct one per project. */
export class GitWorktreeManager {
	/**
	 * The provision-time `git fetch origin` failure, when this manager's last fetch
	 * failed (issue #1018) — the cause every later "the ref is not here" symptom has
	 * to be able to name. Per instance because a manager is constructed per
	 * provisioning call site, so it can never describe another task's fetch.
	 */
	private lastFetchError?: string;

	/**
	 * Why this manager's last provision-time `git fetch origin` failed, or `undefined`
	 * when it succeeded or never ran. Read by the branch phases (issue #1401) to tell
	 * an agent that stopped because it could not sync with origin from one that
	 * merely wrote no hand-off (`assertBranchSyncReachedOrigin`, `../worktree/commit-availability.ts`).
	 */
	get provisionFetchError(): string | undefined {
		return this.lastFetchError;
	}

	constructor(
		private readonly project: ProjectConfig,
		private readonly runtime: WorktreeRuntime = storeBackedWorktreeRuntime,
	) {}

	/** Absolute path to the worktree for `taskId` — `<repoRoot>/<worktreeRoot>/task-<id>` (§4.1). */
	worktreePath(taskId: string): string {
		return resolve(this.project.repoRoot, this.project.worktreeRoot, `task-${taskId}`);
	}

	/** Reclaim an existing preserved checkout, or return undefined when it is gone. */
	async reuse(
		taskId: string,
		branch: string,
		detached: boolean,
		isReusable?: (path: string) => boolean,
	): Promise<WorktreeHandle | undefined> {
		const path = this.worktreePath(taskId);
		if (!existsSync(path)) return undefined;
		if (isReusable && !isReusable(path)) return undefined;
		await this.runtime.claim(this.project.id, taskId);
		return { taskId, path, branch, detached };
	}

	/** Store/runtime-backed helpers shared with the resume/recovery gate. */
	async claimLease(taskId: string): Promise<void> {
		await this.runtime.claim(this.project.id, taskId);
	}

	/** See {@link WorktreeRuntime.awaitOwnRunRelease} (issue #1421). */
	async awaitOwnRunRelease(taskId: string): Promise<void> {
		await this.runtime.awaitOwnRunRelease?.(this.project.id, taskId);
	}

	async releaseLease(taskId: string): Promise<void> {
		await this.runtime.release(this.project.id, taskId);
	}

	async isLeased(taskId: string): Promise<boolean> {
		return this.runtime.isLeased(this.project.id, taskId);
	}

	async isCancellationRequested(runId: string): Promise<boolean> {
		return this.runtime.isCancellationRequested(runId);
	}

	async preserve(taskId: string, runId?: string): Promise<void> {
		// The run is over even though its checkout stays — a deferred, timed-out or
		// cancelled run keeps it for a later attempt — so what the agent created
		// outside the checkout is released now rather than left running until then
		// (issue #1484). A later attempt recreates what it needs under the same name.
		await this.releaseTaskResources(taskId, 'run ended, checkout preserved');
		await this.runtime.preserve(this.project.id, taskId, runId);
	}

	/**
	 * Run the repository's declared `worktreeCleanupCommand` in the task's checkout
	 * (issue #1484, `../worktree/task-resources.ts`). Read off this manager's project,
	 * which a DB-free worker's fleet sweep and discard build from their control frames
	 * — the frames carry the command for exactly that reason
	 * (`../transport/{worktree-sweep,checkout-discard}.ts`). A no-op when the repository
	 * declares none or the checkout is not on disk — the command runs *in* it, and a
	 * project's scripts are not guaranteed to exist anywhere else. Never throws:
	 * {@link runWorktreeCleanupCommand} logs and bounds every failure, so releasing
	 * resources can never fail the phase or block the removal it precedes.
	 */
	async releaseTaskResources(taskId: string, reason: string): Promise<void> {
		const command = this.project.worktreeCleanupCommand;
		if (!command) return;
		const path = this.worktreePath(taskId);
		if (!existsSync(path)) return;
		await runWorktreeCleanupCommand({ command, project: this.project, taskId, cwd: path, reason });
	}

	async evaluateReclaim(
		taskId: string,
		isResumablePinned = this.runtime.isResumablePinned,
	): Promise<ReclaimDecision> {
		return evaluateWorktreeReclaim(this, this.project.id, taskId, {
			isLeased: this.runtime.isLeased,
			isResumablePinned,
		});
	}

	/**
	 * Take the task lease *for* the age-based abandoned sweep
	 * (`../worktree/abandoned.ts`, issue #951), and answer the "is anything using
	 * this right now" half of {@link evaluateReclaim} from under it.
	 *
	 * Asking and then removing is not enough here, and that is the whole reason this
	 * is a claim rather than a read: the sweep force-removes a checkout — dirty and
	 * unpushed work included — so a provisioner that claims the task between the
	 * answer and the removal would have its brand-new checkout deleted underneath a
	 * running phase. The lease is acquired through the very same gate a provision
	 * uses ({@link acquireProvisionLease}), so the two contend by compare-and-set:
	 * whichever gets there first wins, and the loser is told the checkout is live.
	 * Acquiring it through *that* gate rather than a bare `tryClaim` also keeps the
	 * sweep able to do its job at all — a ten-day-old checkout's lease is long past
	 * its expiry, and an orphan with no live owner is taken over rather than treated
	 * as an owner.
	 *
	 * The pin check runs after the claim, for the same reason and in the gate's own
	 * order: a resumable run pins a checkout it is not currently leasing, so that
	 * answer must also be taken while nothing else can start. The lease is released
	 * again when it blocks, so a kept checkout is left exactly as it was found.
	 */
	async claimForSweep(
		taskId: string,
		isResumablePinned = this.runtime.isResumablePinned,
	): Promise<SweepClaim> {
		const token = randomUUID();
		const acquired = await this.acquireProvisionLease(taskId, token);
		if (acquired !== 'acquired') {
			return {
				safe: false,
				reason: 'live-leased',
				detail:
					acquired === 'live-owner'
						? 'is leased by a live run'
						: 'is leased, and the lease was claimed by another provisioner first or could not be verified',
			};
		}
		// `isLeased: false` because the only lease there can be now is the one just
		// taken — the same substitution the provision-time reclaim gate makes below.
		const liveness = await evaluateWorktreeLiveness(this.project.id, taskId, {
			isLeased: async () => false,
			isResumablePinned,
		});
		if (!liveness.safe) {
			await this.releaseSweepClaim(taskId, token);
			return liveness;
		}
		return { safe: true, token };
	}

	/**
	 * Give back a claim taken by {@link claimForSweep} — under its own token, so a
	 * lease another provisioner has since legitimately taken over is never released
	 * by the sweep that used to hold it.
	 */
	async releaseSweepClaim(taskId: string, token: string): Promise<void> {
		await this.runtime.release(this.project.id, taskId, token);
	}

	/**
	 * Provision an isolated worktree for `taskId` and return its handle.
	 *
	 * Throws if the project's `repoRoot` isn't a git repository. When a worktree
	 * for this task already exists, {@link reclaimStaleCheckout} decides its fate:
	 * a safe stale checkout (unleased, unpinned, clean, no unpushed commits) is
	 * removed and provisioning continues under a held lease; anything protected
	 * throws {@link BlockedRecoveryError} so the run settles terminally instead of
	 * clobbering work.
	 *
	 * A lease that is held but has **no live owner** — a crashed or already-settled
	 * run never released it — is taken over rather than treated as `live-leased`
	 * (issue #427); the checkout behind it then goes through the very same reclaim
	 * gate, so dirty/unpushed/pinned work is still retained, never force-removed.
	 *
	 * The one exception is a checkout an earlier attempt of **this same run** left
	 * behind, attributed by the runtime's recorded pin or lease owner
	 * ({@link WorktreeRuntime.isOwnedByRun}, issue #1140): it is reclaimed despite
	 * dirty or unpushed content, and logged at `warn`, rather than failing the run's
	 * own retry with a collision. Another run's lease or pin still blocks it.
	 */
	async provision(taskId: string, options: ProvisionOptions = {}): Promise<WorktreeHandle> {
		await this.assertGitRepo();

		if (options.fetch !== false) {
			await this.fetch();
		}

		const path = this.worktreePath(taskId);
		// A lease this same run still holds through another owner here (issue #1421)
		// is about to be released; wait for it rather than reading it as a collision.
		await this.awaitOwnRunRelease(taskId);
		// Read before the lease gate (issue #1140): claiming or taking over the lease
		// rewrites its owner and clears this run's own pin, erasing the evidence.
		const ownRun =
			options.runId !== undefined &&
			(await this.runtime.isOwnedByRun(this.project.id, taskId, options.runId));
		const leaseToken = randomUUID();
		const acquired = await this.acquireProvisionLease(taskId, leaseToken, options.runId);
		if (acquired !== 'acquired') {
			// Name the reason the gate actually found. Reporting "a live run" for a
			// lost race or an unverifiable lease is what sent operators hunting for a
			// live owner that did not exist (issue #427).
			throw new BlockedRecoveryError(
				'live-leased',
				existsSync(path)
					? collisionMessage(
							taskId,
							path,
							acquired === 'live-owner'
								? 'is leased by a live run'
								: 'is leased, and the lease was claimed by another provisioner first or could not be verified',
						)
					: provisionContentionMessage(
							taskId,
							path,
							// Runtime-agnostic on purpose: on the store-backed lease a live owner
							// is a live *run*, not a local process, so neither branch may name a
							// host-local provisioner (issue #717).
							acquired === 'live-owner'
								? 'it has a live owner'
								: 'another provisioner claimed it first, or its ownership could not be verified',
						),
			);
		}

		let reclaimedBranch: string | null = null;
		try {
			if (existsSync(path)) {
				reclaimedBranch = await this.reclaimExistingCheckout(
					taskId,
					path,
					ownRun ? options.runId : undefined,
				);
			} else {
				await this.runtime.clearPreservation(this.project.id, taskId);
			}

			if (reclaimedBranch) {
				try {
					await this.git(['branch', '-D', reclaimedBranch]);
				} catch (_err) {
					// Ignore failures to delete the branch (e.g. if it didn't exist or was already deleted)
				}
			}

			return await this.createFreshWorktree(taskId, path, options, leaseToken);
		} catch (err) {
			await this.runtime.release(this.project.id, taskId, leaseToken);
			throw err;
		}
	}

	/**
	 * Decide the fate of an existing `task-<id>` checkout under a held provision
	 * lease: remove it when the reclaim gate allows, or throw the gate's
	 * {@link BlockedRecoveryError}. Returns the branch it had checked out, for the
	 * caller to delete before re-provisioning.
	 *
	 * `ownRunId` is set when the checkout was left by an earlier attempt of the run
	 * now provisioning (issue #1140). That checkout skips the content checks: this
	 * is a fresh attempt by its payload (a continuation adopts through the recovery
	 * gate instead), and the lease is held here, so nothing else is using it. A
	 * different run's pin still protects it.
	 */
	private async reclaimExistingCheckout(
		taskId: string,
		path: string,
		ownRunId: string | undefined,
	): Promise<string | null> {
		let branch: string | null = null;
		try {
			branch = (await this.git(['symbolic-ref', '--short', '-q', 'HEAD'], path)).trim() || null;
		} catch {
			// detached HEAD or other error, leave it null
		}

		const gateDeps = {
			isLeased: async () => false,
			isResumablePinned: this.runtime.isResumablePinned,
		};
		const decision = ownRunId
			? await evaluateWorktreeLiveness(this.project.id, taskId, gateDeps)
			: await evaluateWorktreeReclaim(this, this.project.id, taskId, gateDeps);
		if (!decision.safe) {
			throw new BlockedRecoveryError(
				decision.reason,
				collisionMessage(taskId, path, decision.detail),
			);
		}
		if (ownRunId) {
			logger.warn(
				"worktree collision: reclaiming this run's own checkout from an earlier attempt — any work in it is discarded",
				{
					projectId: this.project.id,
					taskId,
					runId: ownRunId,
					path,
					hasCheckpoint: existsSync(resolve(path, HANDOFF_FILENAMES.checkpoint)),
				},
			);
		} else {
			logger.info('worktree collision: reclaiming safe stale checkout', { taskId, path });
		}
		await this.removeWorktreeCheckout(taskId, path, 'stale checkout reclaimed');
		return branch;
	}

	/**
	 * Hold the task lease under `token` for the duration of a provision, or report
	 * that someone else legitimately owns it.
	 *
	 * The plain `SET NX` claim is tried first, so the uncontended and the genuinely
	 * contended cases behave exactly as they did before #427. Only when that fails
	 * does this ask whether the lease still *has* an owner: with a live run or an
	 * executing dispatch for the task, it blocks as before; with none, the lease is
	 * an orphan and is adopted by compare-and-set against the token actually
	 * observed — so a provisioner that claimed it in between still wins the race and
	 * this caller blocks instead. Every uncertain outcome returns `false`.
	 *
	 * Order matters: the token is read **before** liveness is evaluated, so the CAS
	 * is anchored to a token observed no later than the liveness answer. Checking
	 * liveness first would leave a window in which a run that becomes the genuine
	 * owner after that check (its own `SET NX` succeeding once the orphan lease is
	 * released or expires — exactly what a "Reset & restart" does,
	 * `src/dispatch/run-reset.ts`) writes a token this call would then read and
	 * overwrite, putting two runs in one checkout. Reading first makes any such
	 * later claim invalidate the CAS, while an owner that was already live is still
	 * seen by the liveness query.
	 */
	private async acquireProvisionLease(
		taskId: string,
		token: string,
		runId?: string,
	): Promise<ProvisionLeaseOutcome> {
		if (await this.runtime.tryClaim(this.project.id, taskId, token)) return 'acquired';

		const staleToken = await this.runtime.read(this.project.id, taskId);
		// Expired or released between the claim and the read — it is simply free now.
		// (Also the Redis-error case: `readWorktreeLease` reports `null`, and a
		// conditional `SET NX` cannot succeed while the key is in fact still held.)
		if (staleToken === null) {
			return (await this.runtime.tryClaim(this.project.id, taskId, token))
				? 'acquired'
				: 'contended';
		}

		if (await this.runtime.hasLiveOwner(this.project.id, taskId, runId)) return 'live-owner';

		const takenOver = await this.runtime.takeOver(this.project.id, taskId, staleToken, token);
		if (!takenOver) return 'contended';
		logger.warn('worktree lease: took over an orphaned lease with no live owner', {
			projectId: this.project.id,
			taskId,
			staleToken,
			runId,
		});
		return 'acquired';
	}

	/**
	 * Resolve the branch/detach options and run `git worktree add` at `path`,
	 * claiming the lease once the checkout exists. Split out of {@link provision} so
	 * the collision/lease-lifecycle wrapper there stays simple; a failure here
	 * propagates to that wrapper, which releases a reclaim-held lease.
	 */
	private async createFreshWorktree(
		taskId: string,
		path: string,
		options: ProvisionOptions,
		leaseToken: string,
	): Promise<WorktreeHandle> {
		const baseBranch = options.baseBranch ?? this.project.baseBranch;
		const createBranch = options.createBranch ?? true;
		if (!options.detach && !createBranch && options.branch === undefined) {
			throw new Error(
				`Cannot check out an existing branch for task '${taskId}' without an explicit 'branch' — pass ProvisionOptions.branch when createBranch is false`,
			);
		}

		// The ref the base is actually read from. `provision` fetched `origin` above so
		// the branch would be cut "from up-to-date refs", but a fetch only advances
		// `refs/remotes/origin/*` — it never moves the local `main`, so starting from
		// the bare branch name cut every task off whatever this host last pulled. On a
		// host that had not pulled in a while that is silently many commits behind the
		// real base, which lands as merge conflicts the pipeline then spends a
		// Resolve-conflicts phase on. Prefer the remote-tracking ref and fall back to
		// the literal — the same idiom `hasUnpushedWork` already uses below. The
		// fallback is load-bearing rather than defensive: `baseBranch` is not always a
		// branch (the Review phase detaches at a head SHA, `src/pipeline/review.ts`),
		// and `refs/remotes/origin/<sha>` never resolves.
		const baseRef = (await this.refExists(`refs/remotes/origin/${baseBranch}`))
			? `origin/${baseBranch}`
			: baseBranch;

		const explicitlyDetached = options.detach ?? false;
		await this.ensureDetachBaseCommit(taskId, baseBranch, baseRef, options);
		// Detached HEAD has no branch; the handle reports the base ref it points at.
		const branch = explicitlyDetached
			? baseBranch
			: (options.branch ?? provisionalTaskBranch(this.project, taskId));

		// What `git worktree add` can actually be asked for, which is not always what
		// the caller asked for (issue #558) — see {@link resolveBranchCheckout}.
		const checkout = explicitlyDetached
			? { mode: 'detach' as const, ref: baseRef }
			: await this.chooseBranchCheckout(branch, baseRef, createBranch, options.resetBranch);
		const detached = checkout.mode === 'detach';

		const args = ['worktree', 'add'];
		if (checkout.mode === 'detach') {
			args.push('--detach', path, checkout.ref);
		} else if (checkout.mode === 'create') {
			args.push('-b', branch, path, baseRef);
		} else if (checkout.mode === 'reset') {
			args.push('-B', branch, path, baseRef);
		} else {
			args.push(path, branch);
		}

		logger.debug('Provisioning worktree', {
			taskId,
			path,
			branch,
			createBranch,
			detached,
			checkoutMode: checkout.mode,
		});
		await this.addWorktree(args, createBranch ? undefined : { taskId, branch });

		await this.runtime.claim(this.project.id, taskId, leaseToken);

		// SWARM-15 grafts untracked build state (node_modules, .env, caches) in here
		// via symlinks before the agent runs; git-tracked files (incl. the committed
		// `cascade` symlink) are already checked out by `git worktree add`.

		return { taskId, path, branch, detached };
	}

	/**
	 * How to check `branch` out, given what this repository already holds (issue
	 * #558). Git enforces two rules that turn ordinary leftovers into a phase that
	 * cannot start at all, and both have a correct answer that is not "fail":
	 *
	 * - **The branch already exists locally.** `-b` refuses it. That is the state a
	 *   worktree removed by hand leaves behind — `git worktree remove` never deletes
	 *   the branch, and {@link reapOrphanedBranch} deliberately keeps one `origin`
	 *   also has, because a PR may depend on it. So check the existing branch out
	 *   instead of cutting it again: an Implementation retry wants exactly that
	 *   branch, and the delivery it resumes is keyed to it.
	 * - **The branch is checked out in another worktree.** Git allows one checkout per
	 *   branch, so a *preserved* checkout kept for its own retry (`task-<id>`) made
	 *   every other phase needing the same branch unrunnable — a Respond-to-review for
	 *   the open PR failed on sight with `'<branch>' is already used by worktree at …`.
	 *   Check the same commit out **detached** instead. Nothing in the delivery path
	 *   needs the branch *ref* to be held: commits are made on the detached HEAD and
	 *   pushed as `<sha>:refs/heads/<branch>` (`src/scm/delivery.ts`), so the phase
	 *   runs and pushes exactly as it would have, while the preserved checkout keeps
	 *   the branch it is pinned to. The ref preferred is `origin/<branch>` — for a
	 *   branch a PR is open on, the remote is the authority, and starting from the
	 *   local ref is what would produce a push that can never fast-forward.
	 * - **The branch exists locally but is not the remote's tip** (issue #829). Same
	 *   authority rule as above, which used to be applied only in the holder case:
	 *   `git worktree add <path> <branch>` checks out whatever `refs/heads/<branch>`
	 *   happens to hold, and a Respond-to-review run started on a never-pushed
	 *   *sibling* of the PR's real head — the agent's own mandated
	 *   `git pull --ff-only origin <branch>` refused, the agent made no changes, and
	 *   the phase died reporting a missing hand-off. Detach at `origin/<branch>` in
	 *   that case too, so the remote is the authority for a branch a PR is open on in
	 *   both sub-cases rather than one. See {@link localRefBehindRemote} for the
	 *   deliberate carve-out that keeps a local branch merely *ahead* of origin.
	 */
	private async resolveBranchCheckout(
		branch: string,
		createBranch: boolean,
		localBranchExists: boolean,
	): Promise<{ mode: 'create' | 'checkout' } | { mode: 'detach'; ref: string }> {
		// Only an existing branch can be held by a worktree, so a create-path branch
		// that survived no reap needs no holder lookup — which is what keeps the
		// ordinary first Implementation provision at exactly the git calls it made
		// before.
		const holder = localBranchExists ? await this.worktreeHoldingBranch(branch) : null;
		if (holder) {
			const ref = (await this.refExists(`refs/remotes/origin/${branch}`))
				? `origin/${branch}`
				: branch;
			logger.warn('Branch is checked out in another worktree — provisioning a detached checkout', {
				branch,
				holder,
				ref,
			});
			return { mode: 'detach', ref };
		}
		if (createBranch && localBranchExists) {
			logger.info('Task branch already exists locally — checking it out instead of creating it', {
				branch,
			});
			return { mode: 'checkout' };
		}
		if (!createBranch) {
			const stale = await this.localRefBehindRemote(branch);
			if (stale) {
				logger.warn(
					'Local branch does not contain origin — provisioning a detached checkout at the remote tip',
					{ branch, local: stale.local, remote: stale.remote },
				);
				return { mode: 'detach', ref: `origin/${branch}` };
			}
			return { mode: 'checkout' };
		}
		return { mode: 'create' };
	}

	/**
	 * The checkout for a non-detached provision: a reset onto the base for a fresh
	 * attempt ({@link ProvisionOptions.resetBranch}), otherwise whatever
	 * {@link resolveBranchCheckout} makes of the branch this repository already holds.
	 */
	private async chooseBranchCheckout(
		branch: string,
		baseRef: string,
		createBranch: boolean,
		resetBranch = false,
	): Promise<{ mode: 'create' | 'checkout' | 'reset' } | { mode: 'detach'; ref: string }> {
		if (resetBranch && createBranch) return this.resolveBranchReset(branch, baseRef);
		// Whether a local branch of this name survives into the checkout. On the create
		// path the reap already asked git, so its answer is reused rather than repeating
		// `branch --list`; on the existing-branch path the branch is the caller's premise,
		// so nothing is asked at all.
		const localBranchExists = createBranch ? await this.reapOrphanedBranch(branch) : true;
		return this.resolveBranchCheckout(branch, createBranch, localBranchExists);
	}

	/**
	 * How to cut `branch` afresh from `baseRef` when it may already exist
	 * ({@link ProvisionOptions.resetBranch}, issue #1334): reset the local ref onto the
	 * base, or — when another worktree holds the branch, which git will not reset under
	 * it — check the base out detached. Either way the checkout starts at the base and
	 * not at the branch's previous head.
	 */
	private async resolveBranchReset(
		branch: string,
		baseRef: string,
	): Promise<{ mode: 'reset' } | { mode: 'detach'; ref: string }> {
		const holder = await this.worktreeHoldingBranch(branch);
		if (holder) {
			logger.warn(
				'Task branch is checked out in another worktree — starting the fresh attempt detached at the base',
				{ branch, holder, baseRef },
			);
			return { mode: 'detach', ref: baseRef };
		}
		logger.warn('Resetting task branch to the base for a fresh attempt', { branch, baseRef });
		return { mode: 'reset' };
	}

	/**
	 * The local/remote pair when `refs/heads/<branch>` does **not** contain
	 * `origin/<branch>` — a local ref behind the pushed tip, or a sibling of it — and
	 * `null` when the local ref can be checked out as-is (issue #829).
	 *
	 * Asked of git rather than taken from `localBranchExists`: on the existing-branch
	 * path that flag is the caller's premise, not an observation, and the premise is
	 * false on a host that has never had the branch (a federated worker, a fresh
	 * clone) — where git's own DWIM cuts the checkout from `origin/<branch>` correctly.
	 *
	 * "Contains" rather than "equals" on purpose. A local branch *ahead* of origin is
	 * not diverged: it pushes as a fast-forward and carries unpushed work every other
	 * gate here protects, so it is left alone. The question is the same one
	 * `divergedRemoteHead` asks before classifying a rejected push
	 * (`../scm/delivery.ts`), so the two cannot disagree about what "diverged" means.
	 */
	private async localRefBehindRemote(
		branch: string,
	): Promise<{ local: string; remote: string } | null> {
		const remote = await this.resolveRef(`refs/remotes/origin/${branch}`);
		if (!remote) return null;
		const local = await this.resolveRef(`refs/heads/${branch}`);
		if (!local || local === remote) return null;
		try {
			await this.git(['merge-base', '--is-ancestor', remote, local]);
			return null;
		} catch {
			return { local, remote };
		}
	}

	/**
	 * Run `git worktree add`, naming a failed provision-time fetch when there was one
	 * (issue #1018).
	 *
	 * A checkout that fails right after a fetch that failed is very likely that
	 * fetch's consequence, and the fetch is the half the operator cannot see — it
	 * failed into a `logger.warn` on this machine. Naming it here is what carries the
	 * cause to the control plane instead of leaving it git's message about a ref whose
	 * absence already had an explanation nobody reported.
	 *
	 * `existing` is set when the checkout is of an existing branch (`createBranch:
	 * false` — the pull request's branch, which lives on the remote). When that branch
	 * then resolves neither locally nor as `origin/<branch>`, the failed fetch is not
	 * merely likely to be the cause but the only thing that could have supplied it, so
	 * the failure is raised as {@link BranchUnavailableError} (issue #1401): deferred
	 * and re-routed to another worker like a missing commit, not settled terminally.
	 */
	private async addWorktree(
		args: string[],
		existing?: { taskId: string; branch: string },
	): Promise<void> {
		try {
			await this.git(args);
		} catch (err) {
			if (!this.lastFetchError) throw err;
			if (existing && !(await this.branchResolvesLocally(existing.branch))) {
				throw new BranchUnavailableError(existing.branch, {
					repoRoot: this.project.repoRoot,
					taskId: existing.taskId,
					fetchError: this.lastFetchError,
					checkoutError: describeError(err),
				});
			}
			throw new Error(
				`${describeError(err)} (this worker's \`git fetch origin\` had failed first: ${this.lastFetchError})`,
			);
		}
	}

	/** Whether `branch` resolves in this clone as a local or a remote-tracking branch. */
	private async branchResolvesLocally(branch: string): Promise<boolean> {
		return (
			(await this.refExists(`refs/heads/${branch}`)) ||
			(await this.refExists(`refs/remotes/origin/${branch}`))
		);
	}

	/** Whether a ref resolves in this repository — used for `origin/<branch>`. */
	private async refExists(ref: string): Promise<boolean> {
		try {
			await this.git(['rev-parse', '--verify', '--quiet', ref]);
			return true;
		} catch {
			return false;
		}
	}

	/**
	 * Whether `commitish` names a commit **this clone actually holds** (issue #1018).
	 *
	 * Distinct from {@link refExists} in the one way that matters here: it peels to
	 * `^{commit}`, which forces git to read the object. A bare
	 * `rev-parse --verify <40-hex>` echoes any well-formed SHA straight back, present
	 * or not — which is precisely why a head SHA the worker had never fetched sailed
	 * through every check and died inside `git worktree add`.
	 */
	private async commitExists(commitish: string): Promise<boolean> {
		return this.refExists(`${commitish}^{commit}`);
	}

	/**
	 * Make sure a deliberately detached checkout's base commit is in this clone, or fail
	 * saying why it is not (issue #1018).
	 *
	 * Applies to exactly one shape, which it decides itself so the caller carries no
	 * branch: a `detach` whose base resolved to the **literal** value rather than to
	 * `origin/<name>`. That is the detach-at-a-head-SHA case, and it is the one base
	 * `git worktree add` cannot be trusted to judge for itself — `rev-parse --verify
	 * <40-hex>` answers a full SHA back **without checking the object is present**, so
	 * nothing upstream of here could tell a commit this clone holds from one it has
	 * never seen, and the checkout died on `fatal: invalid reference: <sha>` about a
	 * commit that was on the remote all along.
	 *
	 * The provision-time `git fetch origin` is the only thing that supplies a commit
	 * another machine produced, and it is best-effort: it updates `refs/remotes/origin/*`
	 * and is otherwise allowed to fail into a local warn. So when the commit is absent,
	 * ask the remote for it **by name** first — `git fetch origin <sha>` is served for
	 * any commit reachable from a ref, which is every same-repo pull request head — and
	 * only then conclude that this machine cannot obtain it.
	 *
	 * Both attempts' failures are carried into {@link CommitUnavailableError}, because
	 * the cause an operator needs is the fetch, not the checkout that failed after it.
	 */
	private async ensureDetachBaseCommit(
		taskId: string,
		commitish: string,
		baseRef: string,
		options: ProvisionOptions,
	): Promise<void> {
		if (!options.detach || baseRef !== commitish) return;
		if (await this.commitExists(commitish)) return;

		let targetedFetchError: string | undefined;
		try {
			await this.git(['fetch', 'origin', commitish]);
		} catch (err) {
			targetedFetchError = err instanceof Error ? err.message : String(err);
		}
		if (await this.commitExists(commitish)) {
			logger.info('Fetched a detached checkout base commit missing from this clone', {
				taskId,
				commit: commitish,
				repoRoot: this.project.repoRoot,
			});
			return;
		}

		throw new CommitUnavailableError(commitish, {
			repoRoot: this.project.repoRoot,
			taskId,
			fetchError: this.lastFetchError,
			targetedFetchError,
			fetched: options.fetch !== false,
		});
	}

	/**
	 * The commit `ref` resolves to, or `null` when it does not resolve. Distinct from
	 * {@link refExists} only in reading the SHA out rather than discarding it — the
	 * divergence probe needs the two commits, both to compare and to log.
	 */
	private async resolveRef(ref: string): Promise<string | null> {
		try {
			return (await this.git(['rev-parse', '--verify', '--quiet', ref])).trim() || null;
		} catch {
			return null;
		}
	}

	/**
	 * The path of the worktree that currently has `branch` checked out, or `null`
	 * when none does. Read from `git worktree list --porcelain`, whose records pair a
	 * `worktree <path>` line with the `branch refs/heads/<name>` line for a
	 * non-detached checkout. Fails **open** (`null`) if git cannot answer: the
	 * `worktree add` below then reports the real reason rather than this guessing one.
	 */
	private async worktreeHoldingBranch(branch: string): Promise<string | null> {
		let stdout: string;
		try {
			stdout = await this.git(['worktree', 'list', '--porcelain']);
		} catch {
			return null;
		}
		let current: string | null = null;
		for (const line of stdout.split('\n')) {
			if (line.startsWith('worktree ')) current = line.slice('worktree '.length).trim();
			else if (line.trim() === `branch refs/heads/${branch}`) return current;
		}
		return null;
	}

	/**
	 * Remove the worktree for `taskId` (§4.2 step 5). Idempotent: a missing
	 * worktree is a no-op (logged), not an error — "already gone" is the desired
	 * end state, not a bug (ai/CODING_STANDARDS.md "Error handling").
	 *
	 * Uses `--force` because the agent's uncommitted scratch (or a running process's
	 * open files) would otherwise block removal; the agent pushes anything worth
	 * keeping before cleanup runs.
	 */
	async cleanup(taskId: string): Promise<void> {
		await this.runtime.release(this.project.id, taskId);
		await this.removeCheckoutUnderLease(taskId);
	}

	/**
	 * The destructive half of {@link cleanup}, for a caller that already holds the
	 * task lease and must **keep** holding it across the removal — the abandoned
	 * sweep under a {@link claimForSweep} claim (`../worktree/abandoned.ts`).
	 * Releasing first, as {@link cleanup} does, would reopen the window that claim
	 * exists to close: a provisioner claiming the freed lease and creating a fresh
	 * checkout at the very path about to be force-removed.
	 *
	 * Idempotent in exactly the same way: a missing worktree is a logged no-op.
	 */
	async removeCheckoutUnderLease(taskId: string): Promise<void> {
		const path = this.worktreePath(taskId);
		if (!existsSync(path)) {
			await this.runtime.clearPreservation(this.project.id, taskId);
			logger.warn('Worktree cleanup skipped — path does not exist', { taskId, path });
			return;
		}
		logger.debug('Removing worktree', { taskId, path });
		await this.removeWorktreeCheckout(taskId, path, 'checkout removed');
		await this.runtime.clearPreservation(this.project.id, taskId);
	}

	/**
	 * Force-remove just the worktree checkout, without touching the lease. Shared
	 * by {@link removeCheckoutUnderLease} — which {@link cleanup} reaches after
	 * releasing the lease, and the abandoned sweep while still holding it — and the
	 * collision-reclaim path (which must *keep* the lease held across removal and
	 * re-provisioning).
	 * `--force` because the agent's uncommitted scratch or a running process's open
	 * files would otherwise block removal; the reclaim gate has already verified
	 * there is nothing worth keeping.
	 *
	 * The one funnel every checkout removal passes through, so it is also where the
	 * repository's cleanup command runs first (issue #1484): whatever removes a
	 * checkout — a finished phase, a reclaim, a retention or abandoned sweep, a
	 * discard — releases what the run created outside it while the command still has
	 * a checkout to run in.
	 */
	private async removeWorktreeCheckout(
		taskId: string,
		path: string,
		reason: string,
	): Promise<void> {
		await this.releaseTaskResources(taskId, reason);
		await this.git(['worktree', 'remove', '--force', path]);
	}

	/**
	 * Whether the worktree for `taskId` has no uncommitted non-scratch changes —
	 * `git status --porcelain` in the worktree itself, not the main repo root.
	 * Phase hand-offs and delivery progress are SWARM-owned scratch artifacts, so
	 * they must not pin an otherwise-discardable checkout. Fails CLOSED on any
	 * error (missing worktree, git failure): treats it as *not* clean, so a caller
	 * using this as a prune safety gate skips rather than risks discarding someone's
	 * in-progress work.
	 */
	async isClean(taskId: string): Promise<boolean> {
		const path = this.worktreePath(taskId);
		try {
			const stdout = await this.git(
				[
					'status',
					'--porcelain',
					'--',
					'.',
					...SCRATCH_PATHSPECS.map((scratch) => `:(exclude)${scratch}`),
				],
				path,
			);
			return stdout.trim().length === 0;
		} catch (err) {
			logger.warn('worktree cleanliness check failed — treating as dirty', {
				taskId,
				path,
				error: err instanceof Error ? err.message : String(err),
			});
			return false;
		}
	}

	async hasUnpushedWork(taskId: string): Promise<boolean> {
		const path = this.worktreePath(taskId);
		try {
			let branchName = '';
			try {
				branchName = (await this.git(['symbolic-ref', '--short', '-q', 'HEAD'], path)).trim();
			} catch {
				// detached HEAD or other error in symbolic-ref
			}

			if (!branchName) {
				// Detached HEAD state.
				// Find if any remote tracking branch contains HEAD.
				let containsOutput = '';
				try {
					containsOutput = await this.git(['branch', '-r', '--contains', 'HEAD'], path);
				} catch {
					// failing closed
					return true;
				}
				const lines = containsOutput
					.split('\n')
					.map((l) => l.trim())
					.filter((l) => l.length > 0);
				const hasRemoteUpstream = lines.some((line) => line.startsWith('origin/'));
				return !hasRemoteUpstream;
			}

			let upstream: string | null = null;
			try {
				upstream = (await this.git(['rev-parse', '--abbrev-ref', '@{u}'], path)).trim();
			} catch {
				// no upstream tracking branch
			}

			if (upstream) {
				const countStr = (
					await this.git(['rev-list', '--count', `${upstream}..HEAD`], path)
				).trim();
				return parseInt(countStr, 10) > 0;
			}

			// check if origin has a branch of the same name
			let remoteBranch: string | null = null;
			try {
				await this.git(
					['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branchName}`],
					path,
				);
				remoteBranch = `origin/${branchName}`;
			} catch {
				// remote branch does not exist
			}

			if (remoteBranch) {
				const countStr = (
					await this.git(['rev-list', '--count', `${remoteBranch}..HEAD`], path)
				).trim();
				return parseInt(countStr, 10) > 0;
			}

			// compare against base branch
			const base = this.project.baseBranch;
			let baseRef = `origin/${base}`;
			try {
				await this.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}`], path);
			} catch {
				baseRef = base;
			}

			const countStr = (await this.git(['rev-list', '--count', `${baseRef}..HEAD`], path)).trim();
			return parseInt(countStr, 10) > 0;
		} catch (err) {
			logger.warn('worktree unpushed work check failed — treating as having unpushed work', {
				taskId,
				path,
				error: err instanceof Error ? err.message : String(err),
			});
			return true;
		}
	}

	/**
	 * `cleanup()` only removes the worktree checkout, never the branch `provision`
	 * cut for it (§4.2 step 5 is silent on branches on purpose — a *successful*
	 * Implementation run needs `issue-<id>` to still exist locally so Review /
	 * Respond-to-review / Respond-to-CI can check it out again later). But that
	 * means a run that fails *before* pushing leaves a dangling local branch that
	 * blocks every retry with `fatal: a branch named '<x>' already exists`
	 * (confirmed live on #75). Delete that orphan, but only when it's provably
	 * safe to: if `origin` already has a matching ref, a PR may depend on it, so
	 * this leaves it alone — but no longer lets the `worktree add` below fail on it:
	 * a retained branch is *checked out* instead of cut again
	 * ({@link resolveBranchCheckout}), which is what an operator who removed a
	 * preserved checkout by hand needs the next attempt to do, rather than failing
	 * differently on the leftover ref (issue #558). Same caution on an `ls-remote`
	 * failure (network/config issue, can't verify either way) — assume the worst and
	 * keep it.
	 *
	 * Returns whether a local branch of this name **survives** the reap, so the
	 * caller decides how to check out without asking git the same question twice.
	 */
	private async reapOrphanedBranch(branch: string): Promise<boolean> {
		const localExists = (await this.git(['branch', '--list', branch])).trim().length > 0;
		if (!localExists) return false;

		let remoteHasIt: boolean;
		try {
			remoteHasIt = (await this.git(['ls-remote', '--heads', 'origin', branch])).trim().length > 0;
		} catch {
			remoteHasIt = true;
		}
		if (remoteHasIt) return true;

		logger.warn('Deleting orphaned local branch left over from a previous failed run', { branch });
		await this.git(['branch', '-D', branch]);
		return false;
	}

	/**
	 * Absolute paths of the worktrees git currently tracks for this repo, excluding
	 * the main checkout — the source of truth for reconciling orphaned sandboxes.
	 */
	async list(): Promise<string[]> {
		const stdout = await this.git(['worktree', 'list', '--porcelain']);
		const mainRoot = canonicalize(this.project.repoRoot);
		const paths: string[] = [];
		for (const line of stdout.split('\n')) {
			if (!line.startsWith('worktree ')) continue;
			const worktree = canonicalize(line.slice('worktree '.length).trim());
			if (worktree !== mainRoot) paths.push(worktree);
		}
		return paths;
	}

	/** Verify `repoRoot` exists, is a git working tree, and is the *assigned* repo (§4.2 step 1). */
	private async assertGitRepo(): Promise<void> {
		if (!existsSync(this.project.repoRoot)) {
			throw new Error(`Project repo root does not exist: ${this.project.repoRoot}`);
		}
		try {
			await this.git(['rev-parse', '--is-inside-work-tree']);
		} catch {
			throw new Error(`Not a git repository: ${this.project.repoRoot}`);
		}
		await this.assertRepoIdentity();
	}

	/**
	 * Refuse a checkout that is a git repository but not *this project's*.
	 *
	 * A same-host worker takes `repoRoot` from the project config, so the two agree
	 * by construction. A remote worker resolves it from its own environment
	 * (`SWARM_WORKER_REPO_ROOT`, defaulting to the daemon's working directory) and
	 * uses that one path for **every** project it is enrolled in — so a daemon
	 * launched from the wrong directory, or enrolled in a second project, would
	 * otherwise cut `<branchPrefix><n>` branches and task worktrees in an unrelated
	 * repository without ever failing.
	 *
	 * Verification is best-effort by design: a checkout with no `origin` cannot be
	 * identified, and refusing one would break every local-only clone (and every
	 * test fixture). Only a remote that resolves to a *different* repository is an
	 * error — that is the case worth failing loudly on. `resolveOriginRepoSlug`
	 * (`../scm/repo-slug.ts`) owns both the read and the "unidentifiable is not an
	 * error" contract, and is the same read the daemon's handshake declaration uses
	 * (issue #687), so the two can never disagree about what this checkout is.
	 */
	private async assertRepoIdentity(): Promise<void> {
		const actual = await resolveOriginRepoSlug(this.project.repoRoot);
		if (!actual) return;
		const expected = normalizeRepoSlug(this.project.repo);
		if (actual === expected) return;
		throw new Error(
			`Repo root ${this.project.repoRoot} is a checkout of '${actual}', but project ` +
				`'${this.project.id}' is '${this.project.repo}'. Point this worker at the assigned ` +
				"repository (`SWARM_WORKER_REPO_ROOT` on a remote worker, the project's `repoRoot` " +
				'on the host worker).',
		);
	}

	/**
	 * Best-effort `git fetch origin` — a failure (no remote, offline) is logged, not
	 * thrown, because a local-only clone must still be able to cut a branch.
	 *
	 * The failure is also **kept** (issue #1018). Swallowing it entirely is what left
	 * the one consequence that is not survivable — a detached-at-SHA checkout of a
	 * commit only the remote has — reported as git's `invalid reference`, with the
	 * real cause sitting in a warn on the worker's own machine. {@link lastFetchError}
	 * carries it to whoever ends up failing because of it, which is how it reaches the
	 * control plane at all.
	 */
	private async fetch(): Promise<void> {
		this.lastFetchError = undefined;
		try {
			await this.git(['fetch', 'origin']);
		} catch (err) {
			this.lastFetchError = err instanceof Error ? err.message : String(err);
			logger.warn('git fetch origin failed — continuing with local refs', {
				repoRoot: this.project.repoRoot,
				error: this.lastFetchError,
			});
		}
	}

	/**
	 * Run a git command in the project's repo root (or custom cwd) and return its stdout.
	 * Uses argv (not a shell string) so task IDs / branch names can't inject shell
	 * syntax. Throws with the captured stderr on a non-zero exit.
	 */
	private async git(args: string[], cwd?: string): Promise<string> {
		try {
			const { stdout } = await execFileAsync('git', args, { cwd: cwd ?? this.project.repoRoot });
			return stdout;
		} catch (err) {
			const stderr =
				typeof err === 'object' && err !== null && 'stderr' in err
					? String((err as { stderr: unknown }).stderr)
					: '';
			const message = stderr.trim() || (err instanceof Error ? err.message : String(err));
			throw new Error(`git ${args.join(' ')} failed: ${message}`);
		}
	}
}
