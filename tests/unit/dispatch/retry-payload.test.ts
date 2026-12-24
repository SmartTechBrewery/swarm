import { describe, expect, it } from 'vitest';
import { jobContinuesPreservedCheckout } from '@/dispatch/preserved-worker.js';
import {
	derivePreRunPendingPayload,
	deriveRetryJobPayload,
	dropCheckoutContinuation,
	reconstructResetJob,
	reconstructRetryJob,
} from '@/dispatch/retry-payload.js';
import type { SwarmJob } from '@/queue/jobs.js';
import { createMockPmWebhookJob, createMockScmWebhookJob } from '../../helpers/factories.js';

// The payload derivation previously lived inside the fire-and-forget re-enqueue
// handler (`src/worker/deferred-retry.ts`); issue #284 made it pure so the
// worker persists the derived intent on the dispatch record at settle time.
describe('deriveRetryJobPayload', () => {
	it('consumes one retry attempt and carries the run row forward', () => {
		const next = deriveRetryJobPayload(createMockScmWebhookJob({ rateLimitRetryAttempt: 1 }), {
			phase: 'review',
			runId: 'run-1',
			resumable: false,
		});

		expect(next.rateLimitRetryAttempt).toBe(2);
		expect(next.runId).toBe('run-1');
	});

	it('spends the dependency-recheck budget, not the rate-limit one, for a dependency deferral', () => {
		const next = deriveRetryJobPayload(
			createMockPmWebhookJob({ dependencyRecheckAttempt: 2, rateLimitRetryAttempt: 1 }),
			{
				phase: 'implementation',
				runId: 'run-1',
				resumable: false,
				pmPhaseStarted: true,
				dependencyRecheck: true,
			},
		);

		expect(next.dependencyRecheckAttempt).toBe(3);
		// The rate-limit budget is untouched, so a days-long wait never exhausts it.
		expect(next.rateLimitRetryAttempt).toBe(1);
		expect(next).toMatchObject({ resumePmPhase: 'implementation', runId: 'run-1' });
	});

	// Issue #1087: the Queue names a dependency wait's blockers from this field, so it
	// must describe the latest deferral — recorded by a dependency wait, dropped by any
	// other.
	describe('dependency blockers', () => {
		const blockers = [{ reference: '#11', url: 'https://github.com/acme/mobile/issues/11' }];

		it('records the blockers a dependency deferral waits on', () => {
			const next = deriveRetryJobPayload(createMockPmWebhookJob(), {
				phase: 'implementation',
				resumable: false,
				dependencyRecheck: true,
				dependencyBlockers: blockers,
			});

			expect(next.dependencyBlockers).toEqual(blockers);
		});

		it('replaces the blockers an earlier dependency deferral recorded', () => {
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({
					dependencyBlockers: [{ reference: '#9', url: 'https://github.com/acme/mobile/issues/9' }],
				}),
				{
					phase: 'implementation',
					resumable: false,
					dependencyRecheck: true,
					dependencyBlockers: blockers,
				},
			);

			expect(next.dependencyBlockers).toEqual(blockers);
		});

		it.each([
			['a worker-eligibility wait', { workerEligibilityRecheck: true }],
			['a failure retry', {}],
		] as const)('drops stale blockers on %s', (_label, flags) => {
			const next = deriveRetryJobPayload(createMockPmWebhookJob({ dependencyBlockers: blockers }), {
				phase: 'implementation',
				resumable: false,
				...flags,
			});

			expect(next).not.toHaveProperty('dependencyBlockers');
		});
	});

	it('spends the worker-eligibility budget for a gate deferral, leaving the others alone', () => {
		const next = deriveRetryJobPayload(
			createMockPmWebhookJob({
				workerEligibilityRecheckAttempt: 4,
				dependencyRecheckAttempt: 2,
				rateLimitRetryAttempt: 1,
			}),
			{
				phase: 'implementation',
				resumable: false,
				pmPhaseStarted: true,
				workerEligibilityRecheck: true,
			},
		);

		expect(next.workerEligibilityRecheckAttempt).toBe(5);
		// Waiting for an eligible worker is not a failure and not a dependency wait:
		// neither of the other budgets moves.
		expect(next.dependencyRecheckAttempt).toBe(2);
		expect(next.rateLimitRetryAttempt).toBe(1);
	});

	it('spends the automatic-retry budget, not the rate-limit one, for an automatic retry (issue #1075)', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ automaticRetryAttempt: 1, rateLimitRetryAttempt: 3 }),
			{
				phase: 'review',
				runId: 'run-1',
				resumable: false,
				automaticRetry: 'automaticRetryAttempt',
			},
		);

		expect(next.automaticRetryAttempt).toBe(2);
		expect(next.rateLimitRetryAttempt).toBe(3);
		expect(next.runId).toBe('run-1');
	});

	// PR #1507 review, F1: each registry kind counts on its own counter, so a run that
	// both lost its transport and hit a logged-out CLI gets each kind's full budget.
	it("spends only its own kind's automatic-retry counter", () => {
		const job = createMockScmWebhookJob({
			automaticRetryAttempt: 2,
			authRetryAttempt: 1,
			rateLimitRetryAttempt: 3,
		});

		const afterAuth = deriveRetryJobPayload(job, {
			phase: 'review',
			runId: 'run-1',
			resumable: false,
			automaticRetry: 'authRetryAttempt',
		});
		expect(afterAuth.authRetryAttempt).toBe(2);
		expect(afterAuth.automaticRetryAttempt).toBe(2);
		expect(afterAuth.rateLimitRetryAttempt).toBe(3);

		const afterLoss = deriveRetryJobPayload(job, {
			phase: 'review',
			runId: 'run-1',
			resumable: false,
			automaticRetry: 'automaticRetryAttempt',
		});
		expect(afterLoss.automaticRetryAttempt).toBe(3);
		expect(afterLoss.authRetryAttempt).toBe(1);
		expect(afterLoss.rateLimitRetryAttempt).toBe(3);
	});

	it('spends only its own budget for a preserved-work retry (issue #1257)', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ automaticRetryAttempt: 1, rateLimitRetryAttempt: 6 }),
			{ phase: 'review', runId: 'run-1', resumable: false, preservedWorkRetry: true },
		);

		expect(next.preservedWorkRetryAttempt).toBe(1);
		expect(next.automaticRetryAttempt).toBe(1);
		expect(next.rateLimitRetryAttempt).toBe(6);
	});

	// The dispatcher records an attempt's own branch provisioning on the run row only,
	// so the retry of that attempt has to be told to carry it (issue #1257).
	it('carries a provisioned branch the in-flight job did not know about', () => {
		const next = deriveRetryJobPayload(createMockPmWebhookJob(), {
			phase: 'implementation',
			runId: 'run-1',
			resumable: false,
			preservedWorkRetry: true,
			branchProvisioned: true,
		});

		expect(next.implementationBranchProvisioned).toBe(true);
	});

	it('spends no attempt counter for a charged checkpoint continuation (issue #1256)', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ automaticRetryAttempt: 1, rateLimitRetryAttempt: 6 }),
			{
				phase: 'respond-to-ci',
				runId: 'run-1',
				resumable: false,
				checkpointed: true,
				continuationBudgetCharged: true,
			},
		);

		expect(next.rateLimitRetryAttempt).toBe(6);
		expect(next.automaticRetryAttempt).toBe(1);
		expect(next.recoveryMode).toBe('checkpoint');
	});

	// Issue #567. Both token-free gates refuse *before* anything is provisioned, so
	// their "retry" is the same attempt still waiting. Re-deriving recovery intent
	// there would turn the wait into the start-over it exists to prevent.
	describe('token-free re-check deferrals carry recovery intent through verbatim', () => {
		const SESSION = '92340ec7-709e-4ffa-9297-3899caca4830';

		it('keeps a checkpoint continuation a checkpoint continuation', () => {
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({
					recoveryMode: 'checkpoint',
					agentSessionId: SESSION,
					workerEligibilityRecheckAttempt: 1,
				}),
				{
					phase: 'implementation',
					runId: 'run-1',
					resumable: false,
					workerEligibilityRecheck: true,
				},
			);

			expect(next.recoveryMode).toBe('checkpoint');
			expect(next.agentSessionId).toBe(SESSION);
		});

		it('keeps a session resume resumable, with the id it means to resume', () => {
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({ resumeSession: true, agentSessionId: SESSION }),
				{
					phase: 'implementation',
					runId: 'run-1',
					resumable: false,
					workerEligibilityRecheck: true,
				},
			);

			expect(next.resumeSession).toBe(true);
			expect(next.agentSessionId).toBe(SESSION);
		});

		it('keeps a delivery resume across a dependency re-check too', () => {
			const next = deriveRetryJobPayload(createMockScmWebhookJob({ resumeDelivery: true }), {
				phase: 'review',
				runId: 'run-1',
				resumable: false,
				dependencyRecheck: true,
			});

			expect(next.resumeDelivery).toBe(true);
			expect(next.dependencyRecheckAttempt).toBe(1);
		});
	});

	it('keeps PM resume for an interrupted Implementation', () => {
		const next = deriveRetryJobPayload(createMockPmWebhookJob(), {
			phase: 'implementation',
			runId: 'run-1',
			resumable: true,
			pmPhaseStarted: true,
		});

		expect(next).toMatchObject({ resumePmPhase: 'implementation', resumeSession: true });
	});

	it('drops stale resume flags for a fresh (non-resumable) retry', () => {
		const next = deriveRetryJobPayload(
			createMockPmWebhookJob({
				resumePmPhase: 'implementation',
				resumeSession: true,
				resumeDelivery: true,
			}),
			{ phase: 'review', resumable: false },
		);

		// `resumePmPhase` only survives for board phases; resume flags are re-derived.
		expect(next.resumePmPhase).toBeUndefined();
		expect(next.resumeSession).toBeUndefined();
		expect(next.resumeDelivery).toBeUndefined();
	});

	// A non-resumable retry *assigns* `agentSessionId` as `claude --session-id`
	// rather than resuming it, so carrying the spent id forward made every such
	// retry of an already-started run exit 1 on `Session ID <id> is already in use`
	// before doing any work — the 529-capacity retry that surfaced this.
	it('mints a fresh session id for a non-resumable retry instead of re-assigning the spent one', () => {
		const spent = '1d1c134d-0a61-43bd-b4fe-8d95f6b7061c';

		const next = deriveRetryJobPayload(
			createMockPmWebhookJob({ runId: spent, agentSessionId: spent }),
			{ phase: 'implementation', runId: spent, resumable: false },
		);

		expect(next.resumeSession).toBeUndefined();
		expect(next.agentSessionId).toBeDefined();
		expect(next.agentSessionId).not.toBe(spent);
		// Still assigned up front, so Tier 1 can resume a run that died before it
		// emitted a parseable `session_id`.
		expect(next.agentSessionId).toMatch(
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
		);
	});

	it('keeps the prior session id when the retry does resume it', () => {
		const prior = '92340ec7-709e-4ffa-9297-3899caca4830';

		const next = deriveRetryJobPayload(createMockPmWebhookJob({ agentSessionId: prior }), {
			phase: 'implementation',
			resumable: true,
			pmPhaseStarted: true,
		});

		expect(next).toMatchObject({ resumeSession: true, agentSessionId: prior });
	});

	// The id is destructured out of the rest spread, so the resumable branch has to
	// put it back — and must not invent one when the deferred run captured none
	// (the retry then starts a session the CLI names itself).
	it('invents no session id for a resumable retry that captured none', () => {
		const next = deriveRetryJobPayload(createMockPmWebhookJob(), {
			phase: 'implementation',
			resumable: true,
		});

		expect(next.resumeSession).toBe(true);
		expect(next.agentSessionId).toBeUndefined();
	});

	it('retries delivery with its own worktree-resume signal, not an agent session', () => {
		const next = deriveRetryJobPayload(createMockScmWebhookJob(), {
			phase: 'review',
			runId: 'run-1',
			resumable: false,
			resumeDelivery: true,
		});

		expect(next.resumeDelivery).toBe(true);
		expect(next.resumeSession).toBeUndefined();
	});

	it('preserves an explicit branch checkpoint and prior PM intent through a re-deferral', () => {
		const next = deriveRetryJobPayload(
			createMockPmWebhookJob({
				runId: 'run-1',
				resumePmPhase: 'implementation',
				implementationBranchProvisioned: true,
			}),
			{ phase: 'implementation', runId: 'run-1', resumable: false },
		);

		expect(next).toMatchObject({
			resumePmPhase: 'implementation',
			implementationBranchProvisioned: true,
			runId: 'run-1',
		});
	});

	it('threads the held dispatch dedup claim onto the retry', () => {
		const next = deriveRetryJobPayload(createMockScmWebhookJob(), {
			phase: 'review',
			resumable: false,
			continuationDispatchClaimed: true,
		});

		expect(next.continuationDispatchClaimed).toBe(true);
	});

	// Tier 2 (issue #503): the retry adopts the preserved checkout on the strength of
	// its checkpoint, so it must ask for the `'checkpoint'` recovery mode with a *fresh*
	// session — never carry the dead session id the stopped attempt was using.
	it('derives a checkpoint continuation: recovery mode, a fresh session, and no resume', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({
				runId: 'run-1',
				agentSessionId: '11111111-1111-4111-8111-111111111111',
				resumeSession: true,
			}),
			{ phase: 'respond-to-ci', runId: 'run-1', resumable: false, checkpointed: true },
		);

		expect(next.recoveryMode).toBe('checkpoint');
		expect(next.resumeSession).toBeUndefined();
		expect(next.resumeDelivery).toBeUndefined();
		expect(next.agentSessionId).toBeDefined();
		expect(next.agentSessionId).not.toBe('11111111-1111-4111-8111-111111111111');
		// A continuation is still a failure retry, so it spends a rate-limit attempt —
		// the second, coarser bound on the loop.
		expect(next.rateLimitRetryAttempt).toBe(1);
	});

	// A continuation that stops again *and* captures a resumable session this time goes
	// back to Tier 1, so the stale `'checkpoint'` mode must not survive and re-run the
	// gate's adopt-a-checkpoint branch.
	it('drops a stale checkpoint recovery mode when the next attempt resumes a session', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ recoveryMode: 'checkpoint', runId: 'run-1' }),
			{ phase: 'respond-to-ci', runId: 'run-1', resumable: true },
		);

		expect(next.recoveryMode).toBeUndefined();
		expect(next.resumeSession).toBe(true);
	});

	// Issue #1266: a self-minting CLI never learns the assigned id the job carries, so a
	// resumable retry must resume the id the CLI itself reported.
	const RUN_ID = 'fad75e02-8743-496a-b9d0-01a8ce5e2a89';

	it('resumes the session id the CLI reported rather than the assigned one', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ agentSessionId: RUN_ID, runId: RUN_ID }),
			{
				phase: 'resolve-conflicts',
				runId: RUN_ID,
				resumable: true,
				resumeSessionId: '019f57a7-cf1b-72d3-b887-63758a10f3a8',
			},
		);

		expect(next.resumeSession).toBe(true);
		expect(next.agentSessionId).toBe('019f57a7-cf1b-72d3-b887-63758a10f3a8');
	});

	it('falls back to the prior id when the deferral reports none', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({
				agentSessionId: '0b6f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4',
				runId: RUN_ID,
			}),
			{ phase: 'review', runId: RUN_ID, resumable: true },
		);

		expect(next.resumeSession).toBe(true);
		expect(next.agentSessionId).toBe('0b6f1c2e-3d4a-4b5c-8d6e-7f8091a2b3c4');
	});

	it('mints a fresh id and resumes nothing on a non-resumable retry', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ agentSessionId: RUN_ID, runId: RUN_ID }),
			{ phase: 'resolve-conflicts', runId: RUN_ID, resumable: false },
		);

		expect(next.resumeSession).toBeUndefined();
		expect(next.agentSessionId).toBeDefined();
		expect(next.agentSessionId).not.toBe(RUN_ID);
	});

	it('leaves an operator-selected recovery mode alone', () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ recoveryMode: 'resume', runId: 'run-1' }),
			{ phase: 'review', runId: 'run-1', resumable: true },
		);

		expect(next.recoveryMode).toBe('resume');
	});

	it("carries an operator-selected 'fresh' forward too", () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ recoveryMode: 'fresh', runId: 'run-1' }),
			{ phase: 'review', runId: 'run-1', resumable: false },
		);

		expect(next.recoveryMode).toBe('fresh');
	});

	// Issue #592: `'discard'` is one operator action against one checkout. Carried
	// forward, it would ride every later automatic deferral of the same run and
	// destroy the checkout that deferral had just preserved for a resume.
	it("drops a one-shot 'discard' so a later deferral cannot re-destroy the checkout", () => {
		const next = deriveRetryJobPayload(
			createMockScmWebhookJob({ recoveryMode: 'discard', runId: 'run-1' }),
			{ phase: 'implementation', runId: 'run-1', resumable: true },
		);

		expect(next.recoveryMode).toBeUndefined();
		expect(next.resumeSession).toBe(true);
	});

	// Issue #1138: a continuation lost with its worker transport reports nothing to
	// re-derive from, so its retry carries the attempt's own recovery intent — and so
	// stays pinned to the machine holding the work. Without the flag the retry is
	// re-derived as before ('drops stale resume flags for a fresh (non-resumable) retry').
	describe('a carried continuation keeps its recovery intent', () => {
		const SESSION = '92340ec7-709e-4ffa-9297-3899caca4830';
		const intent = {
			phase: 'implementation' as const,
			runId: 'run-1',
			resumable: false,
			automaticRetry: 'automaticRetryAttempt' as const,
			carriedContinuation: true,
		};

		it('keeps a checkpoint continuation, with a fresh session id', () => {
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({
					recoveryMode: 'checkpoint',
					agentSessionId: SESSION,
					rateLimitRetryAttempt: 1,
				}),
				intent,
			);

			expect(next.recoveryMode).toBe('checkpoint');
			expect(next.resumeSession).toBeUndefined();
			expect(next.agentSessionId).toBeDefined();
			expect(next.agentSessionId).not.toBe(SESSION);
			expect(next.automaticRetryAttempt).toBe(1);
			expect(next.rateLimitRetryAttempt).toBe(1);
			expect(next.runId).toBe('run-1');
			expect(jobContinuesPreservedCheckout(next)).toBe(true);
		});

		it('keeps a session continuation re-entering the same session', () => {
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({ resumeSession: true, agentSessionId: SESSION }),
				intent,
			);

			expect(next.resumeSession).toBe(true);
			expect(next.agentSessionId).toBe(SESSION);
			expect(jobContinuesPreservedCheckout(next)).toBe(true);
		});

		it("keeps an operator 'resume' and its session", () => {
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({
					recoveryMode: 'resume',
					resumeSession: true,
					agentSessionId: SESSION,
				}),
				intent,
			);

			expect(next.recoveryMode).toBe('resume');
			expect(next.agentSessionId).toBe(SESSION);
		});

		it('keeps a delivery continuation, with a fresh session id', () => {
			const next = deriveRetryJobPayload(
				createMockScmWebhookJob({ resumeDelivery: true, agentSessionId: SESSION }),
				{ ...intent, phase: 'review' },
			);

			expect(next.resumeDelivery).toBe(true);
			expect(next.agentSessionId).not.toBe(SESSION);
			expect(jobContinuesPreservedCheckout(next)).toBe(true);
		});

		// Issue #1141: the wait for a machine that just lost its transport is bounded,
		// measured from *this* loss — never from an earlier one's instant.
		it('records when the machine was lost, replacing an earlier loss', () => {
			const before = Date.now();
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({
					recoveryMode: 'checkpoint',
					preservedWorkerLostTransportAt: '2026-01-01T00:00:00.000Z',
				}),
				{ ...intent, lostTransport: true },
			);

			expect(Date.parse(next.preservedWorkerLostTransportAt ?? '')).toBeGreaterThanOrEqual(before);
			expect(next.recoveryMode).toBe('checkpoint');
		});

		// Issue #1502: a logged-out CLI's attempt reached its machine and ran there, so its
		// carried retry is pinned to that machine without the lost-transport bound — the
		// wait for the login is the gate's unbounded one — and an earlier loss's instant
		// must not bound it either.
		it('records no loss for a continuation carried past a logged-out CLI', () => {
			const next = deriveRetryJobPayload(
				createMockPmWebhookJob({
					recoveryMode: 'checkpoint',
					preservedWorkerLostTransportAt: '2026-01-01T00:00:00.000Z',
				}),
				{ ...intent, automaticRetry: 'authRetryAttempt' },
			);

			expect(next.preservedWorkerLostTransportAt).toBeUndefined();
			expect(next.recoveryMode).toBe('checkpoint');
			expect(next.authRetryAttempt).toBe(1);
			expect(next.automaticRetryAttempt).toBeUndefined();
			expect(jobContinuesPreservedCheckout(next)).toBe(true);
		});

		it("never carries a one-shot 'discard'", () => {
			const next = deriveRetryJobPayload(
				createMockScmWebhookJob({ recoveryMode: 'discard', resumeDelivery: true }),
				{ ...intent, phase: 'review' },
			);

			expect(next.recoveryMode).toBeUndefined();
		});
	});
});

// Issue #1141: the loss marker bounds only the wait for the machine *this* loss took
// away. The re-checks that wait for it keep it; an attempt that ran past the gate
// means the machine came back, so nothing derived from it may bound a later wait.
describe('the lost-transport marker', () => {
	const LOST_AT = '2026-10-27T01:00:00.000Z';

	it('is carried by the eligibility re-checks that wait for the machine', () => {
		const next = deriveRetryJobPayload(
			createMockPmWebhookJob({
				recoveryMode: 'checkpoint',
				preservedWorkerLostTransportAt: LOST_AT,
				workerEligibilityRecheckAttempt: 240,
			}),
			{ phase: 'implementation', runId: 'run-1', resumable: false, workerEligibilityRecheck: true },
		);

		expect(next.preservedWorkerLostTransportAt).toBe(LOST_AT);
	});

	it('is dropped by a deferral of an attempt that ran, with the re-checks it spent', () => {
		// The machine came back and ran the attempt, which then hit a usage limit.
		const next = deriveRetryJobPayload(
			createMockPmWebhookJob({
				recoveryMode: 'checkpoint',
				preservedWorkerLostTransportAt: LOST_AT,
				workerEligibilityRecheckAttempt: 240,
			}),
			{ phase: 'implementation', runId: 'run-1', resumable: true },
		);

		expect(next.preservedWorkerLostTransportAt).toBeUndefined();
	});
});

describe('derivePreRunPendingPayload', () => {
	it('does not consume a retry attempt while waiting for a slot', () => {
		const pending = derivePreRunPendingPayload(
			createMockScmWebhookJob({ rateLimitRetryAttempt: 3 }),
			{ phase: 'review', runId: 'run-1', resumable: false },
		);

		expect(pending.rateLimitRetryAttempt).toBe(3);
		expect(pending.runId).toBe('run-1');
	});

	it('records exact PM dispatch intent so a stale board status cannot dedupe the wake-up', () => {
		const pending = derivePreRunPendingPayload(createMockPmWebhookJob(), {
			phase: 'implementation',
			runId: 'run-1',
			resumable: false,
		});

		expect(pending.resumePmPhase).toBe('implementation');
	});

	it('keeps the held dedup claim for a blocked SCM continuation', () => {
		const pending = derivePreRunPendingPayload(createMockScmWebhookJob(), {
			phase: 'review',
			resumable: false,
			continuationDispatchClaimed: true,
		});

		expect(pending.continuationDispatchClaimed).toBe(true);
	});
});

describe('reconstructRetryJob', () => {
	// Issue #1141: a manual retry bypasses the automatic caps, including the bounded
	// wait for a pinned machine that lost its transport. The stored payload may be the
	// one an attempt ran with after that machine came back, so its loss marker is
	// dropped rather than trusted.
	it('resets the worker-eligibility re-check counter and drops the loss marker', () => {
		const job = reconstructRetryJob(
			createMockPmWebhookJob({
				recoveryMode: 'checkpoint',
				workerEligibilityRecheckAttempt: 288,
				preservedWorkerLostTransportAt: '2026-10-27T01:00:00.000Z',
			}),
			'run-1',
			'implementation',
			undefined,
			undefined,
			undefined,
			true,
		);

		expect(job.workerEligibilityRecheckAttempt).toBe(0);
		expect(job.preservedWorkerLostTransportAt).toBeUndefined();
		expect(job.recoveryMode).toBe('checkpoint');
	});

	// Issue #1475: the approved-head hand-off run's stored marker is what routes its
	// retry to a fresh Respond-to-CI, so the retry must keep it beside its run id.
	it('keeps the approved-head operator-retry marker', () => {
		const job = reconstructRetryJob(
			createMockScmWebhookJob({ approvedHeadOperatorRetry: true }),
			'run-1',
			'respond-to-ci',
		);

		expect(job).toMatchObject({ runId: 'run-1', approvedHeadOperatorRetry: true });
	});

	// Two of the three callers ("Retry now"'s reconstruct-from-run-row fallback and
	// "Reset & restart") pass a raw `run.jobPayload` straight out of `jsonb`, so a
	// pre-#385 row must be upgraded here — otherwise the rebuilt dispatch persists
	// the legacy envelope forward and the row never heals.
	it('upgrades a legacy pre-#385 envelope instead of rewriting it forward', () => {
		const legacy = {
			type: 'github',
			projectId: 'swarm',
			event: {
				eventType: 'issues',
				action: 'labeled',
				repoFullName: 'SmartTechBrewery/swarm',
				workItemId: '42',
				isCommentEvent: false,
				labelName: 'swarm-replan',
			},
		} as unknown as SwarmJob;

		const job = reconstructRetryJob(legacy, 'run-1', 'planning');

		expect(job).toMatchObject({
			type: 'scm',
			providerId: 'github',
			event: { kind: 'work-item' },
		});
		expect(job.runId).toBe('run-1');
		expect(job.rateLimitRetryAttempt).toBe(0);
	});

	it('zeroes the automatic-retry budget, so a manual retry gets a fresh one (issue #1075)', () => {
		const job = reconstructRetryJob(
			createMockScmWebhookJob({
				automaticRetryAttempt: 2,
				authRetryAttempt: 3,
				rateLimitRetryAttempt: 5,
			}),
			'run-1',
			'review',
		);

		expect(job.automaticRetryAttempt).toBe(0);
		expect(job.authRetryAttempt).toBe(0);
		expect(job.rateLimitRetryAttempt).toBe(0);
	});

	// Issue #1257: Retry now during the cool-down replaces the pending automatic retry
	// (it reopens the same dispatch), and the attempt it starts gets a fresh one.
	it('zeroes the preserved-work retry budget, so a manual retry gets a fresh one', () => {
		const job = reconstructRetryJob(
			createMockScmWebhookJob({ preservedWorkRetryAttempt: 1 }),
			'run-1',
			'review',
		);

		expect(job.preservedWorkRetryAttempt).toBe(0);
	});

	it('leaves a current envelope untouched while carrying the run row forward', () => {
		const job = reconstructRetryJob(createMockScmWebhookJob(), 'run-2', 'review');

		expect(job).toMatchObject({ type: 'scm', providerId: 'github' });
		expect(job.runId).toBe('run-2');
	});

	// The operator path phase 4 drives (issue #503). Like `'fresh'`, a continuation runs
	// a brand-new session — it has none to re-enter — so an expected session id is
	// deliberately not honoured for it.
	it("rebuilds a 'checkpoint' continuation with a fresh session and no resume flag", () => {
		const job = reconstructRetryJob(
			createMockScmWebhookJob({ resumeSession: true }),
			'run-3',
			'implementation',
			undefined,
			undefined,
			undefined,
			false,
			'checkpoint',
			'11111111-1111-4111-8111-111111111111',
		);

		expect(job.recoveryMode).toBe('checkpoint');
		expect(job.resumeSession).toBeUndefined();
		expect(job.agentSessionId).toBeDefined();
		expect(job.agentSessionId).not.toBe('11111111-1111-4111-8111-111111111111');
	});

	it("builds the forced reset's discard dispatch when the mode is passed explicitly", () => {
		const job = reconstructRetryJob(
			createMockScmWebhookJob({ resumeSession: true }),
			'run-4',
			'implementation',
			undefined,
			undefined,
			undefined,
			true,
			'discard',
		);

		expect(job.recoveryMode).toBe('discard');
		expect(job.resumeSession).toBeUndefined();
	});

	// Issue #592: the forced reset's payload is persisted onto the run row when a
	// worker claims it, so "Retry now" — which passes no mode for an ordinary failed
	// run — would replay a destructive intent from an action with no force opt-in.
	it("never inherits a stored 'discard' when the caller asks for no recovery mode", () => {
		const job = reconstructRetryJob(
			createMockScmWebhookJob({ recoveryMode: 'discard' }),
			'run-5',
			'implementation',
			undefined,
			undefined,
			undefined,
			true,
		);

		expect(job.recoveryMode).toBeUndefined();
	});

	it("still inherits a stored 'fresh', which cannot destroy protected work", () => {
		const job = reconstructRetryJob(
			createMockScmWebhookJob({ recoveryMode: 'fresh' }),
			'run-6',
			'implementation',
		);

		expect(job.recoveryMode).toBe('fresh');
	});
});

// Issue #741. Reset used to be built by `reconstructRetryJob`, which inherits recovery
// intent on purpose — so a stored `implementationBranchProvisioned` survived every reset
// of run 2d3df9b3 and each restart re-provisioned with `createBranch: false` against a
// branch that no longer existed. A reset's payload is a *first attempt*.
describe('reconstructResetJob', () => {
	const STORED_SESSION = '92340ec7-709e-4ffa-9297-3899caca4830';
	const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

	/** The reported run's stored payload: every resume latch set at once. */
	const latched = () =>
		createMockScmWebhookJob({
			agentSessionId: STORED_SESSION,
			resumeSession: true,
			resumeDelivery: true,
			implementationBranchProvisioned: true,
			recoveryMode: 'resume',
		});

	it('drops every resume latch the stored payload carried', () => {
		const job = reconstructResetJob(latched(), 'run-1', 'implementation');

		expect(job.resumeSession).toBeUndefined();
		expect(job.resumeDelivery).toBeUndefined();
		// The reported failure: kept, this provisions with `createBranch: false`.
		expect(job.implementationBranchProvisioned).toBeUndefined();
		expect(job.recoveryMode).toBeUndefined();
		// A fresh session is *assigned*, so the id `claude` already opened one under is
		// never handed back to it.
		expect(job.agentSessionId).toMatch(UUID);
		expect(job.agentSessionId).not.toBe(STORED_SESSION);
	});

	// The difference between the two builders, stated as a test: `reconstructRetryJob`
	// deliberately keeps a stored `'checkpoint'`/`'fresh'` (a retry may adopt a preserved
	// checkout); a reset restarts the phase, so it inherits neither.
	it('inherits no stored recovery mode, including the ones a manual retry keeps', () => {
		for (const stored of ['checkpoint', 'fresh', 'resume', 'discard'] as const) {
			const job = reconstructResetJob(
				createMockScmWebhookJob({ recoveryMode: stored }),
				'run-2',
				'implementation',
			);

			expect(job.recoveryMode, `a reset inherited a stored '${stored}'`).toBeUndefined();
		}
	});

	// The mode is applied after the strip, so the forced reset's own discard intent —
	// the only way a checkout on another worker is reached (issue #592) — survives.
	it("sets the reset's own 'discard' intent when the caller asks for one", () => {
		const job = reconstructResetJob(latched(), 'run-3', 'implementation', 'discard');

		expect(job.recoveryMode).toBe('discard');
		expect(job.resumeSession).toBeUndefined();
		expect(job.implementationBranchProvisioned).toBeUndefined();
	});

	it('carries the run row and zeroes the rate-limit and automatic-retry budgets', () => {
		const job = reconstructResetJob(
			createMockScmWebhookJob({
				rateLimitRetryAttempt: 4,
				automaticRetryAttempt: 2,
				authRetryAttempt: 3,
				preservedWorkRetryAttempt: 1,
			}),
			'run-4',
			'review',
		);

		expect(job.runId).toBe('run-4');
		expect(job.rateLimitRetryAttempt).toBe(0);
		expect(job.automaticRetryAttempt).toBe(0);
		expect(job.authRetryAttempt).toBe(0);
		expect(job.preservedWorkRetryAttempt).toBe(0);
	});

	// Dispatch intent, not resumption: the card has already moved to In progress, so
	// without this the restart would not be recognised as that phase's dispatch. It makes
	// the run adopt no checkout, branch, or session.
	it('keeps the board dispatch intent for a pm phase', () => {
		const job = reconstructResetJob(
			createMockPmWebhookJob({ implementationBranchProvisioned: true }),
			'run-5',
			'implementation',
		);

		expect(job.resumePmPhase).toBe('implementation');
		expect(job.implementationBranchProvisioned).toBeUndefined();
	});

	it('upgrades a legacy pre-#385 envelope rather than re-persisting it', () => {
		const legacy = {
			type: 'github',
			projectId: 'swarm',
			event: {
				eventType: 'issues',
				action: 'labeled',
				repoFullName: 'SmartTechBrewery/swarm',
				workItemId: '42',
				isCommentEvent: false,
				labelName: 'swarm-replan',
			},
		} as unknown as SwarmJob;

		const job = reconstructResetJob(legacy, 'run-6', 'planning');

		expect(job).toMatchObject({ type: 'scm', providerId: 'github', event: { kind: 'work-item' } });
	});

	it('leaves the stored payload it was handed untouched', () => {
		const stored = latched();

		reconstructResetJob(stored, 'run-7', 'implementation', 'discard');

		expect(stored.implementationBranchProvisioned).toBe(true);
		expect(stored.agentSessionId).toBe(STORED_SESSION);
	});
});

// Issue #1101: a fresh-start "Retry now" that merely inherited a continuation intent
// drops it when the run records no machine for the checkout, so the restart is placeable
// on any worker.
describe('dropCheckoutContinuation', () => {
	it.each(['checkpoint', 'resume'] as const)('removes a %s continuation', (recoveryMode) => {
		const next = dropCheckoutContinuation(
			createMockPmWebhookJob({ recoveryMode, resumeSession: true, resumeDelivery: true }),
		);
		expect(next.recoveryMode).toBeUndefined();
		expect(next.resumeSession).toBeUndefined();
		expect(next.resumeDelivery).toBeUndefined();
		expect(jobContinuesPreservedCheckout(next)).toBe(false);
	});

	// Issue #1197: with no recorded machine for the branch, the retry cuts it afresh.
	it('removes the provisioned-branch premise', () => {
		const next = dropCheckoutContinuation(
			createMockPmWebhookJob({
				recoveryMode: 'fresh',
				agentSessionId: 'a1b2c3d4-0000-4000-8000-000000000000',
				resumePmPhase: 'implementation',
				implementationBranchProvisioned: true,
			}),
		);
		expect(next.implementationBranchProvisioned).toBeUndefined();
		expect(next).toMatchObject({
			recoveryMode: 'fresh',
			agentSessionId: 'a1b2c3d4-0000-4000-8000-000000000000',
			resumePmPhase: 'implementation',
		});
		expect(jobContinuesPreservedCheckout(next)).toBe(false);
	});

	it('keeps everything that is not checkout-continuation intent', () => {
		const job = createMockPmWebhookJob({
			recoveryMode: 'fresh',
			agentSessionId: 'a1b2c3d4-0000-4000-8000-000000000000',
			resumePmPhase: 'implementation',
			cliOverride: 'codex',
			rateLimitRetryAttempt: 0,
		});
		expect(dropCheckoutContinuation(job)).toEqual(job);
	});

	it('does not mutate its input', () => {
		const job = createMockPmWebhookJob({ recoveryMode: 'checkpoint', resumeDelivery: true });
		dropCheckoutContinuation(job);
		expect(job).toMatchObject({ recoveryMode: 'checkpoint', resumeDelivery: true });
	});
});
