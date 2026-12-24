/**
 * Worker-side CLI login reporting (issue #1501, phase 2 of #1500) — what returns a
 * logged-out CLI to rotation once the operator has logged it back in on this host.
 *
 * A real run's `auth` failure records the `(worker, CLI)` pair as logged out on the
 * control plane, which then stops routing that CLI to this machine. Nothing a run
 * does can end that record, since no run reaches the CLI. So the daemon asks each
 * CLI it declares whether it is logged in (`../harness/cli-login-check.ts`, no
 * agent turn) and POSTs the answers to `POST /worker/delivery/cli-login`, where a
 * `loggedIn: true` result deletes the record and wakes the dispatches waiting on
 * this worker (`../router/worker-delivery.ts`).
 *
 * Each result carries `checkedAt`, the instant the check **started**, so a check
 * that began before a fresh `auth` failure was observed cannot erase it. A CLI the
 * probe cannot answer for is left out of the report and stays on the control
 * plane's hourly backstop (`CLI_LOGIN_RECHECK_MS`).
 *
 * **Best-effort throughout**, exactly like `./quota-reporting.ts`: a failed probe or
 * a refused POST is one `warn` line and nothing else — never a failed phase, a
 * closed session or a stopped daemon. An older control plane that does not serve
 * the route answers 404, which `postDelivery` explains in one line
 * (`./delivery-client.ts`), and the loop tries again next interval.
 */

import type { AgentCli } from '../harness/agent-cli.js';
import { checkCliLogin } from '../harness/cli-login-check.js';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';
import { postDelivery } from './delivery-client.js';
import {
	type CliLoginCheckResult,
	type ReportCliLoginDeliveryResponse,
	ReportCliLoginDeliveryResponseSchema,
} from './protocol.js';

/**
 * How often a connected daemon re-checks its CLIs' logins. Coded rather than
 * configurable (issue #1501), so `docs/configuration.md` gains no row. Two minutes
 * is how long an operator waits, after logging a CLI back in, before work resumes;
 * each check is a local status read of well under a second.
 */
export const WORKER_CLI_LOGIN_CHECK_INTERVAL_MS = 2 * 60 * 1000;

/** How soon after startup the first check runs — once the session has had a moment to open. */
export const WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS = 10 * 1000;

/** The route this daemon reports to. */
const CLI_LOGIN_DELIVERY_PATH = '/worker/delivery/cli-login';

/** What the reporter needs to check this host's CLIs and reach the control plane. */
export interface WorkerCliLoginReportingOptions {
	/** Base URL of the control-plane delivery API. */
	controlPlaneUrl: string;
	/** Raw registered-worker credential — the only thing that names the reporting worker. */
	workerCredential: string;
	/** The CLIs this daemon declared at handshake — the only ones it checks. */
	clis: readonly AgentCli[];
	/** Check one CLI's login; defaults to the real probe. Injected in tests. */
	probe?: (cli: AgentCli) => Promise<boolean | undefined>;
	/** Deliver one report; defaults to a `postDelivery` call. Injected in tests. */
	post?: (results: CliLoginCheckResult[]) => Promise<ReportCliLoginDeliveryResponse>;
	/** Check cadence; defaults to {@link WORKER_CLI_LOGIN_CHECK_INTERVAL_MS}. */
	intervalMs?: number;
	/** Delay before the first check; defaults to {@link WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS}. */
	firstCheckDelayMs?: number;
}

/** A running reporter — stopped on every daemon exit path. */
export interface WorkerCliLoginReportingHandle {
	stop: () => void;
}

/**
 * Start checking this host's CLI logins and reporting them to the control plane:
 * once shortly after startup, then on every interval. Both timers are `unref`'d, so
 * reporting never keeps the daemon alive, and a check still running when the next
 * tick fires makes that tick a no-op rather than a second concurrent probe.
 */
export function startWorkerCliLoginReporting(
	options: WorkerCliLoginReportingOptions,
): WorkerCliLoginReportingHandle {
	const probe = options.probe ?? ((cli: AgentCli) => checkCliLogin(cli));
	const post =
		options.post ??
		((results: CliLoginCheckResult[]) =>
			postDelivery(
				{
					controlPlaneUrl: options.controlPlaneUrl,
					workerCredential: options.workerCredential,
				},
				CLI_LOGIN_DELIVERY_PATH,
				{ results },
				ReportCliLoginDeliveryResponseSchema.parse,
			));
	const intervalMs = options.intervalMs ?? WORKER_CLI_LOGIN_CHECK_INTERVAL_MS;
	const firstCheckDelayMs = options.firstCheckDelayMs ?? WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS;
	let running = false;

	/** One check-and-report. Swallows everything: reporting is not the daemon's job. */
	async function reportOnce(): Promise<void> {
		if (running) return;
		running = true;
		try {
			const results: CliLoginCheckResult[] = [];
			for (const cli of options.clis) {
				const checkedAt = new Date().toISOString();
				const loggedIn = await probe(cli);
				if (loggedIn !== undefined) results.push({ cli, loggedIn, checkedAt });
			}
			if (results.length === 0) return;
			const { released } = await post(results);
			if (released.length > 0)
				logger.info('control plane returned logged-in agent CLIs to rotation', { released });
		} catch (err) {
			logger.warn('reporting this host CLI login status failed', { error: describeError(err) });
		} finally {
			running = false;
		}
	}

	const firstCheck = setTimeout(() => {
		void reportOnce();
	}, firstCheckDelayMs);
	firstCheck.unref();

	const timer = setInterval(() => {
		void reportOnce();
	}, intervalMs);
	timer.unref();

	return {
		stop: () => {
			clearTimeout(firstCheck);
			clearInterval(timer);
		},
	};
}
