import { describe, expect, it, vi } from 'vitest';

import { logger } from '@/lib/logger.js';
import {
	assertDependenciesSatisfied,
	DependencyBlockedError,
	findGatingBlockers,
} from '@/pipeline/dependency-guard.js';
import type { PMProvider, WorkItem, WorkItemBlocker, WorkItemDependent } from '@/pm/types.js';
import { createMockWorkItem } from '../../helpers/factories.js';

type PmOverrides = Partial<
	Pick<
		PMProvider,
		'supportsDependencies' | 'listBlockers' | 'listDependents' | 'findComment' | 'addComment'
	>
>;

function pmWith(overrides: PmOverrides): PMProvider {
	return {
		type: 'github-projects',
		getWorkItem: vi.fn(),
		listWorkItems: vi.fn(async () => []),
		findWorkItemByUrlSuffix: vi.fn(async () => undefined),
		findWorkItemForArtifact: vi.fn(async () => undefined),
		findWorkItemByDescriptionMarker: vi.fn(async () => undefined),
		moveWorkItem: vi.fn(async () => {}),
		closeWorkItem: vi.fn(async () => {}),
		addComment: overrides.addComment ?? vi.fn(async () => 'c1'),
		findComment: overrides.findComment ?? vi.fn(async () => undefined),
		createWorkItem: vi.fn(async () => createMockWorkItem()),
		updateWorkItem: vi.fn(async () => {}),
		addLabel: vi.fn(async () => {}),
		supportsDependencies: overrides.supportsDependencies ?? true,
		supportsAssignees: true,
		listBlockers: overrides.listBlockers ?? vi.fn(async () => []),
		listDependents: overrides.listDependents ?? vi.fn(async () => []),
		addBlockedBy: vi.fn(async () => {}),
		resolveItemRepository: vi.fn(async () => ({ status: 'unrouted' }) as const),
	};
}

function blocker(overrides: Partial<WorkItemBlocker> = {}): WorkItemBlocker {
	return {
		reference: '#319',
		url: 'https://github.com/o/r/issues/319',
		title: 'Session auth',
		open: true,
		source: 'dependency',
		...overrides,
	};
}

/** A still-open prerequisite whose only evidence is a sentence — advisory since issue #643. */
function mention(overrides: Partial<WorkItemBlocker> = {}): WorkItemBlocker {
	return blocker({
		reference: '#631',
		url: 'https://github.com/o/r/issues/631',
		title: 'Hold PM credentials per provider',
		source: 'mention',
		...overrides,
	});
}

/** An item this one natively blocks — the reverse edge `listDependents` answers with. */
function dependent(overrides: Partial<WorkItemDependent> = {}): WorkItemDependent {
	return {
		reference: '#319',
		url: 'https://github.com/o/r/issues/319',
		title: 'Session auth',
		open: true,
		...overrides,
	};
}

const workItem: WorkItem = createMockWorkItem({ id: 'PVTI_1' });

describe('findGatingBlockers', () => {
	it('returns the open native blockers from the provider', async () => {
		const pm = pmWith({
			listBlockers: vi.fn(async () => [blocker(), blocker({ reference: '#5', open: false })]),
		});
		const gating = await findGatingBlockers(pm, workItem);
		expect(gating.map((b) => b.reference)).toEqual(['#319']);
	});

	it('returns [] (proceeds) when the provider cannot model dependencies', async () => {
		const listBlockers = vi.fn(async () => [blocker()]);
		const pm = pmWith({ supportsDependencies: false, listBlockers });
		expect(await findGatingBlockers(pm, workItem)).toEqual([]);
		// Never even queried — the gate is inert for such a provider.
		expect(listBlockers).not.toHaveBeenCalled();
	});

	it('fails open (proceeds) when the blocker lookup throws', async () => {
		const pm = pmWith({
			listBlockers: vi.fn(async () => {
				throw new Error('GitHub 500');
			}),
		});
		expect(await findGatingBlockers(pm, workItem)).toEqual([]);
	});

	// Issue #643 — the whole point: a sentence carries no scheduling authority.
	it('does not gate on a blocker whose only source is a prose mention', async () => {
		const pm = pmWith({ listBlockers: vi.fn(async () => [mention()]) });
		expect(await findGatingBlockers(pm, workItem)).toEqual([]);
	});

	it('gates on the native blockers only, when both sources are open', async () => {
		const pm = pmWith({ listBlockers: vi.fn(async () => [mention(), blocker()]) });
		const gating = await findGatingBlockers(pm, workItem);
		expect(gating.map((b) => b.reference)).toEqual(['#319']);
	});

	it('surfaces a prose-only prerequisite as a notice on the item', async () => {
		const addComment = vi.fn(async () => 'c1');
		const pm = pmWith({ listBlockers: vi.fn(async () => [mention()]), addComment });
		await findGatingBlockers(pm, workItem);
		expect(addComment).toHaveBeenCalledTimes(1);
		const [itemId, body] = addComment.mock.calls[0] as unknown as [string, string];
		expect(itemId).toBe('PVTI_1');
		expect(body).toContain('#631');
		expect(body).toContain('Hold PM credentials per provider');
		// Names the notice's own marker, so the next re-check recognises it.
		expect(body).toContain('<!-- swarm-prose-dependency:#631 -->');
	});

	it('does not re-post the notice once this reference set has one', async () => {
		const addComment = vi.fn(async () => 'c1');
		const findComment = vi.fn(async () => 'existing-comment-id');
		const pm = pmWith({ listBlockers: vi.fn(async () => [mention()]), addComment, findComment });
		await findGatingBlockers(pm, workItem);
		expect(findComment).toHaveBeenCalledWith('PVTI_1', '<!-- swarm-prose-dependency:#631 -->');
		expect(addComment).not.toHaveBeenCalled();
	});

	it('posts no notice when every blocker is a recorded relationship', async () => {
		const addComment = vi.fn(async () => 'c1');
		const findComment = vi.fn(async () => undefined);
		const pm = pmWith({ listBlockers: vi.fn(async () => [blocker()]), addComment, findComment });
		await findGatingBlockers(pm, workItem);
		expect(findComment).not.toHaveBeenCalled();
		expect(addComment).not.toHaveBeenCalled();
	});

	it('still proceeds when posting the notice fails', async () => {
		const pm = pmWith({
			listBlockers: vi.fn(async () => [mention(), blocker()]),
			addComment: vi.fn(async () => {
				throw new Error('board write refused');
			}),
		});
		// The board write is best-effort: the gate keeps its verdict either way.
		const gating = await findGatingBlockers(pm, workItem);
		expect(gating.map((b) => b.reference)).toEqual(['#319']);
	});

	it('ignores a closed prose mention entirely — nothing to surface', async () => {
		const addComment = vi.fn(async () => 'c1');
		const pm = pmWith({ listBlockers: vi.fn(async () => [mention({ open: false })]), addComment });
		expect(await findGatingBlockers(pm, workItem)).toEqual([]);
		expect(addComment).not.toHaveBeenCalled();
	});

	// Issue #639 — the backstop. This is the reported deadlock's exact shape: item
	// 633 was deferred on 631 while 631's own `blocked_by` list named 633, so the
	// blocker could not close until the gated item landed.
	describe('cycle backstop', () => {
		it('does not gate on a blocker this item itself natively blocks', async () => {
			const pm = pmWith({
				listBlockers: vi.fn(async () => [
					blocker({ reference: '#631', url: 'https://github.com/o/r/issues/631' }),
				]),
				listDependents: vi.fn(async () => [
					dependent({ reference: '#631', url: 'https://github.com/o/r/issues/631' }),
				]),
			});
			expect(await findGatingBlockers(pm, workItem)).toEqual([]);
		});

		it('logs each suppressed blocker with its reference and source', async () => {
			const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
			const pm = pmWith({
				listBlockers: vi.fn(async () => [
					blocker({ reference: '#631', url: 'https://github.com/o/r/issues/631' }),
				]),
				listDependents: vi.fn(async () => [
					dependent({ reference: '#631', url: 'https://github.com/o/r/issues/631' }),
				]),
			});

			await findGatingBlockers(pm, workItem);

			// A suppression must be visible: "nothing blocked this" and "something did,
			// and it was impossible" are different facts.
			expect(warn).toHaveBeenCalledWith(expect.stringContaining('natively blocked by this item'), {
				workItemId: 'PVTI_1',
				reference: '#631',
				source: 'dependency',
			});
			warn.mockRestore();
		});

		it('still gates on a genuine blocker beside a cyclic one', async () => {
			const pm = pmWith({
				listBlockers: vi.fn(async () => [
					blocker({ reference: '#631', url: 'https://github.com/o/r/issues/631' }),
					blocker(),
				]),
				listDependents: vi.fn(async () => [
					dependent({ reference: '#631', url: 'https://github.com/o/r/issues/631' }),
				]),
			});
			const gating = await findGatingBlockers(pm, workItem);
			expect(gating.map((b) => b.reference)).toEqual(['#319']);
		});

		it('keeps the blockers gating when the dependents read throws', async () => {
			// The cycle check could not run — that is not evidence there is no cycle, and
			// ungating on a transient board error would build a task out of order.
			const pm = pmWith({
				listBlockers: vi.fn(async () => [blocker()]),
				listDependents: vi.fn(async () => {
					throw new Error('GitHub 500');
				}),
			});
			const gating = await findGatingBlockers(pm, workItem);
			expect(gating.map((b) => b.reference)).toEqual(['#319']);
		});

		it('leaves unrelated dependents alone', async () => {
			const pm = pmWith({
				listBlockers: vi.fn(async () => [blocker()]),
				listDependents: vi.fn(async () => [
					dependent({ reference: '#900', url: 'https://github.com/o/r/issues/900' }),
				]),
			});
			const gating = await findGatingBlockers(pm, workItem);
			expect(gating.map((b) => b.reference)).toEqual(['#319']);
		});

		it('does not read the dependents when nothing would gate anyway', async () => {
			const listDependents = vi.fn(async () => []);
			const pm = pmWith({ listBlockers: vi.fn(async () => [mention()]), listDependents });
			expect(await findGatingBlockers(pm, workItem)).toEqual([]);
			expect(listDependents).not.toHaveBeenCalled();
		});
	});
});

describe('DependencyBlockedError', () => {
	it('summarises the blockers in its message', () => {
		const err = new DependencyBlockedError(workItem, [blocker()]);
		expect(err).toBeInstanceOf(Error);
		expect(err.name).toBe('DependencyBlockedError');
		expect(err.message).toContain('#319');
		expect(err.blockers).toHaveLength(1);
		expect(err.workItem.id).toBe('PVTI_1');
	});
});

describe('assertDependenciesSatisfied', () => {
	it('throws a DependencyBlockedError carrying the gating blockers', async () => {
		const pm = pmWith({ listBlockers: vi.fn(async () => [blocker()]) });
		await expect(assertDependenciesSatisfied(pm, workItem)).rejects.toMatchObject({
			name: 'DependencyBlockedError',
			blockers: [expect.objectContaining({ reference: '#319' })],
		});
	});

	it('resolves silently when every recorded prerequisite is closed', async () => {
		const pm = pmWith({ listBlockers: vi.fn(async () => [blocker({ open: false })]) });
		await expect(assertDependenciesSatisfied(pm, workItem)).resolves.toBeUndefined();
	});

	it('resolves silently for a provider that cannot model dependencies', async () => {
		const listBlockers = vi.fn(async () => [blocker()]);
		const pm = pmWith({ supportsDependencies: false, listBlockers });
		await expect(assertDependenciesSatisfied(pm, workItem)).resolves.toBeUndefined();
		expect(listBlockers).not.toHaveBeenCalled();
	});

	/**
	 * Issue #1508: a dispatch whose previous attempt deferred on recorded blockers is
	 * known to be blocked, so a re-check that cannot read them must not read the
	 * failure as "nothing blocks it" — the incident's sixteenth attempt did exactly
	 * that after fifteen deferrals on four still-open blockers.
	 */
	describe('after an earlier dependency wait (issue #1508)', () => {
		const held = [
			{ reference: '#1041', url: 'https://github.com/o/r/issues/1041' },
			{ reference: 'o/platform#3185', url: 'https://github.com/o/platform/issues/3185' },
		];
		const failingRead = () =>
			vi.fn(async (): Promise<WorkItemBlocker[]> => {
				throw new Error('GitHub 502');
			});

		it('stays held on the earlier blockers when the re-check cannot read them', async () => {
			const pm = pmWith({ listBlockers: failingRead() });
			const error = await assertDependenciesSatisfied(pm, workItem, held).catch((e) => e);
			expect(error).toBeInstanceOf(DependencyBlockedError);
			// Carried as recorded, open relationships, so the next deferral records them
			// again and a run of failed reads keeps holding until the wait budget ends.
			expect((error as DependencyBlockedError).blockers).toEqual([
				expect.objectContaining({
					reference: '#1041',
					url: held[0]?.url,
					open: true,
					source: 'dependency',
				}),
				expect.objectContaining({ reference: 'o/platform#3185', open: true }),
			]);
		});

		it('logs that it stayed held rather than proceeding', async () => {
			const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
			try {
				const pm = pmWith({ listBlockers: failingRead() });
				await findGatingBlockers(pm, workItem, held);
				expect(warn).toHaveBeenCalledWith(
					expect.stringContaining('staying held'),
					expect.objectContaining({ blockers: ['#1041', 'o/platform#3185'] }),
				);
			} finally {
				warn.mockRestore();
			}
		});

		it('proceeds once a successful read shows none is open', async () => {
			const pm = pmWith({
				listBlockers: vi.fn(async () => [blocker({ reference: '#1041', open: false })]),
			});
			await expect(assertDependenciesSatisfied(pm, workItem, held)).resolves.toBeUndefined();
		});

		it('gates on what a successful read finds, not on the earlier list', async () => {
			const pm = pmWith({ listBlockers: vi.fn(async () => [blocker({ reference: '#7' })]) });
			await expect(assertDependenciesSatisfied(pm, workItem, held)).rejects.toMatchObject({
				blockers: [expect.objectContaining({ reference: '#7' })],
			});
		});

		it('still fails open on a first check that cannot read the blockers', async () => {
			const pm = pmWith({ listBlockers: failingRead() });
			await expect(assertDependenciesSatisfied(pm, workItem, [])).resolves.toBeUndefined();
			await expect(assertDependenciesSatisfied(pm, workItem)).resolves.toBeUndefined();
		});

		it('gates on nothing for a provider without dependency support', async () => {
			const listBlockers = failingRead();
			const pm = pmWith({ supportsDependencies: false, listBlockers });
			await expect(assertDependenciesSatisfied(pm, workItem, held)).resolves.toBeUndefined();
			expect(listBlockers).not.toHaveBeenCalled();
		});
	});
});
