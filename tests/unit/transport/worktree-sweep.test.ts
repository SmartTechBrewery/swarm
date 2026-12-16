import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorktreeSweep, WorktreeSweepProject } from '@/transport/protocol.js';
import {
	createWorktreeSweepHandler,
	sweepProjectConfig,
	WORKTREE_SWEEP_REPORT_PATH,
	type WorktreeSweepHandlerOptions,
	type WorktreeSweepReport,
} from '@/transport/worktree-sweep.js';
import type { SweepAbandonedWorktreesResult } from '@/worktree/abandoned.js';

/**
 * The daemon side of the fleet worktree sweep (issue #955): what a machine sweeps,
 * what it says about it, and what it refuses to do twice.
 *
 * Both collaborators are replaced — the mechanism (`sweepAbandonedWorktrees`) and
 * the POST — because both are covered where they live: phase 1's own suite for the
 * removal decision, the delivery-client suite for the wire. What is under test here
 * is the layer between them, which is the whole of this module: the per-project
 * isolation, the report, and the bookkeeping that makes a re-push safe.
 */

const REQUEST_ID = '77777777-7777-4777-8777-777777777777';
const SECOND_ID = '88888888-8888-4888-8888-888888888888';

const PROJECT: WorktreeSweepProject = {
	projectId: 'swarm',
	worktreeRoot: '.swarm-workspaces',
	abandonedAfterDays: 10,
};
const OTHER_PROJECT: WorktreeSweepProject = {
	projectId: 'cascade',
	worktreeRoot: '.worktrees',
	abandonedAfterDays: 30,
};

function frame(overrides: Partial<WorktreeSweep> = {}): WorktreeSweep {
	return {
		type: 'worktree-sweep',
		requestId: REQUEST_ID,
		projects: [PROJECT],
		...overrides,
	};
}

/** What phase 1 answers for a project with one removal and one live checkout. */
function sweptOne(taskId = '955'): SweepAbandonedWorktreesResult {
	return {
		removed: [
			{
				taskId,
				path: `/home/ada/swarm/.swarm-workspaces/task-${taskId}`,
				lastTouchedAt: '2026-08-30T09:00:00.000Z',
				ageDays: 15,
				hadUncommittedChanges: true,
				hadUnpushedCommits: false,
			},
		],
		keptRecent: ['/home/ada/swarm/.swarm-workspaces/task-960'],
		keptLive: [{ path: '/home/ada/swarm/.swarm-workspaces/task-961', reason: 'live-leased' }],
		failed: [],
		ignored: [],
	};
}

function sweptNothing(): SweepAbandonedWorktreesResult {
	return { removed: [], keptRecent: [], keptLive: [], failed: [], ignored: [] };
}

function silentLogger() {
	return { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

interface Harness {
	handle: (sweep: WorktreeSweep) => void;
	sweep: ReturnType<typeof vi.fn>;
	report: ReturnType<typeof vi.fn>;
	inFlight: Set<string>;
	onInFlightChange: ReturnType<typeof vi.fn>;
	shutdownSignal: AbortController;
	logger: ReturnType<typeof silentLogger>;
	/** Every report this handler sent, oldest first. */
	reports: () => WorktreeSweepReport[];
}

function harness(overrides: Partial<WorktreeSweepHandlerOptions> = {}): Harness {
	const sweep = (overrides.sweep ??
		vi
			.fn<
				(entry: WorktreeSweepProject, repoRoot: string) => Promise<SweepAbandonedWorktreesResult>
			>()
			.mockResolvedValue(sweptOne())) as ReturnType<typeof vi.fn>;
	const report = (overrides.report ?? vi.fn().mockResolvedValue({ recorded: true })) as ReturnType<
		typeof vi.fn
	>;
	const inFlight = overrides.inFlight ?? new Set<string>();
	const onInFlightChange = (overrides.onInFlightChange ?? vi.fn()) as ReturnType<typeof vi.fn>;
	const shutdownSignal = new AbortController();
	const logger = silentLogger();
	const handle = createWorktreeSweepHandler({
		repoRoots: ['/home/ada/swarm'],
		checkouts: [{ repoRoot: '/home/ada/swarm', repository: 'SmartTechBrewery/swarm' }],
		controlPlaneUrl: 'https://swarm.example',
		workerCredential: 'worker-credential',
		shutdownSignal: shutdownSignal.signal,
		logger,
		...overrides,
		inFlight,
		onInFlightChange,
		sweep,
		report,
	});
	return {
		handle,
		sweep,
		report,
		inFlight,
		onInFlightChange,
		shutdownSignal,
		logger,
		reports: () => report.mock.calls.map((call) => call[0] as WorktreeSweepReport),
	};
}

/** Let the fired-and-forgotten handler run to completion. */
async function settle(): Promise<void> {
	for (let i = 0; i < 12; i += 1) await Promise.resolve();
}

beforeEach(() => {
	vi.useRealTimers();
});

describe('createWorktreeSweepHandler — sweeping and reporting', () => {
	it('sweeps every project the frame names and reports what it removed', async () => {
		const h = harness();

		h.handle(frame({ projects: [PROJECT, OTHER_PROJECT] }));
		await settle();

		expect(h.sweep).toHaveBeenCalledTimes(2);
		expect(h.sweep).toHaveBeenNthCalledWith(1, PROJECT, '/home/ada/swarm');
		expect(h.sweep).toHaveBeenNthCalledWith(2, OTHER_PROJECT, '/home/ada/swarm');
		expect(h.reports()[0]).toMatchObject({
			requestId: REQUEST_ID,
			status: 'swept',
			removedCount: 2,
			keptLiveCount: 2,
			failedCount: 0,
		});
	});

	// Issue #1058. A `task-<id>` checkout sits under whichever root ran the assignment,
	// and the frame names no repository to narrow that by — so every root is swept and
	// the counts the control plane reads cover all of them, in one report.
	it('sweeps each project under every checkout root and merges the counts', async () => {
		const h = harness({ repoRoots: ['/home/ada/swarm', '/home/ada/cascade'] });

		h.handle(frame({ projects: [PROJECT, OTHER_PROJECT] }));
		await settle();

		expect(h.sweep.mock.calls).toEqual([
			[PROJECT, '/home/ada/swarm'],
			[PROJECT, '/home/ada/cascade'],
			[OTHER_PROJECT, '/home/ada/swarm'],
			[OTHER_PROJECT, '/home/ada/cascade'],
		]);
		expect(h.reports()).toHaveLength(1);
		expect(h.reports()[0]).toMatchObject({
			status: 'swept',
			removedCount: 4,
			keptLiveCount: 4,
			failedCount: 0,
		});
	});

	// Each removal is attributed, because one report spans every project the machine
	// was asked about and a bare path names no project.
	it('attributes each removal to the project it was swept under', async () => {
		const h = harness();

		h.handle(frame());
		await settle();

		expect(h.reports()[0].removed).toEqual([
			{
				projectId: 'swarm',
				taskId: '955',
				path: '/home/ada/swarm/.swarm-workspaces/task-955',
				lastTouchedAt: '2026-08-30T09:00:00.000Z',
				ageDays: 15,
				hadUncommittedChanges: true,
				hadUnpushedCommits: false,
			},
		]);
	});

	// A sweep that removed nothing is still an answer: the request is pending until
	// something reports, and "nothing was old enough" is the ordinary outcome.
	it('reports a sweep that removed nothing', async () => {
		const h = harness({ sweep: vi.fn().mockResolvedValue(sweptNothing()) });

		h.handle(frame());
		await settle();

		expect(h.reports()[0]).toMatchObject({ status: 'swept', removedCount: 0 });
		expect(h.reports()[0].message).toContain('removed 0');
	});

	it('reports to the route the control plane serves', () => {
		expect(WORKTREE_SWEEP_REPORT_PATH).toBe('/worker/delivery/worktree-sweep-report');
	});
});

describe('createWorktreeSweepHandler — one project never ends the sweep', () => {
	it('sweeps the rest and counts the failure when one project throws', async () => {
		const sweep = vi
			.fn<
				(entry: WorktreeSweepProject, repoRoot: string) => Promise<SweepAbandonedWorktreesResult>
			>()
			.mockRejectedValueOnce(new Error('worktree root is not a git checkout'))
			.mockResolvedValueOnce(sweptOne());
		const h = harness({ sweep });

		h.handle(frame({ projects: [OTHER_PROJECT, PROJECT] }));
		await settle();

		expect(sweep).toHaveBeenCalledTimes(2);
		const report = h.reports()[0];
		expect(report).toMatchObject({ status: 'failed', failedCount: 1, removedCount: 1 });
		// The root is named too, since with several checkouts a project id alone no longer
		// says which tree failed (issue #1058).
		expect(report.message).toContain(
			'cascade (/home/ada/swarm): worktree root is not a git checkout',
		);
	});

	// A checkout the mechanism could not remove is the same kind of failure as a
	// project that threw: the operator asked for it to be gone and it is not.
	it('counts a removal the mechanism itself could not complete', async () => {
		const h = harness({
			sweep: vi.fn().mockResolvedValue({
				...sweptNothing(),
				failed: [
					{ path: '/home/ada/swarm/.swarm-workspaces/task-12', taskId: '12', error: 'EBUSY' },
				],
			}),
		});

		h.handle(frame());
		await settle();

		expect(h.reports()[0]).toMatchObject({ status: 'failed', failedCount: 1 });
		expect(h.reports()[0].message).toContain('EBUSY');
	});
});

describe('createWorktreeSweepHandler — a re-pushed request', () => {
	// The point of remembering a request: re-sweeping would mean re-removing, and the
	// reconnect re-push is the ordinary path rather than an edge.
	it('never sweeps a request it has already reported', async () => {
		const h = harness();

		h.handle(frame());
		await settle();
		h.handle(frame());
		await settle();

		expect(h.sweep).toHaveBeenCalledTimes(1);
		expect(h.report).toHaveBeenCalledTimes(1);
	});

	// The work is not redone, but the *answer* is: a blip while POSTing would
	// otherwise leave the request reading pending forever on a machine that had long
	// since done the work.
	it('re-sends a report the control plane never received, without sweeping again', async () => {
		const report = vi
			.fn()
			.mockRejectedValueOnce(new Error('control plane unreachable'))
			.mockResolvedValueOnce({ recorded: true });
		const h = harness({ report });

		h.handle(frame());
		await settle();
		h.handle(frame());
		await settle();

		expect(h.sweep).toHaveBeenCalledTimes(1);
		expect(report).toHaveBeenCalledTimes(2);
		expect(h.reports()[1]).toMatchObject({ requestId: REQUEST_ID, removedCount: 1 });
	});

	it('stops re-sending once the report lands', async () => {
		const report = vi
			.fn()
			.mockRejectedValueOnce(new Error('control plane unreachable'))
			.mockResolvedValue({ recorded: true });
		const h = harness({ report });

		h.handle(frame());
		await settle();
		h.handle(frame());
		await settle();
		h.handle(frame());
		await settle();

		expect(report).toHaveBeenCalledTimes(2);
	});

	// `recorded: false` is information, not a failure: the row moved on, so there is
	// nothing left to re-send.
	it('treats a superseded request as answered rather than owed', async () => {
		const h = harness({ report: vi.fn().mockResolvedValue({ recorded: false }) });

		h.handle(frame());
		await settle();
		h.handle(frame());
		await settle();

		expect(h.report).toHaveBeenCalledTimes(2);
	});
});

describe('createWorktreeSweepHandler — one sweep at a time', () => {
	// Held rather than dropped: the control plane pushes once per notification, so a
	// request dropped here would sit pending on a machine that stayed connected.
	it('holds a second request until the one in flight finishes, then runs it', async () => {
		let release: (() => void) | undefined;
		const sweep = vi
			.fn<
				(entry: WorktreeSweepProject, repoRoot: string) => Promise<SweepAbandonedWorktreesResult>
			>()
			.mockImplementationOnce(
				() =>
					new Promise((resolve) => {
						release = () => resolve(sweptOne());
					}),
			)
			.mockResolvedValue(sweptOne('960'));
		const h = harness({ sweep });

		h.handle(frame());
		await settle();
		h.handle(frame({ requestId: SECOND_ID }));
		await settle();
		expect(sweep).toHaveBeenCalledTimes(1);

		release?.();
		await settle();

		expect(sweep).toHaveBeenCalledTimes(2);
		expect(h.reports().map((report) => report.requestId)).toEqual([REQUEST_ID, SECOND_ID]);
	});
});

describe('createWorktreeSweepHandler — shutdown', () => {
	// Silently abandoned: the request is durable on the row and re-pushed on the next
	// connection, where reporting a failure nobody asked for would leave an operator
	// reading an outcome for a machine that simply restarted.
	it('reports nothing when the daemon is already shutting down', async () => {
		const h = harness();
		h.shutdownSignal.abort();

		h.handle(frame());
		await settle();

		expect(h.sweep).not.toHaveBeenCalled();
		expect(h.report).not.toHaveBeenCalled();
	});

	it('stops between projects and reports nothing when a shutdown arrives mid-sweep', async () => {
		const h = harness();
		h.sweep.mockImplementation(async () => {
			h.shutdownSignal.abort();
			return sweptOne();
		});

		h.handle(frame({ projects: [PROJECT, OTHER_PROJECT] }));
		await settle();

		expect(h.sweep).toHaveBeenCalledTimes(1);
		expect(h.report).not.toHaveBeenCalled();
	});

	// The attempt is forgotten rather than remembered as handled, so a re-push sweeps
	// from scratch instead of being ignored as the repeat of something never done.
	// The signal is a stub here because a real one cannot be un-aborted, and this
	// module reads nothing but `aborted` off it.
	it('lets a re-pushed request sweep after an abandoned attempt', async () => {
		const signal = { aborted: true } as { aborted: boolean } as AbortSignal;
		const h = harness({ shutdownSignal: signal });

		h.handle(frame());
		await settle();
		expect(h.sweep).not.toHaveBeenCalled();

		(signal as unknown as { aborted: boolean }).aborted = false;
		h.handle(frame());
		await settle();

		expect(h.sweep).toHaveBeenCalledTimes(1);
		expect(h.reports()[0]).toMatchObject({ requestId: REQUEST_ID });
	});
});

describe('createWorktreeSweepHandler — a running sweep is a live owner', () => {
	const SWEEP_OWNER = `worktree-sweep:${process.pid}`;

	// Phase 1 takes each checkout's task lease before it force-removes it, and that
	// lease is written with this daemon's pid — so a dispatch provisioning here reads
	// its liveness off this very set. Unregistered, the sweep's lease reads as an
	// orphan and is taken over mid-removal, and the fresh checkout the provisioner
	// then creates is what gets deleted (issue #955 review F1).
	it('registers its own owner id for the duration of the sweep', async () => {
		const inFlight = new Set<string>();
		const duringSweep: string[][] = [];
		const h = harness({
			inFlight,
			sweep: vi.fn(async () => {
				duringSweep.push([...inFlight]);
				return sweptOne();
			}),
		});

		h.handle(frame({ projects: [PROJECT, OTHER_PROJECT] }));
		await settle();

		expect(duringSweep).toEqual([[SWEEP_OWNER], [SWEEP_OWNER]]);
	});

	it('gives the entry back when the sweep finishes, and publishes both edges', async () => {
		const h = harness();

		h.handle(frame());
		await settle();

		expect([...h.inFlight]).toEqual([]);
		expect(h.onInFlightChange).toHaveBeenCalledTimes(2);
	});

	// Every exit takes the entry with it, or one abandoned sweep would leave this
	// daemon reporting a phase it is not running — and the busy flag derived from the
	// set stuck with it.
	it.each([
		[
			'a project that threw',
			() => harness({ sweep: vi.fn().mockRejectedValue(new Error('boom')) }),
		],
		[
			'a report that never landed',
			() => harness({ report: vi.fn().mockRejectedValue(new Error('unreachable')) }),
		],
	])('gives the entry back after %s', async (_name, build) => {
		const h = build();

		h.handle(frame());
		await settle();

		expect([...h.inFlight]).toEqual([]);
	});

	it('gives the entry back when a shutdown abandons the sweep mid-way', async () => {
		const h = harness();
		h.sweep.mockImplementation(async () => {
			h.shutdownSignal.abort();
			return sweptOne();
		});

		h.handle(frame({ projects: [PROJECT, OTHER_PROJECT] }));
		await settle();

		expect([...h.inFlight]).toEqual([]);
	});
});

// Issue #1484: the frame names no repository and every root is swept, so each declared
// command must run only under the checkout of the repository that declared it.
describe('sweepProjectConfig — the cleanup command a sweep runs', () => {
	const CHECKOUTS = [
		{ repoRoot: '/home/ada/swarm', repository: 'SmartTechBrewery/swarm' },
		{ repoRoot: '/home/ada/api', repository: 'SmartTechBrewery/api' },
	];
	const WITH_COMMANDS: WorktreeSweepProject = {
		...PROJECT,
		worktreeCleanupCommands: [
			{ repository: 'SmartTechBrewery/swarm', command: 'npm run test:db:down' },
			{ repository: 'SmartTechBrewery/api', command: 'make down' },
		],
	};

	it('gives each root the command of the repository it is a checkout of', () => {
		expect(sweepProjectConfig(WITH_COMMANDS, '/home/ada/swarm', CHECKOUTS)).toMatchObject({
			id: 'swarm',
			repoRoot: '/home/ada/swarm',
			worktreeRoot: '.swarm-workspaces',
			worktreeCleanupCommand: 'npm run test:db:down',
		});
		expect(sweepProjectConfig(WITH_COMMANDS, '/home/ada/api', CHECKOUTS)).toMatchObject({
			worktreeCleanupCommand: 'make down',
		});
	});

	it('runs nothing under a root no declaring repository maps to', () => {
		const project = sweepProjectConfig(
			{
				...PROJECT,
				worktreeCleanupCommands: [{ repository: 'SmartTechBrewery/api', command: 'make down' }],
			},
			'/home/ada/swarm',
			CHECKOUTS,
		);
		expect(project).not.toHaveProperty('worktreeCleanupCommand');
	});

	it('runs nothing when the project declares no command', () => {
		expect(sweepProjectConfig(PROJECT, '/home/ada/swarm', CHECKOUTS)).toEqual({
			id: 'swarm',
			repoRoot: '/home/ada/swarm',
			worktreeRoot: '.swarm-workspaces',
		});
	});

	// The one-checkout daemon whose `origin` names nothing serves every repository,
	// exactly as `selectCheckout` routes its assignments.
	it('uses the command for the sole unidentified checkout an assignment would run under', () => {
		const project = sweepProjectConfig(WITH_COMMANDS, '/home/ada/only', [
			{ repoRoot: '/home/ada/only' },
		]);
		expect(project).toMatchObject({ worktreeCleanupCommand: 'npm run test:db:down' });
	});
});
