import { beforeEach, describe, expect, it, vi } from 'vitest';

// The plan, split, and scope files are read via node:fs; presence + contents are
// controlled per test, keyed on the filename so the files are independent.
let planExists: boolean;
let planContents: string;
let splitExists: boolean;
let splitContents: string;
let scopeExists: boolean;
let scopeContents: string;
function fsFor(path: unknown): { exists: boolean; contents: string } {
	const p = String(path);
	if (p.endsWith('proposed_split.json')) return { exists: splitExists, contents: splitContents };
	if (p.endsWith('proposed_scope.json')) return { exists: scopeExists, contents: scopeContents };
	return { exists: planExists, contents: planContents };
}
/** Writes go back through the same keying, so the verification pass (issue #818) can edit in place. */
function setFsFor(path: unknown, contents: string): void {
	const p = String(path);
	if (p.endsWith('proposed_split.json')) {
		splitExists = true;
		splitContents = contents;
	} else if (p.endsWith('proposed_scope.json')) {
		scopeExists = true;
		scopeContents = contents;
	} else {
		planExists = true;
		planContents = contents;
	}
}
function removeFsFor(path: unknown): void {
	const p = String(path);
	if (p.endsWith('proposed_split.json')) splitExists = false;
	else if (p.endsWith('proposed_scope.json')) scopeExists = false;
	else planExists = false;
}
vi.mock('node:fs', () => ({
	existsSync: (path: unknown) => fsFor(path).exists,
	readFileSync: (path: unknown) => fsFor(path).contents,
	writeFileSync: (path: unknown, data: unknown) => setFsFor(path, String(data)),
	unlinkSync: (path: unknown) => removeFsFor(path),
}));

import type { AgentCliResult, RunAgentCliOptions } from '@/harness/agent-cli.js';
import {
	buildPlanningPrompt,
	MAX_SPLIT_CHILDREN,
	PLANNED_LABEL,
	PREPLAN_COMMENT_MARKER_PREFIX,
	PROPOSED_PLAN_FILENAME,
	PROPOSED_SCOPE_FILENAME,
	PROPOSED_SPLIT_FILENAME,
	planCommentBody,
	preplanCommentBody,
	preplanCommentMarker,
	runPlanningPhase,
	SPLIT_CHILD_LABEL,
	splitChildCommentBody,
	splitChildMarker,
} from '@/pipeline/planning.js';
import {
	buildPreplanContract,
	embedPreplanMarker,
	evaluatePreplan,
	isPreplanSkip,
} from '@/pipeline/preplan.js';
import {
	appendPlanVerifiedNote,
	PLAN_VERIFIED_NOTE,
} from '@/pipeline/prompts/plan-verification.js';
import { parseSplitTitle } from '@/pipeline/split-naming.js';
import type {
	UpdateWorkItemPatch,
	WorkItem,
	WorkItemBlocker,
	WorkItemDependent,
} from '@/pm/types.js';
import { isSwarmGeneratedBody } from '@/scm/swarm-origin.js';
import type { GitWorktreeManager, WorktreeHandle } from '@/worker/git-worktree-manager.js';
import {
	createMockProjectConfig,
	createMockProjectRepositoryPair,
	createMockWorkItem,
} from '../../helpers/factories.js';

/**
 * Build a split-child work item whose issue body carries a valid preplanned
 * marker (matching url + description hash) for the given plan. `overrides`
 * tweaks the item after the marker is embedded — e.g. to break the url binding
 * or drop the split-child label for the fallback tests.
 */
function preplannedChild(
	plan: string,
	humanDescription = 'The UI slice, self-contained.',
	overrides: Partial<WorkItem> = {},
): WorkItem {
	const url = 'https://github.com/o/r/issues/42';
	const contract = buildPreplanContract({
		splitId: 'split-abc',
		childIndex: 0,
		parentUrl: 'https://github.com/o/r/issues/18',
		itemUrl: url,
		humanDescription,
		plan,
		generatedAt: '2026-07-14T00:00:00.000Z',
	});
	return createMockWorkItem({
		id: 'PVTI_child',
		title: 'A spawned task',
		url,
		description: embedPreplanMarker(humanDescription, contract),
		labels: [{ id: SPLIT_CHILD_LABEL, name: SPLIT_CHILD_LABEL }],
		...overrides,
	});
}

/**
 * Decode the plan back out of an embedded marker by running it through the same
 * evaluatePreplan path a child would — `itemUrl` is the created sibling's url
 * (the createWorkItem mock uses the title as the url).
 */
function planFromMarker(description: string, itemUrl: string): string | undefined {
	const decision = evaluatePreplan(
		createMockWorkItem({
			url: itemUrl,
			description,
			labels: [{ id: SPLIT_CHILD_LABEL, name: SPLIT_CHILD_LABEL }],
		}),
	);
	return isPreplanSkip(decision) ? decision.contract.plan : undefined;
}

const WORKTREE_PATH = '/Users/dev/swarm/swarm/.swarm-workspaces/task-18';

/**
 * The shared task name the split fixtures below declare, and the board title SWARM
 * writes for one of their phases (issue #594) — every card of a split is titled
 * `<shared name> <phase>/<total>: <phase-specific task>`.
 */
const SHARED_NAME = 'Big task';
const splitTitle = (phase: number, totalPhases: number, task: string) =>
	`${SHARED_NAME} ${phase}/${totalPhases}: ${task}`;

function agentResult(overrides: Partial<AgentCliResult> = {}): AgentCliResult {
	return {
		cli: 'claude',
		exitCode: 0,
		signal: null,
		stdout: '',
		stderr: '',
		durationMs: 42,
		timedOut: false,
		aborted: false,
		outputTruncated: false,
		...overrides,
	};
}

function makeDeps() {
	const handle: WorktreeHandle = {
		taskId: '18',
		path: WORKTREE_PATH,
		branch: 'main',
		detached: true,
	};
	const worktrees = {
		provision: vi.fn(async () => handle),
		worktreePath: vi.fn(() => handle.path),
		reuse: vi.fn(async () => handle),
		cleanup: vi.fn(async () => {}),
	};
	const pm = {
		type: 'github-projects' as const,
		getWorkItem: vi.fn(),
		listWorkItems: vi.fn(),
		findWorkItemByUrlSuffix: vi.fn<(urlSuffix: string) => Promise<WorkItem | undefined>>(
			async () => undefined,
		),
		findWorkItemForArtifact: vi.fn(async () => undefined),
		findWorkItemByDescriptionMarker: vi.fn<
			(marker: string, repository?: string) => Promise<WorkItem | undefined>
		>(async () => undefined),
		addComment: vi.fn<(id: string, text: string) => Promise<string>>(async () => 'comment-1'),
		findComment: vi.fn<(id: string, marker: string) => Promise<string | undefined>>(
			async () => undefined,
		),
		moveWorkItem: vi.fn(async () => {}),
		closeWorkItem: vi.fn(async () => {}),
		createWorkItem: vi.fn(async (input) => {
			// Key the fake id/url on the phase-specific half of the title, so a card
			// stays addressable as `PVTI_Second slice` now that SWARM prefixes every
			// split title with the split's shared name (issue #594).
			const { task } = parseSplitTitle(input.title);
			return createMockWorkItem({ id: `PVTI_${task}`, title: input.title, url: task });
		}),
		updateWorkItem: vi.fn<(id: string, patch: UpdateWorkItemPatch) => Promise<void>>(
			async () => {},
		),
		addLabel: vi.fn<(id: string, name: string) => Promise<void>>(async () => {}),
		supportsDependencies: true,
		supportsAssignees: true,
		listBlockers: vi.fn<(id: string) => Promise<WorkItemBlocker[]>>(async () => []),
		listDependents: vi.fn<(id: string) => Promise<WorkItemDependent[]>>(async () => []),
		addBlockedBy: vi.fn<(id: string, blockerId: string) => Promise<void>>(async () => {}),
		resolveItemRepository: vi.fn(async () => ({ status: 'unrouted' }) as const),
	};
	return {
		project: createMockProjectConfig(),
		workItem: createMockWorkItem({ id: 'PVTI_item18', title: 'Add planning phase' }),
		taskId: '18',
		pm,
		worktrees: worktrees as unknown as GitWorktreeManager,
		runAgent: vi.fn<(opts: RunAgentCliOptions) => Promise<AgentCliResult>>(async () =>
			agentResult(),
		),
		graft: vi.fn(() => []),
	};
}

/**
 * The body of a comment posted on split child `itemId` — its published preplan
 * comment when `preplan` is true (issue #431), else its split-explanation comment.
 * A fully prepared child receives exactly those two, told apart by the preplan
 * comment's own idempotency marker.
 */
function childComment(
	deps: ReturnType<typeof makeDeps>,
	itemId: string,
	preplan: boolean,
): string | undefined {
	return deps.pm.addComment.mock.calls.find(
		(call) => call[0] === itemId && call[1].includes(PREPLAN_COMMENT_MARKER_PREFIX) === preplan,
	)?.[1];
}

describe('runPlanningPhase', () => {
	beforeEach(() => {
		planExists = true;
		planContents =
			'## Scope gate\n- Why this is one task: cohesive change\n- Affected areas / files: planning.ts\n- Explicitly out of scope: none\n\n# Plan\n\n1. Do the thing.';
		// No split by default — most tests exercise the single-task path.
		splitExists = false;
		splitContents = '';
		// A valid, within-budget scope gate by default — autoSplit is on by default,
		// so the guard reads this on every agent-path run (issue #268).
		scopeExists = true;
		scopeContents = JSON.stringify({
			whyOneTask: 'One cohesive lifecycle change plus its tests.',
			independentConcerns: ['the planning phase'],
			affectedAreas: ['src/pipeline/planning.ts'],
			outOfScope: ['unrelated dashboard work'],
		});
	});

	// The dependency gate Planning has run since issue #889 — the same shared gate
	// Implementation has run since #330. Planning reads the tree at the run's base
	// branch, so a plan written while the prerequisite's PR is unmerged is stale the
	// moment it is published.
	describe('dependency gate (issue #889)', () => {
		const OPEN_BLOCKER: WorkItemBlocker = {
			reference: '#319',
			url: 'https://github.com/o/r/issues/319',
			title: 'Session auth',
			open: true,
			source: 'dependency',
		};

		it('defers (throws DependencyBlockedError) when the item is blocked by an open recorded prerequisite', async () => {
			const deps = makeDeps();
			deps.pm.listBlockers.mockResolvedValueOnce([OPEN_BLOCKER]);

			await expect(runPlanningPhase(deps)).rejects.toMatchObject({
				name: 'DependencyBlockedError',
			});

			// Nothing was started: no worktree, no graft, no agent, and no board write of
			// any kind — so the deferral spends zero model tokens and leaves no trace.
			expect(deps.worktrees.provision).not.toHaveBeenCalled();
			expect(deps.worktrees.reuse).not.toHaveBeenCalled();
			expect(deps.graft).not.toHaveBeenCalled();
			expect(deps.runAgent).not.toHaveBeenCalled();
			expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
			expect(deps.pm.addComment).not.toHaveBeenCalled();
			expect(deps.pm.addLabel).not.toHaveBeenCalled();
		});

		it('plans normally when the recorded prerequisite is closed (its implementation merged)', async () => {
			const deps = makeDeps();
			deps.pm.listBlockers.mockResolvedValueOnce([{ ...OPEN_BLOCKER, open: false }]);

			await expect(runPlanningPhase(deps)).resolves.toBeDefined();
			expect(deps.runAgent).toHaveBeenCalledTimes(1);
		});

		it('does not defer on a prose-only prerequisite, but surfaces it once on the item (issue #643)', async () => {
			const deps = makeDeps();
			deps.pm.listBlockers.mockResolvedValueOnce([{ ...OPEN_BLOCKER, source: 'mention' }]);

			await expect(runPlanningPhase(deps)).resolves.toBeDefined();
			expect(deps.runAgent).toHaveBeenCalledTimes(1);

			// The advisory notice is posted alongside the plan comment, not instead of it.
			const advisory = deps.pm.addComment.mock.calls.find(([, body]) =>
				body.includes('Possible unrecorded prerequisite'),
			);
			expect(advisory?.[0]).toBe('PVTI_item18');
			expect(advisory?.[1]).toContain('#319');
		});

		it('does not re-post the prose notice when one is already on the item', async () => {
			const deps = makeDeps();
			deps.pm.listBlockers.mockResolvedValueOnce([{ ...OPEN_BLOCKER, source: 'mention' }]);
			// The advisory marker resolves; the plan-delivery marker does not (no runId here).
			deps.pm.findComment.mockResolvedValueOnce('existing-advisory');

			await expect(runPlanningPhase(deps)).resolves.toBeDefined();
			expect(
				deps.pm.addComment.mock.calls.filter(([, body]) =>
					body.includes('Possible unrecorded prerequisite'),
				),
			).toHaveLength(0);
		});

		it('does not defer on a blocker this item itself natively blocks (issue #639)', async () => {
			const deps = makeDeps();
			deps.pm.listBlockers.mockResolvedValueOnce([OPEN_BLOCKER]);
			deps.pm.listDependents.mockResolvedValueOnce([
				{
					reference: OPEN_BLOCKER.reference,
					url: OPEN_BLOCKER.url,
					title: OPEN_BLOCKER.title,
					open: true,
				},
			]);

			await expect(runPlanningPhase(deps)).resolves.toBeDefined();
			expect(deps.runAgent).toHaveBeenCalledTimes(1);
		});

		it('gates on nothing for a provider that cannot model dependencies', async () => {
			const deps = makeDeps();
			deps.pm.supportsDependencies = false;
			deps.pm.listBlockers.mockResolvedValueOnce([OPEN_BLOCKER]);

			await expect(runPlanningPhase(deps)).resolves.toBeDefined();
			expect(deps.pm.listBlockers).not.toHaveBeenCalled();
			expect(deps.runAgent).toHaveBeenCalledTimes(1);
		});

		// The one deliberate exception: a preplanned split child replays the plan its
		// parent's Planning run already wrote and published, and every split child is
		// natively blocked by its predecessors — so gating it would defer, and finally
		// fail, the dispatch that re-applies a `planned` label whose write failed.
		it('publishes a preplanned split child’s plan rather than deferring it', async () => {
			const deps = makeDeps();
			deps.workItem = preplannedChild('# Reused plan\n\nImplement the UI slice.');
			deps.pm.listBlockers.mockResolvedValueOnce([OPEN_BLOCKER]);

			const result = await runPlanningPhase(deps);

			expect(result).toMatchObject({ preplanned: true });
			expect(deps.pm.listBlockers).not.toHaveBeenCalled();
			expect(deps.runAgent).not.toHaveBeenCalled();
			expect(deps.pm.addComment.mock.calls[0][1]).toContain('Implement the UI slice.');
			expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_child', 'planned');
		});
	});

	it('provisions a detached worktree, runs the planning agent, posts the plan, and leaves the item in Planning by default (autoAdvance off)', async () => {
		const deps = makeDeps();
		const result = await runPlanningPhase(deps);

		// Read-only checkout: detached, so no task branch is created/held.
		expect(deps.worktrees.provision).toHaveBeenCalledWith('18', { detach: true });

		// The planning agent is run with the worktree as CWD and the planning
		// prompt. Defaults to Claude Code (see DEFAULT_PLANNING_CLI's comment) —
		// not Antigravity per PROJECT.md §5.1 — until Antigravity's setup path exists.
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.cli).toBe('claude');
		expect(runArgs.cwd).toBe(WORKTREE_PATH);
		expect(runArgs.args?.[0]).toContain('Add planning phase');

		// Env is grafted into the worktree before the agent runs.
		expect(deps.graft).toHaveBeenCalledWith(deps.project.repoRoot, WORKTREE_PATH);

		// The plan is posted on the linked item; the item itself stays in Planning —
		// `autoAdvance` is unset, which defaults to false, so a human moves it
		// to ToDo themselves after reviewing.
		expect(deps.pm.addComment).toHaveBeenCalledTimes(1);
		expect(deps.pm.addComment.mock.calls[0][0]).toBe('PVTI_item18');
		expect(deps.pm.addComment.mock.calls[0][1]).toContain('Do the thing.');
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();

		// The item is marked `planned` on successful completion (issue #384),
		// after the plan comment is posted, and independently of the
		// board-Status move autoAdvance is off here.
		expect(deps.pm.addLabel).toHaveBeenCalledTimes(1);
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', 'planned');
		expect(deps.pm.addLabel.mock.invocationCallOrder[0]).toBeGreaterThan(
			deps.pm.addComment.mock.invocationCallOrder[0],
		);

		// Worktree is always cleaned up.
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');

		expect(result).toMatchObject({
			commentId: 'comment-1',
			plan: '## Scope gate\n- Why this is one task: cohesive change\n- Affected areas / files: planning.ts\n- Explicitly out of scope: none\n\n# Plan\n\n1. Do the thing.',
			movedTo: undefined,
			planningScope: {
				whyOneTask: 'One cohesive lifecycle change plus its tests.',
				independentConcerns: ['the planning phase'],
			},
		});
	});

	it('moves the item to todo when autoAdvance is on', async () => {
		const deps = makeDeps();
		const result = await runPlanningPhase({ ...deps, autoAdvance: true });

		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item18', 'todo');
		expect(result).toMatchObject({ movedTo: 'todo' });
		// The label is applied regardless of whether autoAdvance moves the Status.
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', 'planned');
	});

	it('splits a large task: marks each sibling before moving it to Planning, and re-scopes the original', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			mainTask: { title: 'First slice', description: 'Just the API' },
			subTasks: [
				{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
				{ title: 'Third slice', description: 'The docs', plan: '# Docs plan\n\n1. Write it.' },
			],
		});
		const deps = makeDeps();
		const result = await runPlanningPhase({ ...deps, autoAdvance: true });

		// Original re-scoped and renamed into the smaller first task — phase 1 of the
		// split's shared name, the same convention its children get (issue #594).
		expect(deps.pm.updateWorkItem).toHaveBeenCalledWith('PVTI_item18', {
			title: splitTitle(1, 3, 'First slice'),
			description: 'Just the API',
		});

		// Two siblings are first created in Backlog with the split-child label and
		// human description, so the marker can be embedded before Planning is observed.
		expect(deps.pm.createWorkItem).toHaveBeenCalledTimes(2);
		for (const call of deps.pm.createWorkItem.mock.calls) {
			expect(call[0]).toMatchObject({
				status: 'backlog',
				labels: ['swarm', SPLIT_CHILD_LABEL],
			});
		}
		expect(deps.pm.createWorkItem.mock.calls.map((c) => c[0].title)).toEqual([
			splitTitle(2, 3, 'Second slice'),
			splitTitle(3, 3, 'Third slice'),
		]);

		// Each sibling's body is updated to embed its parent-written plan as a
		// preplanned marker, so its own Planning run reuses it (issue #178). The
		// payload is base64 (see embedPreplanMarker), so assert the plan round-trips
		// back out via evaluatePreplan rather than looking for it as literal text.
		const secondMarker = deps.pm.updateWorkItem.mock.calls.find(
			(c) => c[0] === 'PVTI_Second slice',
		)?.[1];
		expect(secondMarker?.description).toContain('swarm-preplan:v1');
		expect(secondMarker?.description).toContain('The UI'); // human description preserved
		expect(planFromMarker(secondMarker?.description ?? '', 'Second slice')).toBe(
			'# UI plan\n\n1. Build it.',
		);
		const thirdMarker = deps.pm.updateWorkItem.mock.calls.find(
			(c) => c[0] === 'PVTI_Third slice',
		)?.[1];
		expect(planFromMarker(thirdMarker?.description ?? '', 'Third slice')).toBe(
			'# Docs plan\n\n1. Write it.',
		);

		// Each child enters Planning only after its marker was written and it was
		// labeled `planned` (issues #426, #436, #737) — planned by construction, and
		// carrying the label its own Planning dispatch is gated on before the move that
		// would dispatch it.
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Second slice', 'planning');
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Third slice', 'planning');
		const secondMarkerOrder = deps.pm.updateWorkItem.mock.invocationCallOrder[1];
		const secondPlanningOrder = deps.pm.moveWorkItem.mock.invocationCallOrder[0];
		expect(secondMarkerOrder).toBeLessThan(secondPlanningOrder);

		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Second slice', PLANNED_LABEL);
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Third slice', PLANNED_LABEL);

		// Each sibling gets an explanatory comment and its published preplan (issue
		// #431), plus the original's plan comment.
		const commentTargets = deps.pm.addComment.mock.calls.map((c) => c[0]);
		expect(commentTargets).toContain('PVTI_Second slice');
		expect(commentTargets).toContain('PVTI_Third slice');
		const secondComment = childComment(deps, 'PVTI_Second slice', false);
		// Phase 2 of 3, blocked by phase 1 (the re-scoped original) and no one else.
		expect(secondComment).toMatch(/Phase 2 of 3 — split from a larger task/);
		expect(secondComment).toMatch(/Blocked by/);
		expect(secondComment).toContain(`Phase 1: ${splitTitle(1, 3, 'First slice')}`);
		expect(secondComment).not.toContain('Phase 2: ');
		// `autoAdvance` is on here, so the child's final column is ToDo and its note
		// says so rather than telling the operator to move it themselves (issue #911).
		expect(secondComment).toContain('moved it to **ToDo**');
		expect(secondComment).not.toContain('placed it in **Planning**');

		const thirdComment = childComment(deps, 'PVTI_Third slice', false);
		// Phase 3 of 3, blocked by BOTH earlier phases: this fixture declares no
		// `dependsOn`, so every earlier phase is the conservative answer (issue #1176).
		expect(thirdComment).toMatch(/Phase 3 of 3 — split from a larger task/);
		expect(thirdComment).toContain(`Phase 1: ${splitTitle(1, 3, 'First slice')}`);
		expect(thirdComment).toContain(`Phase 2: ${splitTitle(2, 3, 'Second slice')}`);

		// Guard 2 (issue #330): native blocked-by. With no `dependsOn` declared, phase N
		// falls back to every earlier phase. Phase 2 ← [phase 1]; phase 3 ← [phase 1, phase 2].
		const blockedByPairs = deps.pm.addBlockedBy.mock.calls.map(([id, blockerId]) => [
			id,
			blockerId,
		]);
		expect(blockedByPairs).toEqual([
			['PVTI_Second slice', 'PVTI_item18'],
			['PVTI_Third slice', 'PVTI_item18'],
			['PVTI_Third slice', 'PVTI_Second slice'],
		]);

		// The first task still auto-advances (autoAdvance on, not a split-child) — and
		// so does every child the split prepared, which is the whole of issue #911:
		// the `planned` label that saves each child a Planning run is also what leaves
		// it parked in Planning with nothing able to dispatch it.
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item18', 'todo');
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Second slice', 'todo');
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Third slice', 'todo');
		// Per child, the ToDo move comes *after* its blocked-by edges: this is the
		// status the Implementation dispatch keys on, and the gate that defers it reads
		// the card's recorded blockers, so advancing first is how phase 3 starts ahead
		// of phase 1.
		const callOrder = (mockFn: { mock: { calls: unknown[][]; invocationCallOrder: number[] } }) =>
			mockFn.mock.calls.map((call, i) => ({
				call,
				order: mockFn.mock.invocationCallOrder[i],
			}));
		for (const childId of ['PVTI_Second slice', 'PVTI_Third slice']) {
			const lastEdge = Math.max(
				...callOrder(deps.pm.addBlockedBy)
					.filter(({ call }) => call[0] === childId)
					.map(({ order }) => order),
			);
			const advance = callOrder(deps.pm.moveWorkItem).find(
				({ call }) => call[0] === childId && call[1] === 'todo',
			)?.order;
			expect(advance).toBeGreaterThan(lastEdge);
		}
		expect(result.split).toEqual({
			subTaskItemIds: ['PVTI_Second slice', 'PVTI_Third slice'],
			mainTaskUpdated: true,
		});
		// Reported up so the worker self-enqueues each child's next phase: the move is
		// SWARM's own, so its board webhook is dropped by loop prevention.
		expect(result.advancedItemIds).toEqual(['PVTI_Second slice', 'PVTI_Third slice']);
	});

	describe('records only the dependencies the planner declared (issue #1176)', () => {
		const blockedByPairs = (deps: ReturnType<typeof makeDeps>) =>
			deps.pm.addBlockedBy.mock.calls.map(([id, blockerId]) => [id, blockerId]);

		beforeEach(() => {
			splitExists = true;
			splitContents = JSON.stringify({
				sharedName: SHARED_NAME,
				mainTask: { title: 'First slice', description: 'Just the API' },
				subTasks: [
					{ title: 'Docs slice', description: 'Docs only', plan: '# Docs', dependsOn: [] },
					{ title: 'UI slice', description: 'Uses the API', plan: '# UI', dependsOn: [1] },
					{
						title: 'Wiring slice',
						description: 'Joins API and docs',
						plan: '# Wiring',
						dependsOn: [2, 1, 2],
					},
				],
			});
		});

		it('blocks each child on exactly its declared earlier phases, deduplicated', async () => {
			const deps = makeDeps();
			await runPlanningPhase(deps);

			// Phase 2 is independent (no edge at all); phase 3 needs phase 1 only; phase 4
			// needs phases 1 and 2, each once, and never the phase 3 it did not name.
			expect(blockedByPairs(deps)).toEqual([
				['PVTI_UI slice', 'PVTI_item18'],
				['PVTI_Wiring slice', 'PVTI_item18'],
				['PVTI_Wiring slice', 'PVTI_Docs slice'],
			]);
		});

		it('names only the real blockers in each note, by their own phase numbers', async () => {
			const deps = makeDeps();
			await runPlanningPhase(deps);

			const wiringNote = childComment(deps, 'PVTI_Wiring slice', false);
			expect(wiringNote).toContain('**Blocked by**');
			expect(wiringNote).toContain(`- Phase 1: ${splitTitle(1, 4, 'First slice')}`);
			expect(wiringNote).toContain(`- Phase 2: ${splitTitle(2, 4, 'Docs slice')}`);
			expect(wiringNote).not.toContain('- Phase 3: ');
			expect(wiringNote).not.toContain('in order');

			const uiNote = childComment(deps, 'PVTI_UI slice', false);
			expect(uiNote).toContain(`- Phase 1: ${splitTitle(1, 4, 'First slice')}`);
			expect(uiNote).not.toContain('- Phase 2: ');
		});

		it('tells an independent child it is not blocked and may run in parallel', async () => {
			const deps = makeDeps();
			await runPlanningPhase({ ...deps, autoAdvance: true });

			const docsNote = childComment(deps, 'PVTI_Docs slice', false);
			expect(docsNote).toMatch(/Phase 2 of 4 — split from a larger task/);
			expect(docsNote).not.toContain('**Blocked by**');
			expect(docsNote).toContain('**Not blocked**');
			expect(docsNote).toContain('in parallel');
			expect(docsNote).not.toContain('stays blocked until the phases');
			// Advanced like any prepared child, and nothing defers it.
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Docs slice', 'todo');
		});

		it('rejects a child depending on its own or a later phase before any board write', async () => {
			splitContents = JSON.stringify({
				subTasks: [
					{ title: 'Second slice', description: 'D', plan: '# P', dependsOn: [3] },
					{ title: 'Third slice', description: 'D', plan: '# P', dependsOn: [3] },
				],
			});
			const deps = makeDeps();
			await expect(runPlanningPhase(deps)).rejects.toThrow(
				/Phase 2 may depend only on earlier phases \(1–1\), not on phase 3/,
			);
			expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
			expect(deps.pm.addBlockedBy).not.toHaveBeenCalled();
		});
	});

	it('leaves every split child where it is when autoAdvance is off (issue #911)', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [
				{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
			],
		});
		const deps = makeDeps();
		const result = await runPlanningPhase(deps);

		// The advance is the auto-advance policy's decision, not the split's: with it
		// off the children stay in Planning exactly as the source task stays put.
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Second slice', 'planning');
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Second slice', 'todo');
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_item18', 'todo');
		expect(result.advancedItemIds).toBeUndefined();
		expect(childComment(deps, 'PVTI_Second slice', false)).toContain('placed it in **Planning**');
	});

	it('keeps the split going and reports Planning honestly when a child’s ToDo move fails', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [
				{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
				{ title: 'Third slice', description: 'The docs', plan: '# Docs plan\n\n1. Write it.' },
			],
		});
		const deps = makeDeps();
		// Best-effort, like the label and the blocked-by links: one child's refused
		// advance must not fail an otherwise-complete parent run, nor stop the next
		// child from advancing.
		deps.pm.moveWorkItem = vi.fn<(id: string, status: string) => Promise<void>>(
			async (id, status) => {
				if (id === 'PVTI_Second slice' && status === 'todo') {
					throw new Error('board rejected the move');
				}
			},
		);
		const result = await runPlanningPhase({ ...deps, autoAdvance: true });

		// The child stays where a run with autoAdvance off would have left it, and its
		// note says Planning rather than claiming a ToDo it never reached (issue #431).
		const secondComment = childComment(deps, 'PVTI_Second slice', false);
		expect(secondComment).toContain('placed it in **Planning**');
		expect(secondComment).not.toContain('moved it to **ToDo**');
		expect(result.advancedItemIds).toEqual(['PVTI_Third slice']);
		expect(result.split).toMatchObject({
			subTaskItemIds: ['PVTI_Second slice', 'PVTI_Third slice'],
		});
	});

	it('labels split children with the project-configured automation label (issue #131)', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Do it.' }],
		});
		const deps = makeDeps();
		deps.project = createMockProjectConfig({ pipeline: { automationLabel: 'automate' } });

		await runPlanningPhase(deps);

		// Without this the sibling SWARM just created would be gated out of SWARM's
		// own pipeline by the very label the project configured. The parent's own
		// labels come along too (issue #594), whatever this project gates on.
		expect(deps.pm.createWorkItem).toHaveBeenCalledWith(
			expect.objectContaining({ labels: ['swarm', 'automate', SPLIT_CHILD_LABEL] }),
		);
	});

	it('gives every child the original task’s labels, deduplicated (issue #594)', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Do it.' }],
		});
		const deps = makeDeps();
		deps.workItem = createMockWorkItem({
			id: 'PVTI_item18',
			title: 'Add planning phase',
			labels: [
				{ id: 'LA_bug', name: 'bug' },
				{ id: 'LA_swarm', name: 'swarm' },
				// A lifecycle claim about the *parent* card that would be false the moment
				// it was copied onto a child.
				{ id: 'LA_planned', name: PLANNED_LABEL },
			],
		});

		await runPlanningPhase(deps);

		// The type label rides along so the phase still reads as a bug on the board,
		// the automation label is not duplicated, and `planned` is not inherited — it is
		// earned once the child really holds its plan (issue #436), and inheriting it
		// would leave a child whose preparation failed permanently un-plannable now that
		// the label is the Planning gate (issue #737).
		expect(deps.pm.createWorkItem).toHaveBeenCalledWith(
			expect.objectContaining({ labels: ['bug', 'swarm', SPLIT_CHILD_LABEL] }),
		);
	});

	it('labels a prepared split child `planned` before the Planning move (issues #426, #737)', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Do it.' }],
		});
		const deps = makeDeps();

		await runPlanningPhase(deps);

		// The label is a follow-up write, not a creation label (issue #436), so a
		// failed preparation can't leave it behind...
		expect(deps.pm.createWorkItem).toHaveBeenCalledWith(
			expect.objectContaining({ labels: ['swarm', SPLIT_CHILD_LABEL] }),
		);
		// ...but it lands after the marker write and *before* the Planning move, which
		// is the event `pm-status` dispatches on. Labelling after the move would race
		// every split child into the Planning dispatch the label exists to stop, which
		// is what "a split child still costs no Planning agent run" rules out.
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Second slice', PLANNED_LABEL);
		const markerCall = deps.pm.updateWorkItem.mock.calls.findIndex(
			(call) => call[0] === 'PVTI_Second slice',
		);
		const markerOrder = deps.pm.updateWorkItem.mock.invocationCallOrder[markerCall];
		const childLabelOrder = deps.pm.addLabel.mock.invocationCallOrder[0];
		const childPlanningOrder = deps.pm.moveWorkItem.mock.invocationCallOrder[0];
		expect(childLabelOrder).toBeGreaterThan(markerOrder);
		expect(childLabelOrder).toBeLessThan(childPlanningOrder);
	});

	it('keeps splitting when labeling a prepared split child `planned` throws (issue #436)', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [
				{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Do it.' },
				{ title: 'Third slice', description: 'The docs', plan: '# Docs plan\n\n1. Write it.' },
			],
		});
		const deps = makeDeps();
		// Still best-effort now that the label is load-bearing (issue #737): a refused
		// label must never abort the split mid-loop. What it costs is bounded — the
		// child moves to Planning unlabeled, that dispatch finds its still-valid preplan
		// marker, reuses the plan without spending an agent, and re-applies the label as
		// a hard step.
		deps.pm.addLabel = vi.fn<(id: string, name: string) => Promise<void>>(async (id) => {
			if (id === 'PVTI_Second slice') throw new Error('board rejected the label');
		});

		const result = await runPlanningPhase(deps);

		expect(result.split).toMatchObject({
			subTaskItemIds: ['PVTI_Second slice', 'PVTI_Third slice'],
		});
		// The refused child is still moved and still prepared; the next sibling is
		// labeled as usual.
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Second slice', 'planning');
		expect(childComment(deps, 'PVTI_Second slice', false)).toContain('placed it in **Planning**');
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Third slice', PLANNED_LABEL);
	});

	it('labels split children with only the inherited and split-child labels when the gate is disabled', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Do it.' }],
		});
		const deps = makeDeps();
		deps.project = createMockProjectConfig({ pipeline: { automationLabel: '' } });
		// An unlabeled parent, so nothing but the split-child label can appear: with the
		// gate disabled no automation label is added on top of what was inherited.
		deps.workItem = createMockWorkItem({
			id: 'PVTI_item18',
			title: 'Add planning phase',
			labels: [],
		});

		await runPlanningPhase(deps);

		expect(deps.pm.createWorkItem).toHaveBeenCalledWith(
			expect.objectContaining({ labels: [SPLIT_CHILD_LABEL] }),
		);
	});

	it('does not split when autoSplit is off, even if a split file exists', async () => {
		splitExists = true;
		splitContents = JSON.stringify({ subTasks: [{ title: 'X', description: 'Y' }] });
		const deps = makeDeps();
		const result = await runPlanningPhase({ ...deps, autoSplit: false });
		expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
		expect(deps.pm.updateWorkItem).not.toHaveBeenCalled();
		expect(result.split).toBeUndefined();
	});

	it('never auto-advances a split-child item even when autoAdvance is on', async () => {
		const deps = makeDeps();
		deps.workItem = createMockWorkItem({
			id: 'PVTI_child',
			title: 'A spawned task',
			labels: [{ id: SPLIT_CHILD_LABEL, name: SPLIT_CHILD_LABEL }],
		});
		await runPlanningPhase({ ...deps, autoAdvance: true });
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
	});

	it('still renames the original when the split omits mainTask, keeping its description (issue #594)', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			sharedName: SHARED_NAME,
			subTasks: [{ title: 'Only sibling', description: 'Z', plan: '# plan\n\nDo Z.' }],
		});
		const deps = makeDeps();
		const result = await runPlanningPhase(deps);
		// A split never leaves the original card generic while its children are named:
		// it becomes phase 1 of the same shared name. Its description is untouched —
		// the agent asked for no re-scope.
		expect(deps.pm.updateWorkItem).toHaveBeenCalledWith('PVTI_item18', {
			title: splitTitle(1, 2, 'Add planning phase'),
		});
		// The sibling's body is still updated to carry its preplanned marker.
		expect(deps.pm.updateWorkItem).toHaveBeenCalledWith(
			'PVTI_Only sibling',
			expect.objectContaining({ description: expect.stringContaining('swarm-preplan:v1') }),
		);
		expect(deps.pm.createWorkItem).toHaveBeenCalledWith(
			expect.objectContaining({ title: splitTitle(2, 2, 'Only sibling') }),
		);
		expect(deps.pm.createWorkItem).toHaveBeenCalledTimes(1);
		expect(result.split).toMatchObject({ mainTaskUpdated: true });
	});

	it('normalizes a phase-first response into the shared-name-first convention (issue #594)', async () => {
		splitExists = true;
		// The retired spelling the old prompt asked for, with no `sharedName` at all:
		// the board must still end up with cards a human can group at a glance.
		splitContents = JSON.stringify({
			mainTask: { title: 'Phase 1/2: The API', description: 'Just the API' },
			subTasks: [{ title: 'Phase 2/2: The UI', description: 'The UI', plan: '# plan\n\nDo it.' }],
		});
		const deps = makeDeps();
		await runPlanningPhase(deps);

		// The shared name is derived from the first task, so it names *this* split
		// rather than repeating the generic "Phase" every other split would carry.
		expect(deps.pm.updateWorkItem).toHaveBeenCalledWith('PVTI_item18', {
			title: 'The API 1/2: The API',
			description: 'Just the API',
		});
		expect(deps.pm.createWorkItem).toHaveBeenCalledWith(
			expect.objectContaining({ title: 'The API 2/2: The UI' }),
		);
	});

	it('treats an empty subTasks array as no split', async () => {
		splitExists = true;
		splitContents = JSON.stringify({ subTasks: [] });
		const deps = makeDeps();
		const result = await runPlanningPhase(deps);
		expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
		expect(result.split).toBeUndefined();
	});

	it('leaves an unsplit item’s title and labels exactly as they were (issue #594)', async () => {
		// The naming convention is a property of a *split*, not of Planning: a
		// right-sized item is renamed by nothing and gains no label but `planned`.
		const deps = makeDeps();
		await runPlanningPhase(deps);
		expect(deps.pm.updateWorkItem).not.toHaveBeenCalled();
		expect(deps.pm.addLabel.mock.calls).toEqual([['PVTI_item18', PLANNED_LABEL]]);
	});

	it('throws on a malformed split file rather than silently skipping the split', async () => {
		splitExists = true;
		splitContents = '{ not valid json';
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('leaves the sibling in Backlog when embedding its preplan marker throws', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			subTasks: [
				{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
			],
		});
		const deps = makeDeps();
		// The marker embed is a follow-up updateWorkItem carrying the marker in its
		// description; make only that call fail. The split itself (createWorkItem +
		// the split comment) must still succeed, but the child cannot safely enter
		// Planning without its marker.
		deps.pm.updateWorkItem = vi.fn<(id: string, patch: UpdateWorkItemPatch) => Promise<void>>(
			async (_id, patch) => {
				if (typeof patch.description === 'string' && patch.description.includes('swarm-preplan')) {
					throw new Error('board rejected the update');
				}
			},
		);
		const result = await runPlanningPhase({ ...deps, autoAdvance: true });

		expect(deps.pm.createWorkItem).toHaveBeenCalledTimes(1);
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Second slice', 'planning');
		const splitComment = childComment(deps, 'PVTI_Second slice', false);
		expect(splitComment).toContain('remains in **Backlog**');
		expect(splitComment).not.toContain('placed it in **Planning**');
		// The preplan comment is published before the marker write, so it really did
		// land here — the split comment reports that, while still being honest that
		// preparation did not finish (issue #431). It must not contradict that with a
		// "move it to ToDo" instruction: there is no saved plan to act on, and the move
		// would dispatch Implementation on a child that was never planned.
		const preplanComment = childComment(deps, 'PVTI_Second slice', true);
		expect(preplanComment).toContain('# UI plan');
		expect(preplanComment).not.toMatch(/move (the item|it) to \*\*ToDo\*\*/);
		expect(splitComment).toContain('**Preplan** comment');
		expect(result.split).toMatchObject({ subTaskItemIds: ['PVTI_Second slice'] });
		// Such a child is genuinely un-planned — its plan is lost with the unwritten
		// marker and a full Planning agent run still has to produce one — so it must
		// not be left labeled `planned` (issue #436). The parent's own run still is.
		expect(deps.pm.addLabel).not.toHaveBeenCalledWith('PVTI_Second slice', PLANNED_LABEL);
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', PLANNED_LABEL);
		// Failure mode 1 of 2 (issue #737): unlabeled means a move to Planning really
		// does dispatch a Planning agent run, which is what this child owes. The note
		// says exactly that, with no saved plan to point at.
		expect(splitComment).toContain('with no saved plan');
		expect(splitComment).toContain('run a Planning agent on it normally');
		// A child deliberately left in Backlog is never auto-advanced (issue #911):
		// it owes a full Planning run, and moving it to ToDo would dispatch
		// Implementation on a card that was never planned.
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Second slice', 'todo');
		expect(result.advancedItemIds).toBeUndefined();
	});

	it('posts a Backlog fallback comment when moving a prepared sibling to Planning throws', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			subTasks: [
				{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
			],
		});
		const deps = makeDeps();
		deps.pm.moveWorkItem = vi.fn<(id: string, status: string) => Promise<void>>(async (id) => {
			if (id === 'PVTI_Second slice') throw new Error('board rejected the move');
		});
		const result = await runPlanningPhase({ ...deps, autoAdvance: true });

		// The marker write precedes the move, so this branch really does leave a valid
		// embedded plan behind — the observable state the docs' "keeps its plan" claim
		// rests on (issue #436).
		expect(deps.pm.updateWorkItem).toHaveBeenCalledWith(
			'PVTI_Second slice',
			expect.objectContaining({ description: expect.stringContaining('swarm-preplan:v1') }),
		);
		const splitComment = childComment(deps, 'PVTI_Second slice', false);
		expect(splitComment).toContain('remains in **Backlog**');
		expect(splitComment).not.toContain('placed it in **Planning**');
		// The preplan was already published before the move failed, so saying so is
		// accurate — the honesty rule is about not claiming what didn't happen. The
		// published plan itself stays silent on what to do next; the split comment,
		// which knows preparation failed, is the one place that says it.
		const preplanComment = childComment(deps, 'PVTI_Second slice', true);
		expect(preplanComment).toContain('# UI plan');
		expect(preplanComment).not.toMatch(/move (the item|it) to \*\*ToDo\*\*/);
		expect(splitComment).toContain('**Preplan** comment');
		// Failure mode 2 of 2 (issue #737), and the half that changed: the label is
		// written before the move, so this child is stranded in Backlog *carrying*
		// `planned`. That is what makes "keeps its plan and must not be re-planned" true
		// under a label gate — before, such a card stayed unlabeled forever because the
		// thing suppressing its dispatch was the marker rather than a label.
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Second slice', PLANNED_LABEL);
		expect(splitComment).toContain('carrying the `planned` label');
		expect(splitComment).toContain('nothing will re-plan it');
		expect(splitComment).toContain('remove the `planned` label first');
		// Preparation never reached Planning, so auto-advance skips this child too
		// (issue #911) — there is no ToDo move to attempt from Backlog.
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Second slice', 'todo');
		expect(result.advancedItemIds).toBeUndefined();
	});

	it('short-circuits and labels a dispatched preplanned child whatever status its card is in', async () => {
		const deps = makeDeps();
		// A child carrying a valid marker while still sitting in Backlog — the state a
		// failed Planning move leaves behind. This pins the *phase*: the card's status
		// is not what the preplanned short-circuit keys on. Such a card is normally
		// labelled `planned` too, so `pm-status` never dispatches it at all (see
		// `tests/unit/triggers/handlers/pm-status.test.ts`); the unlabeled shape here is
		// the reachable one — a resumed run, or the swallowed label failure whose whole
		// recovery is this path reusing the plan and re-applying the label.
		deps.workItem = preplannedChild('# Reused plan\n\nImplement the UI slice.', undefined, {
			status: 'Backlog',
			labels: [{ id: SPLIT_CHILD_LABEL, name: SPLIT_CHILD_LABEL }],
		});

		const result = await runPlanningPhase({ ...deps });

		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_child', PLANNED_LABEL);
		expect(result).toMatchObject({ preplanned: true });
	});

	// Issue #431: the hidden `swarm-preplan:v1` marker is invisible in GitHub's
	// rendered issue, so each child also gets its complete plan as a normal comment.
	describe('published preplan comment', () => {
		beforeEach(() => {
			splitExists = true;
			splitContents = JSON.stringify({
				mainTask: { title: 'First slice', description: 'Just the API' },
				subTasks: [
					{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
					{ title: 'Third slice', description: 'The docs', plan: '# Docs plan\n\n1. Write it.' },
				],
			});
		});

		it("publishes each child's complete plan as a readable comment before its marker and Planning move", async () => {
			const deps = makeDeps();
			await runPlanningPhase({ ...deps, autoAdvance: true });

			const second = childComment(deps, 'PVTI_Second slice', true);
			expect(second).toContain('## 🗺️ Preplan — Phase 2 of 3');
			// The plan itself, verbatim and readable — not base64 inside an HTML comment.
			expect(second).toContain('# UI plan\n\n1. Build it.');
			expect(childComment(deps, 'PVTI_Third slice', true)).toContain('## 🗺️ Preplan — Phase 3 of 3');
			expect(childComment(deps, 'PVTI_Third slice', true)).toContain('# Docs plan\n\n1. Write it.');

			// Published before the marker is embedded and before the child leaves
			// Backlog: a failed publication must not leave a suppressing marker behind.
			const preplanPost = deps.pm.addComment.mock.invocationCallOrder[0];
			const markerWrite = deps.pm.updateWorkItem.mock.calls.findIndex(
				(call) => call[0] === 'PVTI_Second slice',
			);
			expect(preplanPost).toBeLessThan(
				deps.pm.updateWorkItem.mock.invocationCallOrder[markerWrite],
			);
			expect(preplanPost).toBeLessThan(deps.pm.moveWorkItem.mock.invocationCallOrder[0]);
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Second slice', 'planning');

			// The split comment points the operator at it.
			expect(childComment(deps, 'PVTI_Second slice', false)).toContain('**Preplan** comment');
		});

		it('posts no duplicate preplan comment when the same delivery is retried', async () => {
			const deps = makeDeps();
			// The reachable replay path: the prior attempt of THIS delivery already
			// posted the parent's plan comment, so the phase short-circuits on that
			// delivery marker and never re-runs the split. That, not a per-child
			// lookup, is what stops a second preplan comment — the children of a
			// re-run split are freshly created issues with no comments at all.
			deps.pm.findComment.mockImplementation(async (_id, marker) =>
				marker.includes('run-A') ? 'existing-comment' : undefined,
			);

			await runPlanningPhase({ ...deps, runId: 'run-A', autoAdvance: true });

			expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
			expect(deps.pm.addComment).not.toHaveBeenCalled();
			// No preplan-comment lookup is made at all — the guarantee lives upstream.
			expect(deps.pm.findComment).not.toHaveBeenCalledWith(
				expect.anything(),
				PREPLAN_COMMENT_MARKER_PREFIX,
			);
		});

		it('publishes the plan without a per-child lookup on a fresh split', async () => {
			const deps = makeDeps();
			await runPlanningPhase({ ...deps, autoAdvance: true });

			// Every child here was just created, so it cannot already carry a preplan
			// comment: the lookup could only ever miss, at the cost of a resolveItem +
			// a fully paginated listComments per child (issue #431 review).
			expect(deps.pm.findComment).not.toHaveBeenCalledWith(
				expect.anything(),
				PREPLAN_COMMENT_MARKER_PREFIX,
			);
			expect(childComment(deps, 'PVTI_Second slice', true)).toContain('# UI plan');
			expect(childComment(deps, 'PVTI_Third slice', true)).toContain('# Docs plan');
		});

		it('leaves the child in Backlog and claims no published preplan when publishing throws', async () => {
			const deps = makeDeps();
			deps.pm.addComment.mockImplementation(async (_id, text) => {
				if (text.includes(PREPLAN_COMMENT_MARKER_PREFIX)) throw new Error('board rejected it');
				return 'comment-1';
			});

			await runPlanningPhase({ ...deps, autoAdvance: true });

			// No marker was written, so the child falls back to a normal Planning run
			// that will post its own visible plan — rather than being suppressed by a
			// marker whose plan nobody can read.
			expect(deps.pm.updateWorkItem).not.toHaveBeenCalledWith(
				'PVTI_Second slice',
				expect.objectContaining({ description: expect.stringContaining('swarm-preplan:v1') }),
			);
			expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Second slice', 'planning');
			const splitComment = childComment(deps, 'PVTI_Second slice', false);
			expect(splitComment).toContain('remains in **Backlog**');
			expect(splitComment).not.toContain('Preplan');
		});
	});

	it('reuses a preplanned split-child plan: skips the worktree and agent, posts the plan, never advances', async () => {
		const deps = makeDeps();
		deps.workItem = preplannedChild('# Reused plan\n\nImplement the UI slice.');
		const result = await runPlanningPhase({ ...deps, autoAdvance: true });

		// No worktree, no agent CLI — the whole point of the optimization.
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		expect(deps.worktrees.reuse).not.toHaveBeenCalled();
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.graft).not.toHaveBeenCalled();

		// The parent-written plan is posted as this child's plan comment...
		expect(deps.pm.addComment).toHaveBeenCalledTimes(1);
		expect(deps.pm.addComment.mock.calls[0][1]).toContain('Implement the UI slice.');
		// ...and a split child never auto-advances, even with autoAdvance on.
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();

		expect(result).toMatchObject({ preplanned: true, movedTo: undefined });
		expect(result.agent).toMatchObject({ exitCode: 0, durationMs: 0 });
		expect(result.agent.usage).toBeUndefined();

		// A preplanned split child is still marked `planned` through its own
		// completion — every issue that finishes a Planning run ends up labeled,
		// even though its agent was skipped (issue #384).
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_child', 'planned');
		expect(deps.pm.addLabel.mock.invocationCallOrder[0]).toBeGreaterThan(
			deps.pm.addComment.mock.invocationCallOrder[0],
		);
	});

	it('re-applies `planned` without failing when the split child already carries it (issue #426)', async () => {
		const deps = makeDeps();
		// Exactly the shape applySplit leaves behind: a prepared child is already
		// labeled `planned`, and its own preplanned run reaches applyPlannedLabel anyway.
		deps.workItem = preplannedChild('# Reused plan\n\nImplement the UI slice.', undefined, {
			labels: [
				{ id: SPLIT_CHILD_LABEL, name: SPLIT_CHILD_LABEL },
				{ id: PLANNED_LABEL, name: PLANNED_LABEL },
			],
		});

		const result = await runPlanningPhase(deps);

		expect(result).toMatchObject({ preplanned: true });
		// Applied once more, unconditionally — idempotence is the provider's job
		// (addLabels is additive), so the phase never has to check first.
		expect(deps.pm.addLabel).toHaveBeenCalledTimes(1);
		expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_child', PLANNED_LABEL);
	});

	it('falls back to a normal agent run when the preplan marker is malformed', async () => {
		const deps = makeDeps();
		deps.workItem = createMockWorkItem({
			id: 'PVTI_child',
			url: 'https://github.com/o/r/issues/42',
			description: 'The UI slice.\n\n<!-- swarm-preplan:v1\n{ not valid json\n-->',
			labels: [{ id: SPLIT_CHILD_LABEL, name: SPLIT_CHILD_LABEL }],
		});
		await runPlanningPhase(deps);
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
		expect(deps.worktrees.provision).toHaveBeenCalledWith('18', { detach: true });
	});

	it("falls back to a normal run when the marker's itemUrl does not match the item", async () => {
		const deps = makeDeps();
		// Same marker, but the item's own url differs → the marker isn't ours.
		deps.workItem = preplannedChild('# plan', 'desc', {
			url: 'https://github.com/o/r/issues/999',
		});
		await runPlanningPhase(deps);
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
	});

	it('falls back to a normal run when the human description changed after the plan was generated', async () => {
		const deps = makeDeps();
		const child = preplannedChild('# plan', 'Original scope.');
		// A human edits the visible scope above the marker → hash no longer matches.
		deps.workItem = {
			...child,
			description: child.description.replace('Original scope.', 'Totally different scope now.'),
		};
		await runPlanningPhase(deps);
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
	});

	it('reuses the plan regardless of labels — the contract stopped being a gate (issue #737)', async () => {
		const deps = makeDeps();
		const child = preplannedChild('# plan');
		// `planned` on the card is the trigger's business, not this phase's: a run that
		// was dispatched anyway (a resume, or a card an operator moved while it was
		// still labelled) still reuses the plan rather than spending an agent. The
		// `swarm:replan` override that used to force a fresh run here is gone.
		deps.workItem = {
			...child,
			labels: [
				...child.labels,
				{ id: PLANNED_LABEL, name: PLANNED_LABEL },
				{ id: 'LA_replan', name: 'swarm:replan' },
			],
		};
		const result = await runPlanningPhase(deps);
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(result).toMatchObject({ preplanned: true });
	});

	it('does not skip on a valid marker when the split-child label has been removed (skip is gated on isSplitChild)', async () => {
		const deps = makeDeps();
		// A valid marker, but the item is no longer labelled a split child — a human
		// removed the label. The skip must not fire; it re-plans normally instead.
		deps.workItem = preplannedChild('# plan', 'desc', { labels: [] });
		await runPlanningPhase(deps);
		expect(deps.runAgent).toHaveBeenCalledTimes(1);
		expect(deps.worktrees.provision).toHaveBeenCalledWith('18', { detach: true });
	});

	it('accepts a focused single task that declares one concern and several affected files', async () => {
		// Touching several closely-related files (and having tests) is NOT a reason to
		// reject — the guard only looks at declared independent concerns (issue #268).
		scopeContents = JSON.stringify({
			whyOneTask: 'One policy change and its focused tests.',
			independentConcerns: ['the retry policy'],
			affectedAreas: [
				'src/pipeline/planning.ts',
				'src/config/schema.ts',
				'tests/unit/pipeline/planning.test.ts',
			],
			outOfScope: ['provider selection'],
		});
		const deps = makeDeps();
		const result = await runPlanningPhase({ ...deps, autoAdvance: true });
		expect(deps.pm.addComment).toHaveBeenCalledTimes(1);
		expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item18', 'todo');
		expect(result).toMatchObject({ movedTo: 'todo' });
	});

	it('rejects an oversized single task that declares two independent concerns without splitting', async () => {
		scopeContents = JSON.stringify({
			whyOneTask: 'It all relates to stalled failures.',
			independentConcerns: ['retry policy', 'provider selection/configuration'],
			affectedAreas: ['src/pipeline/planning.ts', 'src/config/schema.ts'],
			outOfScope: [],
		});
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow(
			/oversized single task|independent concerns/i,
		);
		// Nothing is posted, labeled, or advanced when the guard rejects the plan.
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.pm.addLabel).not.toHaveBeenCalled();
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('allows a plan that declares two concerns when it also splits the work', async () => {
		// A split is the sanctioned way to carry multiple concerns — the budget check
		// is only applied to the no-split path.
		scopeContents = JSON.stringify({
			whyOneTask: 'First slice only.',
			independentConcerns: ['retry policy', 'provider selection'],
			affectedAreas: ['src/pipeline/planning.ts'],
			outOfScope: [],
		});
		splitExists = true;
		splitContents = JSON.stringify({
			subTasks: [
				{ title: 'Provider selection', description: 'Pick provider', plan: '# plan\n\nDo it.' },
			],
		});
		const deps = makeDeps();
		const result = await runPlanningPhase(deps);
		expect(deps.pm.createWorkItem).toHaveBeenCalledTimes(1);
		expect(result.split).toMatchObject({ subTaskItemIds: ['PVTI_Provider selection'] });
	});

	it('honours a raised maxConcerns budget', async () => {
		scopeContents = JSON.stringify({
			whyOneTask: 'Two tightly-coupled concerns this team treats as one task.',
			independentConcerns: ['retry policy', 'provider selection'],
			affectedAreas: ['src/pipeline/planning.ts'],
			outOfScope: [],
		});
		const deps = makeDeps();
		const result = await runPlanningPhase({ ...deps, maxConcerns: 2 });
		expect(deps.pm.addComment).toHaveBeenCalledTimes(1);
		expect(result.movedTo).toBeUndefined();
	});

	it('fails Planning when the scope file is missing under autoSplit', async () => {
		scopeExists = false;
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow(
			new RegExp(`did not write ${PROPOSED_SCOPE_FILENAME}`),
		);
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('fails Planning when the scope file is malformed under autoSplit', async () => {
		scopeContents = JSON.stringify({ affectedAreas: [] }); // missing whyOneTask, empty areas
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow();
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('does not require a scope file when autoSplit is off', async () => {
		planContents = '# Plan\n\n1. Do the thing.';
		scopeExists = false;
		const deps = makeDeps();
		const result = await runPlanningPhase({ ...deps, autoSplit: false });
		expect(deps.pm.addComment).toHaveBeenCalledTimes(1);
		expect(result.plan).toBe('# Plan\n\n1. Do the thing.');
	});

	it('fails Planning when the human-readable scope gate is missing in the plan under autoSplit', async () => {
		planContents = '# Plan\n\n1. Do the thing.'; // missing ## Scope gate
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow(
			/did not include the required "## Scope gate" section/i,
		);
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('fails Planning when the concern list is omitted in the scope file under autoSplit', async () => {
		scopeContents = JSON.stringify({
			whyOneTask: 'One cohesive change.',
			affectedAreas: ['src/pipeline/planning.ts'],
			outOfScope: [],
		}); // independentConcerns is omitted
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow();
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('forwards timeoutMs, signal, and maxOutputBytes to the agent runner', async () => {
		const deps = makeDeps();
		const signal = new AbortController().signal;
		await runPlanningPhase({ ...deps, timeoutMs: 60_000, signal });
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.timeoutMs).toBe(60_000);
		expect(runArgs.signal).toBe(signal);
		expect(runArgs.maxOutputBytes).toBeGreaterThan(0);
	});

	it('grafts the environment before running the agent', async () => {
		const deps = makeDeps();
		const order: string[] = [];
		deps.graft = vi.fn(() => {
			order.push('graft');
			return [];
		});
		deps.runAgent = vi.fn(async () => {
			order.push('agent');
			return agentResult();
		});
		await runPlanningPhase(deps);
		expect(order).toEqual(['graft', 'agent']);
	});

	it('cleans up the worktree and never runs the agent when graft throws', async () => {
		const deps = makeDeps();
		deps.graft = vi.fn(() => {
			throw new Error('graft failed: node_modules missing');
		});
		await expect(runPlanningPhase(deps)).rejects.toThrow(/graft failed/);
		expect(deps.runAgent).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('honours a cli override (e.g. claude)', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ cli: 'claude' }));
		await runPlanningPhase({ ...deps, cli: 'claude' });
		expect(deps.runAgent.mock.calls[0][0].cli).toBe('claude');
	});

	it('throws and still cleans up when the agent exits non-zero', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ exitCode: 1 }));
		await expect(runPlanningPhase(deps)).rejects.toThrow(/exited with code 1/);
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
		// The `planned` label is never applied when the run fails (issue #384).
		expect(deps.pm.addLabel).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('notes the timeout in the error when the agent timed out', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () => agentResult({ exitCode: null, timedOut: true }));
		await expect(runPlanningPhase(deps)).rejects.toThrow(/timed out/);
	});

	it('throws and cleans up when the agent produced no plan file', async () => {
		planExists = false;
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow(
			new RegExp(`did not write ${PROPOSED_PLAN_FILENAME}`),
		);
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.pm.addLabel).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('throws and cleans up when the plan file is empty', async () => {
		planContents = '   \n  ';
		const deps = makeDeps();
		await expect(runPlanningPhase(deps)).rejects.toThrow(/empty/);
		expect(deps.pm.addComment).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('cleans up the worktree even when posting the comment throws', async () => {
		const deps = makeDeps();
		deps.pm.addComment.mockRejectedValue(new Error('GraphQL 502'));
		await expect(runPlanningPhase(deps)).rejects.toThrow(/GraphQL 502/);
		expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('does not let a cleanup failure mask a successful run', async () => {
		const deps = makeDeps();
		deps.worktrees.cleanup = vi.fn(async () => {
			throw new Error('rm -rf worktree failed');
		});
		// The agent exited 0 and the plan was posted, so the run succeeded — a
		// cleanup throw is swallowed-and-logged, not re-raised.
		const result = await runPlanningPhase(deps);
		expect(result).toMatchObject({ commentId: 'comment-1' });
	});

	it('threads sessionId (not resumeSessionId) and provisions a fresh detached checkout on a first run', async () => {
		const deps = makeDeps();
		await runPlanningPhase({ ...deps, sessionId: 'sess-18' });

		expect(deps.worktrees.reuse).not.toHaveBeenCalled();
		expect(deps.worktrees.provision).toHaveBeenCalledWith('18', { detach: true });
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.sessionId).toBe('sess-18');
		expect(runArgs.resumeSessionId).toBeUndefined();
	});

	it('resumes the Claude session in place: reuses the detached checkout and threads resumeSessionId, not sessionId', async () => {
		const deps = makeDeps();
		await runPlanningPhase({ ...deps, sessionId: 'sess-18', resumeSessionId: 'sess-18' });

		expect(deps.worktrees.reuse).toHaveBeenCalledWith('18', 'main', true);
		expect(deps.worktrees.provision).not.toHaveBeenCalled();
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.resumeSessionId).toBe('sess-18');
		expect(runArgs.sessionId).toBeUndefined();
	});

	it('falls back to a fresh detached provision when the session worktree is gone', async () => {
		const deps = makeDeps();
		vi.mocked(deps.worktrees.reuse).mockResolvedValueOnce(undefined);
		await runPlanningPhase({ ...deps, sessionId: 'sess-18', resumeSessionId: 'sess-18' });

		expect(deps.worktrees.reuse).toHaveBeenCalledWith('18', 'main', true);
		expect(deps.worktrees.provision).toHaveBeenCalledWith('18', { detach: true });
		const runArgs = deps.runAgent.mock.calls[0][0];
		expect(runArgs.resumeSessionId).toBeUndefined();
		expect(runArgs.sessionId).toBe('sess-18');
	});

	it('preserves the worktree (skips cleanup) when a session run fails on a rate limit', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({
				exitCode: 1,
				stdout: "You've hit your session limit · resets 1:40pm (Europe/Warsaw)\n",
				sessionId: 'sess-18',
			}),
		);
		await expect(runPlanningPhase({ ...deps, sessionId: 'sess-18' })).rejects.toThrow(
			/rate limited/,
		);
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('preserves the worktree (skips cleanup) when a session run times out', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({ exitCode: null, timedOut: true, sessionId: 'sess-18' }),
		);
		await expect(runPlanningPhase({ ...deps, sessionId: 'sess-18' })).rejects.toThrow(/timed out/);
		expect(deps.worktrees.cleanup).not.toHaveBeenCalled();
	});

	it('still cleans up a rate-limited failure that had no session to resume', async () => {
		const deps = makeDeps();
		deps.runAgent = vi.fn(async () =>
			agentResult({
				exitCode: 1,
				stdout: "You've hit your session limit · resets 1:40pm (Europe/Warsaw)\n",
			}),
		);
		await expect(runPlanningPhase(deps)).rejects.toThrow(/rate limited/);
		expect(deps.worktrees.cleanup).toHaveBeenCalledWith('18');
	});

	it('does not apply the planned label when addComment rejects', async () => {
		const deps = makeDeps();
		deps.pm.addComment.mockRejectedValue(new Error('addComment failed'));
		await expect(runPlanningPhase(deps)).rejects.toThrow('addComment failed');
		expect(deps.pm.addLabel).not.toHaveBeenCalled();
	});

	it('does not apply the planned label when applySplit (e.g. createWorkItem) rejects', async () => {
		splitExists = true;
		splitContents = JSON.stringify({
			mainTask: { title: 'First slice', description: 'Desc 1' },
			subTasks: [{ title: 'Second slice', description: 'Desc 2', plan: 'Plan 2' }],
		});
		const deps = makeDeps();
		deps.pm.createWorkItem.mockRejectedValue(new Error('createWorkItem failed'));
		await expect(runPlanningPhase({ ...deps, autoSplit: true })).rejects.toThrow(
			'createWorkItem failed',
		);
		expect(deps.pm.addLabel).not.toHaveBeenCalled();
	});

	it('does not apply the planned label when moveWorkItem rejects', async () => {
		const deps = makeDeps();
		deps.pm.moveWorkItem.mockRejectedValue(new Error('moveWorkItem failed'));
		await expect(runPlanningPhase({ ...deps, autoAdvance: true })).rejects.toThrow(
			'moveWorkItem failed',
		);
		expect(deps.pm.addLabel).not.toHaveBeenCalled();
	});

	it('does not apply the planned label when preplanned-child comment posting rejects', async () => {
		const deps = makeDeps();
		deps.workItem = preplannedChild('# Reused plan\n\nImplement the UI slice.');
		deps.pm.addComment.mockRejectedValue(new Error('preplanned comment failed'));
		await expect(runPlanningPhase({ ...deps, autoAdvance: true })).rejects.toThrow(
			'preplanned comment failed',
		);
		expect(deps.pm.addLabel).not.toHaveBeenCalled();
	});

	// Per-delivery idempotency marker (issue #384 re-review): the plan-comment
	// checkpoint keys on *this* run's marker, not the shared "Proposed implementation
	// plan" heading, so a retry of the same delivery reuses its own comment while a
	// later replan (a fresh run row) posts anew and re-runs its split.
	describe('plan-comment delivery marker', () => {
		it('a new delivery posts its own plan (with its marker) and runs its split, ignoring an older delivery comment', async () => {
			splitExists = true;
			splitContents = JSON.stringify({
				mainTask: { title: 'First slice', description: 'Just the API' },
				subTasks: [
					{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
				],
			});
			const deps = makeDeps();
			// An older delivery ('run-A') left a plan comment behind; this is a fresh
			// delivery ('run-B'). Only run-A's marker resolves — run-B's must not.
			deps.pm.findComment.mockImplementation(async (_id, marker) =>
				marker.includes('run-A') ? 'old-comment' : undefined,
			);

			await runPlanningPhase({ ...deps, runId: 'run-B', autoAdvance: true });

			// The lookup used *this* delivery's marker, not the generic heading.
			expect(deps.pm.findComment).toHaveBeenCalledWith(
				'PVTI_item18',
				'<!-- swarm-planning-delivery:run-B -->',
			);
			// The new plan is posted (not suppressed by the older comment) and carries run-B's marker.
			const planComment = deps.pm.addComment.mock.calls.find((c) => c[0] === 'PVTI_item18')?.[1];
			expect(planComment).toContain('<!-- swarm-planning-delivery:run-B -->');
			// And the split work still runs for the fresh delivery.
			expect(deps.pm.createWorkItem).toHaveBeenCalled();
			expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', 'planned');
		});

		it('a retry of the same delivery reuses its prior comment: no duplicate post, no re-split, and the label is re-applied', async () => {
			splitExists = true;
			splitContents = JSON.stringify({
				mainTask: { title: 'First slice', description: 'Just the API' },
				subTasks: [
					{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
				],
			});
			const deps = makeDeps();
			// The prior attempt of THIS delivery already posted its comment (found by its
			// own marker); the retry re-applies the label after a first attempt failed at it.
			deps.pm.findComment.mockImplementation(async (_id, marker) =>
				marker.includes('run-A') ? 'existing-comment' : undefined,
			);

			const result = await runPlanningPhase({ ...deps, runId: 'run-A', autoAdvance: true });

			// The prior comment is reused verbatim — nothing is re-posted and the split is not re-run.
			expect(deps.pm.addComment).not.toHaveBeenCalled();
			expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
			expect(result.commentId).toBe('existing-comment');
			// The status move and the previously-failed label are (idempotently) re-applied.
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item18', 'todo');
			expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', 'planned');
		});

		it('preplanned child: a retry reuses its prior comment while a fresh delivery posts anew', async () => {
			// Retry — this delivery's marker resolves to its prior comment.
			const retry = makeDeps();
			retry.workItem = preplannedChild('# Reused plan\n\nImplement the UI slice.');
			retry.pm.findComment.mockImplementation(async (_id, marker) =>
				marker.includes('run-A') ? 'existing-preplan-comment' : undefined,
			);
			const retryResult = await runPlanningPhase({ ...retry, runId: 'run-A' });
			expect(retry.pm.findComment).toHaveBeenCalledWith(
				'PVTI_child',
				'<!-- swarm-planning-delivery:run-A -->',
			);
			expect(retry.pm.addComment).not.toHaveBeenCalled();
			expect(retryResult.commentId).toBe('existing-preplan-comment');
			expect(retry.pm.addLabel).toHaveBeenCalledWith('PVTI_child', 'planned');

			// Fresh delivery ('run-B') — an older delivery's comment must not suppress it.
			const fresh = makeDeps();
			fresh.workItem = preplannedChild('# Reused plan\n\nImplement the UI slice.');
			fresh.pm.findComment.mockImplementation(async (_id, marker) =>
				marker.includes('run-A') ? 'old-preplan-comment' : undefined,
			);
			await runPlanningPhase({ ...fresh, runId: 'run-B' });
			const posted = fresh.pm.addComment.mock.calls.find((c) => c[0] === 'PVTI_child')?.[1];
			expect(posted).toContain('<!-- swarm-planning-delivery:run-B -->');
			expect(fresh.pm.addLabel).toHaveBeenCalledWith('PVTI_child', 'planned');
		});
	});

	/**
	 * Issue #543. The plan comment's marker only short-circuits a delivery that got
	 * as far as posting it, and `applySplit` runs first — so an interrupted split used
	 * to re-create every child the failed attempt had already made. These drive the
	 * real failure: two attempts of the *same* delivery against one board, with the
	 * provider throwing partway through the first.
	 */
	/**
	 * Guard 3 (issue #890): the split's *outward* dependency direction. An item
	 * entering Planning may already be a recorded prerequisite for other board work
	 * (`ai/RULES.md` §5); the split re-scopes it into phase 1 and moves the rest of
	 * its substance into fresh children, so a dependent left blocked only by phase 1
	 * reads as unblocked while phases 2..N are still open.
	 */
	describe('a split carries its dependents forward (issue #890)', () => {
		const TWO_CHILD_SPLIT = JSON.stringify({
			sharedName: SHARED_NAME,
			mainTask: { title: 'First slice', description: 'Just the API' },
			subTasks: [
				{ title: 'Second slice', description: 'The UI', plan: '# UI plan\n\n1. Build it.' },
				{ title: 'Third slice', description: 'The docs', plan: '# Docs plan\n\n1. Write it.' },
			],
		});

		/** The three inward edges every one of these splits records (issue #330). */
		const CHAINING_PAIRS = [
			['PVTI_Second slice', 'PVTI_item18'],
			['PVTI_Third slice', 'PVTI_item18'],
			['PVTI_Third slice', 'PVTI_Second slice'],
		];

		/**
		 * A dependent in the GitHub Projects shape — no `id`, because that provider's
		 * reverse read answers with *issues* rather than board items, so its board
		 * identity has to be resolved from the `url`.
		 */
		function dependent(overrides: Partial<WorkItemDependent> = {}): WorkItemDependent {
			return {
				reference: '#901',
				url: 'https://github.com/o/r/issues/901',
				title: 'Waiting work',
				open: true,
				...overrides,
			};
		}

		const blockedByPairs = (deps: ReturnType<typeof makeDeps>) =>
			deps.pm.addBlockedBy.mock.calls.map(([id, blockerId]) => [id, blockerId]);

		beforeEach(() => {
			splitExists = true;
			splitContents = TWO_CHILD_SPLIT;
		});

		it('records every spawned phase as a blocker of the dependent, leaving its existing edge alone', async () => {
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([dependent()]);
			deps.pm.findWorkItemByUrlSuffix.mockResolvedValue(
				createMockWorkItem({ id: 'PVTI_dep', url: 'https://github.com/o/r/issues/901' }),
			);

			await runPlanningPhase(deps);

			const pairs = blockedByPairs(deps);
			expect(pairs).toEqual([
				...CHAINING_PAIRS,
				['PVTI_dep', 'PVTI_Second slice'],
				['PVTI_dep', 'PVTI_Third slice'],
			]);
			// Phase 1 is the re-scoped original, which the dependent is *already*
			// recorded as blocked by — that is what put it in the list — so no
			// redundant write re-asserts it.
			expect(pairs).not.toContainEqual(['PVTI_dep', 'PVTI_item18']);
			// The whole URL is the lookup key, so the owner/repo it carries keeps a
			// same-numbered card in another repository from answering.
			expect(deps.pm.findWorkItemByUrlSuffix).toHaveBeenCalledWith(
				'https://github.com/o/r/issues/901',
			);
		});

		it('does not look up a dependent that already carries its own board id', async () => {
			// Linear and Jira fill `WorkItemDependent.id` from their own reverse read.
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([dependent({ id: 'PVTI_dep' })]);

			await runPlanningPhase(deps);

			expect(deps.pm.findWorkItemByUrlSuffix).not.toHaveBeenCalled();
			expect(blockedByPairs(deps)).toEqual([
				...CHAINING_PAIRS,
				['PVTI_dep', 'PVTI_Second slice'],
				['PVTI_dep', 'PVTI_Third slice'],
			]);
		});

		it('is a no-op for an item nothing is waiting on, beyond the read that established that', async () => {
			const deps = makeDeps();

			await runPlanningPhase(deps);

			expect(blockedByPairs(deps)).toEqual(CHAINING_PAIRS);
			// Two `listBlockers` calls — the phase-start dependency gate's, and the
			// split's single read of the item's own blockers, which its children inherit
			// (issue #1508) and the cycle check reuses rather than reading again.
			expect(deps.pm.listBlockers).toHaveBeenCalledTimes(2);
			expect(deps.pm.findWorkItemByUrlSuffix).not.toHaveBeenCalled();
		});

		it('writes no dependency at all for a provider that models none, and still splits', async () => {
			const deps = makeDeps();
			deps.pm.supportsDependencies = false;
			deps.pm.listDependents.mockResolvedValue([dependent()]);

			const result = await runPlanningPhase(deps);

			expect(deps.pm.listDependents).not.toHaveBeenCalled();
			expect(deps.pm.addBlockedBy).not.toHaveBeenCalled();
			expect(result.split?.subTaskItemIds).toEqual(['PVTI_Second slice', 'PVTI_Third slice']);
			expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Second slice', PLANNED_LABEL);
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Third slice', 'planning');
		});

		it('completes the split when the dependents read fails', async () => {
			const deps = makeDeps();
			deps.pm.listDependents.mockRejectedValue(new Error('dependents read failed: 502'));

			const result = await runPlanningPhase(deps);

			expect(result.split?.subTaskItemIds).toEqual(['PVTI_Second slice', 'PVTI_Third slice']);
			expect(blockedByPairs(deps)).toEqual(CHAINING_PAIRS);
			expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Third slice', PLANNED_LABEL);
			expect(deps.pm.addComment).toHaveBeenCalledWith('PVTI_item18', expect.any(String));
		});

		it('keeps processing the remaining dependents when one dependent write fails', async () => {
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([
				dependent({ id: 'PVTI_dep1', reference: '#901' }),
				dependent({ id: 'PVTI_dep2', reference: '#902' }),
			]);
			deps.pm.addBlockedBy.mockImplementation(async (id) => {
				if (id === 'PVTI_dep1') throw new Error('blocked-by write failed: 502');
			});

			await expect(runPlanningPhase(deps)).resolves.toBeTruthy();

			expect(blockedByPairs(deps)).toEqual([
				...CHAINING_PAIRS,
				['PVTI_dep1', 'PVTI_Second slice'],
				['PVTI_dep1', 'PVTI_Third slice'],
				['PVTI_dep2', 'PVTI_Second slice'],
				['PVTI_dep2', 'PVTI_Third slice'],
			]);
		});

		it('skips a dependent that is on no board card and still processes the others', async () => {
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([
				dependent({ reference: '#901', url: 'https://github.com/o/r/issues/901' }),
				dependent({ id: 'PVTI_dep2', reference: '#902' }),
			]);
			// No card wraps the first dependent's issue — a real issue-level edge, but
			// nothing the contract can record without a card on both sides.
			deps.pm.findWorkItemByUrlSuffix.mockResolvedValue(undefined);

			await runPlanningPhase(deps);

			expect(blockedByPairs(deps)).toEqual([
				...CHAINING_PAIRS,
				['PVTI_dep2', 'PVTI_Second slice'],
				['PVTI_dep2', 'PVTI_Third slice'],
			]);
		});

		it('creates no cycle: a dependent the item is itself blocked by gets no new edge', async () => {
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([
				dependent({ id: 'PVTI_cyclic', reference: '#901' }),
				dependent({
					id: 'PVTI_dep2',
					reference: '#902',
					url: 'https://github.com/o/r/issues/902',
				}),
			]);
			// The gate reads the blockers first (and a *closed* blocker does not defer
			// it); the carry-forward's own read is the second call.
			deps.pm.listBlockers.mockResolvedValue([
				{
					reference: '#901',
					url: 'https://github.com/o/r/issues/901',
					title: 'Waiting work',
					open: false,
					source: 'dependency',
				},
			]);

			await runPlanningPhase(deps);

			expect(blockedByPairs(deps)).toEqual([
				...CHAINING_PAIRS,
				['PVTI_dep2', 'PVTI_Second slice'],
				['PVTI_dep2', 'PVTI_Third slice'],
			]);
		});

		it('does not let a prose-only blocker withhold a dependent edge (issue #643)', async () => {
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([dependent({ id: 'PVTI_dep', reference: '#901' })]);
			deps.pm.listBlockers.mockResolvedValue([
				{
					reference: '#901',
					url: 'https://github.com/o/r/issues/901',
					title: 'Waiting work',
					open: false,
					source: 'mention',
				},
			]);

			await runPlanningPhase(deps);

			expect(blockedByPairs(deps)).toEqual([
				...CHAINING_PAIRS,
				['PVTI_dep', 'PVTI_Second slice'],
				['PVTI_dep', 'PVTI_Third slice'],
			]);
		});

		it("never hands one of the split's own phases an edge on its siblings", async () => {
			// What a *resumed* attempt reads: the children the previous attempt created
			// already carry their blocked-by edge on the parent, so the parent's reverse
			// read reports them.
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([
				dependent({ reference: '#2', url: 'Second slice', title: 'Second slice' }),
				dependent({ reference: '#3', url: 'Third slice', title: 'Third slice' }),
			]);

			await runPlanningPhase(deps);

			expect(blockedByPairs(deps)).toEqual(CHAINING_PAIRS);
			expect(deps.pm.findWorkItemByUrlSuffix).not.toHaveBeenCalled();
		});

		it('skips the carry-forward rather than risking a cycle when the blocker read fails', async () => {
			const deps = makeDeps();
			deps.pm.listDependents.mockResolvedValue([dependent({ id: 'PVTI_dep' })]);
			// The gate's own read succeeds; the carry-forward's fails, and a failed read
			// is not evidence that there is no cycle.
			deps.pm.listBlockers
				.mockResolvedValueOnce([])
				.mockRejectedValueOnce(new Error('blockers read failed: 502'));

			const result = await runPlanningPhase(deps);

			expect(result.split?.subTaskItemIds).toEqual(['PVTI_Second slice', 'PVTI_Third slice']);
			expect(blockedByPairs(deps)).toEqual(CHAINING_PAIRS);
			expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_Third slice', PLANNED_LABEL);
		});
	});

	/**
	 * Guard 4 (issue #1508): a split child waits for everything the item it was split
	 * from was natively waiting for. Without it an independent child (`dependsOn: []`)
	 * had no blockers at all and started Implementation while the original's outside
	 * prerequisites were still open.
	 */
	describe('a split child inherits the item’s open blockers (issue #1508)', () => {
		const PLATFORM_URL = 'https://github.com/o/platform/issues/3185';
		const MOBILE_URL = 'https://github.com/o/r/issues/1041';

		/** A native blocker in the GitHub Projects shape — an issue, so no card `id`. */
		function blocker(overrides: Partial<WorkItemBlocker> = {}): WorkItemBlocker {
			return {
				reference: '#1041',
				url: MOBILE_URL,
				title: 'Mobile prerequisite',
				open: true,
				source: 'dependency',
				...overrides,
			};
		}

		/** The board cards the blockers' issues sit on — one of them in another repository. */
		const CARDS: Record<string, string> = {
			[MOBILE_URL]: 'PVTI_1041',
			[PLATFORM_URL]: 'PVTI_3185',
		};

		/**
		 * The parent's blockers as the split reads them. The gate's own read at the
		 * start of the phase fails, which is how the incident's planning run got past
		 * blockers it had deferred on fifteen times.
		 */
		function withParentBlockers(deps: ReturnType<typeof makeDeps>, blockers: WorkItemBlocker[]) {
			deps.pm.listBlockers
				.mockRejectedValueOnce(new Error('blockers read failed: 502'))
				.mockResolvedValue(blockers);
			deps.pm.findWorkItemByUrlSuffix.mockImplementation(async (url) =>
				CARDS[url] ? createMockWorkItem({ id: CARDS[url], url }) : undefined,
			);
			return deps;
		}

		const edgesOf = (deps: ReturnType<typeof makeDeps>, itemId: string) =>
			deps.pm.addBlockedBy.mock.calls
				.filter(([id]) => id === itemId)
				.map(([, blockerId]) => blockerId);

		beforeEach(() => {
			splitExists = true;
			splitContents = JSON.stringify({
				sharedName: SHARED_NAME,
				mainTask: { title: 'First slice', description: 'Just the API' },
				subTasks: [
					{ title: 'Docs slice', description: 'Docs only', plan: '# Docs', dependsOn: [] },
					{ title: 'UI slice', description: 'Uses the API', plan: '# UI', dependsOn: [1] },
				],
			});
		});

		it('records every open blocker on an independent child — a cross-repository one too — before advancing it', async () => {
			const deps = withParentBlockers(makeDeps(), [
				blocker(),
				blocker({ reference: 'o/platform#3185', url: PLATFORM_URL, title: 'Platform API' }),
			]);

			const result = await runPlanningPhase({ ...deps, autoAdvance: true });

			expect(edgesOf(deps, 'PVTI_Docs slice')).toEqual(['PVTI_1041', 'PVTI_3185']);
			expect(edgesOf(deps, 'PVTI_UI slice')).toEqual(['PVTI_item18', 'PVTI_1041', 'PVTI_3185']);
			// The whole URL is the lookup key, so the other repository's issue resolves to
			// its own card rather than a same-numbered one here.
			expect(deps.pm.findWorkItemByUrlSuffix).toHaveBeenCalledWith(PLATFORM_URL);
			// Recorded before the move the Implementation dispatch keys on.
			const lastEdge = Math.max(
				...deps.pm.addBlockedBy.mock.calls
					.map((call, index) => (call[0] === 'PVTI_Docs slice' ? index : -1))
					.map((index) => deps.pm.addBlockedBy.mock.invocationCallOrder[index] ?? -1),
			);
			const advanceIndex = deps.pm.moveWorkItem.mock.calls.findIndex(
				(call) => (call as unknown[])[0] === 'PVTI_Docs slice' && (call as unknown[])[1] === 'todo',
			);
			expect(advanceIndex).toBeGreaterThanOrEqual(0);
			expect(deps.pm.moveWorkItem.mock.invocationCallOrder[advanceIndex]).toBeGreaterThan(lastEdge);
			expect(result.advancedItemIds).toEqual(
				expect.arrayContaining(['PVTI_Docs slice', 'PVTI_UI slice']),
			);
			// The note no longer tells the child nothing blocks it.
			const docsNote = childComment(deps, 'PVTI_Docs slice', false);
			expect(docsNote).toContain('**Also waits for**');
			expect(docsNote).toContain(`- o/platform#3185: Platform API (${PLATFORM_URL})`);
			expect(docsNote).toContain('stays blocked until the prerequisites above are done');
			expect(docsNote).not.toContain('Nothing blocks it');
		});

		it('uses a blocker’s own card id when the provider supplies one', async () => {
			const deps = withParentBlockers(makeDeps(), [blocker({ id: 'PVTI_linear' })]);

			await runPlanningPhase(deps);

			expect(edgesOf(deps, 'PVTI_Docs slice')).toEqual(['PVTI_linear']);
			expect(deps.pm.findWorkItemByUrlSuffix).not.toHaveBeenCalled();
		});

		it('carries neither a closed blocker nor a prose-only prerequisite', async () => {
			const deps = withParentBlockers(makeDeps(), [
				blocker({ open: false }),
				blocker({ reference: 'o/platform#3185', url: PLATFORM_URL, source: 'mention' }),
			]);

			const result = await runPlanningPhase({ ...deps, autoAdvance: true });

			expect(edgesOf(deps, 'PVTI_Docs slice')).toEqual([]);
			expect(edgesOf(deps, 'PVTI_UI slice')).toEqual(['PVTI_item18']);
			expect(result.advancedItemIds).toEqual(
				expect.arrayContaining(['PVTI_Docs slice', 'PVTI_UI slice']),
			);
			expect(childComment(deps, 'PVTI_Docs slice', false)).not.toContain('**Also waits for**');
		});

		it('creates no cycle and never points a child at the item or itself', async () => {
			const deps = withParentBlockers(makeDeps(), [
				// The item natively blocks this one too — a cycle the gate would drop.
				blocker(),
				// A blocker that resolves to the item itself.
				blocker({ reference: '#18', url: 'https://github.com/o/r/issues/18', id: 'PVTI_item18' }),
				blocker({ reference: 'o/platform#3185', url: PLATFORM_URL }),
			]);
			deps.pm.listDependents.mockResolvedValue([
				{ reference: '#1041', url: MOBILE_URL, title: 'Mobile prerequisite', open: true },
			]);

			await runPlanningPhase(deps);

			expect(edgesOf(deps, 'PVTI_Docs slice')).toEqual(['PVTI_3185']);
			expect(edgesOf(deps, 'PVTI_UI slice')).toEqual(['PVTI_item18', 'PVTI_3185']);
			// …and the cyclic one is not handed an edge on the children from the other
			// side either (guard 3's own backstop).
			expect(edgesOf(deps, 'PVTI_1041')).toEqual([]);
		});

		it('does not auto-advance any child when the item’s blockers cannot be read', async () => {
			const deps = makeDeps();
			// The gate's read succeeds; the split's own read fails.
			deps.pm.listBlockers
				.mockResolvedValueOnce([])
				.mockRejectedValueOnce(new Error('blockers read failed: 502'));

			const result = await runPlanningPhase({ ...deps, autoAdvance: true });

			expect(result.split?.subTaskItemIds).toEqual(['PVTI_Docs slice', 'PVTI_UI slice']);
			expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Docs slice', 'todo');
			expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_UI slice', 'todo');
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Docs slice', 'planning');
			expect(result.advancedItemIds ?? []).not.toContain('PVTI_Docs slice');
			// Visible on the card, not only in the log.
			const docsNote = childComment(deps, 'PVTI_Docs slice', false);
			expect(docsNote).toContain('could not copy every recorded prerequisite');
			expect(docsNote).toContain('placed it in **Planning**');
		});

		it('holds only the child whose inherited edge could not be recorded', async () => {
			const deps = withParentBlockers(makeDeps(), [blocker()]);
			deps.pm.addBlockedBy.mockImplementation(async (id, blockerId) => {
				if (id === 'PVTI_Docs slice' && blockerId === 'PVTI_1041') {
					throw new Error('blocked-by write failed: 502');
				}
			});

			const result = await runPlanningPhase({ ...deps, autoAdvance: true });

			expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Docs slice', 'todo');
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_UI slice', 'todo');
			expect(result.advancedItemIds ?? []).not.toContain('PVTI_Docs slice');
			expect(childComment(deps, 'PVTI_Docs slice', false)).toContain(
				'could not copy every recorded prerequisite',
			);
		});

		it('does not auto-advance a child when a blocker is on no board card', async () => {
			const deps = withParentBlockers(makeDeps(), [
				blocker({ reference: 'o/elsewhere#7', url: 'https://github.com/o/elsewhere/issues/7' }),
			]);

			await runPlanningPhase({ ...deps, autoAdvance: true });

			expect(edgesOf(deps, 'PVTI_Docs slice')).toEqual([]);
			expect(deps.pm.moveWorkItem).not.toHaveBeenCalledWith('PVTI_Docs slice', 'todo');
		});

		it('advances the children as before for a provider without dependency support', async () => {
			const deps = makeDeps();
			deps.pm.supportsDependencies = false;

			await runPlanningPhase({ ...deps, autoAdvance: true });

			expect(deps.pm.listBlockers).not.toHaveBeenCalled();
			expect(deps.pm.addBlockedBy).not.toHaveBeenCalled();
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_Docs slice', 'todo');
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_UI slice', 'todo');
			expect(childComment(deps, 'PVTI_Docs slice', false)).not.toContain('could not copy');
		});
	});

	describe('an interrupted split resumes instead of duplicating', () => {
		const THREE_PHASES = JSON.stringify({
			sharedName: SHARED_NAME,
			mainTask: { title: 'First slice', description: 'The first slice' },
			subTasks: [
				{ title: 'Second slice', description: 'The second slice', plan: '# Plan 2\n\nBuild it.' },
				{ title: 'Third slice', description: 'The third slice', plan: '# Plan 3\n\nShip it.' },
			],
		});
		/** The two children's board titles, in phase order (issue #594). */
		const CHILD_TITLES = [splitTitle(2, 3, 'Second slice'), splitTitle(3, 3, 'Third slice')];

		/** The board both attempts write to, so the retry sees what the first one left. */
		interface Board {
			items: WorkItem[];
			comments: Array<{ itemId: string; body: string }>;
			/**
			 * The native dependency graph, `dependent id → the ids blocking it`. Modelled
			 * rather than counted because the *reverse* read is what a resumed attempt sees:
			 * the children the first attempt chained behind the parent come back as
			 * dependents of it (issue #890).
			 */
			blockedBy: Map<string, Set<string>>;
			/**
			 * Cards that were already on the board — not created by the split, so they do
			 * not shift the ids `createWorkItem` mints for the children below.
			 */
			externals: WorkItem[];
		}

		/**
		 * Point one attempt's provider at the shared board: cards are found by the
		 * marker in their description and comments by the marker in their body, which
		 * is exactly the state a real provider carries between two attempts.
		 */
		function onBoard(deps: ReturnType<typeof makeDeps>, board: Board) {
			deps.pm.createWorkItem.mockImplementation(async (input) => {
				const id = `PVTI_child${board.items.length + 1}`;
				const item = createMockWorkItem({
					id,
					title: input.title,
					description: input.description,
					url: `https://example.test/${id}`,
				});
				board.items.push(item);
				return item;
			});
			deps.pm.findWorkItemByDescriptionMarker.mockImplementation(async (marker) =>
				board.items.find((item) => item.description.includes(marker)),
			);
			deps.pm.updateWorkItem.mockImplementation(async (id, patch) => {
				const item = board.items.find((i) => i.id === id);
				if (item && patch.description !== undefined) item.description = patch.description;
			});
			deps.pm.addComment.mockImplementation(async (itemId, body) => {
				board.comments.push({ itemId, body });
				return `comment-${board.comments.length}`;
			});
			deps.pm.findComment.mockImplementation(async (itemId, marker) =>
				board.comments.some((c) => c.itemId === itemId && c.body.includes(marker))
					? 'existing-comment'
					: undefined,
			);
			deps.pm.addBlockedBy.mockImplementation(async (id, blockerId) => {
				const blockers = board.blockedBy.get(id) ?? new Set<string>();
				blockers.add(blockerId);
				board.blockedBy.set(id, blockers);
			});
			deps.pm.listBlockers.mockImplementation(async (id) =>
				[...(board.blockedBy.get(id) ?? [])].map((blockerId) => ({
					reference: blockerId,
					url: `https://example.test/${blockerId}`,
					title: blockerId,
					open: true,
					source: 'dependency' as const,
				})),
			);
			// The reverse edge, read off the same map — and with no `id`, the shape a
			// provider whose reverse read answers with issues rather than cards returns.
			deps.pm.listDependents.mockImplementation(async (id) =>
				[...board.blockedBy.entries()]
					.filter(([, blockers]) => blockers.has(id))
					.map(([dependentId]) => ({
						reference: dependentId,
						url: `https://example.test/${dependentId}`,
						title: dependentId,
						open: true,
					})),
			);
			deps.pm.findWorkItemByUrlSuffix.mockImplementation(async (urlSuffix) =>
				[...board.items, ...board.externals].find((item) => item.url.endsWith(urlSuffix)),
			);
			return deps;
		}

		/** Make the nth (1-based) card creation of this attempt fail, as a 502 would. */
		function failCreateOnCall(deps: ReturnType<typeof makeDeps>, nth: number) {
			const create = deps.pm.createWorkItem.getMockImplementation();
			let calls = 0;
			deps.pm.createWorkItem.mockImplementation(async (input) => {
				calls += 1;
				if (calls === nth) throw new Error('create-item failed: 502');
				return create?.(input) as ReturnType<NonNullable<typeof create>>;
			});
		}

		const titlesOn = (board: Board) => board.items.map((item) => item.title);
		const commentsOn = (board: Board, itemId: string, marker: string) =>
			board.comments.filter((c) => c.itemId === itemId && c.body.includes(marker));

		let board: Board;

		beforeEach(() => {
			splitExists = true;
			splitContents = THREE_PHASES;
			board = { items: [], comments: [], blockedBy: new Map(), externals: [] };
		});

		it('creates each child exactly once when the first attempt died between children', async () => {
			const first = onBoard(makeDeps(), board);
			failCreateOnCall(first, 2);
			await expect(runPlanningPhase({ ...first, runId: 'run-A' })).rejects.toThrow(
				'create-item failed: 502',
			);
			expect(titlesOn(board)).toEqual([CHILD_TITLES[0]]);

			const retry = onBoard(makeDeps(), board);
			await runPlanningPhase({ ...retry, runId: 'run-A' });

			// One card per planned phase, not two for Phase 2 — and the retry created
			// only the child the first attempt never reached.
			expect(titlesOn(board)).toEqual(CHILD_TITLES);
			expect(retry.pm.createWorkItem).toHaveBeenCalledTimes(1);
			expect(retry.pm.createWorkItem).toHaveBeenCalledWith(
				expect.objectContaining({ title: CHILD_TITLES[1] }),
			);
			// The adopted child keeps a single copy of each of its two comments.
			expect(commentsOn(board, 'PVTI_child1', PREPLAN_COMMENT_MARKER_PREFIX)).toHaveLength(1);
			expect(commentsOn(board, 'PVTI_child1', '<!-- swarm-split-child-note:run-A:0')).toHaveLength(
				1,
			);
		});

		it('creates each child exactly once when the first attempt died on the very first one', async () => {
			const first = onBoard(makeDeps(), board);
			failCreateOnCall(first, 1);
			await expect(runPlanningPhase({ ...first, runId: 'run-A' })).rejects.toThrow(
				'create-item failed: 502',
			);
			expect(titlesOn(board)).toEqual([]);

			await runPlanningPhase({ ...onBoard(makeDeps(), board), runId: 'run-A' });

			expect(titlesOn(board)).toEqual(CHILD_TITLES);
		});

		it('creates no child at all when the first attempt died after the last one, before the plan comment', async () => {
			const first = onBoard(makeDeps(), board);
			// Every child lands; the parent's own plan comment — the very next write — is
			// what fails, so the delivery has no marker to be recognised by.
			first.pm.addComment.mockImplementation(async (itemId, body) => {
				if (itemId === 'PVTI_item18') throw new Error('plan comment failed: 502');
				board.comments.push({ itemId, body });
				return `comment-${board.comments.length}`;
			});
			await expect(runPlanningPhase({ ...first, runId: 'run-A' })).rejects.toThrow(
				'plan comment failed: 502',
			);
			expect(titlesOn(board)).toEqual(CHILD_TITLES);

			const retry = onBoard(makeDeps(), board);
			await runPlanningPhase({ ...retry, runId: 'run-A' });

			expect(titlesOn(board)).toEqual(CHILD_TITLES);
			expect(retry.pm.createWorkItem).not.toHaveBeenCalled();
			// Both adopted children keep exactly one preplan comment, not a second copy
			// of a plan a reader would have to reconcile.
			for (const itemId of ['PVTI_child1', 'PVTI_child2']) {
				expect(commentsOn(board, itemId, PREPLAN_COMMENT_MARKER_PREFIX)).toHaveLength(1);
			}
			// And the parent's plan comment, the write that failed, is posted this time.
			expect(
				commentsOn(board, 'PVTI_item18', '<!-- swarm-planning-delivery:run-A -->'),
			).toHaveLength(1);
		});

		// The plan comment is posted *before* the parent's own ToDo move and `planned`
		// label, so a failure in either leaves children already advanced while the
		// retry's short-circuit skips the split and would report none of them — advanced
		// cards with no synthetic job and no webhook (the board move is SWARM's own, so
		// loop prevention drops it). The retry recovers them instead.
		describe('a retry recovers the children an earlier attempt advanced (issue #911)', () => {
			const CHILD_IDS = ['PVTI_child1', 'PVTI_child2'];

			/** Fail one of the parent's two post-comment writes, leaving the children advanced. */
			function failingParentWrite(
				deps: ReturnType<typeof makeDeps>,
				write: 'move' | 'label',
			): ReturnType<typeof makeDeps> {
				if (write === 'move') {
					deps.pm.moveWorkItem = vi.fn<(id: string, status: string) => Promise<void>>(
						async (id, status) => {
							if (id === 'PVTI_item18' && status === 'todo') {
								throw new Error('board rejected the move');
							}
						},
					);
				} else {
					deps.pm.addLabel = vi.fn<(id: string, name: string) => Promise<void>>(async (id) => {
						if (id === 'PVTI_item18') throw new Error('label write failed: 502');
					});
				}
				return deps;
			}

			it.each([
				['the source task’s ToDo move', 'move' as const, 'board rejected the move'],
				['the source task’s planned label', 'label' as const, 'label write failed: 502'],
			])('when %s failed after the children moved', async (_name, write, message) => {
				const first = failingParentWrite(onBoard(makeDeps(), board), write);
				await expect(
					runPlanningPhase({ ...first, runId: 'run-A', autoAdvance: true }),
				).rejects.toThrow(message);
				// The failed attempt really did leave both children in ToDo — the state
				// the retry has to finish the job for.
				for (const childId of CHILD_IDS) {
					expect(first.pm.moveWorkItem).toHaveBeenCalledWith(childId, 'todo');
				}

				const retry = onBoard(makeDeps(), board);
				const result = await runPlanningPhase({ ...retry, runId: 'run-A', autoAdvance: true });

				// The retry short-circuits on its own plan comment, so it re-splits
				// nothing and re-advances nothing — and still reports every child, which
				// is the only thing that gets each one its synthetic next-phase job.
				expect(retry.pm.createWorkItem).not.toHaveBeenCalled();
				expect(result.split).toBeUndefined();
				expect(result.advancedItemIds).toEqual(CHILD_IDS);
				for (const childId of CHILD_IDS) {
					expect(retry.pm.moveWorkItem).not.toHaveBeenCalledWith(childId, 'todo');
				}
				// And the write that failed is the one the retry completes.
				expect(retry.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_item18', 'todo');
				expect(retry.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', PLANNED_LABEL);
			});

			it('reports only the children whose advance really landed', async () => {
				const first = onBoard(makeDeps(), board);
				// Child 1's advance is refused — best-effort, so it stays in Planning with
				// a `ready` note — and then the parent's move fails.
				first.pm.moveWorkItem = vi.fn<(id: string, status: string) => Promise<void>>(
					async (id, status) => {
						if (status !== 'todo') return;
						if (id === 'PVTI_child1') throw new Error('board rejected the move');
						if (id === 'PVTI_item18') throw new Error('board rejected the move');
					},
				);
				await expect(
					runPlanningPhase({ ...first, runId: 'run-A', autoAdvance: true }),
				).rejects.toThrow('board rejected the move');

				const result = await runPlanningPhase({
					...onBoard(makeDeps(), board),
					runId: 'run-A',
					autoAdvance: true,
				});

				// The advance is read off each child's split-note outcome token, written
				// by the attempt that made the move and only where it landed — never off
				// the card's status, which the DB-free path's narrow frame does not carry.
				expect(result.advancedItemIds).toEqual(['PVTI_child2']);
			});

			it('recovers nothing, at one lookup, when the delivery advanced no children', async () => {
				const first = failingParentWrite(onBoard(makeDeps(), board), 'label');
				// `autoAdvance` off: the children stay in Planning, so there is nothing
				// for the retry to recover — and it must not invent a card id. The label
				// is the write that fails here, since with no auto-advance the source
				// task has no move to fail on.
				await expect(runPlanningPhase({ ...first, runId: 'run-A' })).rejects.toThrow(
					'label write failed: 502',
				);

				const retry = onBoard(makeDeps(), board);
				const result = await runPlanningPhase({ ...retry, runId: 'run-A', autoAdvance: true });

				expect(result.advancedItemIds).toBeUndefined();
				// The scan stops at the first child with no `advanced` note rather than
				// walking the board: two children plus the gap that ends the split.
				expect(retry.pm.findWorkItemByDescriptionMarker).toHaveBeenCalledTimes(3);
			});

			// The recovery scan covers a fixed number of child indices, so the split's
			// own size is capped at that same number — one constant, enforced when the
			// proposal is read, before a single card exists. These three cover the seam
			// between the two: the cap refusing an over-sized proposal, the scan
			// recovering a split that sits exactly on it, and the scan refusing to call
			// a prefix a complete answer.
			describe('the split size and the recovery scan share one bound', () => {
				/** A proposed split naming `count` siblings, in the planner's own shape. */
				const splitOf = (count: number) =>
					JSON.stringify({
						sharedName: SHARED_NAME,
						mainTask: { title: 'First slice', description: 'The first slice' },
						subTasks: Array.from({ length: count }, (_, index) => ({
							title: `Slice ${index + 2}`,
							description: `The slice ${index + 2}`,
							plan: `# Plan ${index + 2}\n\nBuild it.`,
						})),
					});

				/** Advance every child of a maximum-sized split, then fail the parent's label. */
				async function advanceMaxSizedSplit(): Promise<string[]> {
					splitContents = splitOf(MAX_SPLIT_CHILDREN);
					const first = failingParentWrite(onBoard(makeDeps(), board), 'label');
					await expect(
						runPlanningPhase({ ...first, runId: 'run-A', autoAdvance: true }),
					).rejects.toThrow('label write failed: 502');
					const childIds = board.items.map((item) => item.id);
					expect(childIds).toHaveLength(MAX_SPLIT_CHILDREN);
					for (const childId of childIds) {
						expect(first.pm.moveWorkItem).toHaveBeenCalledWith(childId, 'todo');
					}
					return childIds;
				}

				it('refuses a proposal naming more children than the scan covers, before any board write', async () => {
					splitContents = splitOf(MAX_SPLIT_CHILDREN + 1);
					const deps = onBoard(makeDeps(), board);

					await expect(
						runPlanningPhase({ ...deps, runId: 'run-A', autoAdvance: true }),
					).rejects.toThrow(`at most ${MAX_SPLIT_CHILDREN} subTasks`);

					// Rejected while it is still only a file: no card, no plan comment, and
					// the source task neither advanced nor marked planned — so there is no
					// half-applied split for a retry to have to reason about.
					expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
					expect(deps.pm.addComment).not.toHaveBeenCalled();
					expect(deps.pm.moveWorkItem).not.toHaveBeenCalled();
					expect(deps.pm.addLabel).not.toHaveBeenCalled();
				});

				it('recovers every child of a split sitting exactly on the bound', async () => {
					const childIds = await advanceMaxSizedSplit();

					const retry = onBoard(makeDeps(), board);
					const result = await runPlanningPhase({ ...retry, runId: 'run-A', autoAdvance: true });

					// The largest split the cap allows is still recovered whole — the scan
					// reaching its last legal index is the normal end of a maximum-sized
					// split, not a truncation.
					expect(result.advancedItemIds).toEqual(childIds);
					expect(retry.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', PLANNED_LABEL);
				});

				it('fails the phase rather than reporting a prefix when a delivery runs past the bound', async () => {
					const childIds = await advanceMaxSizedSplit();
					// A card one index past the last legal one — the state only a split that
					// escaped the cap could leave. Reporting the 64 already read would tell
					// the worker "this is all of them", stranding the last child for good;
					// failing keeps the delivery retryable.
					board.items.push(
						createMockWorkItem({
							id: 'PVTI_overflow',
							title: 'One phase too many',
							description: `A slice too far. ${splitChildMarker('run-A', MAX_SPLIT_CHILDREN)}`,
							url: 'https://example.test/PVTI_overflow',
						}),
					);

					const retry = onBoard(makeDeps(), board);
					await expect(
						runPlanningPhase({ ...retry, runId: 'run-A', autoAdvance: true }),
					).rejects.toThrow(`more than ${MAX_SPLIT_CHILDREN} split children`);
					expect(childIds).toHaveLength(MAX_SPLIT_CHILDREN);
				});
			});
		});

		it('still performs its own split for a genuine replan — a new run, hence a new identity', async () => {
			await runPlanningPhase({ ...onBoard(makeDeps(), board), runId: 'run-A' });
			expect(titlesOn(board)).toEqual(CHILD_TITLES);

			const replan = onBoard(makeDeps(), board);
			await runPlanningPhase({ ...replan, runId: 'run-B' });

			// A replan is a new decomposition, not a resumption of the old one.
			expect(replan.pm.createWorkItem).toHaveBeenCalledTimes(2);
			expect(titlesOn(board)).toEqual([...CHILD_TITLES, ...CHILD_TITLES]);
		});

		it("keeps the delivery's marker in the child's body through the preplan contract write", async () => {
			await runPlanningPhase({ ...onBoard(makeDeps(), board), runId: 'run-A' });

			// The marker has to survive the description rewrite that embeds the preplan,
			// or the next retry could not recognise the child — and it is inside the
			// human part the contract's hash is computed over, so the child still reads
			// as validly preplanned.
			const child = board.items[0] as WorkItem;
			expect(child.description).toContain('<!-- swarm-split-child:run-A:0 -->');
			expect(child.description).toContain('swarm-preplan:v1');
			expect(isPreplanSkip(evaluatePreplan({ ...child, url: child.url }))).toBe(true);
		});

		it('does not look a child up when the run has no delivery identity to key on', async () => {
			const deps = onBoard(makeDeps(), board);
			await runPlanningPhase(deps);

			expect(deps.pm.findWorkItemByDescriptionMarker).not.toHaveBeenCalled();
			expect(board.items[0]?.description).not.toContain('swarm-split-child:');
		});

		it("leaves the dependents' blocked-by lists exactly as a single clean run does (issue #890)", async () => {
			/** One board seeded with an external issue recorded as blocked by the parent. */
			function withExternalDependent(): Board {
				return {
					items: [],
					comments: [],
					blockedBy: new Map([['PVTI_dep', new Set(['PVTI_item18'])]]),
					externals: [
						createMockWorkItem({
							id: 'PVTI_dep',
							title: 'Waiting work',
							url: 'https://example.test/PVTI_dep',
						}),
					],
				};
			}
			const snapshot = (b: Board) =>
				Object.fromEntries(
					[...b.blockedBy.entries()]
						.sort(([a], [c]) => a.localeCompare(c))
						.map(([id, ids]) => [id, [...ids].sort()]),
				);

			const cleanBoard = withExternalDependent();
			await runPlanningPhase({ ...onBoard(makeDeps(), cleanBoard), runId: 'run-clean' });

			const retriedBoard = withExternalDependent();
			const first = onBoard(makeDeps(), retriedBoard);
			failCreateOnCall(first, 2);
			await expect(runPlanningPhase({ ...first, runId: 'run-A' })).rejects.toThrow(
				'create-item failed: 502',
			);
			await runPlanningPhase({ ...onBoard(makeDeps(), retriedBoard), runId: 'run-A' });

			// The dependent waits for the whole original scope — every phase — and each
			// child is still blocked by its own predecessors and by nothing else, so the
			// resumed delivery neither double-applies nor invents a sibling edge.
			expect(snapshot(cleanBoard)).toEqual({
				PVTI_child1: ['PVTI_item18'],
				PVTI_child2: ['PVTI_child1', 'PVTI_item18'],
				PVTI_dep: ['PVTI_child1', 'PVTI_child2', 'PVTI_item18'],
			});
			expect(snapshot(retriedBoard)).toEqual(snapshot(cleanBoard));
		});

		it('records the item’s inherited blockers once however often the split is delivered (issue #1508)', async () => {
			/** One board seeded with an outside card the parent is natively blocked by. */
			function withOutsideBlocker(): Board {
				return {
					items: [],
					comments: [],
					blockedBy: new Map([['PVTI_item18', new Set(['PVTI_ext'])]]),
					externals: [
						createMockWorkItem({
							id: 'PVTI_ext',
							title: 'Outside prerequisite',
							url: 'https://example.test/PVTI_ext',
						}),
					],
				};
			}
			/** Every edge write the attempts make, so a later delivery that wrote again shows. */
			function recordingWrites(deps: ReturnType<typeof makeDeps>, writes: string[]) {
				const add = deps.pm.addBlockedBy.getMockImplementation();
				deps.pm.addBlockedBy.mockImplementation(async (id, blockerId) => {
					writes.push(`${id}<-${blockerId}`);
					await add?.(id, blockerId);
				});
				// The gate's own read fails, as in the incident, so the split runs at all.
				deps.pm.listBlockers.mockRejectedValueOnce(new Error('blockers read failed: 502'));
				return deps;
			}
			const snapshot = (b: Board) =>
				Object.fromEntries(
					[...b.blockedBy.entries()]
						.sort(([a], [c]) => a.localeCompare(c))
						.map(([id, ids]) => [id, [...ids].sort()]),
				);

			const cleanBoard = withOutsideBlocker();
			await runPlanningPhase({
				...recordingWrites(onBoard(makeDeps(), cleanBoard), []),
				runId: 'run-clean',
			});

			const retriedBoard = withOutsideBlocker();
			const writes: string[] = [];
			const first = recordingWrites(onBoard(makeDeps(), retriedBoard), writes);
			failCreateOnCall(first, 2);
			await expect(runPlanningPhase({ ...first, runId: 'run-A' })).rejects.toThrow(
				'create-item failed: 502',
			);
			await runPlanningPhase({
				...recordingWrites(onBoard(makeDeps(), retriedBoard), writes),
				runId: 'run-A',
			});
			// A third delivery of the finished split writes nothing new at all.
			const afterRetry = writes.length;
			await runPlanningPhase({
				...recordingWrites(onBoard(makeDeps(), retriedBoard), writes),
				runId: 'run-A',
			});

			expect(snapshot(cleanBoard)).toEqual({
				PVTI_child1: ['PVTI_ext', 'PVTI_item18'],
				PVTI_child2: ['PVTI_child1', 'PVTI_ext', 'PVTI_item18'],
				PVTI_item18: ['PVTI_ext'],
			});
			expect(snapshot(retriedBoard)).toEqual(snapshot(cleanBoard));
			expect(writes.length).toBe(afterRetry);
		});
	});

	/**
	 * A split of an item from a multi-repository project's non-default repository
	 * creates its children in that repository, not the project's first entry (issue
	 * #1085) — and a retried delivery re-finds them there.
	 */
	describe('a split creates its children in the parent’s repository (issue #1085)', () => {
		const [PLATFORM, MOBILE] = createMockProjectRepositoryPair([
			'SmartTechBrewery/under-control-platform',
			'SmartTechBrewery/under-control-mobile',
		]);

		beforeEach(() => {
			splitExists = true;
			splitContents = JSON.stringify({
				sharedName: SHARED_NAME,
				mainTask: { title: 'First slice', description: 'Shared module' },
				subTasks: [
					{ title: 'Second slice', description: 'Android', plan: '# Plan 2\n\nBuild it.' },
					{ title: 'Third slice', description: 'iOS', plan: '# Plan 3\n\nShip it.' },
				],
			});
		});

		/**
		 * A provider whose cards live in repositories: created where the input names
		 * (else the provider's default entry, as GitHub Projects does), and found by
		 * marker only in the repository asked about.
		 */
		function repositoryBoard(deps: ReturnType<typeof makeDeps>, items: WorkItem[]) {
			deps.pm.createWorkItem.mockImplementation(async (input) => {
				const id = `PVTI_child${items.length + 1}`;
				const item = createMockWorkItem({
					id,
					title: input.title,
					description: input.description,
					url: `https://example.test/${id}`,
					taskRepository: input.repository ?? PLATFORM.repo,
				});
				items.push(item);
				return item;
			});
			deps.pm.findWorkItemByDescriptionMarker.mockImplementation(async (marker, repository) =>
				items.find(
					(item) =>
						item.taskRepository === (repository ?? PLATFORM.repo) &&
						item.description.includes(marker),
				),
			);
			return deps;
		}

		it('creates every child of a non-default repository’s item in that repository, wired as usual', async () => {
			const items: WorkItem[] = [];
			const deps = repositoryBoard(makeDeps(), items);

			await runPlanningPhase({ ...deps, project: MOBILE, runId: 'run-A' });

			expect(deps.pm.createWorkItem).toHaveBeenCalledTimes(2);
			for (const call of deps.pm.createWorkItem.mock.calls) {
				expect(call[0]).toMatchObject({
					repository: MOBILE.repo,
					status: 'backlog',
					labels: ['swarm', SPLIT_CHILD_LABEL],
				});
			}
			expect(items.map((item) => item.taskRepository)).toEqual([MOBILE.repo, MOBILE.repo]);
			// The replay guard looked where the children are created.
			for (const call of deps.pm.findWorkItemByDescriptionMarker.mock.calls) {
				expect(call[1]).toBe(MOBILE.repo);
			}
			// Placed in their starting status, labelled planned, and chained behind
			// their predecessors exactly as a single-repository split is.
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_child1', 'planning');
			expect(deps.pm.moveWorkItem).toHaveBeenCalledWith('PVTI_child2', 'planning');
			expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_child1', PLANNED_LABEL);
			expect(deps.pm.addBlockedBy).toHaveBeenCalledWith('PVTI_child1', 'PVTI_item18');
			expect(deps.pm.addBlockedBy).toHaveBeenCalledWith('PVTI_child2', 'PVTI_item18');
			expect(deps.pm.addBlockedBy).toHaveBeenCalledWith('PVTI_child2', 'PVTI_child1');
		});

		it('keeps creating children in the default repository for its own items', async () => {
			const items: WorkItem[] = [];
			const deps = repositoryBoard(makeDeps(), items);

			await runPlanningPhase({ ...deps, project: PLATFORM, runId: 'run-A' });

			for (const call of deps.pm.createWorkItem.mock.calls) {
				expect(call[0].repository).toBe(PLATFORM.repo);
			}
			expect(items.map((item) => item.taskRepository)).toEqual([PLATFORM.repo, PLATFORM.repo]);
		});

		it('re-finds a child it already created in that repository instead of duplicating it', async () => {
			const items: WorkItem[] = [];
			const first = repositoryBoard(makeDeps(), items);
			const create = first.pm.createWorkItem.getMockImplementation();
			let calls = 0;
			first.pm.createWorkItem.mockImplementation(async (input) => {
				calls += 1;
				if (calls === 2) throw new Error('create-item failed: 502');
				return create?.(input) as ReturnType<NonNullable<typeof create>>;
			});
			await expect(runPlanningPhase({ ...first, project: MOBILE, runId: 'run-A' })).rejects.toThrow(
				'create-item failed: 502',
			);
			expect(items).toHaveLength(1);

			const retry = repositoryBoard(makeDeps(), items);
			await runPlanningPhase({ ...retry, project: MOBILE, runId: 'run-A' });

			// Phase 2 was adopted from the mobile repository; only phase 3 was created.
			expect(retry.pm.createWorkItem).toHaveBeenCalledTimes(1);
			expect(items.map((item) => item.title)).toEqual([
				splitTitle(2, 3, 'Second slice'),
				splitTitle(3, 3, 'Third slice'),
			]);
			expect(items.map((item) => item.taskRepository)).toEqual([MOBILE.repo, MOBILE.repo]);
		});

		it('recovers advanced children from that repository when the split was already applied', async () => {
			const deps = makeDeps();
			// This delivery already posted its plan comment, so the split is skipped and
			// only the children it advanced are recovered (issue #911).
			deps.pm.findComment.mockImplementation(async (itemId, marker) =>
				itemId === 'PVTI_item18' && marker.includes('run-A') ? 'existing-comment' : undefined,
			);

			await runPlanningPhase({ ...deps, project: MOBILE, runId: 'run-A', autoAdvance: true });

			expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
			expect(deps.pm.findWorkItemByDescriptionMarker).toHaveBeenCalledWith(
				splitChildMarker('run-A', 0),
				MOBILE.repo,
			);
		});
	});

	/**
	 * The opt-in autonomous fact-check pass (`verifyPlan`, issue #818): a second
	 * `runAgent` call in the same read-only worktree, made after the plan is read
	 * and before anything is posted or applied to the board.
	 */
	describe('plan verification', () => {
		/**
		 * Make the verification run (the second `runAgent` call) behave like a real
		 * verifier: `edit` mutates the on-disk artifacts in place, then the run
		 * settles as `outcome` — an `AgentCliResult` to resolve, or an `Error` to throw.
		 */
		function onVerification(
			deps: ReturnType<typeof makeDeps>,
			edit: () => void = () => {},
			outcome: AgentCliResult | Error = agentResult(),
		): void {
			deps.runAgent.mockImplementation(async (opts) => {
				if (opts.logContext?.step !== 'verify-plan') return agentResult();
				edit();
				if (outcome instanceof Error) throw outcome;
				return outcome;
			});
		}

		const CORRECTED_PLAN =
			'## Scope gate\n- Why this is one task: cohesive change\n- Affected areas / files: planning.ts\n- Explicitly out of scope: none\n\n# Plan\n\n1. Do the thing in `src/pipeline/planning.ts` _([plan-verify] the file is planning.ts)_.';

		const splitFixture = (plan: string) =>
			JSON.stringify({
				sharedName: SHARED_NAME,
				mainTask: { title: 'First slice', description: 'Just the API' },
				subTasks: [{ title: 'Second slice', description: 'The UI', plan }],
			});

		it('is off by default: one agent run, and no verification is reported', async () => {
			const deps = makeDeps();
			const result = await runPlanningPhase(deps);

			expect(deps.runAgent).toHaveBeenCalledTimes(1);
			expect(result.verification).toBeUndefined();
		});

		it('runs a second, session-less agent in the same worktree when verifyPlan is on', async () => {
			const deps = makeDeps();
			await runPlanningPhase({ ...deps, verifyPlan: true, sessionId: 'sess-1' });

			expect(deps.runAgent).toHaveBeenCalledTimes(2);
			const verifyArgs = deps.runAgent.mock.calls[1][0];
			expect(verifyArgs.cwd).toBe(WORKTREE_PATH);
			expect(verifyArgs.args?.[0]).toContain(PROPOSED_PLAN_FILENAME);
			expect(verifyArgs.args?.[0]).toMatch(/fact-check/i);
			// A fresh process with no memory of how the plan was authored.
			expect(verifyArgs.sessionId).toBeUndefined();
			expect(verifyArgs.resumeSessionId).toBeUndefined();
		});

		it('posts the corrected plan, not the original', async () => {
			const deps = makeDeps();
			onVerification(deps, () => {
				planContents = CORRECTED_PLAN;
			});

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			expect(deps.pm.addComment.mock.calls[0][1]).toContain('[plan-verify]');
			expect(result.plan).toBe(appendPlanVerifiedNote(CORRECTED_PLAN, true));
			expect(result.verification).toEqual({ ran: true, corrected: true });
		});

		it('gives split children the corrected sibling plan', async () => {
			splitExists = true;
			splitContents = splitFixture('# UI plan\n\n1. Edit `src/wrong.ts`.');
			const deps = makeDeps();
			onVerification(deps, () => {
				splitContents = splitFixture('# UI plan\n\n1. Edit `src/right.ts` _([plan-verify] path)_.');
			});

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			const embedded = deps.pm.updateWorkItem.mock.calls.find(
				(call) => call[0] === 'PVTI_Second slice',
			)?.[1].description;
			expect(planFromMarker(embedded ?? '', 'Second slice')).toContain('src/right.ts');
			expect(result.verification).toEqual({ ran: true, corrected: true });
		});

		it('reports no correction when the verifier changed nothing', async () => {
			const deps = makeDeps();
			onVerification(deps);
			const original = planContents;

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			expect(result.plan).toBe(appendPlanVerifiedNote(original, false));
			expect(result.verification).toEqual({ ran: true, corrected: false });
			expect(deps.pm.addComment.mock.calls[0][1]).toContain(original);
		});

		/**
		 * Recording that the pass ran (issue #831). A clean pass corrects nothing, so
		 * without this note a posted plan reads identically whether it was verified
		 * and found accurate, never verified, or verified by a pass that failed.
		 */
		describe('fact-check note', () => {
			it('states on the posted plan that a clean pass checked it', async () => {
				const deps = makeDeps();
				onVerification(deps);

				await runPlanningPhase({ ...deps, verifyPlan: true });

				const body = deps.pm.addComment.mock.calls[0][1];
				expect(body).toContain(PLAN_VERIFIED_NOTE);
				expect(body).toMatch(/no inaccuracies found/);
				// The pass corrected nothing, so nothing is marked inline either.
				expect(body).not.toContain('[plan-verify]');
			});

			it('keeps the inline correction markers and points at them', async () => {
				const deps = makeDeps();
				onVerification(deps, () => {
					planContents = CORRECTED_PLAN;
				});

				await runPlanningPhase({ ...deps, verifyPlan: true });

				const posted = deps.pm.addComment.mock.calls[0][1];
				expect(posted).toContain('[plan-verify] the file is planning.ts');
				expect(posted).toContain(PLAN_VERIFIED_NOTE);
				expect(posted).not.toMatch(/no inaccuracies found/);
			});

			it("stamps every split child's preplan, corrected or not", async () => {
				splitExists = true;
				splitContents = splitFixture('# UI plan\n\n1. Build it.');
				const deps = makeDeps();
				onVerification(deps);

				await runPlanningPhase({ ...deps, verifyPlan: true });

				// Both the child's embedded (replayed) plan and the Preplan comment the
				// operator actually reads come from the same annotated `subTasks[].plan`.
				const embedded = deps.pm.updateWorkItem.mock.calls.find(
					(call) => call[0] === 'PVTI_Second slice',
				)?.[1].description;
				expect(planFromMarker(embedded ?? '', 'Second slice')).toContain(PLAN_VERIFIED_NOTE);
				const preplanComment = deps.pm.addComment.mock.calls.find(
					(call) => call[0] === 'PVTI_Second slice',
				)?.[1];
				expect(preplanComment).toContain(PLAN_VERIFIED_NOTE);
			});

			it('leaves no note when the pass failed and the unverified plan was kept', async () => {
				splitExists = true;
				splitContents = splitFixture('# UI plan\n\n1. Build it.');
				const deps = makeDeps();
				onVerification(deps, () => {}, new Error('spawn ENOENT'));

				const result = await runPlanningPhase({ ...deps, verifyPlan: true });

				expect(result.plan).not.toContain(PLAN_VERIFIED_NOTE);
				expect(deps.pm.addComment.mock.calls[0][1]).not.toContain(PLAN_VERIFIED_NOTE);
				expect(splitContents).not.toContain(PLAN_VERIFIED_NOTE);
			});

			it('leaves no note when verification was never asked for', async () => {
				splitExists = true;
				splitContents = splitFixture('# UI plan\n\n1. Build it.');
				const deps = makeDeps();

				const result = await runPlanningPhase(deps);

				expect(result.plan).not.toContain(PLAN_VERIFIED_NOTE);
				expect(deps.pm.addComment.mock.calls[0][1]).not.toContain(PLAN_VERIFIED_NOTE);
				expect(splitContents).not.toContain(PLAN_VERIFIED_NOTE);
			});
		});

		// Best-effort: the phase completes on the original plan whichever way the
		// verification run fails.
		const failures: [string, AgentCliResult | Error][] = [
			['a non-zero exit', agentResult({ exitCode: 1 })],
			['a timeout', agentResult({ exitCode: null, timedOut: true })],
			['a throw', new Error('spawn ENOENT')],
		];
		for (const [label, outcome] of failures) {
			it(`does not fail Planning on ${label}`, async () => {
				const deps = makeDeps();
				const original = planContents;
				onVerification(deps, () => {}, outcome);

				const result = await runPlanningPhase({ ...deps, verifyPlan: true });

				expect(result.plan).toBe(original);
				expect(result.verification).toEqual({ ran: false, corrected: false });
				expect(deps.pm.addComment).toHaveBeenCalledTimes(1);
				expect(deps.pm.addLabel).toHaveBeenCalledWith('PVTI_item18', 'planned');
			});
		}

		it('propagates cancellation during verification without applying the plan', async () => {
			const deps = makeDeps();
			onVerification(deps, () => {}, agentResult({ exitCode: null, aborted: true }));

			await expect(runPlanningPhase({ ...deps, verifyPlan: true })).rejects.toThrow(/cancelled/);

			expect(deps.pm.addComment).not.toHaveBeenCalled();
			expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
			expect(deps.pm.addLabel).not.toHaveBeenCalled();
		});

		it('restores a half-written split file left behind by a failed verifier', async () => {
			splitExists = true;
			splitContents = splitFixture('# UI plan\n\n1. Build it.');
			const deps = makeDeps();
			// A killed verifier can leave malformed JSON behind; `readProposedSplit`
			// would throw on it and fail an otherwise-complete Planning run.
			onVerification(
				deps,
				() => {
					splitContents = '{"subTasks": [';
				},
				new Error('killed'),
			);

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			expect(result.verification).toEqual({ ran: false, corrected: false });
			// The restored split still applies — the original plan, unverified.
			expect(deps.pm.createWorkItem).toHaveBeenCalledTimes(1);
			expect(
				planFromMarker(
					deps.pm.updateWorkItem.mock.calls.find((call) => call[0] === 'PVTI_Second slice')?.[1]
						.description ?? '',
					'Second slice',
				),
			).toBe('# UI plan\n\n1. Build it.');
		});

		it('restores malformed split output from a successful verifier', async () => {
			splitExists = true;
			splitContents = splitFixture('# UI plan\n\n1. Build it.');
			const deps = makeDeps();
			onVerification(deps, () => {
				splitContents = '{"subTasks": [';
			});

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			expect(result.verification).toEqual({ ran: false, corrected: false });
			expect(deps.pm.createWorkItem).toHaveBeenCalledTimes(1);
			expect(
				planFromMarker(
					deps.pm.updateWorkItem.mock.calls.find((call) => call[0] === 'PVTI_Second slice')?.[1]
						.description ?? '',
					'Second slice',
				),
			).toBe('# UI plan\n\n1. Build it.');
		});

		it('restores a scope gate removed by a successful verifier', async () => {
			const deps = makeDeps();
			const original = planContents;
			onVerification(deps, () => {
				planContents = '# Plan\n\n1. Broken correction.';
			});

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			expect(result.plan).toBe(original);
			expect(result.verification).toEqual({ ran: false, corrected: false });
			expect(deps.pm.addComment.mock.calls[0][1]).toContain(original);
		});

		it('removes a split file created by a failed verifier', async () => {
			const deps = makeDeps();
			onVerification(
				deps,
				() => {
					splitExists = true;
					splitContents = splitFixture('# Untrusted split plan');
				},
				new Error('killed'),
			);

			await runPlanningPhase({ ...deps, verifyPlan: true });

			expect(splitExists).toBe(false);
			expect(deps.pm.createWorkItem).not.toHaveBeenCalled();
		});

		it('reverts the scope declaration the verifier is never allowed to touch', async () => {
			const deps = makeDeps();
			const original = scopeContents;
			onVerification(deps, () => {
				scopeContents = JSON.stringify({
					whyOneTask: 'Rewritten by the verifier.',
					independentConcerns: ['a', 'b'],
					affectedAreas: [],
					outOfScope: [],
				});
			});

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			// An edited scope file would otherwise flip the split gate; reverting it is
			// not a "correction" either.
			expect(scopeContents).toBe(original);
			expect(result.planningScope?.independentConcerns).toEqual(['the planning phase']);
			expect(result.verification).toEqual({ ran: true, corrected: false });
		});

		it('keeps an unchanged verified plan normalized like the unverified path', async () => {
			planContents = `\n${planContents}\n`;
			const normalized = planContents.trim();
			const deps = makeDeps();
			onVerification(deps);

			const result = await runPlanningPhase({ ...deps, verifyPlan: true });

			expect(result.plan).toBe(appendPlanVerifiedNote(normalized, false));
			expect(deps.pm.addComment.mock.calls[0][1]).toContain(normalized);
		});

		it('runs no agent at all for a preplanned split child, even with verifyPlan on', async () => {
			const deps = makeDeps();
			const result = await runPlanningPhase({
				...deps,
				workItem: preplannedChild('# Child plan\n\n1. Do it.'),
				verifyPlan: true,
			});

			expect(deps.runAgent).not.toHaveBeenCalled();
			expect(result.verification).toBeUndefined();
			expect(result.preplanned).toBe(true);
		});
	});
});

describe('buildPlanningPrompt', () => {
	it('instructs writing the plan to proposed_plan.md and forbids code changes', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem({ title: 'T', description: 'D' }));
		expect(prompt).toContain(PROPOSED_PLAN_FILENAME);
		expect(prompt).toMatch(/PLANNING ONLY/);
		expect(prompt).toContain('Do NOT invoke the `solve-issue` skill');
		expect(prompt).toContain('T');
		expect(prompt).toContain('D');
	});

	it('falls back to a placeholder when the work item has no description', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem({ description: '' }));
		expect(prompt).toContain('(no description provided)');
	});

	it('always states the minimal-scope rule (smallest change, no speculative generalization)', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem());
		expect(prompt).toMatch(/SCOPE DISCIPLINE/);
		expect(prompt).toMatch(/smallest change/i);
		expect(prompt).toMatch(/speculative extensibility/i);
		expect(prompt).toMatch(/upper bound of scope/i);
	});

	it('omits split instructions by default', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem());
		expect(prompt).not.toContain(PROPOSED_SPLIT_FILENAME);
		expect(prompt).not.toContain(PROPOSED_SCOPE_FILENAME);
	});

	it('invites splitting when allowSplit is on', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem(), true);
		expect(prompt).toContain(PROPOSED_SPLIT_FILENAME);
		expect(prompt).toMatch(/too large/i);
	});

	it('gives concrete split criteria and requires the scope gate when allowSplit is on', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem(), true);
		expect(prompt).toMatch(/more than 1 INDEPENDENT concern/i);
		expect(prompt).toContain(PROPOSED_SCOPE_FILENAME);
		expect(prompt).toMatch(/## Scope gate/);
		expect(prompt).toMatch(/Why this is one task/);
		expect(prompt).toMatch(/Affected areas/);
		expect(prompt).toMatch(/Explicitly out of scope/);
		expect(prompt).toContain('independentConcerns');
	});

	it('adapts the prompt instructions dynamically to a raised maxConcerns budget', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem(), true, undefined, 2);
		expect(prompt).toMatch(/more than 2 INDEPENDENT concerns/i);
		expect(prompt).toMatch(/more than 2 entries you MUST split/i);
		expect(prompt).toMatch(/at most 2 entries/i);
	});

	it('asks for one shared task name and the shared-name-first title format (issue #594)', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem(), true);
		expect(prompt).toContain('"sharedName"');
		expect(prompt).toMatch(/CHOOSE ONE SHARED TASK NAME/);
		expect(prompt).toContain(
			'TITLE EVERY\n    TASK "<shared task name> <phase>/<total>: <this phase\'s task>"',
		);
		// The retired phase-first spelling is not offered as an example any more — it
		// is what made every split's cards read alike in the Planning column.
		expect(prompt).toMatch(/never a\n {4}bare "Phase 2\/3: …"/);
		expect(prompt).not.toContain('"Phase 1/3: <title>"');
	});

	it('asks for each child’s real dependencies, not a blanket chain (issue #1176)', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem(), true);
		expect(prompt).toContain('"dependsOn"');
		expect(prompt).toMatch(/DECLARE ONLY REAL DEPENDENCIES/);
		// Docs/config-only overlap is the named case for leaving a child unblocked.
		expect(prompt).toMatch(/only\n {4}expected overlap is documentation/);
		expect(prompt).toMatch(/may name only phases before its own/);
		expect(prompt).not.toMatch(/must never be startable before its/);
	});

	it('states the split-size cap the split file is validated against', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem(), true);
		// The planner is told the limit rather than discovering it as a failed run:
		// the same constant rejects an over-sized split file when it is read.
		expect(prompt).toContain(`Name AT MOST ${MAX_SPLIT_CHILDREN} "subTasks" entries`);
	});

	it('asks for a reusable per-child plan when splitting', () => {
		const prompt = buildPlanningPrompt(createMockWorkItem(), true);
		expect(prompt).toContain('"plan"');
		expect(prompt).toMatch(/plan for EVERY other task/i);
		expect(prompt).toMatch(/acceptance criteria/i);
		expect(prompt).toMatch(/verification/i);
	});
});

describe('planCommentBody', () => {
	it('wraps the plan with a header and, by default, a move-it-yourself hint', () => {
		const body = planCommentBody('step one');
		expect(body).toContain('Proposed implementation plan');
		expect(body).toContain('step one');
		expect(body).toContain('ToDo');
		expect(body).toMatch(/Move this item/);
	});

	it('says the item is moving automatically when autoAdvance is on', () => {
		const body = planCommentBody('step one', true);
		expect(body).toMatch(/moving to \*\*ToDo\*\* automatically/);
	});

	it('appends a per-delivery marker when a delivery id is given, and omits it otherwise', () => {
		expect(planCommentBody('step one', false, 'run-42')).toContain(
			'<!-- swarm-planning-delivery:run-42 -->',
		);
		expect(planCommentBody('step one')).not.toContain('swarm-planning-delivery');
	});

	it('is recognizable as SWARM-generated even without a delivery id (issue #443)', () => {
		// Comment loop prevention keys on this marker; the `_Generated by SWARM…_`
		// footer covers the direct/test invocation that has no delivery marker.
		expect(isSwarmGeneratedBody(planCommentBody('step one'))).toBe(true);
		expect(isSwarmGeneratedBody(planCommentBody('step one', true))).toBe(true);
	});
});

describe('splitChildCommentBody', () => {
	// The only SWARM comment with no per-delivery marker of its own, so the footer
	// is the whole of its loop-prevention coverage (issue #443).
	it('is recognizable as SWARM-generated', () => {
		const parent = createMockWorkItem({ title: 'Big task', url: 'https://x/issues/1' });
		expect(
			isSwarmGeneratedBody(
				splitChildCommentBody(parent, [], 2, 3, {
					preplanPublished: true,
					planned: true,
					prepared: true,
					advanced: false,
				}),
			),
		).toBe(true);
		expect(
			isSwarmGeneratedBody(
				splitChildCommentBody(parent, [{ phaseNumber: 1, item: parent }], 2, 3, {
					preplanPublished: false,
					planned: false,
					prepared: false,
					advanced: false,
				}),
			),
		).toBe(true);
	});

	// Four branches: three since issue #737, because a child stranded in Backlog
	// behaves differently depending on which step stranded it — and "move it to
	// Planning and SWARM will plan it" is true of only one of them — plus the
	// auto-advanced child (issue #911), for which the prepared branch's "it will not
	// move to ToDo on its own" is a plain falsehood.
	it('tells an auto-advanced child it is already in ToDo and still waits its turn', () => {
		const parent = createMockWorkItem({ title: 'Big task', url: 'https://x/issues/1' });
		const body = splitChildCommentBody(parent, [{ phaseNumber: 1, item: parent }], 2, 3, {
			preplanPublished: true,
			planned: true,
			prepared: true,
			advanced: true,
		});
		expect(body).toContain('moved it to **ToDo**');
		expect(body).toContain('stays blocked until the phases');
		expect(body).toContain('remove the `planned` label');
		// The card is already where the prepared branch tells the reader to put it, so
		// that instruction must not survive onto this one (issue #431's honesty rule).
		expect(body).not.toMatch(/move (the item|it) to \*\*ToDo\*\* when you are ready/);
		expect(body).not.toContain('placed it in **Planning**');
		expect(body).not.toContain('remains in **Backlog**');
	});

	it('names each blocker by its own phase number, not its position in the list (issue #1176)', () => {
		const parent = createMockWorkItem({ title: 'Big task', url: 'https://x/issues/1' });
		const phase2 = createMockWorkItem({ title: 'Phase two', url: 'https://x/issues/2' });
		const body = splitChildCommentBody(
			parent,
			[
				{ phaseNumber: 1, item: parent },
				{ phaseNumber: 3, item: phase2 },
			],
			4,
			4,
			{ preplanPublished: true, planned: true, prepared: true, advanced: false },
		);
		expect(body).toContain('- Phase 1: Big task (https://x/issues/1)');
		expect(body).toContain('- Phase 3: Phase two (https://x/issues/2)');
		expect(body).not.toContain('- Phase 2: ');
	});

	it('tells an independent child nothing blocks it, in every lifecycle branch that mentions blockers', () => {
		const parent = createMockWorkItem({ title: 'Big task', url: 'https://x/issues/1' });
		for (const advanced of [true, false]) {
			const body = splitChildCommentBody(parent, [], 2, 3, {
				preplanPublished: true,
				planned: true,
				prepared: true,
				advanced,
			});
			expect(body).not.toContain('**Blocked by**');
			expect(body).toContain('**Not blocked**');
			expect(body).toContain('only a suggested order');
			expect(body).not.toContain('stays blocked until the phases');
			expect(body).toContain('Nothing blocks it');
		}
	});

	it('tells a prepared child how to re-plan: remove `planned`, move Backlog → Planning', () => {
		const parent = createMockWorkItem({ title: 'Big task', url: 'https://x/issues/1' });
		const preparedBody = splitChildCommentBody(parent, [], 2, 3, {
			preplanPublished: true,
			planned: true,
			prepared: true,
			advanced: false,
		});
		expect(preparedBody).toMatch(/move (the item|it) to \*\*ToDo\*\*/);
		expect(preparedBody).toContain('remove the `planned` label');
		expect(preparedBody).toContain('**Backlog → Planning**');
		expect(preparedBody).not.toContain('swarm:replan');
		expect(preparedBody).not.toContain('remains in **Backlog**');
	});

	it('says a plan-saved child stranded in Backlog will not be re-planned', () => {
		const parent = createMockWorkItem({ title: 'Big task', url: 'https://x/issues/1' });
		// The Planning move failed after the marker and the label landed.
		const body = splitChildCommentBody(parent, [{ phaseNumber: 1, item: parent }], 2, 3, {
			preplanPublished: true,
			planned: true,
			prepared: false,
			advanced: false,
		});
		expect(body).toContain('remains in **Backlog** carrying the `planned` label');
		expect(body).toContain('nothing will re-plan it');
		expect(body).toContain('remove the `planned` label first');
		expect(body).not.toMatch(/move (the item|it) to \*\*ToDo\*\*/);
	});

	it('says a plan-less child stranded in Backlog gets a normal Planning run', () => {
		const parent = createMockWorkItem({ title: 'Big task', url: 'https://x/issues/1' });
		const body = splitChildCommentBody(parent, [{ phaseNumber: 1, item: parent }], 2, 3, {
			preplanPublished: false,
			planned: false,
			prepared: false,
			advanced: false,
		});
		expect(body).toContain('remains in **Backlog**');
		expect(body).toContain('with no saved plan');
		expect(body).toContain('run a Planning agent on it normally');
		expect(body).not.toContain('swarm:replan');
		expect(body).not.toMatch(/move (the item|it) to \*\*ToDo\*\*/);
	});
});

describe('preplanCommentBody', () => {
	const contract = buildPreplanContract({
		splitId: 'split-abc',
		childIndex: 1,
		parentUrl: 'https://github.com/o/r/issues/18',
		itemUrl: 'https://github.com/o/r/issues/42',
		humanDescription: 'The UI slice.',
		plan: '# UI plan\n\n1. Build it.',
		generatedAt: '2026-07-14T00:00:00.000Z',
	});

	it('identifies itself as this phase’s preplan and carries the plan verbatim', () => {
		const body = preplanCommentBody(contract, 3, 4);
		expect(body).toContain('## 🗺️ Preplan — Phase 3 of 4');
		expect(body).toContain('# UI plan\n\n1. Build it.');
		expect(body).toContain(
			'A separate comment on this issue reports where this task stands and what to do next.',
		);
		expect(body).not.toContain('comment below');
	});

	it('gives no lifecycle instruction — it is composed before preparation is known to succeed', () => {
		const body = preplanCommentBody(contract, 3, 4);
		// It is published before the marker write and the Planning move, so it cannot
		// honestly tell the operator to move the item on: in the Backlog fallback there
		// is no saved plan, and a move to ToDo would dispatch Implementation on a child
		// that was never planned. The split comment, posted afterwards with the real
		// preparation state, owns that advice.
		expect(body).not.toMatch(/move (the item|it) to \*\*ToDo\*\*/);
		expect(body).not.toContain('swarm:replan');
	});

	it('ends with the split-provenance marker its own prefix identifies', () => {
		const marker = preplanCommentMarker('split-abc', 1);
		expect(marker).toBe('<!-- swarm-preplan-comment:split-abc:1 -->');
		expect(marker.startsWith(PREPLAN_COMMENT_MARKER_PREFIX)).toBe(true);
		expect(preplanCommentBody(contract, 3, 4)).toContain(marker);
		// Distinct token from the authoritative hidden contract marker, so neither
		// can ever be mistaken for the other.
		expect(preplanCommentBody(contract, 3, 4)).not.toContain('<!-- swarm-preplan:v1');
	});
});
