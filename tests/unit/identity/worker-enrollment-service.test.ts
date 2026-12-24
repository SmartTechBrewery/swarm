import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { WorkerCliLoggedOut } from '@/db/repositories/workerCliLoginRequiredRepository.js';
import type { WorkerCliRateLimit } from '@/db/repositories/workerCliRateLimitsRepository.js';
import type { AgentCli } from '@/harness/agent-cli.js';

const {
	createEnrollment,
	getEnrollmentById,
	listEnrollmentsForProject,
	listEnrollmentsForWorker,
	moveEnrollmentInProjectOrder,
	setEnrollmentSharingConsent,
	updateEnrollmentConstraintsRow,
	updateEnrollmentStatus,
} = vi.hoisted(() => ({
	createEnrollment: vi.fn(),
	getEnrollmentById: vi.fn(),
	listEnrollmentsForProject: vi.fn(),
	listEnrollmentsForWorker: vi.fn(),
	moveEnrollmentInProjectOrder: vi.fn(),
	setEnrollmentSharingConsent: vi.fn(),
	updateEnrollmentConstraintsRow: vi.fn(),
	updateEnrollmentStatus: vi.fn(),
}));
const { getWorkerById, listAllWorkers, listWorkersForOwner } = vi.hoisted(() => ({
	getWorkerById: vi.fn(),
	listAllWorkers: vi.fn(),
	listWorkersForOwner: vi.fn(),
}));
const { getUserById } = vi.hoisted(() => ({ getUserById: vi.fn() }));
// The project's memberships, read once per candidate listing to resolve each owner's
// privilege (issue #1419) — nobody is a member unless a case says so.
const { listMembersForProject } = vi.hoisted(() => ({
	listMembersForProject: vi.fn<(projectId: string) => Promise<{ userId: string; role: string }[]>>(
		async () => [],
	),
}));
const { findProjectRecordByIdFromDb } = vi.hoisted(() => ({
	findProjectRecordByIdFromDb: vi.fn(),
}));
const { getRunByIdFromDb } = vi.hoisted(() => ({ getRunByIdFromDb: vi.fn() }));
const { getLiveSessionForWorker, getRetainedSessionForWorker } = vi.hoisted(() => ({
	getLiveSessionForWorker: vi.fn(),
	getRetainedSessionForWorker: vi.fn(),
}));
const { getActiveWorkerClaims, getWorkerDispatchClaimState } = vi.hoisted(() => ({
	getActiveWorkerClaims: vi.fn(),
	getWorkerDispatchClaimState: vi.fn(),
}));
// Issue #925 — the assembler compares each worker's declared build against this
// process's own. Mocked because the real one spawns `git`, which a unit test must
// not do (and whose answer would differ per checkout anyway).
const { resolveOwnBuildIdentity } = vi.hoisted(() => ({ resolveOwnBuildIdentity: vi.fn() }));

vi.mock('@/db/repositories/workerEnrollmentsRepository.js', () => ({
	createEnrollment,
	getEnrollmentById,
	listEnrollmentsForProject,
	listEnrollmentsForWorker,
	moveEnrollmentInProjectOrder,
	setEnrollmentSharingConsent,
	updateEnrollmentConstraints: updateEnrollmentConstraintsRow,
	updateEnrollmentStatus,
}));
vi.mock('@/db/repositories/workersRepository.js', () => ({
	getWorkerById,
	listAllWorkers,
	listWorkersForOwner,
}));
vi.mock('@/db/repositories/usersRepository.js', () => ({ getUserById }));
vi.mock('@/db/repositories/projectMembersRepository.js', () => ({ listMembersForProject }));
vi.mock('@/db/repositories/projectsRepository.js', () => ({
	findProjectRecordByIdFromDb,
}));
// `isPipelineRun` is a pure predicate over the row's own columns (issue #971) and is
// restated rather than stubbed, so the roster and the repository cannot disagree
// about what counts as an Active job.
vi.mock('@/db/repositories/runsRepository.js', () => ({
	getRunByIdFromDb,
	isPipelineRun: (run: { kind?: string; repository?: string | null; taskId?: string | null }) =>
		run.kind === 'pipeline' && run.repository !== null && run.taskId !== null,
}));
vi.mock('@/identity/worker-session-service.js', () => ({
	getLiveSessionForWorker,
	getRetainedSessionForWorker,
}));
vi.mock('@/db/repositories/dispatchesRepository.js', () => ({
	getActiveWorkerClaims,
	getWorkerDispatchClaimState,
}));
// The candidate listing's batched cool-down read (issue #981) — no machine is
// cooling unless a case says so.
const listActiveWorkerCliRateLimits = vi.fn<
	(workerIds: string[], asOf?: Date) => Promise<Map<string, Map<AgentCli, Date>>>
>(async () => new Map());
// The read-model sibling (issue #988): whole rows grouped by machine, which is what
// the two rosters and the detail read carry onto their views. Cooling on nothing
// unless a case says so, same as above.
const listActiveCliRateLimitsForWorkers = vi.fn<
	(workerIds: string[], asOf?: Date) => Promise<Map<string, WorkerCliRateLimit[]>>
>(async () => new Map());
vi.mock('@/db/repositories/workerCliRateLimitsRepository.js', () => ({
	listActiveWorkerCliRateLimits: (...args: [string[], (Date | undefined)?]) =>
		listActiveWorkerCliRateLimits(...args),
	listActiveCliRateLimitsForWorkers: (...args: [string[], (Date | undefined)?]) =>
		listActiveCliRateLimitsForWorkers(...args),
	listActiveCliRateLimitsForWorker: async (workerId: string, asOf?: Date) =>
		(await listActiveCliRateLimitsForWorkers([workerId], asOf)).get(workerId) ?? [],
}));
// The candidate listing's batched logged-out read (issue #1500) — every CLI is
// logged in unless a case says so.
const listActiveWorkerCliLoggedOut = vi.fn<
	(workerIds: string[], asOf?: Date) => Promise<Map<string, Set<AgentCli>>>
>(async () => new Map());
// Its read-model sibling (issue #1503), which the roster and detail views carry.
const listActiveCliLoggedOutForWorkers = vi.fn<
	(workerIds: string[], asOf?: Date) => Promise<Map<string, WorkerCliLoggedOut[]>>
>(async () => new Map());
vi.mock('@/db/repositories/workerCliLoginRequiredRepository.js', () => ({
	listActiveWorkerCliLoggedOut: (...args: [string[], (Date | undefined)?]) =>
		listActiveWorkerCliLoggedOut(...args),
	listActiveCliLoggedOutForWorkers: (...args: [string[], (Date | undefined)?]) =>
		listActiveCliLoggedOutForWorkers(...args),
}));
// Spread the real module and override the one export: `WorkerBuildSchema` beside it
// is what `@/identity/worker.js` parses rows with, so a factory returning only the
// stub would leave that import undefined.
vi.mock('@/lib/build-identity.js', async () => ({
	...(await vi.importActual<typeof import('@/lib/build-identity.js')>('@/lib/build-identity.js')),
	resolveOwnBuildIdentity,
}));

import type { SwarmUser } from '@/identity/schema.js';
import { DEFAULT_WORKER_SUPPORTED_PHASES, type Worker } from '@/identity/worker.js';
import type { WorkerEnrollment } from '@/identity/worker-enrollment.js';
import {
	AllowedClisNotCapableError,
	approveEnrollment,
	buildMatchesControlPlane,
	DEFAULT_CONCURRENCY_ALLOCATION,
	DEFAULT_ENROLLMENT_ALLOWED_PHASES,
	deriveWorkerRunState,
	EnrollmentRepositoryMismatchError,
	enrollWorker,
	getDashboardWorkerDetail,
	listDashboardWorkers,
	listOwnerWorkers,
	listProjectDispatchCandidates,
	listProjectRoster,
	listProjectWorkerIdsInOrder,
	listWorkerProjectCapacity,
	moveProjectWorkerOrder,
	setSharingConsent,
	suspendEnrollmentsForMismatchedRepository,
	updateEnrollmentConstraints,
} from '@/identity/worker-enrollment-service.js';
import { logger } from '@/lib/logger.js';
import { ALL_TRIGGER_PHASES } from '@/triggers/types.js';

const WORKER_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const RUN_ID = '33333333-3333-4333-8333-333333333333';
const ENROLLMENT_ID = '44444444-4444-4444-8444-444444444444';

function makeWorker(overrides: Partial<Worker> = {}): Worker {
	const worker: Worker = {
		id: WORKER_ID,
		ownerUserId: OWNER_ID,
		displayName: 'ada-laptop',
		capabilities: ['claude', 'codex'],
		// No declaration (issue #783), so the probe is the effective set.
		probedCapabilities: ['claude'],
		declaredCapabilities: null,
		supportedPhases: [...DEFAULT_WORKER_SUPPORTED_PHASES],
		repositories: [],
		hostname: null,
		// In the pool (issue #919) — every case here that says nothing about draining.
		drainingSince: null,
		update: null,
		version: null,
		worktreeSweep: null,
		build: null,
		supervision: 'unknown',
		createdAt: new Date('2026-01-01T00:00:00Z'),
		updatedAt: new Date('2026-01-01T00:00:00Z'),
		...overrides,
	};
	// Keep the two CLI fields in step when a test overrides only `capabilities`.
	return { ...worker, probedCapabilities: overrides.probedCapabilities ?? worker.capabilities };
}

function makeOwner(overrides: Partial<SwarmUser> = {}): SwarmUser {
	return {
		id: OWNER_ID,
		identifier: 'ada@example.com',
		displayName: 'Ada Lovelace',
		instanceAdmin: false,
		createdAt: new Date('2026-01-01T00:00:00Z'),
		updatedAt: new Date('2026-01-01T00:00:00Z'),
		...overrides,
	};
}

function loggedOutRecord(overrides: Partial<WorkerCliLoggedOut> = {}): WorkerCliLoggedOut {
	return {
		workerId: WORKER_ID,
		cli: 'claude',
		observedAt: new Date('2026-07-01T11:00:00Z'),
		lastObservedAt: new Date('2026-07-01T11:30:00Z'),
		detail: null,
		projectId: null,
		...overrides,
	};
}

function makeEnrollment(overrides: Partial<WorkerEnrollment> = {}): WorkerEnrollment {
	return {
		id: ENROLLMENT_ID,
		workerId: WORKER_ID,
		projectId: 'proj-a',
		status: 'active',
		allowedClis: ['claude'],
		allowedPhases: [...ALL_TRIGGER_PHASES],
		concurrencyAllocation: 1,
		orderIndex: 0,
		lastDispatchedAt: null,
		sharingConsent: true,
		createdAt: new Date('2026-01-01T00:00:00Z'),
		updatedAt: new Date('2026-01-01T00:00:00Z'),
		...overrides,
	};
}

/**
 * A project **record** as `findProjectRecordByIdFromDb` answers it — the un-scoped
 * row the two repository checks and the detail assembler read (issue #946), so
 * entries 1..n are visible. Only `id` and `repositories` are set, because those are
 * the only fields any of them touch; a whole `ProjectConfig` fixture would hide how
 * narrow the coupling is.
 */
function makeProjectRecord(...repos: string[]) {
	const declared = repos.length > 0 ? repos : ['SmartTechBrewery/swarm'];
	return { id: 'proj-a', repositories: declared.map((repo) => ({ repo })) };
}

beforeEach(() => {
	for (const m of [
		createEnrollment,
		getEnrollmentById,
		listEnrollmentsForProject,
		listEnrollmentsForWorker,
		moveEnrollmentInProjectOrder,
		setEnrollmentSharingConsent,
		updateEnrollmentConstraintsRow,
		updateEnrollmentStatus,
		getWorkerById,
		listAllWorkers,
		listWorkersForOwner,
		getUserById,
		getRunByIdFromDb,
		getWorkerDispatchClaimState,
		getActiveWorkerClaims,
		getLiveSessionForWorker,
		getRetainedSessionForWorker,
		findProjectRecordByIdFromDb,
		resolveOwnBuildIdentity,
	]) {
		m.mockReset();
	}
	getWorkerDispatchClaimState.mockResolvedValue({ activeRuns: 0, currentRunId: null });
	getActiveWorkerClaims.mockResolvedValue([]);
	// A control plane that cannot read its own build (issue #925), so no case is
	// judged against a comparand it did not state.
	resolveOwnBuildIdentity.mockResolvedValue(undefined);
	// Every project resolves to the repository the default worker declares nothing
	// about, so the repository check (issue #690) is inert unless a test opts in.
	// The same record read serves the two checks and `assembleEnrollmentDetail`.
	findProjectRecordByIdFromDb.mockResolvedValue(makeProjectRecord());
});

describe('deriveWorkerRunState (busy/current-run from run lifecycle)', () => {
	it('is idle when the worker has no live session', async () => {
		getLiveSessionForWorker.mockResolvedValue(undefined);
		expect(await deriveWorkerRunState(WORKER_ID)).toEqual({ busy: false, currentRunId: null });
		expect(getRunByIdFromDb).not.toHaveBeenCalled();
	});

	it('is busy for an unexpired dispatch claim after the live session expires', async () => {
		getLiveSessionForWorker.mockResolvedValue(undefined);
		getWorkerDispatchClaimState.mockResolvedValue({ activeRuns: 1, currentRunId: RUN_ID });

		expect(await deriveWorkerRunState(WORKER_ID)).toEqual({ busy: true, currentRunId: RUN_ID });
	});

	it('is idle when the live session has no current run', async () => {
		getLiveSessionForWorker.mockResolvedValue({ currentRunId: null });
		expect(await deriveWorkerRunState(WORKER_ID)).toEqual({ busy: false, currentRunId: null });
		expect(getRunByIdFromDb).not.toHaveBeenCalled();
	});

	it('is busy when the live session points at a running run', async () => {
		getLiveSessionForWorker.mockResolvedValue({ currentRunId: RUN_ID });
		getRunByIdFromDb.mockResolvedValue({ id: RUN_ID, status: 'running' });
		expect(await deriveWorkerRunState(WORKER_ID)).toEqual({ busy: true, currentRunId: RUN_ID });
	});

	it('is idle when the pointed-at run is no longer running (stale pointer)', async () => {
		getLiveSessionForWorker.mockResolvedValue({ currentRunId: RUN_ID });
		getRunByIdFromDb.mockResolvedValue({ id: RUN_ID, status: 'completed' });
		expect(await deriveWorkerRunState(WORKER_ID)).toEqual({ busy: false, currentRunId: null });
	});

	it('is idle when the pointed-at run no longer exists', async () => {
		getLiveSessionForWorker.mockResolvedValue({ currentRunId: RUN_ID });
		getRunByIdFromDb.mockResolvedValue(undefined);
		expect(await deriveWorkerRunState(WORKER_ID)).toEqual({ busy: false, currentRunId: null });
	});
});

describe('listWorkerProjectCapacity (issue #1341)', () => {
	beforeEach(() => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ projectId: 'proj-a', concurrencyAllocation: 2 }),
			makeEnrollment({ id: 'e2', projectId: 'proj-b', status: 'suspended' }),
		]);
		getWorkerDispatchClaimState.mockImplementation(async (_workerId: string, projectId: string) =>
			projectId === 'proj-a'
				? { activeRuns: 1, currentRunId: RUN_ID }
				: { activeRuns: 3, currentRunId: null },
		);
	});

	it('reports each visible enrollment’s allocation against its in-flight claims', async () => {
		const capacity = await listWorkerProjectCapacity(WORKER_ID, null);

		expect(capacity).toEqual([
			{
				projectId: 'proj-a',
				status: 'active',
				isRoutable: true,
				concurrencyAllocation: 2,
				activeRuns: 1,
			},
			{
				projectId: 'proj-b',
				status: 'suspended',
				isRoutable: false,
				concurrencyAllocation: 1,
				activeRuns: 3,
			},
		]);
		expect(getWorkerDispatchClaimState).toHaveBeenCalledWith(WORKER_ID, 'proj-a');
	});

	// A contributor of one project must learn nothing about the machine's others —
	// neither that the enrollment exists nor what it is running there.
	it('leaves out an enrollment outside the scope without reading its claims', async () => {
		const capacity = await listWorkerProjectCapacity(WORKER_ID, ['proj-a']);

		expect(capacity.map((entry) => entry.projectId)).toEqual(['proj-a']);
		expect(getWorkerDispatchClaimState).not.toHaveBeenCalledWith(WORKER_ID, 'proj-b');
	});
});

describe('listProjectRoster', () => {
	it('assembles a secret-free entry with owner, capabilities, constraints, isRoutable and run state', async () => {
		listEnrollmentsForProject.mockResolvedValue([
			makeEnrollment({ status: 'active', sharingConsent: true }),
		]);
		getWorkerById.mockResolvedValue(makeWorker());
		getUserById.mockResolvedValue(makeOwner());
		getLiveSessionForWorker.mockResolvedValue({ currentRunId: RUN_ID });
		getRunByIdFromDb.mockResolvedValue({ id: RUN_ID, status: 'running' });

		const [entry] = await listProjectRoster('proj-a');

		// Exactly the intended fields — no repo path, PAT, token, or credential hash
		// can ride along, because the assembler names each field explicitly.
		expect(Object.keys(entry).sort()).toEqual(
			[
				'allowedClis',
				'allowedPhases',
				'capabilities',
				'concurrencyAllocation',
				'displayName',
				'enrollmentId',
				'isRoutable',
				'owner',
				'projectId',
				'runState',
				'sharingConsent',
				'status',
				'workerId',
			].sort(),
		);
		expect(Object.keys(entry.owner ?? {}).sort()).toEqual(['displayName', 'identifier', 'userId']);
		expect(entry).toMatchObject({
			workerId: WORKER_ID,
			displayName: 'ada-laptop',
			capabilities: ['claude', 'codex'],
			status: 'active',
			allowedClis: ['claude'],
			sharingConsent: true,
			isRoutable: true,
			runState: { busy: true, currentRunId: RUN_ID },
		});
		expect(JSON.stringify(entry)).not.toMatch(/credential|password|token|repoRoot|worktree/i);
	});

	it('reports isRoutable false for a consent-revoked enrollment', async () => {
		listEnrollmentsForProject.mockResolvedValue([
			makeEnrollment({ status: 'active', sharingConsent: false }),
		]);
		getWorkerById.mockResolvedValue(makeWorker());
		getUserById.mockResolvedValue(makeOwner());
		getLiveSessionForWorker.mockResolvedValue(undefined);

		const [entry] = await listProjectRoster('proj-a');
		expect(entry.isRoutable).toBe(false);
	});

	it('skips an enrollment whose worker has vanished', async () => {
		listEnrollmentsForProject.mockResolvedValue([makeEnrollment()]);
		getWorkerById.mockResolvedValue(undefined);

		expect(await listProjectRoster('proj-a')).toEqual([]);
	});
});

describe('listOwnerWorkers', () => {
	it('returns only the owner’s own workers, each with its enrollments and run state', async () => {
		listWorkersForOwner.mockResolvedValue([makeWorker()]);
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ projectId: 'proj-a' }),
			makeEnrollment({ id: 'e2', projectId: 'proj-b', status: 'pending', sharingConsent: false }),
		]);
		getLiveSessionForWorker.mockResolvedValue(undefined);

		const views = await listOwnerWorkers(OWNER_ID);

		expect(listWorkersForOwner).toHaveBeenCalledWith(OWNER_ID);
		expect(views).toHaveLength(1);
		expect(views[0]).toMatchObject({
			workerId: WORKER_ID,
			displayName: 'ada-laptop',
			runState: { busy: false, currentRunId: null },
		});
		expect(views[0].enrollments.map((e) => e.projectId)).toEqual(['proj-a', 'proj-b']);
		// The owner view carries no owner/worker secret and no derived-from-elsewhere leaks.
		expect(JSON.stringify(views)).not.toMatch(/credential|password|token|repoRoot/i);
	});

	it('returns nothing for an owner with no workers', async () => {
		listWorkersForOwner.mockResolvedValue([]);
		expect(await listOwnerWorkers(OWNER_ID)).toEqual([]);
	});

	// Issue #919: the owner's own view is where they read whether their machine is
	// out of the pool, beside the run state that says whether it has gone idle.
	it('carries the drain instant for a machine taken out of the pool', async () => {
		const drainedAt = new Date('2026-09-13T10:00:00Z');
		listWorkersForOwner.mockResolvedValue([makeWorker({ drainingSince: drainedAt })]);
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		getLiveSessionForWorker.mockResolvedValue(undefined);

		const [view] = await listOwnerWorkers(OWNER_ID);

		expect(view.drainingSince).toEqual(drainedAt);
	});

	// Issue #997: `swarm workers list` marks an unsupervised machine off whichever of
	// the two reads answered it, so the owner's own view has to carry it too.
	it('carries the declared supervision', async () => {
		listWorkersForOwner.mockResolvedValue([makeWorker({ supervision: 'unsupervised' })]);
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		getLiveSessionForWorker.mockResolvedValue(undefined);

		const [view] = await listOwnerWorkers(OWNER_ID);

		expect(view.supervision).toBe('unsupervised');
	});

	// Issue #1311: `swarm-worker setup` waits on this for the worker it installed, and
	// `swarm-worker status` reports it, with no dashboard session.
	it('carries the connection and last heartbeat, as the dashboard row derives them', async () => {
		const heartbeat = new Date('2026-11-04T10:00:00Z');
		listWorkersForOwner.mockResolvedValue([makeWorker()]);
		listEnrollmentsForWorker.mockResolvedValue([]);
		getLiveSessionForWorker.mockResolvedValue({ currentRunId: null, lastHeartbeatAt: heartbeat });

		const [online] = await listOwnerWorkers(OWNER_ID);
		expect(online).toMatchObject({ connection: 'online', lastSeenAt: heartbeat });

		getLiveSessionForWorker.mockResolvedValue(undefined);
		getRetainedSessionForWorker.mockResolvedValue({ lastHeartbeatAt: heartbeat });
		const [offline] = await listOwnerWorkers(OWNER_ID);
		expect(offline).toMatchObject({ connection: 'offline', lastSeenAt: heartbeat });

		getRetainedSessionForWorker.mockResolvedValue(undefined);
		const [never] = await listOwnerWorkers(OWNER_ID);
		expect(never).toMatchObject({ connection: 'offline', lastSeenAt: null });
	});
});

describe('listDashboardWorkers (issue #133)', () => {
	const OTHER_WORKER_ID = '55555555-5555-4555-8555-555555555555';

	/** A live session heartbeating now — the online case. */
	function liveSession(currentRunId: string | null = null) {
		return { currentRunId, lastHeartbeatAt: new Date('2026-07-01T12:00:00Z') };
	}

	/**
	 * A `running` run row as `getRunByIdFromDb` returns it, carrying the work-item
	 * fields the Active job description is assembled from (issue #473).
	 */
	function runningRun(overrides: Record<string, unknown> = {}) {
		return {
			id: RUN_ID,
			status: 'running',
			kind: 'pipeline',
			projectId: 'proj-a',
			repository: 'acme/api',
			taskId: '42',
			phase: 'implementation',
			workItemId: 'I_kwitem',
			workItemTitle: 'Teach the dispatcher to count',
			workItemUrl: 'https://github.com/acme/widgets/issues/42',
			prNumber: null,
			prTitle: null,
			...overrides,
		};
	}

	describe('connectivity and last-seen', () => {
		it('reports a worker with a live session online, with its live heartbeat as last seen', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession());

			const [view] = await listDashboardWorkers(null);

			expect(view.connection).toBe('online');
			expect(view.lastSeenAt).toEqual(new Date('2026-07-01T12:00:00Z'));
			// A live session already carries the freshest heartbeat.
			expect(getRetainedSessionForWorker).not.toHaveBeenCalled();
		});

		it('reports an expired/released worker offline but keeps its retained last heartbeat', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue({
				currentRunId: RUN_ID,
				lastHeartbeatAt: new Date('2026-06-30T09:00:00Z'),
			});

			const [view] = await listDashboardWorkers(null);

			expect(view.connection).toBe('offline');
			expect(view.lastSeenAt).toEqual(new Date('2026-06-30T09:00:00Z'));
			// An offline worker is running nothing, whatever its stale row still points at.
			expect(view.currentRun).toBeNull();
			expect(getRunByIdFromDb).not.toHaveBeenCalled();
		});

		// Issue #919: draining and offline are independent facts — a drained machine may
		// be perfectly online and merely given no new work — so the roster carries both.
		it('carries the drain instant beside an online connection', async () => {
			const drainedAt = new Date('2026-09-13T10:00:00Z');
			listAllWorkers.mockResolvedValue([makeWorker({ drainingSince: drainedAt })]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(null));

			const [view] = await listDashboardWorkers(null);

			expect(view).toMatchObject({ connection: 'online', drainingSince: drainedAt });
		});

		it('reports a machine in the pool with a null drain instant', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);

			const [view] = await listDashboardWorkers(null);

			expect(view.drainingSince).toBeNull();
		});

		it('reports a never-connected worker offline with no last-seen value', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);

			const [view] = await listDashboardWorkers(null);

			expect(view).toMatchObject({ connection: 'offline', lastSeenAt: null, currentRun: null });
		});
	});

	describe('active run', () => {
		it('describes the active job — not just its id — while that run is actually running', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(RUN_ID));
			getRunByIdFromDb.mockResolvedValue(runningRun());

			const [view] = await listDashboardWorkers(null);
			// The Workers screen renders the same work-item description `/runs` does
			// (issue #473), so the read model carries the run's task fields — including
			// the repository the run acted on, which is where its PR link comes from
			// rather than the owning project's repo (issue #691).
			expect(view.currentRun).toEqual({
				runId: RUN_ID,
				projectId: 'proj-a',
				repository: 'acme/api',
				taskId: '42',
				phase: 'implementation',
				workItemId: 'I_kwitem',
				workItemTitle: 'Teach the dispatcher to count',
				workItemUrl: 'https://github.com/acme/widgets/issues/42',
				prNumber: null,
				prTitle: null,
			});
		});

		it('carries nothing beyond the job description — no payload, error, or usage from the run row', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(RUN_ID));
			getRunByIdFromDb.mockResolvedValue({
				...runningRun(),
				jobPayload: { credentials: { reviewer: 'ghp_secret' } },
				error: 'boom',
				usage: { inputTokens: 1 },
			});

			const [view] = await listDashboardWorkers(null);

			expect(Object.keys(view.currentRun ?? {}).sort()).toEqual(
				[
					'phase',
					'prNumber',
					'prTitle',
					'projectId',
					'repository',
					'runId',
					'taskId',
					'workItemId',
					'workItemTitle',
					'workItemUrl',
				].sort(),
			);
			expect(JSON.stringify(view.currentRun)).not.toMatch(/ghp_secret|boom|inputTokens/);
		});

		it('reads a stale pointer to a completed run as idle', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(RUN_ID));
			getRunByIdFromDb.mockResolvedValue(runningRun({ status: 'completed' }));

			const [view] = await listDashboardWorkers(null);
			expect(view.currentRun).toBeNull();
		});

		it('derives candidate current run from active, unexpired durable dispatch claims when currentRunId is null', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(null));
			getActiveWorkerClaims.mockResolvedValue([{ runId: RUN_ID, projectId: 'proj-a' }]);
			getRunByIdFromDb.mockResolvedValue(runningRun());

			const [view] = await listDashboardWorkers(null);
			expect(view.currentRun?.runId).toBe(RUN_ID);
			expect(getActiveWorkerClaims).toHaveBeenCalledWith(WORKER_ID);
		});

		it('withholds the claim run id if the run is not running', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(null));
			getActiveWorkerClaims.mockResolvedValue([{ runId: RUN_ID, projectId: 'proj-a' }]);
			getRunByIdFromDb.mockResolvedValue(runningRun({ status: 'completed' }));

			const [view] = await listDashboardWorkers(null);
			expect(view.currentRun).toBeNull();
		});

		it('withholds the claim run id if its project is outside the accessible scope for a restricted viewer', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([
				makeEnrollment({ projectId: 'proj-a' }),
				makeEnrollment({ id: 'e2', projectId: 'proj-secret' }),
			]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(null));
			getActiveWorkerClaims.mockResolvedValue([{ runId: RUN_ID, projectId: 'proj-secret' }]);
			getRunByIdFromDb.mockResolvedValue(runningRun({ projectId: 'proj-secret' }));

			const [view] = await listDashboardWorkers(['proj-a']);
			expect(view.currentRun).toBeNull();
		});

		it('chooses only the claim/run whose project is in the accessible scope when the worker has concurrent work', async () => {
			const OTHER_RUN_ID = '66666666-6666-4666-8666-666666666666';
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([
				makeEnrollment({ projectId: 'proj-a' }),
				makeEnrollment({ id: 'e2', projectId: 'proj-secret' }),
			]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(null));
			getActiveWorkerClaims.mockResolvedValue([
				{ runId: RUN_ID, projectId: 'proj-secret' },
				{ runId: OTHER_RUN_ID, projectId: 'proj-a' },
			]);
			getRunByIdFromDb.mockImplementation(async (id: string) => {
				if (id === RUN_ID) return runningRun({ projectId: 'proj-secret' });
				if (id === OTHER_RUN_ID) return runningRun({ id: OTHER_RUN_ID });
				return null;
			});

			const [view] = await listDashboardWorkers(['proj-a']);
			expect(view.currentRun?.runId).toBe(OTHER_RUN_ID);
		});

		it('falls back to the legacy session pointer if there are no active claims', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(RUN_ID));
			getActiveWorkerClaims.mockResolvedValue([]);
			getRunByIdFromDb.mockResolvedValue(runningRun());

			const [view] = await listDashboardWorkers(null);
			expect(view.currentRun?.runId).toBe(RUN_ID);
		});

		// Issue #971 — a `worker-update` run names no repository and no task, so there is
		// no Active job to describe. It cannot be reached through either pointer (it
		// creates neither a dispatch claim nor a session pointer), so this is the guard
		// rather than a live case, and a run with no coordinates must read as idle rather
		// than as a job with blank fields.
		it('reports no active job for a machine-maintenance run', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(RUN_ID));
			getActiveWorkerClaims.mockResolvedValue([]);
			getRunByIdFromDb.mockResolvedValue(
				runningRun({
					kind: 'worker-update',
					phase: 'worker-update',
					repository: null,
					taskId: null,
					workItemId: null,
					workItemTitle: null,
					workItemUrl: null,
				}),
			);

			const [view] = await listDashboardWorkers(null);
			expect(view.currentRun).toBeNull();
		});
	});

	describe('declared capabilities', () => {
		it('reports the phase repertoire the daemon declared, so the screen can say a machine refuses Planning', async () => {
			// What a DB-free remote daemon declares (`SUPPORTED_DB_FREE_PHASES`): every
			// CLI, no `planning`. The dispatch gate reads the same field (issue #467).
			listAllWorkers.mockResolvedValue([
				makeWorker({ supportedPhases: ['implementation', 'review', 'respond-to-review'] }),
			]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);

			const [view] = await listDashboardWorkers(null);

			expect(view.supportedPhases).toEqual(['implementation', 'review', 'respond-to-review']);
			expect(view.capabilities).toEqual(['claude', 'codex']);
		});
	});

	// Issue #925 — the build the machine declared, and the server's verdict on it.
	describe('declared SWARM build', () => {
		const CONTROL_PLANE = { commit: 'a'.repeat(40), dirty: false };

		/** The default roster setup, reduced to what a build case needs. */
		function rosterOf(worker: Worker) {
			listAllWorkers.mockResolvedValue([worker]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);
		}

		it('carries the declared build through to the row, with the verdict beside it', async () => {
			rosterOf(makeWorker({ build: { commit: 'b'.repeat(40), dirty: true } }));
			resolveOwnBuildIdentity.mockResolvedValue(CONTROL_PLANE);

			const [view] = await listDashboardWorkers(null);

			expect(view.build).toEqual({ commit: 'b'.repeat(40), dirty: true });
			expect(view.buildIsCurrent).toBe(false);
		});

		it('marks nothing when the control plane cannot resolve its own build', async () => {
			rosterOf(makeWorker({ build: { commit: 'b'.repeat(40), dirty: false } }));
			resolveOwnBuildIdentity.mockResolvedValue(undefined);

			const [view] = await listDashboardWorkers(null);

			expect(view.build).toEqual({ commit: 'b'.repeat(40), dirty: false });
			expect(view.buildIsCurrent).toBeNull();
		});

		// Issue #997 — the fifth declaration, carried straight through with no
		// server-side verdict beside it: nothing is derived from it and nothing gated on
		// it in this phase.
		it('carries the declared supervision through to the row', async () => {
			for (const supervision of ['supervised', 'unsupervised', 'unknown'] as const) {
				rosterOf(makeWorker({ supervision }));
				resolveOwnBuildIdentity.mockResolvedValue(CONTROL_PLANE);

				const [view] = await listDashboardWorkers(null);

				expect(view.supervision).toBe(supervision);
			}
		});

		it('has no verdict for a machine that declared no build', async () => {
			rosterOf(makeWorker({ build: null }));
			resolveOwnBuildIdentity.mockResolvedValue(CONTROL_PLANE);

			const [view] = await listDashboardWorkers(null);

			expect(view.build).toBeNull();
			expect(view.buildIsCurrent).toBeNull();
		});

		it('resolves the comparand once for the whole roster, not once per row', async () => {
			listAllWorkers.mockResolvedValue([
				makeWorker(),
				makeWorker({ id: OTHER_WORKER_ID, displayName: 'grace-box' }),
			]);
			listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);
			resolveOwnBuildIdentity.mockResolvedValue(CONTROL_PLANE);

			await listDashboardWorkers(null);

			expect(resolveOwnBuildIdentity).toHaveBeenCalledTimes(1);
		});
	});

	describe('authorization scope', () => {
		it('gives an administrator every registered worker, including an un-enrolled one', async () => {
			listAllWorkers.mockResolvedValue([
				makeWorker(),
				makeWorker({ id: OTHER_WORKER_ID, displayName: 'unenrolled-box' }),
			]);
			listEnrollmentsForWorker.mockImplementation(async (workerId: string) =>
				workerId === WORKER_ID ? [makeEnrollment({ projectId: 'proj-a' })] : [],
			);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);

			const views = await listDashboardWorkers(null);

			expect(views.map((v) => v.displayName)).toEqual(['ada-laptop', 'unenrolled-box']);
			expect(views[1].enrollments).toEqual([]);
		});

		it('hides a worker an ordinary viewer shares no accessible project with', async () => {
			listAllWorkers.mockResolvedValue([
				makeWorker(),
				makeWorker({ id: OTHER_WORKER_ID, displayName: 'stranger-box' }),
			]);
			listEnrollmentsForWorker.mockImplementation(async (workerId: string) =>
				workerId === WORKER_ID
					? [makeEnrollment({ projectId: 'proj-a' })]
					: [makeEnrollment({ id: 'e-other', projectId: 'proj-secret' })],
			);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);

			const views = await listDashboardWorkers(['proj-a']);

			expect(views.map((v) => v.displayName)).toEqual(['ada-laptop']);
		});

		it('lists a worker enrolled in several visible projects once, showing both enrollments', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([
				makeEnrollment({ projectId: 'proj-a', status: 'active' }),
				makeEnrollment({ id: 'e2', projectId: 'proj-b', status: 'pending' }),
			]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);

			const views = await listDashboardWorkers(['proj-a', 'proj-b']);

			expect(views).toHaveLength(1);
			expect(views[0].enrollments).toEqual([
				{ projectId: 'proj-a', status: 'active', allowedClis: ['claude'] },
				{ projectId: 'proj-b', status: 'pending', allowedClis: ['claude'] },
			]);
		});

		it('strips an inaccessible project’s enrollment from a visible worker’s row', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([
				makeEnrollment({ projectId: 'proj-a' }),
				makeEnrollment({ id: 'e2', projectId: 'proj-secret', status: 'suspended' }),
			]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);

			const [view] = await listDashboardWorkers(['proj-a']);

			expect(view.enrollments).toEqual([
				{ projectId: 'proj-a', status: 'active', allowedClis: ['claude'] },
			]);
		});

		it('withholds an in-flight run belonging to a project outside the viewer’s scope', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([
				makeEnrollment({ projectId: 'proj-a' }),
				makeEnrollment({ id: 'e2', projectId: 'proj-secret' }),
			]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(liveSession(RUN_ID));
			getRunByIdFromDb.mockResolvedValue(runningRun({ projectId: 'proj-secret' }));

			const [view] = await listDashboardWorkers(['proj-a']);

			// The worker is visible (shared project) but its job is not.
			expect(view.connection).toBe('online');
			expect(view.currentRun).toBeNull();
		});

		// Review of #1506: a logged-out CLI's `detail` is the recording run's headline
		// (phase, task id, PR number), so it is withheld exactly as `currentRun` is.
		it('withholds a logged-out CLI’s run headline recorded by a project outside the viewer’s scope', async () => {
			listAllWorkers.mockResolvedValue([makeWorker()]);
			listEnrollmentsForWorker.mockResolvedValue([
				makeEnrollment({ projectId: 'proj-a' }),
				makeEnrollment({ id: 'e2', projectId: 'proj-secret' }),
			]);
			getUserById.mockResolvedValue(makeOwner());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getRetainedSessionForWorker.mockResolvedValue(undefined);
			const records = [
				loggedOutRecord({ cli: 'antigravity', detail: 'own headline', projectId: 'proj-a' }),
				loggedOutRecord({
					cli: 'claude',
					detail: "secret for task 'VT-1538'",
					projectId: 'proj-secret',
				}),
				loggedOutRecord({ cli: 'codex', detail: 'unattributed headline', projectId: null }),
			];
			listActiveCliLoggedOutForWorkers
				.mockResolvedValueOnce(new Map([[WORKER_ID, records]]))
				.mockResolvedValueOnce(new Map([[WORKER_ID, records]]));

			const [scoped] = await listDashboardWorkers(['proj-a']);
			// Which CLI is logged out, and since when, is machine data and stays visible.
			expect(scoped.loginRequiredClis.map((r) => [r.cli, r.detail])).toEqual([
				['antigravity', 'own headline'],
				['claude', null],
				['codex', null],
			]);
			expect(scoped.loginRequiredClis[1].observedAt).toEqual(records[1].observedAt);

			const [admin] = await listDashboardWorkers(null);
			expect(admin.loginRequiredClis.map((r) => r.detail)).toEqual([
				'own headline',
				"secret for task 'VT-1538'",
				'unattributed headline',
			]);
		});

		it('returns nothing — and reads no workers — for a viewer with no accessible project', async () => {
			expect(await listDashboardWorkers([])).toEqual([]);
			expect(listAllWorkers).not.toHaveBeenCalled();
		});
	});

	it('exposes exactly the roster fields — no credential, path, constraint, or approval control', async () => {
		listAllWorkers.mockResolvedValue([makeWorker()]);
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		getUserById.mockResolvedValue(makeOwner());
		getLiveSessionForWorker.mockResolvedValue(liveSession(RUN_ID));
		getRunByIdFromDb.mockResolvedValue(runningRun());
		// Carry a live cool-down rather than the empty default, so the secret-free
		// assertion below actually reads a populated record (issue #988).
		listActiveCliRateLimitsForWorkers.mockResolvedValue(
			new Map([
				[
					WORKER_ID,
					[
						{
							workerId: WORKER_ID,
							cli: 'claude' as AgentCli,
							expiresAt: new Date('2026-07-01T18:00:00Z'),
							observedAt: new Date('2026-07-01T12:00:00Z'),
							resetHint: 'resets at 6pm',
						},
					],
				],
			]),
		);

		// And a live logged-out CLI (issue #1503), for the same reason.
		listActiveCliLoggedOutForWorkers.mockResolvedValueOnce(
			new Map([
				[
					WORKER_ID,
					[
						{
							workerId: WORKER_ID,
							cli: 'codex' as AgentCli,
							observedAt: new Date('2026-07-01T11:00:00Z'),
							lastObservedAt: new Date('2026-07-01T11:30:00Z'),
							detail: 'exited with code 1 (authentication failed)',
							projectId: 'proj-a',
						},
					],
				],
			]),
		);

		const [view] = await listDashboardWorkers(null);

		expect(listActiveCliLoggedOutForWorkers).toHaveBeenCalledTimes(1);
		expect(view.loginRequiredClis.map((record) => record.cli)).toEqual(['codex']);
		expect(Object.keys(view).sort()).toEqual(
			[
				'capabilities',
				'connection',
				'currentRun',
				'displayName',
				// Non-secret: an operator's statement that the machine is out of the pool
				// (issue #919), not a path or a credential.
				'drainingSince',
				// Non-secret in the same way (issue #988), and the machine's *own*
				// observation rather than an operator's statement: a CLI identifier, two
				// instants, and the CLI's verbatim reset text. Nothing about what ran.
				'rateLimits',
				// Non-secret too (issue #1503): a CLI identifier, two instants, and the
				// run's own headline — the login an operator has to restore on that host.
				'loginRequiredClis',
				'enrollments',
				'lastSeenAt',
				'owner',
				'repositories',
				// Non-secret and diagnostic only: a self-reported machine name, never a path
				// or credential — it exists purely so an operator can spot two workers
				// sharing one physical machine.
				'hostname',
				'build',
				// The install root's own `package.json` version — a label an operator reads,
				// and no more a secret than the commit beside it.
				'version',
				'buildIsCurrent',
				// Non-secret in exactly the same way (issue #997): one enum member naming a
				// kind of process supervision — no path, no supervisor job label, no
				// credential.
				'supervision',
				// Non-secret in exactly the same way (issue #933): the ref an operator asked
				// this machine to move to, and the machine's own words about what happened.
				'update',
				'supportedPhases',
				'workerId',
			].sort(),
		);
		expect(Object.keys(view.owner ?? {}).sort()).toEqual(['displayName', 'identifier', 'userId']);
		// Enrollment summaries carry approval state plus the effective allowed CLIs
		// (for the roster's Capabilities column) — no consent/concurrency knob the
		// screen could turn into a control.
		expect(Object.keys(view.enrollments[0]).sort()).toEqual(
			['allowedClis', 'projectId', 'status'].sort(),
		);
		expect(JSON.stringify(view)).not.toMatch(/credential|password|token|repoRoot|worktree/i);
	});
});

describe('enrollWorker', () => {
	it('rejects allowed CLIs that exceed the worker’s capabilities', async () => {
		const worker = makeWorker({ capabilities: ['claude'] });

		await expect(
			enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude', 'codex'] }),
		).rejects.toBeInstanceOf(AllowedClisNotCapableError);
		expect(createEnrollment).not.toHaveBeenCalled();
	});

	it('de-dupes allowed CLIs, defaults status pending / consent off / allocation 1', async () => {
		const worker = makeWorker({ capabilities: ['claude', 'codex'] });
		createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

		await enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude', 'claude'] });

		expect(createEnrollment).toHaveBeenCalledWith({
			workerId: WORKER_ID,
			projectId: 'proj-a',
			status: 'pending',
			allowedClis: ['claude'],
			// Issue #509: an omitted phase selection constrains nothing on its own — the
			// machine's declaration and the project's own toggles still apply.
			allowedPhases: [...DEFAULT_ENROLLMENT_ALLOWED_PHASES],
			// Issue #480: an omitted allocation is the safe value, not "uncapped".
			concurrencyAllocation: DEFAULT_CONCURRENCY_ALLOCATION,
			sharingConsent: false,
		});
		expect(DEFAULT_CONCURRENCY_ALLOCATION).toBe(1);
	});

	it('passes through an explicit status, consent, and concurrency', async () => {
		const worker = makeWorker();
		createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

		await enrollWorker({
			worker,
			projectId: 'proj-a',
			allowedClis: ['claude'],
			concurrencyAllocation: 4,
			status: 'active',
			sharingConsent: true,
		});

		expect(createEnrollment).toHaveBeenCalledWith(
			expect.objectContaining({ status: 'active', sharingConsent: true, concurrencyAllocation: 4 }),
		);
	});

	it('rejects a non-positive concurrency allocation', async () => {
		const worker = makeWorker();
		await expect(
			enrollWorker({
				worker,
				projectId: 'proj-a',
				allowedClis: ['claude'],
				concurrencyAllocation: 0,
			}),
		).rejects.toThrow();
		expect(createEnrollment).not.toHaveBeenCalled();
	});

	it('de-dupes an explicit phase selection and stores it as given (issue #509)', async () => {
		const worker = makeWorker();
		createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

		await enrollWorker({
			worker,
			projectId: 'proj-a',
			allowedClis: ['claude'],
			allowedPhases: ['implementation', 'implementation', 'review'],
		});

		expect(createEnrollment).toHaveBeenCalledWith(
			expect.objectContaining({ allowedPhases: ['implementation', 'review'] }),
		);
	});

	it('rejects an empty phase selection — that is a suspension, not a constraint', async () => {
		const worker = makeWorker();
		await expect(
			enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'], allowedPhases: [] }),
		).rejects.toThrow();
		expect(createEnrollment).not.toHaveBeenCalled();
	});

	// Deliberately unlike the CLI rule: the daemon rewrites its declared repertoire on
	// every reconnect, so containment can't be an invariant, and the eligibility
	// predicate ANDs the two sets instead.
	it('does not require the phase selection to be within the machine’s declared repertoire', async () => {
		const worker = makeWorker({ supportedPhases: ['implementation'] });
		createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

		await enrollWorker({
			worker,
			projectId: 'proj-a',
			allowedClis: ['claude'],
			allowedPhases: ['planning'],
		});

		expect(createEnrollment).toHaveBeenCalledWith(
			expect.objectContaining({ allowedPhases: ['planning'] }),
		);
	});

	// Issue #690 — an enrollment must name a repository the machine holds a checkout of,
	// because work for any other repository can only be refused. Issue #946 widened "the
	// project's repository" to "any repository the project declares", and #1056 widened
	// "the worker's checkout" to "any checkout the worker declares".
	describe('the project must declare one of the worker’s repositories (issues #690, #946, #1056)', () => {
		it('accepts a worker holding several checkouts when any is the project’s', async () => {
			const worker = makeWorker({ repositories: ['acme/mobile', 'acme/frontend'] });
			findProjectRecordByIdFromDb.mockResolvedValue(
				makeProjectRecord('acme/backend', 'acme/frontend'),
			);
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

			await enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'] });

			expect(createEnrollment).toHaveBeenCalledTimes(1);
		});

		it('refuses a worker holding several checkouts when none is the project’s, naming them all', async () => {
			const worker = makeWorker({ repositories: ['acme/mobile', 'acme/docs'] });
			findProjectRecordByIdFromDb.mockResolvedValue(makeProjectRecord('acme/backend'));

			const error = await enrollWorker({
				worker,
				projectId: 'proj-a',
				allowedClis: ['claude'],
			}).then(
				() => undefined,
				(err: unknown) => err as EnrollmentRepositoryMismatchError,
			);
			if (!error) throw new Error('expected the enrollment to be refused');

			expect(createEnrollment).not.toHaveBeenCalled();
			expect(error.declaredRepositories).toEqual(['acme/mobile', 'acme/docs']);
			expect(error.message).toBe(
				`Worker ${WORKER_ID} cannot be enrolled in a project for repository ` +
					"'acme/backend': its checkouts are 'acme/mobile', 'acme/docs'. Enroll a worker whose " +
					'checkout is that repository, or give this one a checkout of it.',
			);
		});

		it('accepts a project whose second entry is the worker’s checkout', async () => {
			const worker = makeWorker({ repositories: ['acme/frontend'] });
			findProjectRecordByIdFromDb.mockResolvedValue(
				makeProjectRecord('acme/backend', 'acme/frontend'),
			);
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

			await enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'] });

			expect(createEnrollment).toHaveBeenCalledTimes(1);
		});

		it('still refuses a project that declares the checkout nowhere, writing nothing', async () => {
			const worker = makeWorker({ repositories: ['acme/mobile'] });
			findProjectRecordByIdFromDb.mockResolvedValue(
				makeProjectRecord('acme/backend', 'acme/frontend'),
			);

			await expect(
				enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'] }),
			).rejects.toBeInstanceOf(EnrollmentRepositoryMismatchError);
			expect(createEnrollment).not.toHaveBeenCalled();
		});

		it('names every repository the project owns on the error itself', async () => {
			const worker = makeWorker({ repositories: ['acme/mobile'] });
			findProjectRecordByIdFromDb.mockResolvedValue(
				makeProjectRecord('acme/backend', 'acme/frontend'),
			);

			const error = await enrollWorker({
				worker,
				projectId: 'proj-a',
				allowedClis: ['claude'],
			}).then(
				() => undefined,
				(err: unknown) => err as EnrollmentRepositoryMismatchError,
			);
			if (!error) throw new Error('expected the enrollment to be refused');

			expect(error.workerId).toBe(WORKER_ID);
			expect(error.declaredRepositories).toEqual(['acme/mobile']);
			expect(error.projectRepositories).toEqual(['acme/backend', 'acme/frontend']);
			expect(error.message).toContain('acme/mobile');
			expect(error.message).toContain('acme/backend');
			expect(error.message).toContain('acme/frontend');
		});

		// The regression bar (issue #946): a single-repository project refuses in exactly
		// the words it refused in before the list was consulted at all.
		it('refuses a single-repository project in the wording it always used', async () => {
			const worker = makeWorker({ repositories: ['acme/frontend'] });
			findProjectRecordByIdFromDb.mockResolvedValue(makeProjectRecord('acme/backend'));

			const error = await enrollWorker({
				worker,
				projectId: 'proj-a',
				allowedClis: ['claude'],
			}).then(
				() => undefined,
				(err: unknown) => err as EnrollmentRepositoryMismatchError,
			);
			if (!error) throw new Error('expected the enrollment to be refused');

			expect(error.message).toBe(
				`Worker ${WORKER_ID} cannot be enrolled in a project for repository ` +
					"'acme/backend': its checkout is 'acme/frontend'. Enroll a worker whose " +
					'checkout is that repository, or point this one at it.',
			);
		});

		it('allows a project for that repository, comparing case and .git as noise', async () => {
			const worker = makeWorker({ repositories: ['acme/frontend'] });
			findProjectRecordByIdFromDb.mockResolvedValue(makeProjectRecord('Acme/Frontend.git'));
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

			await enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'] });

			expect(createEnrollment).toHaveBeenCalledTimes(1);
		});

		// Normalisation is not a property of the default entry — it applies down the list.
		it('normalises a non-default entry too', async () => {
			const worker = makeWorker({ repositories: ['acme/frontend'] });
			findProjectRecordByIdFromDb.mockResolvedValue(
				makeProjectRecord('acme/backend', 'Acme/Frontend.git'),
			);
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

			await enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'] });

			expect(createEnrollment).toHaveBeenCalledTimes(1);
		});

		// An unidentifiable checkout must not lock an operator out of enrolling their
		// own machine — the same rule the daemon's assignment check applies.
		it('allows a worker that declared no repository', async () => {
			const worker = makeWorker({ repositories: [] });
			findProjectRecordByIdFromDb.mockResolvedValue(makeProjectRecord('acme/backend'));
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

			await enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'] });

			expect(createEnrollment).toHaveBeenCalledTimes(1);
			// Not even read: no declaration, nothing to compare.
			expect(findProjectRecordByIdFromDb).not.toHaveBeenCalled();
		});

		// Not a second not-found path: the enrollment's own FK is what refuses an
		// unknown project, and answering it here would pre-empt the caller's authz.
		it('leaves an unresolvable project to the existing write path', async () => {
			const worker = makeWorker({ repositories: ['acme/frontend'] });
			findProjectRecordByIdFromDb.mockResolvedValue(undefined);
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

			await enrollWorker({ worker, projectId: 'ghost', allowedClis: ['claude'] });

			expect(createEnrollment).toHaveBeenCalledTimes(1);
		});
	});

	// Issue #542: `planning` is an ordinary phase. Nothing about who owns the machine
	// is read when an enrollment's phase selection is decided — the enrollment itself
	// is the authorization, and the owner's installation role is not part of it.
	describe('planning is an ordinary phase (issue #542)', () => {
		it('keeps planning in the default phase set for a non-instance-admin owner', async () => {
			const worker = makeWorker();
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));
			getUserById.mockResolvedValue(makeOwner({ instanceAdmin: false }));

			await enrollWorker({ worker, projectId: 'proj-a', allowedClis: ['claude'] });

			const [[created]] = createEnrollment.mock.calls;
			expect(created.allowedPhases).toEqual([...DEFAULT_ENROLLMENT_ALLOWED_PHASES]);
			expect(created.allowedPhases).toContain('planning');
		});

		it('accepts an explicit planning selection for a non-instance-admin owner', async () => {
			const worker = makeWorker();
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));
			getUserById.mockResolvedValue(makeOwner({ instanceAdmin: false }));

			await enrollWorker({
				worker,
				projectId: 'proj-a',
				allowedClis: ['claude'],
				allowedPhases: ['planning', 'implementation'],
			});

			expect(createEnrollment).toHaveBeenCalledWith(
				expect.objectContaining({ allowedPhases: ['planning', 'implementation'] }),
			);
		});

		it('does not read the owner at all when planning is selected', async () => {
			const worker = makeWorker();
			createEnrollment.mockImplementation(async (input) => makeEnrollment(input));

			await enrollWorker({
				worker,
				projectId: 'proj-a',
				allowedClis: ['claude'],
				allowedPhases: ['planning'],
			});

			expect(getUserById).not.toHaveBeenCalled();
		});
	});
});

describe('updateEnrollmentConstraints', () => {
	it('re-validates an allowedClis change against the worker’s capabilities', async () => {
		const worker = makeWorker({ capabilities: ['claude'] });
		await expect(
			updateEnrollmentConstraints({ worker, enrollmentId: ENROLLMENT_ID, allowedClis: ['codex'] }),
		).rejects.toBeInstanceOf(AllowedClisNotCapableError);
		expect(updateEnrollmentConstraintsRow).not.toHaveBeenCalled();
	});

	it('passes a validated patch through to the repository', async () => {
		const worker = makeWorker({ capabilities: ['claude', 'codex'] });
		updateEnrollmentConstraintsRow.mockResolvedValue(makeEnrollment());

		await updateEnrollmentConstraints({
			worker,
			enrollmentId: ENROLLMENT_ID,
			allowedClis: ['codex', 'codex'],
			concurrencyAllocation: 3,
		});

		expect(updateEnrollmentConstraintsRow).toHaveBeenCalledWith(ENROLLMENT_ID, {
			allowedClis: ['codex'],
			concurrencyAllocation: 3,
		});
	});

	it('rejects a non-positive allocation instead of storing it (issue #480)', async () => {
		// There is no "clear the allocation" value any more: an enrollment always
		// states its share of the project, so 0 is a validation error rather than a
		// route to the old unbounded state.
		const worker = makeWorker();
		await expect(
			updateEnrollmentConstraints({
				worker,
				enrollmentId: ENROLLMENT_ID,
				concurrencyAllocation: 0,
			}),
		).rejects.toThrow();
		expect(updateEnrollmentConstraintsRow).not.toHaveBeenCalled();
	});

	it('omits an unspecified allocation from the patch (leaves it unchanged)', async () => {
		const worker = makeWorker();
		updateEnrollmentConstraintsRow.mockResolvedValue(makeEnrollment());

		await updateEnrollmentConstraints({
			worker,
			enrollmentId: ENROLLMENT_ID,
			allowedClis: ['claude'],
		});

		expect(updateEnrollmentConstraintsRow).toHaveBeenCalledWith(ENROLLMENT_ID, {
			allowedClis: ['claude'],
		});
	});

	it('patches only the phase selection when that is all that changed (issue #509)', async () => {
		const worker = makeWorker();
		updateEnrollmentConstraintsRow.mockResolvedValue(makeEnrollment());

		await updateEnrollmentConstraints({
			worker,
			enrollmentId: ENROLLMENT_ID,
			allowedPhases: ['review', 'review', 'implementation'],
		});

		expect(updateEnrollmentConstraintsRow).toHaveBeenCalledWith(ENROLLMENT_ID, {
			allowedPhases: ['review', 'implementation'],
		});
	});

	it('rejects an empty phase selection instead of storing it', async () => {
		const worker = makeWorker();
		await expect(
			updateEnrollmentConstraints({ worker, enrollmentId: ENROLLMENT_ID, allowedPhases: [] }),
		).rejects.toThrow();
		expect(updateEnrollmentConstraintsRow).not.toHaveBeenCalled();
	});

	// Issue #542: adding `planning` is the owner's own routing choice, exactly like
	// adding any other phase — the owner's installation role is never consulted.
	it('allows adding planning for a non-instance-admin owner (issue #542)', async () => {
		const worker = makeWorker();
		updateEnrollmentConstraintsRow.mockResolvedValue(makeEnrollment());
		getUserById.mockResolvedValue(makeOwner({ instanceAdmin: false }));

		await updateEnrollmentConstraints({
			worker,
			enrollmentId: ENROLLMENT_ID,
			allowedPhases: ['planning', 'implementation'],
		});

		expect(updateEnrollmentConstraintsRow).toHaveBeenCalledWith(ENROLLMENT_ID, {
			allowedPhases: ['planning', 'implementation'],
		});
		expect(getUserById).not.toHaveBeenCalled();
	});
});

describe('status / consent write delegation', () => {
	it('approveEnrollment sets the status active', async () => {
		updateEnrollmentStatus.mockResolvedValue(makeEnrollment({ status: 'active' }));
		await approveEnrollment(ENROLLMENT_ID);
		expect(updateEnrollmentStatus).toHaveBeenCalledWith(ENROLLMENT_ID, 'active');
	});

	it('setSharingConsent delegates the boolean to the repository', async () => {
		setEnrollmentSharingConsent.mockResolvedValue(makeEnrollment({ sharingConsent: false }));
		await setSharingConsent(ENROLLMENT_ID, false);
		expect(setEnrollmentSharingConsent).toHaveBeenCalledWith(ENROLLMENT_ID, false);
	});
});

// Issue #750 — the project's worker order. The repository read is already ordered;
// what these assert is that the two surfaces built on it hand that order through
// untouched, and that the reorder write is a pass-through with no policy of its own.
describe('the project worker order (issue #750)', () => {
	const SECOND_WORKER_ID = '66666666-6666-4666-8666-666666666666';
	const THIRD_WORKER_ID = '77777777-7777-4777-8777-777777777777';

	it('listProjectWorkerIdsInOrder returns the ids in the repository’s order', async () => {
		listEnrollmentsForProject.mockResolvedValue([
			makeEnrollment({ id: 'e2', workerId: SECOND_WORKER_ID, orderIndex: 0 }),
			makeEnrollment({ id: 'e1', workerId: WORKER_ID, orderIndex: 1 }),
			makeEnrollment({ id: 'e3', workerId: THIRD_WORKER_ID, orderIndex: 2 }),
		]);

		expect(await listProjectWorkerIdsInOrder('proj-a')).toEqual([
			SECOND_WORKER_ID,
			WORKER_ID,
			THIRD_WORKER_ID,
		]);
		expect(listEnrollmentsForProject).toHaveBeenCalledWith('proj-a');
	});

	// `workers.roster` is this read, so the tab and the CLI show the project order too.
	it('listProjectRoster keeps the repository’s order', async () => {
		listEnrollmentsForProject.mockResolvedValue([
			makeEnrollment({ id: 'e2', workerId: SECOND_WORKER_ID, orderIndex: 0 }),
			makeEnrollment({ id: 'e1', workerId: WORKER_ID, orderIndex: 1 }),
		]);
		getWorkerById.mockImplementation(async (id: string) => makeWorker({ id }));
		getUserById.mockResolvedValue(makeOwner());
		getLiveSessionForWorker.mockResolvedValue(undefined);

		const roster = await listProjectRoster('proj-a');

		expect(roster.map((entry) => entry.workerId)).toEqual([SECOND_WORKER_ID, WORKER_ID]);
	});

	// The scheduling guarantee at the service seam: the gate walks these in order, so
	// the candidate list must not re-sort what the project configured.
	it('listProjectDispatchCandidates keeps the repository’s order', async () => {
		listEnrollmentsForProject.mockResolvedValue([
			makeEnrollment({ id: 'e2', workerId: SECOND_WORKER_ID, orderIndex: 0 }),
			makeEnrollment({ id: 'e1', workerId: WORKER_ID, orderIndex: 1 }),
		]);
		getWorkerById.mockImplementation(async (id: string) => makeWorker({ id }));
		getLiveSessionForWorker.mockResolvedValue(undefined);

		const candidates = await listProjectDispatchCandidates('proj-a');

		expect(candidates.map((candidate) => candidate.worker.id)).toEqual([
			SECOND_WORKER_ID,
			WORKER_ID,
		]);
	});

	// Issue #981: the fourth DB-resolved signal the pure predicate cannot fetch, read
	// once for the whole roster rather than per worker.
	it('listProjectDispatchCandidates carries each machine’s live CLI cool-downs', async () => {
		listEnrollmentsForProject.mockResolvedValue([
			makeEnrollment({ id: 'e1', workerId: WORKER_ID, orderIndex: 0 }),
			makeEnrollment({ id: 'e2', workerId: SECOND_WORKER_ID, orderIndex: 1 }),
		]);
		getWorkerById.mockImplementation(async (id: string) => makeWorker({ id }));
		getLiveSessionForWorker.mockResolvedValue(undefined);
		const resetAt = new Date('2026-09-15T14:20:00Z');
		listActiveWorkerCliRateLimits.mockResolvedValue(
			new Map([[WORKER_ID, new Map<AgentCli, Date>([['claude', resetAt]])]]),
		);

		const candidates = await listProjectDispatchCandidates('proj-a');

		// One batched query for the whole roster, not one per worker.
		expect(listActiveWorkerCliRateLimits).toHaveBeenCalledTimes(1);
		expect(listActiveWorkerCliRateLimits).toHaveBeenCalledWith([WORKER_ID, SECOND_WORKER_ID]);
		expect(candidates[0]?.rateLimitedClis.get('claude')).toEqual(resetAt);
		// A machine with no record reads as an empty map, never `undefined`.
		expect(candidates[1]?.rateLimitedClis.size).toBe(0);
	});

	// Issue #1500: the logged-out CLIs, read beside the cool-downs in one batched query.
	it('listProjectDispatchCandidates carries each machine’s live logged-out CLIs', async () => {
		listEnrollmentsForProject.mockResolvedValue([
			makeEnrollment({ id: 'e1', workerId: WORKER_ID, orderIndex: 0 }),
			makeEnrollment({ id: 'e2', workerId: SECOND_WORKER_ID, orderIndex: 1 }),
		]);
		getWorkerById.mockImplementation(async (id: string) => makeWorker({ id }));
		getLiveSessionForWorker.mockResolvedValue(undefined);
		listActiveWorkerCliLoggedOut.mockClear();
		listActiveWorkerCliLoggedOut.mockResolvedValueOnce(
			new Map([[WORKER_ID, new Set<AgentCli>(['claude'])]]),
		);

		const candidates = await listProjectDispatchCandidates('proj-a');

		expect(listActiveWorkerCliLoggedOut).toHaveBeenCalledTimes(1);
		expect(listActiveWorkerCliLoggedOut).toHaveBeenCalledWith([WORKER_ID, SECOND_WORKER_ID]);
		expect([...(candidates[0]?.loggedOutClis ?? [])]).toEqual(['claude']);
		// A machine with no record reads as an empty set, never `undefined`.
		expect(candidates[1]?.loggedOutClis.size).toBe(0);
	});

	// Issue #1419: the owner's privilege on the project, which Resolve problem routes on.
	describe('listProjectDispatchCandidates resolves each owner’s privilege', () => {
		const THIRD_WORKER_ID = '77777777-7777-4777-8777-777777777777';
		const ADMIN_OWNER = '33333333-3333-4333-8333-333333333333';

		async function privilegeFor(
			user: SwarmUser | undefined,
			role?: 'projectAdmin' | 'member' | 'contributor',
		) {
			listEnrollmentsForProject.mockResolvedValue([makeEnrollment()]);
			getWorkerById.mockResolvedValue(makeWorker());
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getUserById.mockResolvedValue(user);
			listMembersForProject.mockResolvedValue(role ? [{ userId: OWNER_ID, role }] : []);
			const [candidate] = await listProjectDispatchCandidates('proj-a');
			return candidate?.ownerPrivilege;
		}

		it('an installation administrator, member or not', async () => {
			expect(await privilegeFor(makeOwner({ instanceAdmin: true }))).toBe('instanceAdmin');
			expect(await privilegeFor(makeOwner({ instanceAdmin: true }), 'member')).toBe(
				'instanceAdmin',
			);
		});

		it('a project administrator of this project', async () => {
			expect(await privilegeFor(makeOwner(), 'projectAdmin')).toBe('projectAdmin');
			expect(listMembersForProject).toHaveBeenCalledWith('proj-a');
		});

		it('nobody else — a member, a contributor, no membership, or an unknown user', async () => {
			expect(await privilegeFor(makeOwner(), 'member')).toBe('none');
			expect(await privilegeFor(makeOwner(), 'contributor')).toBe('none');
			expect(await privilegeFor(makeOwner())).toBe('none');
			expect(await privilegeFor(undefined, 'projectAdmin')).toBe('none');
		});

		it('reads each distinct owner once', async () => {
			listEnrollmentsForProject.mockResolvedValue([
				makeEnrollment({ id: 'e1', workerId: WORKER_ID }),
				makeEnrollment({ id: 'e2', workerId: SECOND_WORKER_ID }),
				makeEnrollment({ id: 'e3', workerId: THIRD_WORKER_ID }),
			]);
			getWorkerById.mockImplementation(async (id: string) =>
				makeWorker({ id, ownerUserId: id === THIRD_WORKER_ID ? ADMIN_OWNER : OWNER_ID }),
			);
			getLiveSessionForWorker.mockResolvedValue(undefined);
			getUserById.mockImplementation(async (id: string) =>
				makeOwner({ id, instanceAdmin: id === ADMIN_OWNER }),
			);
			listMembersForProject.mockResolvedValue([{ userId: OWNER_ID, role: 'projectAdmin' }]);

			const candidates = await listProjectDispatchCandidates('proj-a');

			expect(candidates.map((candidate) => candidate.ownerPrivilege)).toEqual([
				'projectAdmin',
				'projectAdmin',
				'instanceAdmin',
			]);
			expect(getUserById).toHaveBeenCalledTimes(2);
			expect(listMembersForProject).toHaveBeenCalledTimes(1);
		});
	});

	it('moveProjectWorkerOrder delegates the move and returns the new order', async () => {
		moveEnrollmentInProjectOrder.mockResolvedValue([WORKER_ID, SECOND_WORKER_ID]);

		const order = await moveProjectWorkerOrder({
			projectId: 'proj-a',
			workerId: WORKER_ID,
			direction: 'up',
		});

		expect(moveEnrollmentInProjectOrder).toHaveBeenCalledWith('proj-a', WORKER_ID, 'up');
		expect(order).toEqual([WORKER_ID, SECOND_WORKER_ID]);
	});

	it('propagates “this worker holds no enrollment here” as undefined', async () => {
		moveEnrollmentInProjectOrder.mockResolvedValue(undefined);

		expect(
			await moveProjectWorkerOrder({
				projectId: 'proj-a',
				workerId: WORKER_ID,
				direction: 'down',
			}),
		).toBeUndefined();
	});
});

// Issue #690 — the declaration path. A daemon reconnecting from a different checkout
// contradicts the enrollments already written for it, and this is what acts on that.
// Issue #946: "a different checkout" now means one the project declares nowhere.
describe('suspendEnrollmentsForMismatchedRepository (issues #690, #946, #1056)', () => {
	/** Resolve each project id to its own repository list, so one pass can mix matches and mismatches. */
	function projectsByRepos(repos: Record<string, string[]>) {
		findProjectRecordByIdFromDb.mockImplementation(async (id: string) =>
			repos[id] ? { id, repositories: repos[id].map((repo) => ({ repo })) } : undefined,
		);
	}

	// Issue #1056: a machine holding several checkouts keeps an enrollment while any of
	// them is the project's, and loses it only when none is.
	it('judges a declared set: suspends only where the project owns none of it', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-second', projectId: 'proj-back', status: 'active' }),
			makeEnrollment({ id: 'e-miss', projectId: 'proj-docs', status: 'active' }),
		]);
		projectsByRepos({ 'proj-back': ['acme/backend'], 'proj-docs': ['acme/docs'] });
		updateEnrollmentStatus.mockResolvedValue(makeEnrollment({ status: 'suspended' }));

		const suspended = await suspendEnrollmentsForMismatchedRepository(WORKER_ID, [
			'acme/frontend',
			'Acme/Backend.git',
		]);

		expect(updateEnrollmentStatus).toHaveBeenCalledTimes(1);
		expect(updateEnrollmentStatus).toHaveBeenCalledWith('e-miss', 'suspended');
		expect(suspended).toEqual([
			{ enrollmentId: 'e-miss', projectId: 'proj-docs', projectRepositories: ['acme/docs'] },
		]);
	});

	it('suspends only the enrollments whose project declares the checkout nowhere', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-match', projectId: 'proj-front', status: 'active' }),
			makeEnrollment({ id: 'e-miss', projectId: 'proj-back', status: 'active' }),
		]);
		projectsByRepos({ 'proj-front': ['Acme/Frontend.git'], 'proj-back': ['acme/backend'] });
		updateEnrollmentStatus.mockResolvedValue(makeEnrollment({ status: 'suspended' }));

		const suspended = await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/frontend']);

		expect(updateEnrollmentStatus).toHaveBeenCalledTimes(1);
		expect(updateEnrollmentStatus).toHaveBeenCalledWith('e-miss', 'suspended');
		expect(suspended).toEqual([
			{ enrollmentId: 'e-miss', projectId: 'proj-back', projectRepositories: ['acme/backend'] },
		]);
	});

	// The bug issue #946 fixes: before it, the next handshake undid every enrollment
	// an operator made against a project's non-default repository.
	it('does not suspend an enrollment whose project declares the checkout as a later entry', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-multi', projectId: 'proj-multi', status: 'active' }),
		]);
		projectsByRepos({ 'proj-multi': ['acme/backend', 'acme/frontend'] });

		const suspended = await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/frontend']);

		expect(suspended).toEqual([]);
		expect(updateEnrollmentStatus).not.toHaveBeenCalled();
	});

	it('reports every repository the project owns on a suspension', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-miss', projectId: 'proj-multi', status: 'active' }),
		]);
		projectsByRepos({ 'proj-multi': ['acme/backend', 'Acme/Frontend.git'] });
		updateEnrollmentStatus.mockResolvedValue(makeEnrollment({ status: 'suspended' }));

		const suspended = await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/mobile']);

		expect(suspended).toEqual([
			{
				enrollmentId: 'e-miss',
				projectId: 'proj-multi',
				projectRepositories: ['acme/backend', 'acme/frontend'],
			},
		]);
	});

	// The handshake has no operator watching it, so the log is the only account of
	// what happened — and it has to name both sides of the disagreement.
	it('logs both sides of the mismatch', async () => {
		const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-miss', projectId: 'proj-multi', status: 'active' }),
		]);
		projectsByRepos({ 'proj-multi': ['acme/backend', 'acme/frontend'] });
		updateEnrollmentStatus.mockResolvedValue(makeEnrollment({ status: 'suspended' }));

		await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/mobile']);

		expect(warn).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({
				enrollmentId: 'e-miss',
				projectId: 'proj-multi',
				declaredRepositories: ['acme/mobile'],
				projectRepositories: ['acme/backend', 'acme/frontend'],
			}),
		);
		warn.mockRestore();
	});

	it('creates nothing and activates nothing — enrollment stays a human decision', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-miss', projectId: 'proj-back', status: 'pending' }),
		]);
		projectsByRepos({ 'proj-back': ['acme/backend'] });
		updateEnrollmentStatus.mockResolvedValue(makeEnrollment({ status: 'suspended' }));

		await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/frontend']);

		expect(createEnrollment).not.toHaveBeenCalled();
		expect(setEnrollmentSharingConsent).not.toHaveBeenCalled();
		expect(updateEnrollmentStatus).toHaveBeenCalledWith('e-miss', 'suspended');
		expect(updateEnrollmentStatus).not.toHaveBeenCalledWith('e-miss', 'active');
	});

	// A matching declaration is not a re-approval: re-activation is the project
	// administrator's act, so a machine cannot restore its own routability by
	// re-pointing a checkout. That holds for an enrollment the *old* narrow rule
	// suspended, too — widening the comparison reactivates nothing (issue #946).
	it('never re-activates an enrollment whose repository now matches', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-suspended', projectId: 'proj-multi', status: 'suspended' }),
		]);
		projectsByRepos({ 'proj-multi': ['acme/backend', 'acme/frontend'] });

		const suspended = await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/frontend']);

		expect(suspended).toEqual([]);
		expect(updateEnrollmentStatus).not.toHaveBeenCalled();
	});

	it('leaves an already-suspended mismatched enrollment alone (no redundant write)', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-miss', projectId: 'proj-back', status: 'suspended' }),
		]);
		projectsByRepos({ 'proj-back': ['acme/backend'] });

		const suspended = await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/frontend']);

		expect(suspended).toEqual([]);
		expect(updateEnrollmentStatus).not.toHaveBeenCalled();
		// It is already suspended, so the project need not even be read.
		expect(findProjectRecordByIdFromDb).not.toHaveBeenCalled();
	});

	it('skips an enrollment whose project no longer resolves', async () => {
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ id: 'e-ghost', projectId: 'ghost', status: 'active' }),
		]);
		projectsByRepos({});

		expect(await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['acme/frontend'])).toEqual(
			[],
		);
		expect(updateEnrollmentStatus).not.toHaveBeenCalled();
	});

	// Defensive: "matches nothing" would otherwise suspend every enrollment at once.
	it('suspends nothing for a blank or empty declaration', async () => {
		expect(await suspendEnrollmentsForMismatchedRepository(WORKER_ID, ['   '])).toEqual([]);
		expect(await suspendEnrollmentsForMismatchedRepository(WORKER_ID, [])).toEqual([]);
		expect(listEnrollmentsForWorker).not.toHaveBeenCalled();
		expect(updateEnrollmentStatus).not.toHaveBeenCalled();
	});
});

// The pure half of `buildIsCurrent` (issue #925) — no DB, no `git`, so the
// three-valued contract is asserted directly rather than inferred from a row.
describe('buildMatchesControlPlane (issue #925)', () => {
	const COMMIT = 'a'.repeat(40);
	const OTHER = 'b'.repeat(40);

	it('is true only when both sides name the same commit and neither is dirty', () => {
		expect(
			buildMatchesControlPlane({ commit: COMMIT, dirty: false }, { commit: COMMIT, dirty: false }),
		).toBe(true);
	});

	it('is false for different commits', () => {
		expect(
			buildMatchesControlPlane({ commit: OTHER, dirty: false }, { commit: COMMIT, dirty: false }),
		).toBe(false);
	});

	// A dirty checkout is by definition not the commit it names, so the two are not
	// the same build even when the commits agree — on either side.
	it('is false when the worker is dirty, even on the same commit', () => {
		expect(
			buildMatchesControlPlane({ commit: COMMIT, dirty: true }, { commit: COMMIT, dirty: false }),
		).toBe(false);
	});

	it('is false when the control plane is dirty, even on the same commit', () => {
		expect(
			buildMatchesControlPlane({ commit: COMMIT, dirty: false }, { commit: COMMIT, dirty: true }),
		).toBe(false);
	});

	// Both `null`s are "no answer", never "stale": rendering either as a mismatch
	// would mark a whole fleet outdated the moment a comparand went missing.
	it('is null when the worker declared no build', () => {
		expect(buildMatchesControlPlane(null, { commit: COMMIT, dirty: false })).toBeNull();
	});

	it('is null when the control plane cannot resolve its own', () => {
		expect(buildMatchesControlPlane({ commit: COMMIT, dirty: false }, null)).toBeNull();
		expect(buildMatchesControlPlane({ commit: COMMIT, dirty: false }, undefined)).toBeNull();
	});

	// Issue #1285: the image's build comes from a stamp and carries a version; an
	// older daemon still sends only `{ commit, dirty }`. The commit decides, never
	// the version label.
	it('compares a stamped, versioned control plane against a commit-only daemon by commit', () => {
		const image = { commit: COMMIT, dirty: false, version: '1.5.4' };
		expect(buildMatchesControlPlane({ commit: COMMIT, dirty: false }, image)).toBe(true);
		expect(buildMatchesControlPlane({ commit: OTHER, dirty: false }, image)).toBe(false);
		expect(buildMatchesControlPlane({ commit: OTHER, dirty: false, version: '1.5.4' }, image)).toBe(
			false,
		);
	});

	// Issue #1302: a runtime-based worker declares its runtime's stamp — a version and
	// never dirty. On another commit than the control plane's it is outdated, whatever
	// its version says; on the same commit it is current.
	it('marks a stamped runtime on another commit outdated, and on the same commit current', () => {
		const controlPlane = { commit: COMMIT, dirty: false, version: '1.6.0' };
		expect(
			buildMatchesControlPlane({ commit: OTHER, dirty: false, version: '1.5.0' }, controlPlane),
		).toBe(false);
		expect(
			buildMatchesControlPlane({ commit: COMMIT, dirty: false, version: '1.6.0' }, controlPlane),
		).toBe(true);
	});

	it('matches an abbreviated stamped commit against the full id it prefixes', () => {
		expect(
			buildMatchesControlPlane(
				{ commit: COMMIT, dirty: false },
				{ commit: COMMIT.slice(0, 7), dirty: false },
			),
		).toBe(true);
	});
});

describe('getDashboardWorkerDetail (issue #477)', () => {
	beforeEach(() => {
		getLiveSessionForWorker.mockResolvedValue(undefined);
		getRetainedSessionForWorker.mockResolvedValue(undefined);
		getUserById.mockResolvedValue(makeOwner());
	});

	it('carries the full enrollment detail per project, not just project + status', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ allowedClis: ['claude'], concurrencyAllocation: 2, sharingConsent: true }),
		]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.enrollments).toEqual([
			{
				enrollmentId: ENROLLMENT_ID,
				projectId: 'proj-a',
				status: 'active',
				allowedClis: ['claude'],
				allowedPhases: [...ALL_TRIGGER_PHASES],
				concurrencyAllocation: 2,
				sharingConsent: true,
				isRoutable: true,
				activeRuns: 0,
				// Normalised, so the screen can compare the worker's own declaration against
				// this list by plain equality — the comparison the write path makes (#690).
				projectRepos: ['smarttechbrewery/swarm'],
			},
		]);
		// The roster row's own fields come along unchanged, so the detail view needs
		// no second query for identity, connectivity, or the capability axes.
		expect(detail?.displayName).toBe('ada-laptop');
		expect(detail?.connection).toBe('offline');
		expect(detail?.capabilities).toEqual(['claude', 'codex']);
		expect(detail?.supportedPhases.length).toBeGreaterThan(0);
		expect(detail?.ownerUserId).toBe(OWNER_ID);
	});

	// Issue #1503: the detail view carries the machine's live logged-out CLIs, read
	// for that one machine only.
	it('carries the machine’s live logged-out CLIs', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		const record = {
			workerId: WORKER_ID,
			cli: 'claude' as AgentCli,
			observedAt: new Date('2026-07-01T11:00:00Z'),
			lastObservedAt: new Date('2026-07-01T11:30:00Z'),
			detail: null,
			projectId: null,
		};
		listActiveCliLoggedOutForWorkers.mockResolvedValueOnce(new Map([[WORKER_ID, [record]]]));

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(listActiveCliLoggedOutForWorkers).toHaveBeenCalledWith([WORKER_ID]);
		expect(detail?.loginRequiredClis).toEqual([record]);
	});

	// Issue #946 — the roster phase 1 unlocked: one worker per repository, several per
	// project. The detail read model must carry the whole list, or the screen would tell
	// a correctly enrolled worker on the project's *second* repository that it cannot
	// run the project's work.
	it('carries every repository the project declares, not just its default entry', async () => {
		getWorkerById.mockResolvedValue(makeWorker({ repositories: ['acme/frontend'] }));
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		findProjectRecordByIdFromDb.mockResolvedValue(
			makeProjectRecord('acme/backend', 'Acme/Frontend.git'),
		);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		// Normalised on both sides, so the worker's declaration is a member of this list
		// by plain equality — no mismatch for the screen to report.
		expect(detail?.enrollments[0]?.projectRepos).toEqual(['acme/backend', 'acme/frontend']);
		expect(detail?.enrollments[0]?.projectRepos).toContain(detail?.repositories[0]);
	});

	// Issue #1129: a suspended enrollment still finishes the phase already in flight, so
	// the read model carries this worker's live claims in the project for the screen to
	// say so — read per enrollment, scoped to that enrollment's own project.
	it('carries the worker’s active claims in the project for a suspended enrollment', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment({ status: 'suspended' })]);
		getWorkerDispatchClaimState.mockResolvedValue({ activeRuns: 1, currentRunId: 'run-1' });

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.enrollments[0]).toMatchObject({ isRoutable: false, activeRuns: 1 });
		expect(getWorkerDispatchClaimState).toHaveBeenCalledWith(WORKER_ID, 'proj-a');
	});

	// The honest successor to the old `null`: nothing to disagree with, so the screen
	// renders no banner — the same outcome as before, in the list's own terms.
	it('carries an empty list when the project no longer resolves', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		findProjectRecordByIdFromDb.mockResolvedValue(undefined);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.enrollments[0]?.projectRepos).toEqual([]);
	});

	// Issue #925: the detail view is also the one read model naming the *comparand* —
	// the roster row carries the verdict, which is all a badge needs.
	it('names the control plane’s own build beside the worker’s', async () => {
		getWorkerById.mockResolvedValue(
			makeWorker({ build: { commit: 'b'.repeat(40), dirty: false } }),
		);
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		resolveOwnBuildIdentity.mockResolvedValue({ commit: 'a'.repeat(40), dirty: false });

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.build).toEqual({ commit: 'b'.repeat(40), dirty: false });
		expect(detail?.buildIsCurrent).toBe(false);
		expect(detail?.controlPlaneBuild).toEqual({ commit: 'a'.repeat(40), dirty: false });
	});

	it('reports an unresolvable control-plane build as null, so nothing is marked', async () => {
		getWorkerById.mockResolvedValue(
			makeWorker({ build: { commit: 'b'.repeat(40), dirty: false } }),
		);
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);
		resolveOwnBuildIdentity.mockResolvedValue(undefined);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.controlPlaneBuild).toBeNull();
		expect(detail?.buildIsCurrent).toBeNull();
	});

	// Issue #787: the detail view is the one read model carrying the two raw halves of
	// the CLI axis, because it is the one that offers the declaration as a control.
	it('carries the owner’s declaration and the daemon’s probe beside the effective set', async () => {
		getWorkerById.mockResolvedValue(
			makeWorker({
				capabilities: ['claude'],
				declaredCapabilities: ['claude'],
				probedCapabilities: ['claude', 'codex'],
			}),
		);
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.capabilities).toEqual(['claude']);
		expect(detail?.declaredCapabilities).toEqual(['claude']);
		expect(detail?.probedCapabilities).toEqual(['claude', 'codex']);
	});

	it('reports no declaration as null, so the screen can tell it from a declared probe', async () => {
		getWorkerById.mockResolvedValue(makeWorker({ capabilities: ['claude', 'codex'] }));
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.declaredCapabilities).toBeNull();
		expect(detail?.probedCapabilities).toEqual(['claude', 'codex']);
	});

	it('reports an unapproved or unshared enrollment as not routable', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ status: 'pending', sharingConsent: true }),
			makeEnrollment({ id: 'e2', projectId: 'proj-b', status: 'active', sharingConsent: false }),
		]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.enrollments.map((e) => e.isRoutable)).toEqual([false, false]);
	});

	it('strips enrollments in projects a restricted viewer may not access', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ projectId: 'proj-a' }),
			makeEnrollment({ id: 'e2', projectId: 'proj-secret' }),
		]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, ['proj-a']);

		expect(detail?.enrollments.map((e) => e.projectId)).toEqual(['proj-a']);
	});

	it('hides a worker a restricted viewer shares no project with', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment({ projectId: 'proj-secret' })]);

		expect(await getDashboardWorkerDetail(WORKER_ID, ['proj-a'], 'other-user')).toBeNull();
	});

	it('shows an owner their un-enrolled worker so they can create its first enrollment', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, ['proj-a'], OWNER_ID);

		expect(detail?.workerId).toBe(WORKER_ID);
		expect(detail?.enrollments).toEqual([]);
	});

	// Review of #1506: the detail view applies the same rule, including the owner
	// reading their machine with no visible enrollment at all.
	it('withholds a logged-out CLI’s run headline from an inaccessible project on the detail view', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([
			makeEnrollment({ projectId: 'proj-a' }),
			makeEnrollment({ id: 'e2', projectId: 'proj-secret' }),
		]);
		const records = [
			loggedOutRecord({ cli: 'claude', detail: 'secret for PR #42', projectId: 'proj-secret' }),
			loggedOutRecord({ cli: 'codex', detail: 'own headline', projectId: 'proj-a' }),
		];
		listActiveCliLoggedOutForWorkers
			.mockResolvedValueOnce(new Map([[WORKER_ID, records]]))
			.mockResolvedValueOnce(new Map([[WORKER_ID, records]]));

		const scoped = await getDashboardWorkerDetail(WORKER_ID, ['proj-a']);
		expect(scoped?.loginRequiredClis.map((r) => r.detail)).toEqual([null, 'own headline']);

		const admin = await getDashboardWorkerDetail(WORKER_ID, null);
		expect(admin?.loginRequiredClis.map((r) => r.detail)).toEqual([
			'secret for PR #42',
			'own headline',
		]);
	});

	it('withholds every attributed run headline from an owner with no visible enrollment', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment({ projectId: 'proj-secret' })]);
		listActiveCliLoggedOutForWorkers.mockResolvedValueOnce(
			new Map([[WORKER_ID, [loggedOutRecord({ detail: 'secret', projectId: 'proj-secret' })]]]),
		);

		const detail = await getDashboardWorkerDetail(WORKER_ID, ['proj-a'], OWNER_ID);

		expect(detail?.loginRequiredClis.map((r) => [r.cli, r.detail])).toEqual([['claude', null]]);
	});

	it('shows an administrator a registered-but-un-enrolled machine', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(detail?.enrollments).toEqual([]);
	});

	it('is null for an unknown worker and a non-owner with no accessible project', async () => {
		getWorkerById.mockResolvedValue(undefined);
		expect(await getDashboardWorkerDetail(WORKER_ID, null)).toBeNull();

		getWorkerById.mockResolvedValue(makeWorker());
		expect(await getDashboardWorkerDetail(WORKER_ID, [], 'other-user')).toBeNull();
	});

	it('leaks no secret from the worker, owner, or enrollment rows', async () => {
		getWorkerById.mockResolvedValue(makeWorker());
		listEnrollmentsForWorker.mockResolvedValue([makeEnrollment()]);

		const detail = await getDashboardWorkerDetail(WORKER_ID, null);

		expect(JSON.stringify(detail)).not.toMatch(/credential|password|token|repoRoot/i);
	});
});
