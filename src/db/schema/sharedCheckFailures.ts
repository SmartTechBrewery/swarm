import { sql } from 'drizzle-orm';
import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from 'drizzle-orm/pg-core';
import { projects } from './projects.js';

/**
 * One sighting of a check failing on an approved pull-request head whose red
 * SWARM's own CI agent adjudicated `no-fix` (issue #1464) — written each time the
 * approved-head re-run policy (`src/dispatch/approved-head-checks-rerun.ts`) is
 * applied to such a head, which is the durable meaning of "adjudicated on an
 * approved head". `src/dispatch/shared-check-failure.ts` reads these to tell one
 * pull request failing on its own from the same check failing on several.
 *
 * One row per `(project, repository, check, pull request, head)`: a repeat sighting
 * of the same head refreshes `observed_at` rather than adding a row, so the 24 h
 * detection window measures the latest sighting. `repository` denormalizes the
 * project's repo on `review_verdicts`' precedent.
 */
export const sharedCheckFailureObservations = pgTable(
	'shared_check_failure_observations',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		repository: text('repository').notNull(),
		checkName: text('check_name').notNull(),
		prNumber: text('pr_number').notNull(),
		headSha: text('head_sha').notNull(),
		observedAt: timestamp('observed_at').defaultNow().notNull(),
	},
	(table) => [
		uniqueIndex('uq_shared_check_failure_observations_head').on(
			table.projectId,
			table.repository,
			table.checkName,
			table.prNumber,
			table.headSha,
		),
		index('idx_shared_check_failure_observations_check').on(
			table.projectId,
			table.repository,
			table.checkName,
			table.observedAt,
		),
	],
);

/**
 * One shared check failure (issue #1464): the same check, adjudicated `no-fix`,
 * failing on two or more open approved pull-request heads of one repository. It
 * is reported once — `reported_at` is the once-only claim — and while it
 * **stands** (unresolved and younger than `SHARED_CHECK_EPISODE_MAX_AGE_MS`) the
 * approved-head re-run policy stops re-running, notifying and attempting the heads
 * it covers.
 *
 * The partial unique index keeps at most one unresolved episode per
 * `(project, repository, check)`; an unresolved one past its age is stamped
 * `resolution = 'expired'` before a successor opens. `resolution` is `text`, not
 * an enum, on `bug_reports.status`' precedent.
 *
 * `base_head_sha` is the base branch's head when the episode opened (issue #1471,
 * phase 2) — stamped best-effort at opening, or by the next base-branch-health
 * pass when that read failed. A pass that finds the base moved on from it and not
 * red resumes the affected pull requests once and then resolves the episode
 * `base-advanced` — a pass that cannot settle every head leaves it standing for
 * the next (`resumeSharedCheckFailures`, `src/dispatch/shared-check-failure.ts`).
 *
 * The three `repair_*` columns are the base-branch repair (issue #1489): when the
 * CI agent's diagnoses blame the base branch, SWARM files one repair card per
 * episode. `repair_claimed_at` is its once-only claim (the `reported_at` pattern);
 * `repair_work_item_id` and `repair_task_id` name the card and the task its
 * Implementation runs as, so the consumer can exempt that task from the WIP limit
 * and the approved-head policy can keep the repair's own pull request out of the
 * episode it repairs.
 *
 * The five `rerun_*` / `last_rerun_*` columns are the spaced re-runs (issue
 * #1491): while the base has not moved, SWARM re-runs the failing check on one
 * representative affected head about 1 h, 3 h and 6 h after the episode opened.
 * `rerun_count` is the attempts claimed — the claim is a conditional update on it;
 * `last_rerun_at` when the latest was requested; `rerun_pr_number` /
 * `rerun_head_sha` the head it was requested on; `last_rerun_result` `null` while
 * that re-run awaits its verdict, then `passed` or `failed`. A passing re-run
 * resolves the episode `rerun-passed`.
 */
export const sharedCheckFailureEpisodes = pgTable(
	'shared_check_failure_episodes',
	{
		id: uuid('id').primaryKey().defaultRandom(),
		projectId: text('project_id')
			.notNull()
			.references(() => projects.id, { onDelete: 'cascade' }),
		repository: text('repository').notNull(),
		checkName: text('check_name').notNull(),
		openedAt: timestamp('opened_at').defaultNow().notNull(),
		/** When the once-only report was claimed; `null` until a caller wins it. */
		reportedAt: timestamp('reported_at'),
		resolvedAt: timestamp('resolved_at'),
		/** Why it was resolved — `expired`, `base-advanced` or `rerun-passed`. */
		resolution: text('resolution'),
		/** The base branch's head when the episode opened; `null` until a read stamps it. */
		baseHeadSha: text('base_head_sha'),
		/** When the once-only base-branch repair was claimed (issue #1489); `null` until won. */
		repairClaimedAt: timestamp('repair_claimed_at'),
		/** The repair card's board id, once filed. */
		repairWorkItemId: text('repair_work_item_id'),
		/** The task id the repair card's Implementation runs as, once filed. */
		repairTaskId: text('repair_task_id'),
		/** How many spaced re-runs were claimed (issue #1491), at most three. */
		rerunCount: integer('rerun_count').default(0).notNull(),
		/** When the latest spaced re-run was requested; `null` before the first. */
		lastRerunAt: timestamp('last_rerun_at'),
		/** The head the latest spaced re-run was requested on. */
		rerunHeadSha: text('rerun_head_sha'),
		/** The pull request whose head that was. */
		rerunPrNumber: text('rerun_pr_number'),
		/** The latest spaced re-run's verdict — `passed` or `failed`; `null` while awaited. */
		lastRerunResult: text('last_rerun_result'),
	},
	(table) => [
		uniqueIndex('uq_shared_check_failure_episodes_standing')
			.on(table.projectId, table.repository, table.checkName)
			.where(sql`${table.resolvedAt} IS NULL`),
	],
);
