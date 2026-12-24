/**
 * The shared-check-failure ledger's reads and writes (issue #1464) — the durable
 * half of `src/dispatch/shared-check-failure.ts`, which holds every decision.
 *
 * Sightings ({@link recordCheckFailureObservations}) are per approved head and
 * idempotent; an episode ({@link openEpisode}) is one per `(project, repository,
 * check)` while unresolved, guarded by the partial unique index; its report is
 * claimed once by a conditional update ({@link claimEpisodeReport}, the
 * `claimApprovedHeadOperatorNotice` pattern), so concurrent callers write it once.
 *
 * Phase 2 (issue #1471) adds the base-branch-health sweep's half: the standing
 * episodes of a repository with the base head each opened against
 * ({@link listStandingEpisodesForRepository}, {@link stampEpisodeBaseHead}), the
 * once-only `base-advanced` resolution ({@link resolveEpisode}) and the heads an
 * episode covered ({@link listEpisodeAffectedHeads}).
 *
 * The base-branch repair (issue #1489) adds a once-only claim on filing an
 * episode's repair card ({@link claimEpisodeRepair}), the card and task it filed
 * ({@link recordEpisodeRepair}), and the two reads that key on that task: the WIP
 * exemption ({@link isSharedCheckRepairTask}) and the standing repairs a repair
 * pull request must not be absorbed into ({@link findStandingEpisodeRepairTasks}).
 *
 * The spaced re-runs (issue #1491) add a once-per-attempt claim on re-running the
 * episode's check ({@link claimEpisodeRerun}), its rollback when the provider could
 * not be asked ({@link releaseEpisodeRerun}), and the re-run's verdict
 * ({@link recordEpisodeRerunResult}); a passing one resolves the episode
 * `rerun-passed` through {@link resolveEpisode}, and that resolution is read back
 * ({@link findRerunPassedResolutions}) so the sightings it disproved open nothing.
 *
 * The dashboard's view of that repair (issue #1493) reads it back: the episode a
 * report run belongs to ({@link listSharedCheckReportEpisodeIds}) and each
 * episode's recorded repair with its task's runs ({@link readEpisodeRepairs}).
 * The repair bound (issue #1490) adds the sweep's read of the episodes with an
 * active repair ({@link listStandingRepairEpisodes}), the first sighting of its
 * merge ({@link markEpisodeRepairMerged}), and two once-only claims keyed on the
 * failed attempt's task: its successor ({@link claimNextEpisodeRepairAttempt}) and,
 * once attempts run out, the report ({@link claimEpisodeRepairExhaustedReport}).
 */

import { and, desc, eq, gt, gte, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';

import type { SharedCheckRepairRecord } from '../../dispatch/shared-check-repair-state.js';
import { getDb } from '../client.js';
import type { AdjudicatedFailureSignature } from '../schema/reviewVerdicts.js';
import { runs } from '../schema/runs.js';
import {
	type SharedCheckRepairAttempt,
	sharedCheckFailureEpisodes,
	sharedCheckFailureObservations,
} from '../schema/sharedCheckFailures.js';

export type {
	SharedCheckRepairAttempt,
	SharedCheckRepairFailure,
} from '../schema/sharedCheckFailures.js';

/** The approved head a sighting belongs to. */
export interface CheckFailureHeadKey {
	projectId: string;
	repository: string;
	prNumber: string;
	headSha: string;
}

export interface CheckFailureObservation {
	checkName: string;
	prNumber: string;
	headSha: string;
	observedAt: Date;
}

export interface SharedCheckFailureEpisode {
	id: string;
	checkName: string;
	openedAt: Date;
	reportedAt: Date | null;
	/**
	 * The #1474 failure signature of the check on the head that opened the episode
	 * (issue #1492); `null` when the provider reported no steps.
	 */
	failureSignature: AdjudicatedFailureSignature | null;
}

/** A standing episode as the base-branch-health sweep reads it (issue #1471). */
export interface StandingSharedCheckFailureEpisode extends SharedCheckFailureEpisode {
	/** The base branch's head when the episode opened; `null` until a read stamps it. */
	baseHeadSha: string | null;
	/** The spaced re-runs claimed so far (issue #1491). */
	rerunCount: number;
	/** When the latest spaced re-run was requested; `null` before the first. */
	lastRerunAt: Date | null;
	/** The head the latest spaced re-run was requested on. */
	rerunHeadSha: string | null;
	/** The pull request whose head that was. */
	rerunPrNumber: string | null;
	/** The latest spaced re-run's verdict; `null` while it is awaited (or before the first). */
	lastRerunResult: SpacedRerunResult | null;
}

/** A spaced re-run's verdict (issue #1491). */
export type SpacedRerunResult = 'passed' | 'failed';

/**
 * Why an episode stopped standing — `expired` (phase 1), `base-advanced` (issue
 * #1471) or `rerun-passed` (issue #1491).
 */
export type SharedCheckFailureResolution = 'expired' | 'base-advanced' | 'rerun-passed';

const episodeColumns = {
	id: sharedCheckFailureEpisodes.id,
	checkName: sharedCheckFailureEpisodes.checkName,
	openedAt: sharedCheckFailureEpisodes.openedAt,
	reportedAt: sharedCheckFailureEpisodes.reportedAt,
	failureSignature: sharedCheckFailureEpisodes.failureSignature,
};

/**
 * Record that each of `checks` failed on this approved head. A repeat sighting of
 * the same head refreshes `observed_at`, so the detection window measures the
 * latest one.
 */
export async function recordCheckFailureObservations(
	key: CheckFailureHeadKey,
	checks: readonly string[],
): Promise<void> {
	if (checks.length === 0) return;
	await getDb()
		.insert(sharedCheckFailureObservations)
		.values(checks.map((checkName) => ({ ...key, checkName })))
		.onConflictDoUpdate({
			target: [
				sharedCheckFailureObservations.projectId,
				sharedCheckFailureObservations.repository,
				sharedCheckFailureObservations.checkName,
				sharedCheckFailureObservations.prNumber,
				sharedCheckFailureObservations.headSha,
			],
			set: { observedAt: sql`now()` },
		});
}

/** The sightings of `checks` in one repository at or after `since`. */
export async function listRecentCheckFailureObservations(
	projectId: string,
	repository: string,
	checks: readonly string[],
	since: Date,
): Promise<CheckFailureObservation[]> {
	if (checks.length === 0) return [];
	return await getDb()
		.select({
			checkName: sharedCheckFailureObservations.checkName,
			prNumber: sharedCheckFailureObservations.prNumber,
			headSha: sharedCheckFailureObservations.headSha,
			observedAt: sharedCheckFailureObservations.observedAt,
		})
		.from(sharedCheckFailureObservations)
		.where(
			and(
				eq(sharedCheckFailureObservations.projectId, projectId),
				eq(sharedCheckFailureObservations.repository, repository),
				inArray(sharedCheckFailureObservations.checkName, [...checks]),
				gte(sharedCheckFailureObservations.observedAt, since),
			),
		);
}

/** The standing episodes of `checks`: unresolved, and opened after `openedAfter`. */
export async function findStandingEpisodes(
	projectId: string,
	repository: string,
	checks: readonly string[],
	openedAfter: Date,
): Promise<SharedCheckFailureEpisode[]> {
	if (checks.length === 0) return [];
	return await getDb()
		.select(episodeColumns)
		.from(sharedCheckFailureEpisodes)
		.where(
			and(
				eq(sharedCheckFailureEpisodes.projectId, projectId),
				eq(sharedCheckFailureEpisodes.repository, repository),
				inArray(sharedCheckFailureEpisodes.checkName, [...checks]),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				gt(sharedCheckFailureEpisodes.openedAt, openedAfter),
			),
		);
}

/**
 * Open the episode for one check. An unresolved episode opened at or before
 * `expiredAtOrBefore` is first resolved `expired`, in the same transaction, so it
 * cannot hold the partial unique index against its successor. When another caller
 * holds the standing episode already, that one is answered with `created: false`.
 * `failureSignature` is written with a new row only (issue #1492): a standing
 * episode keeps the signature it opened on.
 */
export async function openEpisode(
	projectId: string,
	repository: string,
	checkName: string,
	expiredAtOrBefore: Date,
	failureSignature: AdjudicatedFailureSignature | null = null,
): Promise<{ episode: SharedCheckFailureEpisode; created: boolean }> {
	return await getDb().transaction(async (tx) => {
		const unresolvedOf = and(
			eq(sharedCheckFailureEpisodes.projectId, projectId),
			eq(sharedCheckFailureEpisodes.repository, repository),
			eq(sharedCheckFailureEpisodes.checkName, checkName),
			isNull(sharedCheckFailureEpisodes.resolvedAt),
		);
		await tx
			.update(sharedCheckFailureEpisodes)
			.set({ resolvedAt: new Date(), resolution: 'expired' })
			.where(and(unresolvedOf, lte(sharedCheckFailureEpisodes.openedAt, expiredAtOrBefore)));
		const inserted = await tx
			.insert(sharedCheckFailureEpisodes)
			.values({ projectId, repository, checkName, failureSignature })
			.onConflictDoNothing()
			.returning(episodeColumns);
		if (inserted[0]) return { episode: inserted[0], created: true };
		const [standing] = await tx
			.select(episodeColumns)
			.from(sharedCheckFailureEpisodes)
			.where(unresolvedOf);
		if (!standing) throw new Error(`shared check failure: no standing episode for ${checkName}`);
		return { episode: standing, created: false };
	});
}

/** Claim an episode's once-only report. `true` only for the caller that wins it. */
export async function claimEpisodeReport(episodeId: string): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ reportedAt: new Date() })
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.reportedAt),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/**
 * The check of a standing episode (unresolved, opened after `openedAfter`) this
 * head was sighted failing on, or `undefined` — read by Resolve problem's red-head
 * leg, so it leaves a head the episode covers alone.
 */
export async function findStandingEpisodeCheckForHead(
	key: CheckFailureHeadKey,
	openedAfter: Date,
): Promise<string | undefined> {
	const [row] = await getDb()
		.select({ checkName: sharedCheckFailureEpisodes.checkName })
		.from(sharedCheckFailureEpisodes)
		.innerJoin(
			sharedCheckFailureObservations,
			and(
				eq(sharedCheckFailureObservations.projectId, sharedCheckFailureEpisodes.projectId),
				eq(sharedCheckFailureObservations.repository, sharedCheckFailureEpisodes.repository),
				eq(sharedCheckFailureObservations.checkName, sharedCheckFailureEpisodes.checkName),
			),
		)
		.where(
			and(
				eq(sharedCheckFailureEpisodes.projectId, key.projectId),
				eq(sharedCheckFailureEpisodes.repository, key.repository),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				gt(sharedCheckFailureEpisodes.openedAt, openedAfter),
				eq(sharedCheckFailureObservations.prNumber, key.prNumber),
				eq(sharedCheckFailureObservations.headSha, key.headSha),
			),
		)
		.limit(1);
	return row?.checkName;
}

/**
 * Every standing episode of one repository (unresolved, opened after
 * `openedAfter`), with the base head each opened against — read once per
 * base-branch-health pass (issue #1471).
 */
export async function listStandingEpisodesForRepository(
	projectId: string,
	repository: string,
	openedAfter: Date,
): Promise<StandingSharedCheckFailureEpisode[]> {
	const rows = await getDb()
		.select({
			...episodeColumns,
			baseHeadSha: sharedCheckFailureEpisodes.baseHeadSha,
			rerunCount: sharedCheckFailureEpisodes.rerunCount,
			lastRerunAt: sharedCheckFailureEpisodes.lastRerunAt,
			rerunHeadSha: sharedCheckFailureEpisodes.rerunHeadSha,
			rerunPrNumber: sharedCheckFailureEpisodes.rerunPrNumber,
			lastRerunResult: sharedCheckFailureEpisodes.lastRerunResult,
		})
		.from(sharedCheckFailureEpisodes)
		.where(
			and(
				eq(sharedCheckFailureEpisodes.projectId, projectId),
				eq(sharedCheckFailureEpisodes.repository, repository),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				gt(sharedCheckFailureEpisodes.openedAt, openedAfter),
			),
		);
	return rows.map((row) => ({
		...row,
		lastRerunResult: asSpacedRerunResult(row.lastRerunResult),
	}));
}

function asSpacedRerunResult(value: string | null): SpacedRerunResult | null {
	return value === 'passed' || value === 'failed' ? value : null;
}

/**
 * Stamp the base head an unresolved episode opened against — only while it has
 * none, so a later stamp never moves the reference a resume is judged by. `true`
 * when this call stamped it.
 */
export async function stampEpisodeBaseHead(
	episodeId: string,
	baseHeadSha: string,
): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ baseHeadSha })
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				isNull(sharedCheckFailureEpisodes.baseHeadSha),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/**
 * Resolve an unresolved episode. Conditional on `resolved_at IS NULL`, so of every
 * caller resolving the same episode exactly one wins — `true` only for that one.
 * The `base-advanced` resolution (issue #1471) comes *after* the affected heads are
 * resumed, so it records that they settled; the resume's own once-only guarantee
 * is its dispatch dedup key, not this update.
 */
export async function resolveEpisode(
	episodeId: string,
	resolution: SharedCheckFailureResolution,
): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ resolvedAt: new Date(), resolution })
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/**
 * The approved heads an episode covered: the latest sighting of its check per pull
 * request at or after `since` — the caller passes the detection window before the
 * episode opened, since the sightings that opened it predate it. An earlier head of
 * the same pull request is dropped: only the latest can still be its head.
 */
export async function listEpisodeAffectedHeads(
	projectId: string,
	repository: string,
	checkName: string,
	since: Date,
): Promise<{ prNumber: string; headSha: string }[]> {
	const rows = await getDb()
		.select({
			prNumber: sharedCheckFailureObservations.prNumber,
			headSha: sharedCheckFailureObservations.headSha,
		})
		.from(sharedCheckFailureObservations)
		.where(
			and(
				eq(sharedCheckFailureObservations.projectId, projectId),
				eq(sharedCheckFailureObservations.repository, repository),
				eq(sharedCheckFailureObservations.checkName, checkName),
				gte(sharedCheckFailureObservations.observedAt, since),
			),
		)
		.orderBy(desc(sharedCheckFailureObservations.observedAt));
	const latest = new Map<string, { prNumber: string; headSha: string }>();
	for (const row of rows) {
		if (!latest.has(row.prNumber)) latest.set(row.prNumber, row);
	}
	return [...latest.values()];
}

/**
 * Claim an episode's once-only base-branch repair (issue #1489). Conditional on
 * `repair_claimed_at IS NULL` and on the episode still standing unresolved, so of
 * every caller exactly one wins — `true` only for that one. The winner's card is
 * the episode's first repair attempt (issue #1490).
 */
export async function claimEpisodeRepair(episodeId: string): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ repairClaimedAt: new Date(), repairAttempts: 1 })
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.repairClaimedAt),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/** Record the repair card an episode's claim filed, and the task its Implementation runs as. */
export async function recordEpisodeRepair(
	episodeId: string,
	repair: { workItemId: string; taskId: string },
): Promise<void> {
	await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ repairWorkItemId: repair.workItemId, repairTaskId: repair.taskId })
		.where(eq(sharedCheckFailureEpisodes.id, episodeId));
}

/**
 * When each of `checks` last had an episode resolved `rerun-passed` at or after
 * `resolvedAfter` (issue #1491) — a check with none is absent. Read so a sighting
 * made before a spaced re-run proved the failure transient cannot open a fresh
 * episode straight after it.
 */
export async function findRerunPassedResolutions(
	projectId: string,
	repository: string,
	checks: readonly string[],
	resolvedAfter: Date,
): Promise<Map<string, Date>> {
	const latest = new Map<string, Date>();
	if (checks.length === 0) return latest;
	const rows = await getDb()
		.select({
			checkName: sharedCheckFailureEpisodes.checkName,
			resolvedAt: sharedCheckFailureEpisodes.resolvedAt,
		})
		.from(sharedCheckFailureEpisodes)
		.where(
			and(
				eq(sharedCheckFailureEpisodes.projectId, projectId),
				eq(sharedCheckFailureEpisodes.repository, repository),
				inArray(sharedCheckFailureEpisodes.checkName, [...checks]),
				eq(sharedCheckFailureEpisodes.resolution, 'rerun-passed'),
				gte(sharedCheckFailureEpisodes.resolvedAt, resolvedAfter),
			),
		);
	for (const { checkName, resolvedAt } of rows) {
		if (!resolvedAt) continue;
		const known = latest.get(checkName);
		if (!known || resolvedAt > known) latest.set(checkName, resolvedAt);
	}
	return latest;
}

/**
 * Whether `taskId` is the repair task of an episode of this repository that is
 * unresolved, or was resolved at or after `resolvedAfter` — the WIP limit's
 * exemption (issue #1489). The grace after resolution covers a repair whose
 * episode resolved while its Implementation was still waiting to start.
 */
export async function isSharedCheckRepairTask(
	projectId: string,
	repository: string,
	taskId: string,
	resolvedAfter: Date,
): Promise<boolean> {
	const [row] = await getDb()
		.select({ id: sharedCheckFailureEpisodes.id })
		.from(sharedCheckFailureEpisodes)
		.where(
			and(
				eq(sharedCheckFailureEpisodes.projectId, projectId),
				eq(sharedCheckFailureEpisodes.repository, repository),
				eq(sharedCheckFailureEpisodes.repairTaskId, taskId),
				or(
					isNull(sharedCheckFailureEpisodes.resolvedAt),
					gte(sharedCheckFailureEpisodes.resolvedAt, resolvedAfter),
				),
			),
		)
		.limit(1);
	return row !== undefined;
}

/**
 * The repair tasks of the standing episodes of `checks` (unresolved, opened after
 * `openedAfter`) that have filed one — read by the approved-head policy so the
 * repair's own pull request is never absorbed into the episode it repairs
 * (issue #1489).
 */
export async function findStandingEpisodeRepairTasks(
	projectId: string,
	repository: string,
	checks: readonly string[],
	openedAfter: Date,
): Promise<{ checkName: string; repairTaskId: string }[]> {
	if (checks.length === 0) return [];
	const rows = await getDb()
		.select({
			checkName: sharedCheckFailureEpisodes.checkName,
			repairTaskId: sharedCheckFailureEpisodes.repairTaskId,
		})
		.from(sharedCheckFailureEpisodes)
		.where(
			and(
				eq(sharedCheckFailureEpisodes.projectId, projectId),
				eq(sharedCheckFailureEpisodes.repository, repository),
				inArray(sharedCheckFailureEpisodes.checkName, [...checks]),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				gt(sharedCheckFailureEpisodes.openedAt, openedAfter),
				isNotNull(sharedCheckFailureEpisodes.repairTaskId),
			),
		);
	return rows.flatMap(({ checkName, repairTaskId }) =>
		repairTaskId ? [{ checkName, repairTaskId }] : [],
	);
}

/**
 * Claim an episode's next spaced re-run (issue #1491) on `head`. A compare-and-swap
 * on `rerun_count`: it applies only while the count is still `expectedCount`, the
 * episode is unresolved, and no earlier re-run awaits its verdict — so of every
 * caller that read the same count exactly one wins, `true` only for that one. The
 * claim records the head and the instant, and clears the previous verdict.
 */
export async function claimEpisodeRerun(
	episodeId: string,
	expectedCount: number,
	head: { prNumber: string; headSha: string },
): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({
			rerunCount: expectedCount + 1,
			lastRerunAt: new Date(),
			rerunPrNumber: head.prNumber,
			rerunHeadSha: head.headSha,
			lastRerunResult: null,
		})
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				eq(sharedCheckFailureEpisodes.rerunCount, expectedCount),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				or(
					isNull(sharedCheckFailureEpisodes.rerunHeadSha),
					isNotNull(sharedCheckFailureEpisodes.lastRerunResult),
				),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/**
 * Hand back a spaced re-run claimed from `before` (the episode as read before
 * {@link claimEpisodeRerun}) when the provider could not be asked — restoring the
 * count and the previous re-run's record, so the next pass claims the same attempt
 * again. Applies only while the claim is still the one taken from `before`.
 */
export async function releaseEpisodeRerun(
	before: Pick<
		StandingSharedCheckFailureEpisode,
		'id' | 'rerunCount' | 'lastRerunAt' | 'rerunHeadSha' | 'rerunPrNumber' | 'lastRerunResult'
	>,
): Promise<void> {
	await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({
			rerunCount: before.rerunCount,
			lastRerunAt: before.lastRerunAt,
			rerunHeadSha: before.rerunHeadSha,
			rerunPrNumber: before.rerunPrNumber,
			lastRerunResult: before.lastRerunResult,
		})
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, before.id),
				eq(sharedCheckFailureEpisodes.rerunCount, before.rerunCount + 1),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				isNull(sharedCheckFailureEpisodes.lastRerunResult),
			),
		);
}

/**
 * Record spaced re-run `rerunCount`'s verdict (issue #1491). Conditional on that
 * re-run still being the latest and still awaiting its verdict, so it is written
 * once — `true` only for the caller that wrote it.
 */
export async function recordEpisodeRerunResult(
	episodeId: string,
	rerunCount: number,
	result: SpacedRerunResult,
): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ lastRerunResult: result })
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				eq(sharedCheckFailureEpisodes.rerunCount, rerunCount),
				isNotNull(sharedCheckFailureEpisodes.rerunHeadSha),
				isNull(sharedCheckFailureEpisodes.lastRerunResult),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/** An affected head's key in `rerun_passed_heads`. */
function rerunPassedHeadKey(head: { prNumber: string; headSha: string }): string {
	return `${head.prNumber}:${head.headSha}`;
}

/**
 * Claim the once-only re-run of an episode's check on one *other* affected head
 * after a spaced re-run passed (issue #1491) — a conditional append of the head's
 * key to `rerun_passed_heads`, applied only while the episode is unresolved and the
 * key is absent, so of every caller (or pass) asking for the same head exactly one
 * wins, `true` only for that one.
 */
export async function claimEpisodeRerunPassedHead(
	episodeId: string,
	head: { prNumber: string; headSha: string },
): Promise<boolean> {
	const key = rerunPassedHeadKey(head);
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({
			rerunPassedHeads: sql`${sharedCheckFailureEpisodes.rerunPassedHeads} || jsonb_build_array(${key}::text)`,
		})
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				sql`NOT (${sharedCheckFailureEpisodes.rerunPassedHeads} ? ${key}::text)`,
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/**
 * Hand back a head claimed by {@link claimEpisodeRerunPassedHead} when its re-run
 * was not requested, so a later pass may ask for it again.
 */
export async function releaseEpisodeRerunPassedHead(
	episodeId: string,
	head: { prNumber: string; headSha: string },
): Promise<void> {
	await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({
			rerunPassedHeads: sql`${sharedCheckFailureEpisodes.rerunPassedHeads} - ${rerunPassedHeadKey(head)}::text`,
		})
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
			),
		);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The episode each of `runIds` reports, for the runs that are a shared check
 * failure's report and name one (issue #1493) — keyed by run id. A report written
 * before the diagnosis carried `episodeId` is absent.
 */
export async function listSharedCheckReportEpisodeIds(
	runIds: readonly string[],
): Promise<Map<string, string>> {
	if (runIds.length === 0) return new Map();
	const rows = await getDb()
		.select({
			runId: runs.id,
			episodeId: sql<string | null>`${runs.failureDiagnosis}->>'episodeId'`,
		})
		.from(runs)
		.where(
			and(
				inArray(runs.id, [...runIds]),
				sql`${runs.failureDiagnosis}->>'kind' = 'shared-check-failure'`,
			),
		);
	return new Map(
		rows.flatMap(({ runId, episodeId }) => (episodeId ? [[runId, episodeId] as const] : [])),
	);
}

/** A standing episode whose repair is active, as the sweep follows it up (issue #1490). */
export interface StandingRepairEpisode {
	id: string;
	checkName: string;
	openedAt: Date;
	repairWorkItemId: string;
	repairTaskId: string;
	repairAttempts: number;
	repairHistory: SharedCheckRepairAttempt[];
	repairMergedAt: Date | null;
}

/**
 * The standing episodes of one repository (unresolved, opened after `openedAfter`)
 * with an active repair — a recorded repair task — whose exhaustion has not been
 * reported: the ones the base-branch-health sweep follows up (issue #1490).
 */
export async function listStandingRepairEpisodes(
	projectId: string,
	repository: string,
	openedAfter: Date,
): Promise<StandingRepairEpisode[]> {
	const rows = await getDb()
		.select({
			id: sharedCheckFailureEpisodes.id,
			checkName: sharedCheckFailureEpisodes.checkName,
			openedAt: sharedCheckFailureEpisodes.openedAt,
			repairWorkItemId: sharedCheckFailureEpisodes.repairWorkItemId,
			repairTaskId: sharedCheckFailureEpisodes.repairTaskId,
			repairAttempts: sharedCheckFailureEpisodes.repairAttempts,
			repairHistory: sharedCheckFailureEpisodes.repairHistory,
			repairMergedAt: sharedCheckFailureEpisodes.repairMergedAt,
		})
		.from(sharedCheckFailureEpisodes)
		.where(
			and(
				eq(sharedCheckFailureEpisodes.projectId, projectId),
				eq(sharedCheckFailureEpisodes.repository, repository),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				gt(sharedCheckFailureEpisodes.openedAt, openedAfter),
				isNotNull(sharedCheckFailureEpisodes.repairTaskId),
				isNull(sharedCheckFailureEpisodes.repairExhaustedReportedAt),
			),
		);
	return rows.flatMap(({ repairWorkItemId, repairTaskId, ...row }) =>
		repairTaskId ? [{ ...row, repairWorkItemId: repairWorkItemId ?? '', repairTaskId }] : [],
	);
}

/**
 * Each of `episodeIds`' recorded repair (issues #1489, #1490) with the runs of its repair
 * task in the episode's own project and repository, newest first — what the
 * dashboard's repair state is derived from (issue #1493,
 * `sharedCheckRepairOf`). Two reads however many episodes; an unknown episode is
 * absent.
 */
export async function readEpisodeRepairs(
	episodeIds: readonly string[],
): Promise<Map<string, SharedCheckRepairRecord>> {
	// The ids come out of a run's diagnosis JSON; one that is not a UUID names no
	// episode, and would otherwise fail the whole read on the `uuid` column.
	const ids = episodeIds.filter((id) => UUID_PATTERN.test(id));
	if (ids.length === 0) return new Map();
	const episodes = await getDb()
		.select({
			id: sharedCheckFailureEpisodes.id,
			projectId: sharedCheckFailureEpisodes.projectId,
			repository: sharedCheckFailureEpisodes.repository,
			repairWorkItemId: sharedCheckFailureEpisodes.repairWorkItemId,
			repairTaskId: sharedCheckFailureEpisodes.repairTaskId,
			repairAttempts: sharedCheckFailureEpisodes.repairAttempts,
			repairMergedAt: sharedCheckFailureEpisodes.repairMergedAt,
			repairExhaustedReportedAt: sharedCheckFailureEpisodes.repairExhaustedReportedAt,
		})
		.from(sharedCheckFailureEpisodes)
		.where(inArray(sharedCheckFailureEpisodes.id, ids));
	const taskIds = [
		...new Set(episodes.flatMap(({ repairTaskId }) => (repairTaskId ? [repairTaskId] : []))),
	];
	const taskRuns =
		taskIds.length === 0
			? []
			: await getDb()
					.select({
						projectId: runs.projectId,
						repository: runs.repository,
						taskId: runs.taskId,
						phase: runs.phase,
						workItemUrl: runs.workItemUrl,
						producedPrUrl: runs.producedPrUrl,
						reviewMergeOutcome: runs.reviewMergeOutcome,
					})
					.from(runs)
					.where(
						and(
							inArray(runs.projectId, [...new Set(episodes.map(({ projectId }) => projectId))]),
							inArray(runs.taskId, taskIds),
						),
					)
					.orderBy(desc(runs.startedAt));
	return new Map(
		episodes.map((episode) => [
			episode.id,
			{
				repairWorkItemId: episode.repairWorkItemId,
				repairTaskId: episode.repairTaskId,
				repairAttempts: episode.repairAttempts,
				repairMergedAt: episode.repairMergedAt,
				repairExhaustedReportedAt: episode.repairExhaustedReportedAt,
				runs: taskRuns.flatMap(({ projectId, repository, taskId, ...run }) =>
					episode.repairTaskId &&
					projectId === episode.projectId &&
					repository === episode.repository &&
					taskId === episode.repairTaskId
						? [run]
						: [],
				),
			},
		]),
	);
}

/**
 * Record when the sweep first saw the active repair's pull request merged — only
 * while `repairTaskId` is still the episode's repair and nothing was recorded, so
 * a later pass never moves the instant the grace is measured from. `true` when
 * this call recorded it.
 */
export async function markEpisodeRepairMerged(
	episodeId: string,
	repairTaskId: string,
): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ repairMergedAt: new Date() })
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				eq(sharedCheckFailureEpisodes.repairTaskId, repairTaskId),
				isNull(sharedCheckFailureEpisodes.repairMergedAt),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/** The history entry a failed attempt appends, as a one-element jsonb array. */
function appendAttempt(failed: SharedCheckRepairAttempt) {
	return sql`${sharedCheckFailureEpisodes.repairHistory} || ${JSON.stringify([failed])}::jsonb`;
}

/**
 * Claim the next repair attempt after `failed` (issue #1490): append it to the
 * history, count one more attempt, and clear the active repair until the new card
 * is recorded. Conditional on the episode standing unresolved, `failed.taskId`
 * still being its repair and `failed.attempt` still being its count, so of every
 * caller judging the same failure exactly one wins — `true` only for that one.
 */
export async function claimNextEpisodeRepairAttempt(
	episodeId: string,
	failed: SharedCheckRepairAttempt,
): Promise<boolean> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({
			repairAttempts: failed.attempt + 1,
			repairHistory: appendAttempt(failed),
			repairTaskId: null,
			repairWorkItemId: null,
			repairMergedAt: null,
		})
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.resolvedAt),
				eq(sharedCheckFailureEpisodes.repairTaskId, failed.taskId),
				eq(sharedCheckFailureEpisodes.repairAttempts, failed.attempt),
			),
		)
		.returning({ id: sharedCheckFailureEpisodes.id });
	return rows.length > 0;
}

/**
 * Claim the once-only report that an episode's repairs ran out (issue #1490),
 * appending the last failed attempt to the history in the same update.
 * Conditional on the report being unclaimed and `failed.taskId` still being the
 * episode's repair, so concurrent callers write it once. Answers the whole history
 * for the winner, `null` for everyone else.
 */
export async function claimEpisodeRepairExhaustedReport(
	episodeId: string,
	failed: SharedCheckRepairAttempt,
): Promise<SharedCheckRepairAttempt[] | null> {
	const rows = await getDb()
		.update(sharedCheckFailureEpisodes)
		.set({ repairExhaustedReportedAt: new Date(), repairHistory: appendAttempt(failed) })
		.where(
			and(
				eq(sharedCheckFailureEpisodes.id, episodeId),
				isNull(sharedCheckFailureEpisodes.repairExhaustedReportedAt),
				eq(sharedCheckFailureEpisodes.repairTaskId, failed.taskId),
			),
		)
		.returning({ repairHistory: sharedCheckFailureEpisodes.repairHistory });
	return rows[0]?.repairHistory ?? null;
}
