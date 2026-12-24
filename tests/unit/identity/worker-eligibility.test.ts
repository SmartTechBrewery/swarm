import { describe, expect, it } from 'vitest';

import type { AgentTarget } from '@/config/schema.js';
import { DEFAULT_WORKER_SUPPORTED_PHASES, type Worker } from '@/identity/worker.js';
import {
	type EligibilityResult,
	evaluateWorkerEligibility,
	INELIGIBILITY_REASONS,
	IneligibilityReasonSchema,
	resolveTargetCli,
	type WorkerAvailability,
	type WorkerEligibilityInput,
} from '@/identity/worker-eligibility.js';
import {
	DEFAULT_CONCURRENCY_ALLOCATION,
	ENROLLMENT_STATUSES,
	isRoutable,
	permitsPhase,
	type WorkerEnrollment,
} from '@/identity/worker-enrollment.js';
import { ALL_TRIGGER_PHASES } from '@/triggers/types.js';

const WORKER_ID = '11111111-1111-4111-8111-111111111111';
const ENROLLMENT_ID = '22222222-2222-4222-8222-222222222222';

/** The task's repository, and the one the all-clear worker's checkout is (issue #714). */
const TASK_REPOSITORY = 'smarttechbrewery/swarm';

function makeWorker(
	overrides: Partial<Worker> = {},
): Pick<Worker, 'capabilities' | 'supportedPhases' | 'repositories' | 'drainingSince'> {
	return {
		capabilities: ['claude', 'codex'],
		supportedPhases: [...DEFAULT_WORKER_SUPPORTED_PHASES],
		repositories: [TASK_REPOSITORY],
		// In the pool (issue #919), which is what every case that says nothing about
		// draining assumes.
		drainingSince: null,
		...overrides,
	};
}

function makeEnrollment(overrides: Partial<WorkerEnrollment> = {}): WorkerEnrollment {
	return {
		id: ENROLLMENT_ID,
		workerId: WORKER_ID,
		projectId: 'proj-alpha',
		status: 'active',
		allowedClis: ['claude', 'codex'],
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

/** The all-clear input: every routing prerequisite satisfied. */
function makeInput(overrides: Partial<WorkerEligibilityInput> = {}): WorkerEligibilityInput {
	return {
		worker: makeWorker(),
		enrollment: makeEnrollment(),
		availability: { connected: true, activeRuns: 0 },
		target: { cli: 'claude' } satisfies AgentTarget,
		phaseDefaultCli: 'claude',
		phase: 'implementation',
		repository: TASK_REPOSITORY,
		// Cooling on nothing (issue #981) — the regression bar for every other case.
		rateLimitedClis: new Map(),
		// Logged out on nothing (issue #1500), likewise.
		loggedOutClis: new Set(),
		...overrides,
	};
}

function evaluate(overrides: Partial<WorkerEligibilityInput> = {}): EligibilityResult {
	return evaluateWorkerEligibility(makeInput(overrides));
}

describe('IneligibilityReasonSchema', () => {
	it('covers exactly the ten predicate reasons, in check order', () => {
		expect(INELIGIBILITY_REASONS).toEqual([
			'missing-enrollment',
			'missing-consent',
			'worker-draining',
			'worker-unavailable',
			'repository-mismatch',
			'missing-phase-capability',
			'phase-not-permitted',
			'missing-cli-capability',
			'cli-logged-out',
			'cli-rate-limited',
		]);
	});

	// Reserved for Phase 3's scheduler — a verdict about the assignee's whole set
	// of workers, not about the one worker this predicate judges.
	it('does not carry the scheduler-only assignee reason', () => {
		expect(IneligibilityReasonSchema.safeParse('assignee-worker-unavailable').success).toBe(false);
	});
});

describe('resolveTargetCli', () => {
	it("uses the target's own cli when it names one", () => {
		expect(resolveTargetCli({ cli: 'codex' }, 'claude')).toBe('codex');
	});

	it("falls back to the phase's coded default when the target omits a cli", () => {
		expect(resolveTargetCli({ model: 'sonnet' }, 'antigravity')).toBe('antigravity');
	});
});

describe('evaluateWorkerEligibility', () => {
	it('is eligible when every routing prerequisite is satisfied', () => {
		expect(evaluate()).toEqual({ eligible: true });
	});

	it('missing-enrollment when the worker has no enrollment for the project', () => {
		expect(evaluate({ enrollment: undefined })).toEqual({
			eligible: false,
			reason: 'missing-enrollment',
		});
	});

	it.each([
		'pending',
		'suspended',
	] as const)('missing-enrollment when the enrollment is %s', (status) => {
		expect(evaluate({ enrollment: makeEnrollment({ status }) })).toEqual({
			eligible: false,
			reason: 'missing-enrollment',
		});
	});

	it('missing-consent when the owner never granted (or revoked) sharing consent', () => {
		expect(evaluate({ enrollment: makeEnrollment({ sharingConsent: false }) })).toEqual({
			eligible: false,
			reason: 'missing-consent',
		});
	});

	// Issue #919. A drained machine is one an operator took out of the pool so it can
	// be restarted: a standing statement about routability, judged beside sharing
	// consent and deliberately *ahead* of connectivity.
	describe('draining (issue #919)', () => {
		it('worker-draining when the machine has been taken out of the pool', () => {
			const worker = makeWorker({ drainingSince: new Date('2026-09-13T10:00:00Z') });
			expect(evaluate({ worker })).toEqual({ eligible: false, reason: 'worker-draining' });
		});

		// The ordering decision, and the regression that would silently undo it: a
		// machine drained *in order to* be restarted is usually also offline, and
		// reporting `worker-unavailable` for it would tell an operator to wait for
		// something waiting cannot fix.
		it('reports worker-draining, not worker-unavailable, for a drained machine that is also offline', () => {
			const worker = makeWorker({ drainingSince: new Date('2026-09-13T10:00:00Z') });
			expect(evaluate({ worker, availability: { connected: false, activeRuns: 0 } })).toEqual({
				eligible: false,
				reason: 'worker-draining',
			});
		});

		it('still reports missing-consent first — consent is judged before draining', () => {
			const worker = makeWorker({ drainingSince: new Date('2026-09-13T10:00:00Z') });
			const enrollment = makeEnrollment({ sharingConsent: false });
			expect(evaluate({ worker, enrollment })).toEqual({
				eligible: false,
				reason: 'missing-consent',
			});
		});

		it('changes nothing while the machine is in the pool', () => {
			expect(evaluate({ worker: makeWorker({ drainingSince: null }) })).toEqual({
				eligible: true,
			});
		});
	});

	it('worker-unavailable when the worker holds no live session', () => {
		expect(evaluate({ availability: { connected: false, activeRuns: 0 } })).toEqual({
			eligible: false,
			reason: 'worker-unavailable',
		});
	});

	it('worker-unavailable when the enrolled concurrency allocation is fully used', () => {
		const enrollment = makeEnrollment({ concurrencyAllocation: 2 });
		const availability: WorkerAvailability = { connected: true, activeRuns: 2 };
		expect(evaluate({ enrollment, availability })).toEqual({
			eligible: false,
			reason: 'worker-unavailable',
		});
	});

	it('is eligible while a slot of the allocation is still free', () => {
		const enrollment = makeEnrollment({ concurrencyAllocation: 2 });
		expect(evaluate({ enrollment, availability: { connected: true, activeRuns: 1 } })).toEqual({
			eligible: true,
		});
	});

	it('gates on the default allocation of 1 — there is no uncapped enrollment (issue #480)', () => {
		// The capacity test lost its null case with #480: every enrollment states its
		// share of the project, so one active run already fills a default allocation:
		// the enrollment's own allocation is what gates — and since issue #1190 retired
		// the project-wide job cap, nothing else does.
		const enrollment = makeEnrollment({
			concurrencyAllocation: DEFAULT_CONCURRENCY_ALLOCATION,
		});
		expect(evaluate({ enrollment, availability: { connected: true, activeRuns: 1 } })).toEqual({
			eligible: false,
			reason: 'worker-unavailable',
		});
	});

	it('lets a widened allocation take several of the project’s slots on one machine', () => {
		const enrollment = makeEnrollment({ concurrencyAllocation: 3 });
		expect(evaluate({ enrollment, availability: { connected: true, activeRuns: 2 } })).toEqual({
			eligible: true,
		});
	});

	// Issue #714. A worker declares the repositories it holds a checkout of at handshake
	// (#687, a set since #1056); a task for a repository it does not hold can run no
	// phase there at all, so the gate must skip the machine rather than select it and have the worker
	// refuse the assignment terminally on arrival (#688).
	describe('the repositories the machine holds a checkout of (issues #714, #1056)', () => {
		it('repository-mismatch when the declared checkout is a different repository', () => {
			const worker = makeWorker({ repositories: ['smarttechbrewery/other'] });
			expect(evaluate({ worker })).toEqual({
				eligible: false,
				reason: 'repository-mismatch',
			});
		});

		it('is eligible when one of several declared checkouts is the task’s repository', () => {
			const worker = makeWorker({ repositories: ['smarttechbrewery/other', TASK_REPOSITORY] });
			expect(evaluate({ worker })).toEqual({ eligible: true });
		});

		it('repository-mismatch when none of several declared checkouts is the task’s', () => {
			const worker = makeWorker({
				repositories: ['smarttechbrewery/other', 'smarttechbrewery/third'],
			});
			expect(evaluate({ worker })).toEqual({ eligible: false, reason: 'repository-mismatch' });
		});

		it('is eligible when the declaration is the task’s repository', () => {
			expect(evaluate({ worker: makeWorker({ repositories: [TASK_REPOSITORY] }) })).toEqual({
				eligible: true,
			});
		});

		// Both sides go through `repoSlugsMatch`, so a `ProjectConfig.repo` the operator
		// wrote with the host's casing and a `.git` suffix still matches the normalised
		// declaration the daemon sent.
		it('normalises both sides — casing and a trailing .git are noise', () => {
			const worker = makeWorker({ repositories: ['smarttechbrewery/swarm'] });
			expect(evaluate({ worker, repository: 'SmartTechBrewery/Swarm.git' })).toEqual({
				eligible: true,
			});
		});

		// An unidentifiable checkout must not become unroutable: the provision-time
		// `origin` check and #688's assignment refusal stay its guards, exactly as #690
		// decided for enrollment.
		it('does not refuse a worker that declared no repository', () => {
			expect(evaluate({ worker: makeWorker({ repositories: [] }) })).toEqual({ eligible: true });
		});

		// Connection and capacity stay ahead of the repository: "some worker is merely
		// busy or offline" is the best news available, and a machine that *does* hold this
		// repository but is offline must report that instead.
		it('does not preempt an earlier missing signal', () => {
			const worker = makeWorker({ repositories: ['smarttechbrewery/other'] });
			expect(evaluate({ worker, availability: { connected: false, activeRuns: 0 } })).toEqual({
				eligible: false,
				reason: 'worker-unavailable',
			});
		});

		// …but it is reported ahead of every capability, because a worker holding the
		// wrong tree can run no phase and no CLI for this task whatever it declares.
		it('reports the repository before the phase and the CLI', () => {
			const worker = makeWorker({
				repositories: ['smarttechbrewery/other'],
				capabilities: ['claude'],
				supportedPhases: ['implementation'],
			});
			expect(evaluate({ worker, phase: 'planning', target: { cli: 'codex' } })).toEqual({
				eligible: false,
				reason: 'repository-mismatch',
			});
		});
	});

	// Issue #467: a DB-free daemon declares every phase but `planning`, and the gate
	// must refuse it for that phase rather than letting the dispatch reach a worker
	// that answers with a terminal failure.
	it('missing-phase-capability when the worker did not declare the dispatched phase', () => {
		const worker = makeWorker({
			supportedPhases: ['implementation', 'review', 'respond-to-review', 'respond-to-ci'],
		});
		expect(evaluate({ worker, phase: 'planning' })).toEqual({
			eligible: false,
			reason: 'missing-phase-capability',
		});
	});

	it('is eligible for a phase the worker did declare, with the same narrowed set', () => {
		const worker = makeWorker({ supportedPhases: ['implementation'] });
		expect(evaluate({ worker, phase: 'implementation' })).toEqual({ eligible: true });
	});

	// Issue #509: the owner's per-project selection, judged as its own signal so the
	// message can point at the person who can widen it.
	it('phase-not-permitted when the enrollment does not allow the dispatched phase here', () => {
		const enrollment = makeEnrollment({ allowedPhases: ['implementation'] });
		expect(evaluate({ enrollment, phase: 'review' })).toEqual({
			eligible: false,
			reason: 'phase-not-permitted',
		});
	});

	it('is eligible for a phase the enrollment does allow, with the same narrowed set', () => {
		const enrollment = makeEnrollment({ allowedPhases: ['implementation'] });
		expect(evaluate({ enrollment, phase: 'implementation' })).toEqual({ eligible: true });
	});

	// The same worker, two projects: only the enrollment differs, so the verdict does.
	it('scopes the selection to the enrollment — one machine, different phases per project', () => {
		const worker = makeWorker();
		const inAlpha = makeEnrollment({ projectId: 'proj-alpha', allowedPhases: ['implementation'] });
		const inBeta = makeEnrollment({ projectId: 'proj-beta', allowedPhases: ['review'] });
		expect(evaluate({ worker, enrollment: inAlpha, phase: 'review' })).toEqual({
			eligible: false,
			reason: 'phase-not-permitted',
		});
		expect(evaluate({ worker, enrollment: inBeta, phase: 'review' })).toEqual({ eligible: true });
	});

	// The machine's declaration is the coarser, more fundamental fact, and its fix
	// belongs to whoever operates the machine rather than to the enrollment's owner.
	it('reports the machine’s missing declaration before the enrollment’s selection', () => {
		const worker = makeWorker({ supportedPhases: ['implementation'] });
		const enrollment = makeEnrollment({ allowedPhases: ['implementation'] });
		expect(evaluate({ worker, enrollment, phase: 'planning' })).toEqual({
			eligible: false,
			reason: 'missing-phase-capability',
		});
	});

	// Phase support is a property of the machine, the CLI one of the candidate target,
	// so the coarser check reports first — a worker missing both is described as unable
	// to run the phase rather than as missing a CLI it would never have reached.
	it('reports the phase before the CLI when the worker is missing both', () => {
		const worker = makeWorker({ capabilities: ['claude'], supportedPhases: ['implementation'] });
		expect(evaluate({ worker, phase: 'planning', target: { cli: 'codex' } })).toEqual({
			eligible: false,
			reason: 'missing-phase-capability',
		});
	});

	it('missing-cli-capability when the worker does not declare the target CLI', () => {
		const worker = makeWorker({ capabilities: ['claude'] });
		expect(evaluate({ worker, target: { cli: 'codex' } })).toEqual({
			eligible: false,
			reason: 'missing-cli-capability',
		});
	});

	it('missing-cli-capability when the enrollment does not allow the target CLI here', () => {
		// The worker can run codex, but this project's enrollment narrows it to claude.
		const enrollment = makeEnrollment({ allowedClis: ['claude'] });
		expect(evaluate({ enrollment, target: { cli: 'codex' } })).toEqual({
			eligible: false,
			reason: 'missing-cli-capability',
		});
	});

	it('refuses Resolve problem on a CLI that cannot attach the SWARM MCP server (issue #1395)', () => {
		const worker = makeWorker({ capabilities: ['claude', 'antigravity'] });
		const enrollment = makeEnrollment({ allowedClis: ['claude', 'antigravity'] });
		expect(
			evaluate({ worker, enrollment, phase: 'resolve-problem', target: { cli: 'antigravity' } }),
		).toEqual({ eligible: false, reason: 'missing-cli-capability' });
		expect(
			evaluate({ worker, enrollment, phase: 'resolve-problem', target: { cli: 'claude' } }),
		).toEqual({ eligible: true });
		// Every other phase still runs on Antigravity.
		expect(
			evaluate({ worker, enrollment, phase: 'review', target: { cli: 'antigravity' } }),
		).toEqual({ eligible: true });
	});

	describe('a target that omits its cli falls back to the phase coded default', () => {
		it('is eligible when the worker can run that default', () => {
			expect(evaluate({ target: {}, phaseDefaultCli: 'codex' })).toEqual({ eligible: true });
		});

		it('is missing-cli-capability when it cannot', () => {
			expect(evaluate({ target: { model: 'sonnet' }, phaseDefaultCli: 'antigravity' })).toEqual({
				eligible: false,
				reason: 'missing-cli-capability',
			});
		});
	});

	// Issue #981: a usage limit this machine's own CLI reported on a real run, held as
	// the instant it is expected back. The map the caller passes holds *live* records
	// only, so the predicate never compares instants.
	describe('cli-rate-limited (issue #981)', () => {
		const RESET_AT = new Date('2026-01-01T14:20:00Z');

		it("refuses a target on a CLI the machine's allowance is spent on", () => {
			expect(
				evaluate({
					target: { cli: 'claude' },
					rateLimitedClis: new Map([['claude', RESET_AT]]),
				}),
			).toEqual({ eligible: false, reason: 'cli-rate-limited' });
		});

		// The whole point of keying the record on the pair rather than on the machine.
		it('still allows the same machine a target on one of its other CLIs', () => {
			expect(
				evaluate({
					target: { cli: 'codex' },
					rateLimitedClis: new Map([['claude', RESET_AT]]),
				}),
			).toEqual({ eligible: true });
		});

		it("resolves a target with no cli through the phase's default before the lookup", () => {
			expect(
				evaluate({
					target: { model: 'sonnet' },
					phaseDefaultCli: 'codex',
					rateLimitedClis: new Map([['codex', RESET_AT]]),
				}),
			).toEqual({ eligible: false, reason: 'cli-rate-limited' });
		});

		// The order the two checks read in: a machine that lacks the CLI reports the
		// more fundamental reason, so a stale record for a CLI it no longer declares
		// cannot dress a capability problem up as a wait.
		it('reports missing-cli-capability first for a CLI the worker does not declare', () => {
			expect(
				evaluate({
					worker: makeWorker({ capabilities: ['claude'] }),
					target: { cli: 'codex' },
					rateLimitedClis: new Map([['codex', RESET_AT]]),
				}),
			).toEqual({ eligible: false, reason: 'missing-cli-capability' });
		});

		it('changes nothing when the machine is cooling on nothing', () => {
			expect(evaluate({ rateLimitedClis: new Map() })).toEqual({ eligible: true });
		});
	});

	// Issue #1500: a real run on this machine's CLI reported it is not logged in. The
	// set the caller passes holds *live* records only.
	describe('cli-logged-out (issue #1500)', () => {
		it('refuses a target on the CLI the machine reported logged out', () => {
			expect(evaluate({ target: { cli: 'claude' }, loggedOutClis: new Set(['claude']) })).toEqual({
				eligible: false,
				reason: 'cli-logged-out',
			});
		});

		it('still allows the same machine a target on one of its other CLIs', () => {
			expect(evaluate({ target: { cli: 'codex' }, loggedOutClis: new Set(['claude']) })).toEqual({
				eligible: true,
			});
		});

		it('reports missing-cli-capability first for a CLI the worker does not declare', () => {
			expect(
				evaluate({
					worker: makeWorker({ capabilities: ['claude'] }),
					target: { cli: 'codex' },
					loggedOutClis: new Set(['codex']),
				}),
			).toEqual({ eligible: false, reason: 'missing-cli-capability' });
		});

		// A quota cannot be spent on a CLI nobody can use, so the login is the reason.
		it('outranks a cool-down on the same CLI', () => {
			expect(
				evaluate({
					target: { cli: 'claude' },
					loggedOutClis: new Set(['claude']),
					rateLimitedClis: new Map([['claude', new Date('2026-01-01T14:20:00Z')]]),
				}),
			).toEqual({ eligible: false, reason: 'cli-logged-out' });
		});

		it('changes nothing when no CLI is logged out', () => {
			expect(evaluate({ loggedOutClis: new Set() })).toEqual({ eligible: true });
		});
	});

	describe('the first missing signal wins (ADR-001 order)', () => {
		it('reports the enrollment before the consent, connection, or CLI', () => {
			const enrollment = makeEnrollment({
				status: 'suspended',
				sharingConsent: false,
				allowedClis: ['claude'],
			});
			expect(
				evaluate({
					enrollment,
					availability: { connected: false, activeRuns: 3 },
					target: { cli: 'codex' },
				}),
			).toEqual({ eligible: false, reason: 'missing-enrollment' });
		});

		it('reports the consent before the connection or capacity', () => {
			expect(
				evaluate({
					enrollment: makeEnrollment({ sharingConsent: false }),
					availability: { connected: false, activeRuns: 3 },
				}),
			).toEqual({ eligible: false, reason: 'missing-consent' });
		});

		it('reports the availability before the CLI capability', () => {
			const worker = makeWorker({ capabilities: ['claude'] });
			expect(
				evaluate({ worker, availability: { connected: false, activeRuns: 0 }, target: {} }),
			).toEqual({ eligible: false, reason: 'worker-unavailable' });
		});
	});

	// The enrollment half of the predicate must stay exactly `isRoutable` — the
	// named #337 seam — so a change to one can never silently let the other route
	// a suspended or non-consenting enrollment.
	describe('the enrollment checks agree with isRoutable', () => {
		it.each(
			ENROLLMENT_STATUSES.flatMap((status) =>
				[true, false].map((sharingConsent) => ({ status, sharingConsent })),
			),
		)('status=$status sharingConsent=$sharingConsent', ({ status, sharingConsent }) => {
			const enrollment = makeEnrollment({ status, sharingConsent });
			expect(evaluate({ enrollment }).eligible).toBe(isRoutable(enrollment));
		});
	});

	// Likewise for the #509 seam: the phase half of the predicate must stay exactly
	// `permitsPhase` ANDed with the machine's own declaration, so neither can drift
	// into routing a phase the other refuses.
	describe('the phase checks agree with permitsPhase AND the declared repertoire', () => {
		it.each(ALL_TRIGGER_PHASES)('phase=%s', (phase) => {
			const worker = makeWorker({ supportedPhases: ['implementation', 'review'] });
			const enrollment = makeEnrollment({ allowedPhases: ['planning', 'implementation'] });
			expect(evaluate({ worker, enrollment, phase }).eligible).toBe(
				worker.supportedPhases.includes(phase) && permitsPhase(enrollment, phase),
			);
		});
	});
});
