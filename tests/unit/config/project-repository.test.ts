import { describe, expect, it } from 'vitest';

import {
	defaultProjectRepository,
	findProjectRepository,
	requireProjectRepository,
	resolveWipLimit,
	scopeProjectToRepository,
} from '@/config/project-repository.js';
import type { ProjectRecord } from '@/config/schema.js';
import { createMockProjectRecord } from '../../helpers/factories.js';

/**
 * A record naming two repositories. The schema caps `repositories` at one entry for
 * issue #684 phase 1, so this is built past the parser on purpose: the *helpers* are
 * already written for the list phase 2 delivers, and these are the cases that prove
 * scoping picks the right entry rather than always the first.
 */
function twoRepositoryRecord(): ProjectRecord {
	return {
		...createMockProjectRecord({ id: 'multi', scm: 'github' }),
		repositories: [
			{ repo: 'acme/first', baseBranch: 'main', branchPrefix: 'issue-' },
			{ repo: 'acme/second', baseBranch: 'develop', branchPrefix: 'task-' },
		],
	};
}

describe('project repository scoping (issue #684)', () => {
	describe('defaultProjectRepository', () => {
		it('is the first entry — what board-driven work, which names no repository, runs against', () => {
			expect(defaultProjectRepository(twoRepositoryRecord()).repo).toBe('acme/first');
		});

		it('throws naming the project when the list is empty', () => {
			const empty = { ...createMockProjectRecord({ id: 'empty' }), repositories: [] };
			expect(() => defaultProjectRepository(empty)).toThrow(/'empty'/);
		});
	});

	describe('findProjectRepository', () => {
		it('finds an entry by its repo and returns undefined for one the project does not own', () => {
			const record = twoRepositoryRecord();
			expect(findProjectRepository(record, 'acme/second')?.baseBranch).toBe('develop');
			expect(findProjectRepository(record, 'acme/third')).toBeUndefined();
		});
	});

	describe('requireProjectRepository', () => {
		it('throws naming the project and the repositories it does own', () => {
			expect(() => requireProjectRepository(twoRepositoryRecord(), 'acme/third')).toThrow(
				/'multi'.*acme\/first, acme\/second/,
			);
		});
	});

	describe('scopeProjectToRepository', () => {
		it('flattens the named entry over the shared settings and drops the list', () => {
			const scoped = scopeProjectToRepository(twoRepositoryRecord(), 'acme/second');

			expect(scoped).toMatchObject({
				id: 'multi',
				repo: 'acme/second',
				baseBranch: 'develop',
				branchPrefix: 'task-',
			});
			// The whole point of the scoped shape: nothing downstream can reach another
			// repository, because a scoped config carries no list at all.
			expect(scoped).not.toHaveProperty('repositories');
		});

		it('scopes to the default entry when no repository is named', () => {
			expect(scopeProjectToRepository(twoRepositoryRecord()).repo).toBe('acme/first');
		});

		// Issue #727: a project has one SCM provider and every repository it owns lives on
		// it, so every entry scopes to the project's own `scm` — including one whose
		// persisted jsonb still carries a pre-#727 override, which nothing reads.
		it('resolves scm from the project alone, for every entry', () => {
			const record = twoRepositoryRecord();
			expect(scopeProjectToRepository(record, 'acme/first').scm).toBe('github');
			expect(scopeProjectToRepository(record, 'acme/second').scm).toBe('github');

			const withStaleOverride = {
				...record,
				repositories: record.repositories.map((entry) => ({ ...entry, scm: 'gitlab' })),
			};
			expect(scopeProjectToRepository(withStaleOverride, 'acme/second').scm).toBe('github');
		});

		// "States no provider" is a distinct case `requireProjectSCMProvider` reports on,
		// so an unstated provider must stay an *absent* key rather than an explicit
		// `undefined` (the same care the DB read takes for a NULL `scm_type`).
		it('leaves scm absent when the project states none', () => {
			const record = createMockProjectRecord({ id: 'unstated' });
			const scoped = scopeProjectToRepository(record);
			expect(scoped.scm).toBeUndefined();
			expect(Object.hasOwn(scoped, 'scm')).toBe(false);
		});

		// Issue #1066: merge automation is the repository's own, so scoping carries the
		// named entry's value — and keeps the key absent when that entry states none.
		it("carries the named entry's own autoMerge, absent when the entry states none", () => {
			const withAutoMerge: ProjectRecord = {
				...twoRepositoryRecord(),
				repositories: [
					{ repo: 'acme/first', baseBranch: 'main', branchPrefix: 'issue-', autoMerge: true },
					{ repo: 'acme/second', baseBranch: 'develop', branchPrefix: 'task-' },
				],
			};
			expect(scopeProjectToRepository(withAutoMerge, 'acme/first').autoMerge).toBe(true);
			expect(
				Object.hasOwn(scopeProjectToRepository(withAutoMerge, 'acme/second'), 'autoMerge'),
			).toBe(false);
		});

		// Issue #1109: so are Review's check policy and wait.
		it("carries the named entry's own Review check policy and wait, absent when unstated", () => {
			const withChecks: ProjectRecord = {
				...twoRepositoryRecord(),
				repositories: [
					{
						repo: 'acme/first',
						baseBranch: 'main',
						branchPrefix: 'issue-',
						reviewChecks: 'if-present',
						reviewChecksWaitMinutes: 30,
					},
					{ repo: 'acme/second', baseBranch: 'develop', branchPrefix: 'task-' },
				],
			};
			expect(scopeProjectToRepository(withChecks, 'acme/first')).toMatchObject({
				reviewChecks: 'if-present',
				reviewChecksWaitMinutes: 30,
			});
			const second = scopeProjectToRepository(withChecks, 'acme/second');
			expect(Object.hasOwn(second, 'reviewChecks')).toBe(false);
			expect(Object.hasOwn(second, 'reviewChecksWaitMinutes')).toBe(false);
		});

		// Issue #1185: and so is the WIP limit.
		it("carries the named entry's own WIP limit, absent when unstated", () => {
			const withLimit: ProjectRecord = {
				...twoRepositoryRecord(),
				repositories: [
					{ repo: 'acme/first', baseBranch: 'main', branchPrefix: 'issue-', wipLimit: 2 },
					{ repo: 'acme/second', baseBranch: 'develop', branchPrefix: 'task-' },
				],
			};
			expect(scopeProjectToRepository(withLimit, 'acme/first').wipLimit).toBe(2);
			expect(Object.hasOwn(scopeProjectToRepository(withLimit, 'acme/second'), 'wipLimit')).toBe(
				false,
			);
		});

		// Issue #1484: and so is the worktree cleanup command — the script it names
		// lives in that repository's own code.
		it("carries the named entry's own worktree cleanup command, absent when unstated", () => {
			const withCleanup: ProjectRecord = {
				...twoRepositoryRecord(),
				repositories: [
					{
						repo: 'acme/first',
						baseBranch: 'main',
						branchPrefix: 'issue-',
						worktreeCleanupCommand: 'npm run test:db:down',
					},
					{ repo: 'acme/second', baseBranch: 'develop', branchPrefix: 'task-' },
				],
			};
			expect(scopeProjectToRepository(withCleanup, 'acme/first').worktreeCleanupCommand).toBe(
				'npm run test:db:down',
			);
			expect(
				Object.hasOwn(
					scopeProjectToRepository(withCleanup, 'acme/second'),
					'worktreeCleanupCommand',
				),
			).toBe(false);
		});

		it('throws rather than falling back when the repository is not the project’s', () => {
			expect(() => scopeProjectToRepository(twoRepositoryRecord(), 'acme/third')).toThrow();
		});
	});
});

describe('resolveWipLimit (issue #1185)', () => {
	it('reads the entry’s own limit', () => {
		expect(resolveWipLimit({ wipLimit: 4 })).toBe(4);
	});

	it('defaults an entry stating none to 1', () => {
		expect(resolveWipLimit({})).toBe(1);
	});
});
