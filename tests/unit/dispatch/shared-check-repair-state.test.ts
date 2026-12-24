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

const RECORDED = { repairWorkItemId: 'card-1', repairTaskId: '1500' };

describe('sharedCheckRepairOf (issue #1493)', () => {
	it('reads none while the episode records no repair card', () => {
		expect(sharedCheckRepairOf({ repairWorkItemId: null, repairTaskId: null, runs: [] })).toEqual({
			state: 'none',
		});
	});

	it('reads none for a claim whose card was never recorded', () => {
		expect(
			sharedCheckRepairOf({ repairWorkItemId: null, repairTaskId: '1500', runs: [run()] }),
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
});
