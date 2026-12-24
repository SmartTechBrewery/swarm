import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { workers } from './workers.js';

/**
 * One machine's **logged-out agent CLI** (issue #1500), keyed `(worker_id, cli)`
 * like {@link workerCliRateLimits} and cascading from `workers` for the same
 * reason: a deregistered machine's records vanish with it.
 *
 * A row is written from the one control-plane settle that observes a structural
 * `auth` failure with both the selected worker and the CLI it ran on in hand
 * (`recordReportedCliLoggedOut`, `src/router/dispatcher.ts`), and it is read by the
 * federated eligibility gate, which refuses that pair with `cli-logged-out` while
 * the machine's other CLIs stay routable. Like a cool-down it records a **fact a
 * real run produced** — the CLI itself said it is not logged in — never a reading
 * of message text, so an SCM or PM token failure can never write one.
 *
 * **Not `worker_cli_rate_limits`.** A spent allowance comes back by itself at an
 * instant the CLI reported; a lost login has no known return time and only a human
 * on that host ends it. The two carry different gate reasons and different
 * operator copy, and folding a login into a cool-down would invent an expiry the
 * CLI never stated. **Not `cli_quotas`** either: that is a probe-derived display
 * snapshot `src/worker/target-selection.ts` warns against routing on.
 *
 * **Released by the worker's login check, with a backstop.** A connected worker
 * asks each CLI it declares whether it is logged in, without an agent turn, and a
 * successful answer deletes the row (`POST /worker/delivery/cli-login`, issue
 * #1501) — the primary release. `recheck_at` is the backstop for a CLI that cannot
 * be checked: a row with no expiry would wedge that CLI on that machine forever.
 * The read filters on `recheck_at`, so a lapsed row is invisible: at most one real
 * run per backstop window (`CLI_LOGIN_RECHECK_MS`) re-tests the login, and a
 * still-logged-out CLI simply writes the row again. A check never creates or
 * extends a row.
 *
 * Nothing is backfilled: an installation no worker has reported a logged-out CLI
 * on behaves exactly as it did before this table existed.
 */
export const workerCliLoginRequired = pgTable(
	'worker_cli_login_required',
	{
		/** The worker whose machine reported the logged-out CLI. */
		workerId: uuid('worker_id')
			.notNull()
			.references(() => workers.id, { onDelete: 'cascade' }),
		/** The agent CLI identifier: 'claude', 'antigravity', or 'codex'. */
		cli: text('cli').notNull(),
		/** The first observation of the current outage — kept across refreshes. */
		observedAt: timestamp('observed_at').notNull().defaultNow(),
		/** The newest observation of it. */
		lastObservedAt: timestamp('last_observed_at').notNull().defaultNow(),
		/** The backstop: the record stops refusing routing at this instant. */
		recheckAt: timestamp('recheck_at').notNull(),
		/** The run's headline, for an operator — never parsed back. */
		detail: text('detail'),
		/** The dispatch whose run reported it, when known. */
		dispatchId: uuid('dispatch_id'),
		updatedAt: timestamp('updated_at')
			.notNull()
			.defaultNow()
			.$onUpdate(() => new Date()),
	},
	(table) => [primaryKey({ columns: [table.workerId, table.cli] })],
);
