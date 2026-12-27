import { describe, expect, it } from 'vitest';
import {
	describeRolloutMember,
	describeRolloutMemberState,
	describeRolloutStatus,
	tallyRolloutMemberStates,
} from './worker-rollout-states.js';

describe('describeRolloutMemberState (issue #1025)', () => {
	it('describes every member state the control plane can report', () => {
		for (const state of [
			'queued',
			'draining',
			'signalled',
			'verifying',
			'done',
			'current',
			'skipped',
			'failed',
		]) {
			const copy = describeRolloutMemberState(state);
			expect(copy.label.length).toBeGreaterThan(0);
			expect(copy.description.length).toBeGreaterThan(0);
		}
	});

	it('keeps `skipped` honest — settled without being moved, never done', () => {
		const skipped = describeRolloutMemberState('skipped');
		expect(skipped.label).toBe('Skipped');
		// A machine enrolled in no project or running under no supervisor settles here,
		// and reading that as `done` would report a fleet as updated when it is not.
		expect(skipped.label).not.toBe(describeRolloutMemberState('done').label);
		expect(skipped.tone).toBe('caution');
		expect(skipped.description).toMatch(/without being moved/);
		expect(skipped.description).toMatch(/still on the build it had/);
	});

	// Issue #1146: a machine the rollout left alone because it already was on the target.
	it('reads `current` as on the target and untouched', () => {
		const current = describeRolloutMemberState('current');
		expect(current.label).toBe('Already current');
		expect(current.tone).toBe('positive');
		expect(current.description).toMatch(/never drained or asked/);
	});

	it('reads a machine still in flight as neither good nor bad news', () => {
		for (const state of ['queued', 'draining', 'signalled', 'verifying']) {
			expect(describeRolloutMemberState(state).tone).toBe('neutral');
		}
		expect(describeRolloutMemberState('done').tone).toBe('positive');
		expect(describeRolloutMemberState('failed').tone).toBe('negative');
	});

	it('keeps the server’s own word for a state this build has never heard of', () => {
		// A newer control plane may report a ninth state; describing it is the only
		// honest answer, and dropping the machine would read as one nobody named.
		const unknown = describeRolloutMemberState('quarantined');
		expect(unknown.label).toBe('quarantined');
		expect(unknown.tone).toBe('neutral');
		expect(unknown.description).toMatch(/does not know/);
	});
});

describe('describeRolloutStatus (issue #1025)', () => {
	it('describes the three statuses a rollout has', () => {
		expect(describeRolloutStatus('in_progress').label).toBe('In progress');
		expect(describeRolloutStatus('halted').label).toBe('Halted');
		expect(describeRolloutStatus('halted').tone).toBe('negative');
		expect(describeRolloutStatus('completed').label).toBe('Completed');
		expect(describeRolloutStatus('completed').tone).toBe('positive');
	});

	it('says a halt is final and has no resume', () => {
		expect(describeRolloutStatus('halted').description).toMatch(/no resume/);
	});

	it('keeps the server’s own word for an unknown status too', () => {
		expect(describeRolloutStatus('paused').label).toBe('paused');
		expect(describeRolloutStatus('paused').tone).toBe('neutral');
	});
});

describe('tallyRolloutMemberStates (issue #1025)', () => {
	it('counts each state once, in the rollout’s own progression order', () => {
		expect(
			tallyRolloutMemberStates([
				{ state: 'done' },
				{ state: 'queued' },
				{ state: 'done' },
				{ state: 'draining' },
			]),
		).toEqual([
			{ state: 'queued', count: 1 },
			{ state: 'draining', count: 1 },
			{ state: 'done', count: 2 },
		]);
	});

	it('counts `current` straight after `done`', () => {
		expect(
			tallyRolloutMemberStates([{ state: 'skipped' }, { state: 'current' }, { state: 'done' }]),
		).toEqual([
			{ state: 'done', count: 1 },
			{ state: 'current', count: 1 },
			{ state: 'skipped', count: 1 },
		]);
	});

	it('still counts a state this build does not know, after the ones it does', () => {
		expect(
			tallyRolloutMemberStates([{ state: 'quarantined' }, { state: 'done' }, { state: 'adopted' }]),
		).toEqual([
			{ state: 'done', count: 1 },
			{ state: 'adopted', count: 1 },
			{ state: 'quarantined', count: 1 },
		]);
	});

	it('answers an empty rollout with an empty tally', () => {
		expect(tallyRolloutMemberStates([])).toEqual([]);
	});
});

// Issue #1510 — a member's badge says what its run says.
describe('describeRolloutMember', () => {
	it('names a machine given up on after it applied as "Never came back"', () => {
		const copy = describeRolloutMember({ state: 'failed', outcome: 'applied', abandoned: true });
		expect(copy.label).toBe('Never came back');
		expect(copy.tone).toBe('negative');
	});

	it('keeps "Failed" for a machine that answered badly, or went quiet before answering', () => {
		expect(
			describeRolloutMember({ state: 'failed', outcome: 'failed', abandoned: false }).label,
		).toBe('Failed');
		expect(describeRolloutMember({ state: 'failed', outcome: null, abandoned: true }).label).toBe(
			'Failed',
		);
	});

	it('names a machine waiting to come back "Restarting", as its run does', () => {
		expect(describeRolloutMember({ state: 'verifying', outcome: 'applied' }).label).toBe(
			'Restarting',
		);
	});

	it('tells a machine that came back from one that was already current', () => {
		expect(describeRolloutMember({ state: 'done', outcome: 'applied' }).label).toBe('Updated');
		expect(describeRolloutMember({ state: 'done', outcome: 'already-current' }).label).toBe(
			'Already current',
		);
	});
});
