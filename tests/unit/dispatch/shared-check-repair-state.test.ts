import { describe, expect, it } from 'vitest';
import {
	type RepairTaskRun,
	SharedCheckRepairSchema,
	sharedCheckRepairOf,
} from '@/dispatch/shared-check-repair-state.js';

function run(overrides: Partial<RepairTaskRun> = {}): RepairTaskRun {
	return {
		phase: 'implementation',
		workItemUrl: null,
		producedPrUrl: null,
		reviewMergeOutcome: null,
		...overrides,
	};
}

const UNREPAIRED = {
	repairWorkItemId: null,
	repairTaskId: null,
	repairAttempts: 0,
	repairMergedAt: null,
	repairExhaustedReportedAt: null,
};
const RECORDED = {
	...UNREPAIRED,
	repairWorkItemId: 'card-1',
	repairTaskId: '1500',
	repairAttempts: 1,
};

describe('sharedCheckRepairOf (issue #1493)', () => {
	it('reads none while the episode records no repair card', () => {
		expect(sharedCheckRepairOf({ ...UNREPAIRED, runs: [] })).toEqual({ state: 'none' });
	});

	it('reads none for a claim whose card was never recorded', () => {
		expect(
			sharedCheckRepairOf({
				...UNREPAIRED,
				repairTaskId: '1500',
				repairAttempts: 1,
				runs: [run()],
			}),
		).toEqual({ state: 'none' });
	});

	it('reads in progress, unlinked, before the repair task has run', () => {
		expect(sharedCheckRepairOf({ ...RECORDED, runs: [] })).toEqual({ state: 'in-progress' });
	});

	it('links the newest card and pull request the repair task recorded', () => {
		const repair = sharedCheckRepairOf({
			...RECORDED,
			runs: [
				run({ phase: 'review', reviewMergeOutcome: 'not-ready' }),
				run({
					workItemUrl: 'https://github.com/acme/widgets/issues/1500',
					producedPrUrl: 'https://github.com/acme/widgets/pull/1501',
				}),
				run({ workItemUrl: 'https://example.test/old', producedPrUrl: 'https://example.test/old' }),
			],
		});

		expect(repair).toEqual({
			state: 'in-progress',
			workItemUrl: 'https://github.com/acme/widgets/issues/1500',
			prUrl: 'https://github.com/acme/widgets/pull/1501',
		});
		expect(SharedCheckRepairSchema.parse(repair)).toEqual(repair);
	});

	it('reads merged once a Review run of the repair task recorded the merge', () => {
		expect(
			sharedCheckRepairOf({
				...RECORDED,
				runs: [
					run({ phase: 'review', reviewMergeOutcome: 'merged' }),
					run({ producedPrUrl: 'https://github.com/acme/widgets/pull/1501' }),
				],
			}),
		).toEqual({ state: 'merged', prUrl: 'https://github.com/acme/widgets/pull/1501' });
	});

	it('does not read a merged outcome off a run that is not a Review', () => {
		expect(
			sharedCheckRepairOf({
				...RECORDED,
				runs: [run({ phase: 'respond-to-ci', reviewMergeOutcome: 'merged' })],
			}).state,
		).toBe('in-progress');
	});

	// issue #1490's bounded attempts, read back by the dashboard
	it('reads exhausted once the exhaustion report was claimed, keeping the last attempt linked', () => {
		const repair = sharedCheckRepairOf({
			...RECORDED,
			repairWorkItemId: 'card-2',
			repairTaskId: '1502',
			repairAttempts: 2,
			repairExhaustedReportedAt: new Date('2026-12-24T08:00:00Z'),
			runs: [run({ producedPrUrl: 'https://github.com/acme/widgets/pull/1503' })],
		});

		expect(repair).toEqual({
			state: 'exhausted',
			prUrl: 'https://github.com/acme/widgets/pull/1503',
		});
		expect(SharedCheckRepairSchema.parse(repair)).toEqual(repair);
	});

	it('reads exhausted over a merged last attempt that left the check failing', () => {
		expect(
			sharedCheckRepairOf({
				...RECORDED,
				repairAttempts: 2,
				repairMergedAt: new Date('2026-12-24T05:00:00Z'),
				repairExhaustedReportedAt: new Date('2026-12-24T08:00:00Z'),
				runs: [run({ phase: 'review', reviewMergeOutcome: 'merged' })],
			}).state,
		).toBe('exhausted');
	});

	it("reads merged from the sweep's merge record without a merged Review run", () => {
		expect(
			sharedCheckRepairOf({
				...RECORDED,
				repairMergedAt: new Date('2026-12-24T05:00:00Z'),
				runs: [run({ phase: 'review', reviewMergeOutcome: 'not-ready' })],
			}).state,
		).toBe('merged');
	});

	it('reads in progress, unlinked, between a failed attempt and its retry card', () => {
		expect(sharedCheckRepairOf({ ...UNREPAIRED, repairAttempts: 2, runs: [] })).toEqual({
			state: 'in-progress',
		});
	});
});
