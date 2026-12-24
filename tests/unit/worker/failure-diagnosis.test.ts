import { describe, expect, it } from 'vitest';
import type { AgentCliResult } from '@/harness/agent-cli.js';
import type { ProposedScope } from '@/pipeline/planning.js';
import {
	abandonedReviewDiagnosis,
	diagnoseFailure,
	FailureDiagnosisSchema,
	IMPLEMENTATION_NOTHING_TO_DELIVER,
	isImplementationNothingToDeliverFailure,
	isMergeVerificationRefusal,
	isOperatorHandoffDiagnosis,
	MERGE_VERIFICATION_REFUSED,
	MIN_SCOPE_STALL_DURATION_MS,
	OPERATOR_HANDOFF_DIAGNOSIS_KINDS,
	operatorHandoffDiagnosis,
} from '@/worker/failure-diagnosis.js';

const MULTI_CONCERN_SCOPE: ProposedScope = {
	whyOneTask: 'The concerns must be coordinated in one delivery.',
	independentConcerns: ['persist terminal diagnosis', 'render recovery guidance'],
	affectedAreas: ['worker', 'dashboard'],
	outOfScope: [],
};

function agent(overrides: Partial<AgentCliResult> = {}): AgentCliResult {
	return {
		cli: 'claude',
		exitCode: 1,
		signal: null,
		stdout: '',
		stderr: '',
		durationMs: MIN_SCOPE_STALL_DURATION_MS,
		timedOut: false,
		aborted: false,
		outputTruncated: false,
		...overrides,
	};
}

describe('diagnoseFailure (issue #269)', () => {
	it('labels a recognised stall as likely scope exceeded only with all supporting evidence', () => {
		const diagnosis = diagnoseFailure({
			failureKind: 'stalled',
			planningScope: MULTI_CONCERN_SCOPE,
			agent: agent({
				stdout: `${'x'.repeat(1_000)}\nError: timeout waiting for response`,
			}),
		});

		expect(diagnosis).toMatchObject({
			kind: 'likely-scope-exceeded',
			title: 'Likely scope exceeded',
			message:
				'The agent stalled after substantial progress. This task likely exceeds the single-task scope; narrow or split it before retrying.',
		});
	});

	it('remains provider-stalled-early with 993 bytes of preceding output and a real stall line', () => {
		const diagnosis = diagnoseFailure({
			failureKind: 'stalled',
			planningScope: MULTI_CONCERN_SCOPE,
			agent: agent({
				stdout: `${'x'.repeat(993)}\nError: timeout waiting for response`,
			}),
		});

		expect(diagnosis?.kind).toBe('provider-stalled-early');
	});

	it('keeps a short or minimally-output stall provider-oriented even when scope metadata exists', () => {
		const diagnosis = diagnoseFailure({
			failureKind: 'stalled',
			planningScope: MULTI_CONCERN_SCOPE,
			agent: agent({ durationMs: MIN_SCOPE_STALL_DURATION_MS - 1, stdout: 'brief output' }),
		});

		expect(diagnosis).toMatchObject({
			kind: 'provider-stalled-early',
			title: 'Provider stalled early',
			message:
				'The agent provider stalled before meaningful work began; retry later or use another configured provider.',
		});
	});

	// A control-plane stand-in whose frame reported no duration (issue #596) is no
	// evidence of substantial progress, so it must not support a scope claim.
	it('keeps a stall provider-oriented when the reported result carries no duration', () => {
		const { durationMs: _unreported, ...unreportedAgent } = agent({
			stdout: `${'x'.repeat(2_000)}\nError: timeout waiting for response`,
		});

		const diagnosis = diagnoseFailure({
			failureKind: 'stalled',
			planningScope: MULTI_CONCERN_SCOPE,
			agent: unreportedAgent,
		});

		expect(diagnosis?.kind).toBe('provider-stalled-early');
	});

	it('never turns a harness timeout alone into a scope conclusion', () => {
		const diagnosis = diagnoseFailure({
			failureKind: 'timeout',
			planningScope: MULTI_CONCERN_SCOPE,
			agent: agent({ stdout: 'x'.repeat(2_000), timedOut: true }),
		});

		expect(diagnosis?.kind).toBe('provider-stalled-early');
	});

	it.each([
		['provider-rate-limit', 'Known provider condition: quota or rate limit'],
		['provider-capacity', 'Known provider condition: model capacity'],
		['launch-or-authentication', 'Known provider condition: launch or authentication'],
		['worker-shutdown', 'Known condition: worker shutdown'],
		['user-terminated', 'Known condition: user termination'],
		['continuation-budget-exhausted', 'Known condition: continuation ceiling reached'],
		['continuation-no-progress', 'Known condition: checkpoint continuations made no progress'],
		['nothing-to-deliver', 'Known condition: nothing to deliver'],
		['merge-verification-refused', 'Known condition: the merge failed its own verification'],
	] as const)('%s takes precedence over scope-looking evidence', (knownCondition, title) => {
		const diagnosis = diagnoseFailure({
			knownCondition,
			failureKind: 'stalled',
			planningScope: MULTI_CONCERN_SCOPE,
			agent: agent({ stdout: 'x'.repeat(2_000) }),
		});

		expect(diagnosis).toMatchObject({ kind: knownCondition, title });
	});

	// Issue #1256: each Tier 2 limit names the setting that bounds it.
	it.each([
		['continuation-budget-exhausted', 'pipeline.maxContinuations`'],
		['continuation-no-progress', 'pipeline.maxContinuationsWithoutProgress'],
	] as const)('%s names the limit that ended the run', (knownCondition, setting) => {
		const diagnosis = diagnoseFailure({ knownCondition });

		expect(diagnosis?.message).toContain(setting);
		expect(diagnosis?.recovery).toContain(setting);
	});
});

// Issue #1335: re-running a card the agent found nothing to change in finds the
// same nothing, so the recovery is to update or close the card instead.
describe('the nothing-to-deliver diagnosis', () => {
	it('advises updating or closing the card, not re-running it', () => {
		const diagnosis = diagnoseFailure({ knownCondition: 'nothing-to-deliver' });

		expect(diagnosis?.message).toContain('already on the base branch');
		expect(diagnosis?.recovery).toContain("Update the card's scope");
		expect(diagnosis?.recovery).toContain('close it');
		expect(diagnosis?.recovery).not.toMatch(/retry the phase/i);
	});

	it('recognises the Implementation failure by its opening words', () => {
		expect(
			isImplementationNothingToDeliverFailure(
				`${IMPLEMENTATION_NOTHING_TO_DELIVER} for task '7': the agent finished without changing any repository file.`,
			),
		).toBe(true);
		expect(
			isImplementationNothingToDeliverFailure(
				'Unsafe delivery: every change in the working tree is a SWARM hand-off artifact, so there is nothing to deliver. Nothing was committed or pushed.',
			),
		).toBe(false);
	});
});

// Issue #1422: a refused hand-off is a decision for the operator, not a transient
// condition — retrying delivery replays the same file, so the copy must say so.
describe('the merge-verification-refused diagnosis', () => {
	it('says the refusal is of the hand-off and that Retry now re-runs the agent', () => {
		const diagnosis = diagnoseFailure({ knownCondition: 'merge-verification-refused' });

		expect(diagnosis?.message).toContain('not a transient condition');
		expect(diagnosis?.message).toContain('was not deferred');
		expect(diagnosis?.recovery).toContain('Retry now');
		expect(diagnosis?.recovery).toContain('runs the agent again');
	});

	it('recognises the Resolve-conflicts refusal by its wording, and nothing else', () => {
		expect(
			isMergeVerificationRefusal(
				`resolve-conflicts: the merge for PR #2196 ${MERGE_VERIFICATION_REFUSED} — \`npm test\`: column already exists.`,
			),
		).toBe(true);
		expect(
			isMergeVerificationRefusal(
				'Conflict-resolution delivery deferred for retry ← 502 Bad Gateway from the SCM API',
			),
		).toBe(false);
	});
});

describe('abandonedReviewDiagnosis (issue #1203)', () => {
	it('reads a still-running head as a wait that ends by itself, naming the wait', () => {
		const diagnosis = abandonedReviewDiagnosis({
			kind: 'review-waiting-for-checks',
			waitMinutes: 2,
		});

		expect(diagnosis.kind).toBe('review-waiting-for-checks');
		expect(diagnosis.title).toBe("Review didn't start yet — CI was still running after 2 minutes");
		expect(diagnosis.message).toContain('starts automatically when the checks finish');
		expect(diagnosis.recovery).toContain('Check Wait');
		expect(diagnosis.recovery).toContain('2 minutes');
	});

	it('says one minute in the singular', () => {
		const { title } = abandonedReviewDiagnosis({
			kind: 'review-waiting-for-checks',
			waitMinutes: 1,
		});
		expect(title).toMatch(/after 1 minute$/);
	});

	it('tells the operator to retry once an unreachable provider answers', () => {
		const diagnosis = abandonedReviewDiagnosis({
			kind: 'review-provider-unreachable',
			providerLabel: 'GitHub',
		});

		expect(diagnosis.kind).toBe('review-provider-unreachable');
		expect(diagnosis.title).toBe(
			"GitHub didn't respond while SWARM was checking this pull request",
		);
		expect(diagnosis.message).toContain('will not start by itself');
		expect(diagnosis.recovery).toBe('Use Retry now once GitHub is reachable.');
	});
});

describe('operator hand-off diagnoses (issue #1462)', () => {
	it('names the approved head, its red checks and how a person unblocks it', () => {
		const diagnosis = operatorHandoffDiagnosis({
			kind: 'approved-head-needs-operator',
			prNumber: '42',
			headSha: 'abc123',
			failedChecks: ['integration', 'lint'],
		});

		expect(diagnosis.kind).toBe('approved-head-needs-operator');
		expect(diagnosis.title).toBe('Approved head needs the operator');
		expect(diagnosis.message).toContain('PR #42 at abc123');
		expect(diagnosis.message).toContain('integration, lint');
		expect(diagnosis.recovery).toContain('Re-run the checks');
	});

	it('names the spent CI-fix budget and tells a person to fix the build', () => {
		const diagnosis = operatorHandoffDiagnosis({
			kind: 'ci-fix-attempts-exhausted',
			prNumber: '9',
			attempt: 4,
			maxAttempts: 3,
		});

		expect(diagnosis.kind).toBe('ci-fix-attempts-exhausted');
		expect(diagnosis.title).toBe('CI fix attempts exhausted');
		expect(diagnosis.message).toContain('PR #9');
		expect(diagnosis.message).toContain('4/3');
		expect(diagnosis.recovery).toContain('Fix the build by hand');
	});

	it('names the shared check and every affected pull request (issue #1464)', () => {
		const diagnosis = operatorHandoffDiagnosis({
			kind: 'shared-check-failure',
			check: 'Verify',
			prNumbers: ['10', '11'],
		});

		expect(diagnosis.kind).toBe('shared-check-failure');
		expect(diagnosis.title).toBe('One check is failing on several pull requests');
		expect(diagnosis.message).toContain('Check Verify');
		expect(diagnosis.message).toContain('#10, #11');
		expect(diagnosis.recovery).toContain('Fix or de-flake the check on the base branch');
		expect(diagnosis).not.toHaveProperty('episodeId');
	});

	it('names the episode the shared check failure report belongs to (issue #1493)', () => {
		const diagnosis = operatorHandoffDiagnosis({
			kind: 'shared-check-failure',
			check: 'Verify',
			prNumbers: ['10', '11'],
			episodeId: 'episode-1',
		});

		expect(diagnosis.episodeId).toBe('episode-1');
		expect(FailureDiagnosisSchema.parse(diagnosis).episodeId).toBe('episode-1');
	});

	it('names the check and how many repairs failed when they run out (issue #1490)', () => {
		const diagnosis = operatorHandoffDiagnosis({
			kind: 'shared-check-repair-exhausted',
			check: 'Verify',
			attempts: 2,
		});

		expect(diagnosis.kind).toBe('shared-check-repair-exhausted');
		expect(diagnosis.title).toBe('SWARM could not repair a failing check');
		expect(diagnosis.message).toContain('Check Verify');
		expect(diagnosis.message).toContain('all 2 repair attempts');
		expect(diagnosis.recovery).toContain('Fix the check on the base branch by hand');
	});

	it('marks only the four hand-off kinds as hand-offs', () => {
		expect([...OPERATOR_HANDOFF_DIAGNOSIS_KINDS]).toEqual([
			'approved-head-needs-operator',
			'ci-fix-attempts-exhausted',
			'shared-check-failure',
			'shared-check-repair-exhausted',
		]);
		for (const kind of OPERATOR_HANDOFF_DIAGNOSIS_KINDS) {
			expect(isOperatorHandoffDiagnosis(kind)).toBe(true);
		}
		for (const kind of [undefined, null, '', 'user-terminated', 'review-provider-unreachable']) {
			expect(isOperatorHandoffDiagnosis(kind)).toBe(false);
		}
	});
});
