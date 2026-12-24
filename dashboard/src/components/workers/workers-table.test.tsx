// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
	OwnerWorker,
	WorkerActiveRun,
	WorkerRosterEntry,
	WorkerRow,
	WorkerUpdate,
} from '@/types/workers.js';

const {
	projectsListQueryFn,
	viewerAccessQueryFn,
	listMineQueryFn,
	rosterQueryFn,
	setConsentMutate,
	setStatusMutate,
} = vi.hoisted(() => ({
	projectsListQueryFn: vi.fn(),
	// Issue #1035 — whether the viewer administers each visible project, which is
	// what makes an **Enrolled** switch actionable.
	viewerAccessQueryFn: vi.fn(),
	listMineQueryFn: vi.fn(),
	rosterQueryFn: vi.fn(),
	setConsentMutate: vi.fn(),
	setStatusMutate: vi.fn(),
}));

vi.mock('@/lib/trpc.js', () => ({
	trpc: {
		projects: {
			list: {
				queryOptions: () => ({ queryKey: ['projects.list'], queryFn: projectsListQueryFn }),
			},
			viewerAccess: {
				queryOptions: (input: { projectId: string }) => ({
					queryKey: ['projects.viewerAccess', input],
					queryFn: () => viewerAccessQueryFn(input),
				}),
			},
		},
		workers: {
			listMine: {
				queryOptions: () => ({ queryKey: ['workers.listMine'], queryFn: listMineQueryFn }),
			},
			roster: {
				queryOptions: (input: { projectId: string }) => ({
					queryKey: ['workers.roster', input],
					queryFn: () => rosterQueryFn(input),
				}),
			},
		},
	},
	trpcClient: {
		workers: {
			setConsent: { mutate: setConsentMutate },
			setStatus: { mutate: setStatusMutate },
		},
	},
}));

import { WorkersTable } from './workers-table.js';

const NOW = new Date('2026-07-01T12:00:00.000Z');

function makeWorker(overrides: Partial<WorkerRow> = {}): WorkerRow {
	return {
		workerId: 'worker-1',
		displayName: 'ada-laptop',
		owner: {
			userId: 'u1',
			identifier: 'ada@example.com',
			displayName: 'Ada Lovelace',
		},
		capabilities: ['claude', 'codex'],
		supportedPhases: ['planning', 'implementation', 'review'],
		repositories: ['acme/frontend'],
		hostname: null,
		// The daemon's declared SWARM build and the server's verdict on it (issue #925).
		build: { commit: 'abc1234def5678', dirty: false },
		version: null,
		buildIsCurrent: true,
		supervision: 'unknown',
		connection: 'online',
		lastSeenAt: NOW.toISOString(),
		// In the dispatch pool; a drained machine is the marked exception (issue #926).
		drainingSince: null,
		// No live CLI cool-down (issue #988) — the marked exception is a machine whose
		// own CLI reported a spent usage allowance.
		rateLimits: [],
		loginRequiredClis: [],
		// Never asked to update (issue #978) — the `Updating` mark's absent case.
		update: null,
		currentRun: null,
		enrollments: [{ projectId: 'proj-a', status: 'active', allowedClis: ['claude', 'codex'] }],
		...overrides,
	};
}

/** A board-driven active job, as `workers.list` reports it (issue #473). */
function makeActiveRun(overrides: Partial<WorkerActiveRun> = {}): WorkerActiveRun {
	return {
		runId: 'run-7',
		projectId: 'proj-a',
		repository: 'acme/widgets',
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

function makeRosterEntry(overrides: Partial<WorkerRosterEntry> = {}): WorkerRosterEntry {
	return {
		enrollmentId: 'enr-1',
		workerId: 'worker-1',
		projectId: 'proj-a',
		displayName: 'ada-laptop',
		owner: {
			userId: 'u1',
			identifier: 'ada@example.com',
			displayName: 'Ada Lovelace',
		},
		capabilities: ['claude', 'codex'],
		status: 'active',
		allowedClis: ['claude'],
		allowedPhases: ['implementation'],
		concurrencyAllocation: 1,
		sharingConsent: true,
		isRoutable: true,
		runState: { busy: false, currentRunId: null },
		...overrides,
	};
}

function makeOwnerWorker(overrides: Partial<OwnerWorker> = {}): OwnerWorker {
	return {
		workerId: 'worker-1',
		displayName: 'ada-laptop',
		capabilities: ['claude', 'codex'],
		runState: { busy: false, currentRunId: null },
		enrollments: [
			{
				enrollmentId: 'enr-1',
				projectId: 'proj-a',
				status: 'active',
				allowedClis: ['claude'],
				allowedPhases: ['implementation'],
				concurrencyAllocation: 1,
				sharingConsent: true,
				isRoutable: true,
			},
		],
		...overrides,
	};
}

// The table resolves project names/repos via `projects.list`, its own enrollments
// via `workers.listMine`, per-project consent and enrollment status via
// `workers.roster`, and whether the viewer administers each project via
// `projects.viewerAccess`. Wrap in a QueryClient (retry off). By default
// `projects.list` stays pending (raw id fallback), the owner/roster queries are
// empty so no control renders, and the viewer administers nothing — each test
// overrides only what it exercises.
function renderTable(ui: ReactElement) {
	const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	return render(<QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>);
}

beforeEach(() => {
	projectsListQueryFn.mockReset();
	viewerAccessQueryFn.mockReset();
	listMineQueryFn.mockReset();
	rosterQueryFn.mockReset();
	setConsentMutate.mockReset();
	setStatusMutate.mockReset();
	projectsListQueryFn.mockReturnValue(new Promise(() => {}));
	viewerAccessQueryFn.mockResolvedValue({ canAdminister: false });
	listMineQueryFn.mockResolvedValue([]);
	rosterQueryFn.mockResolvedValue([]);
	// Fake only `Date` (fixes `formatRelativeTime`'s "now") so setTimeout stays
	// real and Testing Library's async `findBy*`/`waitFor` resolve normally.
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('WorkersTable connectivity (issue #133)', () => {
	it('shows a connected worker as Online', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} />);
		expect(screen.getByText('Online')).toBeDefined();
	});

	it('shows an offline worker with a relative last-seen time and the exact timestamp as a title', () => {
		const lastSeenAt = new Date(NOW.getTime() - 5 * 60_000).toISOString();
		renderTable(<WorkersTable workers={[makeWorker({ connection: 'offline', lastSeenAt })]} />);

		expect(screen.getByText('Offline')).toBeDefined();
		const relative = screen.getByText('· 5m ago');
		expect(relative.getAttribute('title')).toBe(new Date(lastSeenAt).toLocaleString());
	});

	// Issue #926: draining is an operator state, not a liveness one, so it is a second
	// line under Online/Offline rather than a third value of it.
	it('marks a machine an operator has taken out of the dispatch pool', () => {
		const drainingSince = new Date(NOW.getTime() - 5 * 60_000).toISOString();
		renderTable(<WorkersTable workers={[makeWorker({ drainingSince })]} />);

		const marker = screen.getByText('Draining');
		expect(marker.getAttribute('title')).toBe(
			'Out of the dispatch pool since 5m ago — no new work is given to this machine',
		);
		// Still online: a drained machine is not an outage.
		expect(screen.getByText('Online')).toBeDefined();
	});

	it('marks nothing for a machine that is in the pool', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} />);
		expect(screen.queryByText('Draining')).toBeNull();
	});

	// Issue #1503: one mark per logged-out CLI, so the roster names which machine
	// needs which login without opening it.
	it('marks each CLI that needs a login on the machine, and nothing when none does', () => {
		const observedAt = new Date(NOW.getTime() - 2 * 3_600_000).toISOString();
		const { unmount } = renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						loginRequiredClis: [
							{ cli: 'claude', observedAt, lastObservedAt: observedAt, detail: null },
							{ cli: 'codex', observedAt, lastObservedAt: observedAt, detail: null },
						],
					}),
				]}
			/>,
		);

		const marker = screen.getByText('Login required · claude');
		expect(marker.getAttribute('title')).toContain('first 2h ago');
		expect(screen.getByText('Login required · codex')).toBeDefined();
		unmount();

		renderTable(<WorkersTable workers={[makeWorker()]} />);
		expect(screen.queryByText(/Login required/)).toBeNull();
	});

	it('marks a drained machine that is also offline, without conflating the two', () => {
		renderTable(
			<WorkersTable
				workers={[makeWorker({ connection: 'offline', drainingSince: NOW.toISOString() })]}
			/>,
		);

		expect(screen.getByText('Offline')).toBeDefined();
		expect(screen.getByText('Draining')).toBeDefined();
	});

	it('says a worker that never connected has no last-seen value', () => {
		renderTable(
			<WorkersTable workers={[makeWorker({ connection: 'offline', lastSeenAt: null })]} />,
		);

		const never = screen.getByText('· Never connected');
		expect(never.getAttribute('title')).toBeNull();
	});
});

describe('WorkersTable row content', () => {
	it('renders the machine name, owner, and declared CLI capabilities', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		expect(screen.getByText('ada-laptop')).toBeDefined();
		expect(screen.getByText('Ada Lovelace').getAttribute('title')).toBe('ada@example.com');
		expect(screen.getByText('claude')).toBeDefined();
		expect(screen.getByText('codex')).toBeDefined();
	});

	// Issue #542: the column used to lead with an amber `PLANNING` badge. It promotes
	// no phase now — and lists none, whether or not the daemon declares it; the
	// declared repertoire is the worker detail screen's, in full.
	it('lists only the effective CLIs in Capabilities — no phase badge', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const badges = screen.getByText('claude').parentElement;
		expect([...(badges?.children ?? [])].map((node) => node.textContent)).toEqual([
			'claude',
			'codex',
		]);
		expect(screen.queryByText('planning')).toBeNull();
	});

	it('reads the same for a machine whose daemon declares fewer phases', () => {
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						supportedPhases: ['implementation', 'review', 'respond-to-review'],
					}),
				]}
			/>,
		);

		expect(screen.queryByText('planning')).toBeNull();
		expect(screen.getByText('claude')).toBeDefined();
		expect(screen.getByText('codex')).toBeDefined();
	});

	it('shows only the CLIs at least one enrollment actually allows, not every declared capability', () => {
		// The machine declares three CLIs but this project only turned on one —
		// the chip for the other two would mislead an operator into thinking they
		// can be dispatched here.
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						capabilities: ['claude', 'antigravity', 'codex'],
						enrollments: [{ projectId: 'proj-a', status: 'active', allowedClis: ['claude'] }],
					}),
				]}
			/>,
		);

		expect(screen.getByText('claude')).toBeDefined();
		expect(screen.queryByText('antigravity')).toBeNull();
		expect(screen.queryByText('codex')).toBeNull();
	});

	it('unions allowed CLIs across every visible enrollment rather than picking one project', () => {
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						capabilities: ['claude', 'antigravity', 'codex'],
						enrollments: [
							{ projectId: 'proj-a', status: 'active', allowedClis: ['claude'] },
							{ projectId: 'proj-b', status: 'active', allowedClis: ['antigravity'] },
						],
					}),
				]}
			/>,
		);

		expect(screen.getByText('claude')).toBeDefined();
		expect(screen.getByText('antigravity')).toBeDefined();
		expect(screen.queryByText('codex')).toBeNull();
	});

	it('ignores allowed CLIs from a pending or suspended enrollment, not just an active one', () => {
		// A pending or revoked enrollment's allowedClis are not currently
		// dispatchable — unioning them in would show a chip for a CLI no
		// active enrollment actually permits on this machine.
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						capabilities: ['claude', 'antigravity', 'codex'],
						enrollments: [
							{ projectId: 'proj-a', status: 'active', allowedClis: ['claude'] },
							{ projectId: 'proj-b', status: 'pending', allowedClis: ['antigravity'] },
							{ projectId: 'proj-c', status: 'suspended', allowedClis: ['codex'] },
						],
					}),
				]}
			/>,
		);

		expect(screen.getByText('claude')).toBeDefined();
		expect(screen.queryByText('antigravity')).toBeNull();
		expect(screen.queryByText('codex')).toBeNull();
	});

	it('shows no CLI chip for a registered-but-un-enrolled machine, even though it declares CLIs', () => {
		// No project has allowed anything on it yet, so the cell has nothing to show.
		renderTable(<WorkersTable workers={[makeWorker({ enrollments: [] })]} />);

		expect(screen.queryByText('claude')).toBeNull();
		expect(screen.queryByText('codex')).toBeNull();
		expect(screen.getAllByText('—').length).toBeGreaterThan(0);
	});

	it('renders one row per worker', () => {
		renderTable(
			<WorkersTable
				workers={[makeWorker(), makeWorker({ workerId: 'worker-2', displayName: 'grace-box' })]}
			/>,
		);

		const bodyRows = screen.getAllByRole('row').slice(1); // drop the header row
		expect(bodyRows).toHaveLength(2);
	});
});

// Issue #1365 — which machine a worker runs on, read off the roster, ahead of the
// checkouts it holds, each line led by its own decorative icon.
describe('WorkersTable machine and checkout lines (issue #1365)', () => {
	/** The Machine cell of the one rendered row. */
	function machineCell(): HTMLElement {
		const cell = screen.getAllByRole('row')[1].querySelector('td');
		if (!cell) throw new Error('no Machine cell');
		return cell;
	}

	it('shows the hostname under the name, before the checkout lines', () => {
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						hostname: 'ada-mbp.local',
						repositories: ['acme/frontend', 'acme/backend'],
					}),
				]}
				onSelectWorker={vi.fn()}
			/>,
		);

		const host = screen.getByTestId('worker-hostname');
		expect(host.textContent).toBe('ada-mbp.local');
		expect(host.getAttribute('title')).toBe('ada-mbp.local');
		expect(host.className).toContain('font-mono');
		expect(host.closest('td')).toBe(machineCell());
		const name = screen.getByRole('button', { name: 'Open ada-laptop details' });
		expect(host.previousElementSibling?.contains(name)).toBe(true);
		// Machine line first, then one line per checkout, primary first.
		const repositories = screen.getByTestId('worker-repositories');
		expect(host.nextElementSibling).toBe(repositories);
		expect([...repositories.children].map((line) => line.textContent)).toEqual([
			'acme/frontend',
			'acme/backend',
		]);
	});

	it('leads every line with a decorative icon, leaving the text as the accessible content', () => {
		renderTable(
			<WorkersTable
				workers={[makeWorker({ hostname: 'ada-mbp.local', repositories: ['acme/frontend'] })]}
			/>,
		);

		const lines = [
			screen.getByTestId('worker-hostname'),
			...screen.getByTestId('worker-repositories').children,
		];
		expect(lines).toHaveLength(2);
		for (const line of lines) {
			const icon = line.querySelector('svg');
			expect(icon?.getAttribute('aria-hidden')).toBe('true');
			expect(line.firstElementChild).toBe(icon);
		}
		// Distinct icons: a machine is not a checkout.
		expect(lines[0].querySelector('svg')?.getAttribute('class')).not.toBe(
			lines[1].querySelector('svg')?.getAttribute('class'),
		);
	});

	it('shows no machine line, never a placeholder, for a worker with no hostname', () => {
		renderTable(
			<WorkersTable workers={[makeWorker({ hostname: null, repositories: ['acme/frontend'] })]} />,
		);

		expect(screen.queryByTestId('worker-hostname')).toBeNull();
		expect(machineCell().textContent).toBe('ada-laptopacme/frontend');
	});

	it('shows only the machine line for a worker with a hostname and no checkout', () => {
		renderTable(
			<WorkersTable workers={[makeWorker({ hostname: 'ada-mbp.local', repositories: [] })]} />,
		);

		expect(screen.getByTestId('worker-hostname').textContent).toBe('ada-mbp.local');
		expect(screen.queryByTestId('worker-repositories')).toBeNull();
		expect(machineCell().textContent).toBe('ada-laptopada-mbp.local');
	});
});

// Issue #1228 — which repository a worker serves, readable off the roster rather than
// by opening each machine.
describe('WorkersTable checkout repositories (issue #1228)', () => {
	/** The repository lines in the one row's Machine cell, in render order. */
	function repositoryLines(): string[] {
		const lines = screen.queryByTestId('worker-repositories');
		return [...(lines?.children ?? [])].map((line) => line.textContent ?? '');
	}

	it('shows the repository under the machine name, in the Machine cell', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} onSelectWorker={vi.fn()} />);

		expect(repositoryLines()).toEqual(['acme/frontend']);
		const lines = screen.getByTestId('worker-repositories');
		const name = screen.getByRole('button', { name: 'Open ada-laptop details' });
		expect(lines.closest('td')).toBe(name.closest('td'));
		// Under the name, not beside it: a sibling after the name-and-badges line.
		expect(lines.previousElementSibling?.contains(name)).toBe(true);
	});

	it('lists every repository a machine serves, primary first, as declared', () => {
		renderTable(
			<WorkersTable
				workers={[makeWorker({ repositories: ['acme/frontend', 'acme/backend', 'acme/infra'] })]}
			/>,
		);

		expect(repositoryLines()).toEqual(['acme/frontend', 'acme/backend', 'acme/infra']);
	});

	it('shows no repository line for a machine that declared none, and the row still reads', () => {
		renderTable(
			<WorkersTable
				workers={[makeWorker({ repositories: [], buildIsCurrent: false })]}
				onSelectWorker={vi.fn()}
			/>,
		);

		expect(screen.queryByTestId('worker-repositories')).toBeNull();
		const name = screen.getByRole('button', { name: 'Open ada-laptop details' });
		expect(name.closest('td')?.textContent).toBe('ada-laptopOutdated');
		expect(screen.getAllByRole('row')[1].querySelectorAll('td')).toHaveLength(7);
	});

	it('keeps the name opening the detail view, with the build marks still beside it', () => {
		const onSelectWorker = vi.fn();
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({ repositories: ['acme/frontend', 'acme/backend'], buildIsCurrent: false }),
				]}
				onSelectWorker={onSelectWorker}
			/>,
		);

		const name = screen.getByRole('button', { name: 'Open ada-laptop details' });
		expect(name.textContent).toBe('ada-laptop');
		expect(screen.getByTitle(/differs from the control plane/).parentElement).toBe(
			name.parentElement,
		);
		fireEvent.click(name);
		expect(onSelectWorker).toHaveBeenCalledTimes(1);
		expect(onSelectWorker).toHaveBeenCalledWith('worker-1');
	});
});

describe('WorkersTable active job (issue #473)', () => {
	it('describes a board-driven job by its work-item title and reference, never by the run id', async () => {
		projectsListQueryFn.mockResolvedValue([
			{ id: 'proj-a', name: 'Widgets', repositories: [{ repo: 'acme/widgets' }] },
		]);
		renderTable(<WorkersTable workers={[makeWorker({ currentRun: makeActiveRun() })]} />);

		// The title is the primary line and links to the run — the run's UUID never
		// appears as the cell's text.
		const title = await screen.findByRole('link', { name: 'Teach the dispatcher to count' });
		expect(title.getAttribute('href')).toBe('/runs/run-7');
		expect(screen.queryByText('run-7')).toBeNull();
		// The work item itself stays one click away, exactly as in the Runs table —
		// the reference line needs the project's repo, so it lands with that query.
		const issue = await screen.findByRole('link', { name: /Issue: #42/ });
		expect(issue.getAttribute('href')).toBe('https://github.com/acme/widgets/issues/42');
	});

	it('names the executing phase on a leading line of its own, above title and reference', async () => {
		projectsListQueryFn.mockResolvedValue([
			{ id: 'proj-a', name: 'Widgets', repositories: [{ repo: 'acme/widgets' }] },
		]);
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						currentRun: makeActiveRun({
							phase: 'respond-to-review',
							prNumber: '19',
							prTitle: 'Count dispatches correctly',
						}),
					}),
				]}
			/>,
		);

		// Three lines in order: phase (this table has no Phase column, and it is
		// spelled the way /runs spells it), then the title as the run link, then the
		// provider reference.
		const phase = await screen.findByText('respond to review');
		await screen.findByRole('link', { name: /PR #19/ });
		expect([...(phase.parentElement?.children ?? [])].map((node) => node.textContent)).toEqual([
			'respond to review',
			'Count dispatches correctly',
			'PR #19',
		]);
		expect(
			screen.getByRole('link', { name: 'Count dispatches correctly' }).getAttribute('href'),
		).toBe('/runs/run-7');
	});

	it("leads a PR-driven job with the PR title and a PR reference in the run's repository", async () => {
		// The project still names `acme/widgets` — the pre-#691 source of this link — so
		// an href naming it would mean the cell is still resolving the repo by project.
		projectsListQueryFn.mockResolvedValue([
			{ id: 'proj-a', name: 'Widgets', repositories: [{ repo: 'acme/widgets' }] },
		]);
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						currentRun: makeActiveRun({
							phase: 'review',
							prNumber: '19',
							prTitle: 'Count dispatches correctly',
							repository: 'acme/api',
						}),
					}),
				]}
			/>,
		);

		expect(await screen.findByRole('link', { name: 'Count dispatches correctly' })).toBeDefined();
		const pr = await screen.findByRole('link', { name: /PR #19/ });
		expect(pr.getAttribute('href')).toBe('https://github.com/acme/api/pull/19');
	});

	it('still links a job whose title has not resolved, so a busy worker never reads as idle', async () => {
		projectsListQueryFn.mockResolvedValue([
			{ id: 'proj-a', name: 'Widgets', repositories: [{ repo: 'acme/widgets' }] },
		]);
		renderTable(
			<WorkersTable
				workers={[makeWorker({ currentRun: makeActiveRun({ workItemTitle: null }) })]}
			/>,
		);

		const link = await screen.findByRole('link', { name: 'View run' });
		expect(link.getAttribute('href')).toBe('/runs/run-7');
	});

	it('renders an em dash when the worker has no visible active job', () => {
		renderTable(<WorkersTable workers={[makeWorker({ currentRun: null })]} />);

		expect(screen.queryByRole('link')).toBeNull();
		expect(screen.getAllByText('—').length).toBeGreaterThan(0);
	});
});

describe('WorkersTable Available column (issue #473)', () => {
	it('carries the consent switch alone — no approval badge, project label, allowed CLIs, or busy text', async () => {
		listMineQueryFn.mockResolvedValue([makeOwnerWorker()]);
		rosterQueryFn.mockResolvedValue([
			makeRosterEntry({ runState: { busy: true, currentRunId: 'run-9' } }),
		]);
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const toggle = await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' });
		const cell = toggle.closest('td');
		expect(cell?.textContent).toBe('');
		// The facts the old Enrollment cell crowded in are gone from the screen.
		expect(screen.queryByText('Active')).toBeNull();
		expect(screen.queryByText('Busy')).toBeNull();
		expect(screen.queryByText('Idle')).toBeNull();
		expect(screen.queryByText('Available to this project')).toBeNull();
		expect(screen.queryByTitle('Effective allowed CLIs for this project')).toBeNull();
	});

	it('shows an em dash for a registered-but-un-enrolled machine', () => {
		renderTable(<WorkersTable workers={[makeWorker({ enrollments: [] })]} />);

		expect(screen.queryByRole('switch')).toBeNull();
		expect(screen.getAllByText('—').length).toBeGreaterThan(0);
	});

	it('renders one switch per visible enrollment, each naming its project', async () => {
		listMineQueryFn.mockResolvedValue([
			makeOwnerWorker({
				enrollments: [
					...makeOwnerWorker().enrollments,
					{
						enrollmentId: 'enr-2',
						projectId: 'proj-b',
						status: 'active',
						allowedClis: ['codex'],
						allowedPhases: ['implementation'],
						concurrencyAllocation: 1,
						sharingConsent: false,
						isRoutable: false,
					},
				],
			}),
		]);
		rosterQueryFn.mockImplementation(async ({ projectId }: { projectId: string }) =>
			projectId === 'proj-a'
				? [makeRosterEntry()]
				: [
						makeRosterEntry({
							enrollmentId: 'enr-2',
							projectId: 'proj-b',
							sharingConsent: false,
							isRoutable: false,
						}),
					],
		);
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						enrollments: [
							{ projectId: 'proj-a', status: 'active', allowedClis: ['claude', 'codex'] },
							{ projectId: 'proj-b', status: 'active', allowedClis: ['claude', 'codex'] },
						],
					}),
				]}
			/>,
		);

		expect(
			(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' })).getAttribute(
				'aria-checked',
			),
		).toBe('true');
		expect(
			(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-b' })).getAttribute(
				'aria-checked',
			),
		).toBe('false');
	});
});

describe('WorkersTable sharing consent (issue #282)', () => {
	it('shows an owner an actionable switch reflecting the server-derived consent state', async () => {
		listMineQueryFn.mockResolvedValue([makeOwnerWorker()]);
		rosterQueryFn.mockResolvedValue([makeRosterEntry()]);
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const toggle = await screen.findByRole('switch', {
			name: 'Share ada-laptop with proj-a',
		});
		expect(toggle.getAttribute('aria-checked')).toBe('true');
		expect((toggle as HTMLButtonElement).disabled).toBe(false);
	});

	it('enables sharing directly, with the exact payload and the resulting state', async () => {
		listMineQueryFn.mockResolvedValue([
			makeOwnerWorker({
				enrollments: [
					{
						enrollmentId: 'enr-1',
						projectId: 'proj-a',
						status: 'active',
						allowedClis: ['claude'],
						allowedPhases: ['implementation'],
						concurrencyAllocation: 1,
						sharingConsent: false,
						isRoutable: false,
					},
				],
			}),
		]);
		// Initial roster shows consent off; the post-mutation reconcile refetch is
		// left pending so the assertion targets the immediately-effective optimistic
		// cache update rather than a re-resolved mock.
		rosterQueryFn
			.mockResolvedValueOnce([makeRosterEntry({ sharingConsent: false, isRoutable: false })])
			.mockReturnValue(new Promise(() => {}));
		setConsentMutate.mockResolvedValue({
			id: 'enr-1',
			workerId: 'worker-1',
			projectId: 'proj-a',
			status: 'active',
			allowedClis: ['claude'],
			allowedPhases: ['implementation'],
			concurrencyAllocation: 1,
			sharingConsent: true,
			createdAt: NOW.toISOString(),
			updatedAt: NOW.toISOString(),
		});
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const toggle = await screen.findByRole('switch', {
			name: 'Share ada-laptop with proj-a',
		});
		expect(toggle.getAttribute('aria-checked')).toBe('false');

		fireEvent.click(toggle);

		// No confirmation for enabling — the mutation fires directly.
		expect(screen.queryByText('Stop sharing this worker?')).toBeNull();
		expect(
			(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' })).getAttribute(
				'aria-checked',
			),
		).toBe('true');
		expect(setConsentMutate).toHaveBeenCalledWith({
			enrollmentId: 'enr-1',
			sharingConsent: true,
		});
	});

	it('confirms before disabling and never mutates until confirmed', async () => {
		listMineQueryFn.mockResolvedValue([makeOwnerWorker()]);
		rosterQueryFn.mockResolvedValueOnce([makeRosterEntry()]).mockReturnValue(new Promise(() => {}));
		setConsentMutate.mockResolvedValue({
			id: 'enr-1',
			workerId: 'worker-1',
			projectId: 'proj-a',
			status: 'active',
			allowedClis: ['claude'],
			allowedPhases: ['implementation'],
			concurrencyAllocation: 1,
			sharingConsent: false,
			createdAt: NOW.toISOString(),
			updatedAt: NOW.toISOString(),
		});
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const toggle = await screen.findByRole('switch', {
			name: 'Share ada-laptop with proj-a',
		});
		fireEvent.click(toggle);

		// A confirmation opens explaining the consequence; no mutation yet.
		const dialogCopy = await screen.findByText(/future automatic dispatch/i);
		expect(dialogCopy).toBeDefined();
		expect(screen.getByText(/does not stop a run already in progress/i)).toBeDefined();
		expect(setConsentMutate).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));

		// Immediately effective: the switch flips before reconciliation.
		expect(
			(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' })).getAttribute(
				'aria-checked',
			),
		).toBe('false');
		expect(setConsentMutate).toHaveBeenCalledWith({
			enrollmentId: 'enr-1',
			sharingConsent: false,
		});
	});

	it('keeps the active job visible after sharing is disabled (routing state effective immediately, run untouched)', async () => {
		projectsListQueryFn.mockResolvedValue([
			{ id: 'proj-a', name: 'Widgets', repositories: [{ repo: 'acme/widgets' }] },
		]);
		listMineQueryFn.mockResolvedValue([
			makeOwnerWorker({ runState: { busy: true, currentRunId: 'run-9' } }),
		]);
		rosterQueryFn
			.mockResolvedValueOnce([makeRosterEntry({ runState: { busy: true, currentRunId: 'run-9' } })])
			.mockReturnValue(new Promise(() => {}));
		setConsentMutate.mockResolvedValue({
			id: 'enr-1',
			workerId: 'worker-1',
			projectId: 'proj-a',
			status: 'active',
			allowedClis: ['claude'],
			allowedPhases: ['implementation'],
			concurrencyAllocation: 1,
			sharingConsent: false,
			createdAt: NOW.toISOString(),
			updatedAt: NOW.toISOString(),
		});
		renderTable(
			<WorkersTable workers={[makeWorker({ currentRun: makeActiveRun({ runId: 'run-9' }) })]} />,
		);

		fireEvent.click(await screen.findByRole('switch', { name: /Share ada-laptop with/ }));
		fireEvent.click(screen.getByRole('button', { name: 'Stop sharing' }));

		expect(
			(await screen.findByRole('switch', { name: /Share ada-laptop with/ })).getAttribute(
				'aria-checked',
			),
		).toBe('false');
		// The in-flight job is still described — disabling sharing never kills it.
		const job = screen.getByRole('link', { name: 'Teach the dispatcher to count' });
		expect(job.getAttribute('href')).toBe('/runs/run-9');
	});

	it('shows a project admin another owner’s revoked-sharing state as a disabled switch', async () => {
		// The viewer owns nothing (listMine empty) but can read the project roster,
		// where the worker's owner has consent off.
		listMineQueryFn.mockResolvedValue([]);
		rosterQueryFn.mockResolvedValue([
			makeRosterEntry({
				owner: {
					userId: 'u2',
					identifier: 'grace@example.com',
					displayName: 'Grace Hopper',
				},
				sharingConsent: false,
				isRoutable: false,
			}),
		]);
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const readOnly = await screen.findByRole('switch', {
			name: 'Sharing of ada-laptop with proj-a',
		});
		expect(readOnly.getAttribute('aria-checked')).toBe('false');
		// Visible, but not a control: it cannot be operated and says whose it is.
		expect((readOnly as HTMLButtonElement).disabled).toBe(true);
		expect(readOnly.getAttribute('title')).toContain('Ada Lovelace');
		fireEvent.click(readOnly);
		expect(setConsentMutate).not.toHaveBeenCalled();
		expect(screen.queryByRole('button', { name: 'Stop sharing' })).toBeNull();
	});

	it('leaves consent unchanged and surfaces the error inline when an enable is rejected', async () => {
		listMineQueryFn.mockResolvedValue([
			makeOwnerWorker({
				enrollments: [
					{
						enrollmentId: 'enr-1',
						projectId: 'proj-a',
						status: 'active',
						allowedClis: ['claude'],
						allowedPhases: ['implementation'],
						concurrencyAllocation: 1,
						sharingConsent: false,
						isRoutable: false,
					},
				],
			}),
		]);
		rosterQueryFn.mockResolvedValue([
			makeRosterEntry({ sharingConsent: false, isRoutable: false }),
		]);
		setConsentMutate.mockRejectedValue(new Error('Enrollment with ID "enr-1" not found'));
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const toggle = await screen.findByRole('switch', {
			name: 'Share ada-laptop with proj-a',
		});
		fireEvent.click(toggle);

		expect(await screen.findByText('Enrollment with ID "enr-1" not found')).toBeDefined();
		// The displayed state never falsely flipped to available.
		expect(
			(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' })).getAttribute(
				'aria-checked',
			),
		).toBe('false');
	});
});

/**
 * Issue #1035 — the **Enrolled** column: enrollment status (`active`/`suspended`)
 * as a switch per visible enrollment, actionable only for a project the viewer
 * administers, and calling the existing `workers.setStatus`.
 */
describe('WorkersTable Enrolled column (issue #1035)', () => {
	/** The enrollment row `workers.setStatus` answers with, at the status asked for. */
	function updatedEnrollment(status: 'active' | 'suspended', sharingConsent = true) {
		return {
			id: 'enr-1',
			workerId: 'worker-1',
			projectId: 'proj-a',
			status,
			allowedClis: ['claude'],
			allowedPhases: ['implementation'],
			concurrencyAllocation: 1,
			sharingConsent,
			createdAt: NOW.toISOString(),
			updatedAt: NOW.toISOString(),
		};
	}

	it('gives the column its own header, beside Available rather than instead of it', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const headers = screen.getAllByRole('columnheader').map((cell) => cell.textContent);
		expect(headers).toContain('Enrolled');
		expect(headers).toContain('Available');
		// The dispatch gate reads `status === 'active' && sharingConsent`; the columns
		// read in that order.
		expect(headers.indexOf('Enrolled')).toBeLessThan(headers.indexOf('Available'));
	});

	it('shows an active enrollment as on and a suspended one as off, for the project admin', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		rosterQueryFn.mockImplementation(async ({ projectId }: { projectId: string }) =>
			projectId === 'proj-a'
				? [makeRosterEntry()]
				: [
						makeRosterEntry({
							enrollmentId: 'enr-2',
							projectId: 'proj-b',
							status: 'suspended',
							isRoutable: false,
						}),
					],
		);
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						enrollments: [
							{ projectId: 'proj-a', status: 'active', allowedClis: ['claude'] },
							{ projectId: 'proj-b', status: 'suspended', allowedClis: ['claude'] },
						],
					}),
				]}
			/>,
		);

		const active = await screen.findByRole('switch', {
			name: 'Enrollment of ada-laptop in proj-a',
		});
		const suspended = await screen.findByRole('switch', {
			name: 'Enrollment of ada-laptop in proj-b',
		});
		expect(active.getAttribute('aria-checked')).toBe('true');
		expect(suspended.getAttribute('aria-checked')).toBe('false');
		expect((active as HTMLButtonElement).disabled).toBe(false);
	});

	it('renders a pending enrollment as its own marker — neither enrolled nor suspended', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		rosterQueryFn.mockResolvedValue([makeRosterEntry({ status: 'pending', isRoutable: false })]);
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						enrollments: [{ projectId: 'proj-a', status: 'pending', allowedClis: ['claude'] }],
					}),
				]}
			/>,
		);

		const marker = await screen.findByText('Pending');
		expect(marker.getAttribute('title')).toContain('neither enrolled nor suspended');
		// A switch would have to claim one of the two states it is not in.
		expect(screen.queryByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' })).toBeNull();
	});

	it('renders the status read-only for a project the viewer does not administer', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: false });
		rosterQueryFn.mockResolvedValue([makeRosterEntry()]);
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const readOnly = await screen.findByRole('switch', {
			name: 'Enrollment of ada-laptop in proj-a',
		});
		// The state is still visible — only the control is withheld.
		expect(readOnly.getAttribute('aria-checked')).toBe('true');
		expect((readOnly as HTMLButtonElement).disabled).toBe(true);
		expect(readOnly.getAttribute('title')).toContain('administrator');
		fireEvent.click(readOnly);
		expect(setStatusMutate).not.toHaveBeenCalled();
	});

	it('fails closed while the access read is still in flight', async () => {
		viewerAccessQueryFn.mockReturnValue(new Promise(() => {}));
		rosterQueryFn.mockResolvedValue([makeRosterEntry()]);
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		const unresolved = await screen.findByRole('switch', {
			name: 'Enrollment of ada-laptop in proj-a',
		});
		expect((unresolved as HTMLButtonElement).disabled).toBe(true);
	});

	it('confirms before suspending, then calls setStatus with the enrollment and the new status', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		rosterQueryFn.mockResolvedValueOnce([makeRosterEntry()]).mockReturnValue(new Promise(() => {}));
		setStatusMutate.mockResolvedValue(updatedEnrollment('suspended'));
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		fireEvent.click(
			await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' }),
		);

		// The confirmation names the consequence and nothing has been sent yet.
		expect(screen.getByRole('heading', { name: 'Suspend this enrollment?' })).toBeDefined();
		expect(screen.getByText(/does not stop a run already in progress/i)).toBeDefined();
		expect(setStatusMutate).not.toHaveBeenCalled();

		fireEvent.click(screen.getByRole('button', { name: 'Suspend enrollment' }));

		// Immediately effective: the switch flips before the reconciling refetch lands.
		expect(
			(
				await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' })
			).getAttribute('aria-checked'),
		).toBe('false');
		expect(setStatusMutate).toHaveBeenCalledWith({ enrollmentId: 'enr-1', status: 'suspended' });
	});

	it('reactivates directly, with no confirmation', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		rosterQueryFn
			.mockResolvedValueOnce([makeRosterEntry({ status: 'suspended', isRoutable: false })])
			.mockReturnValue(new Promise(() => {}));
		setStatusMutate.mockResolvedValue(updatedEnrollment('active'));
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		fireEvent.click(
			await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' }),
		);

		expect(screen.queryByRole('heading', { name: 'Suspend this enrollment?' })).toBeNull();
		expect(
			(
				await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' })
			).getAttribute('aria-checked'),
		).toBe('true');
		expect(setStatusMutate).toHaveBeenCalledWith({ enrollmentId: 'enr-1', status: 'active' });
	});

	it('leaves the status unchanged and surfaces the error inline when a reactivate is rejected', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		rosterQueryFn.mockResolvedValue([makeRosterEntry({ status: 'suspended', isRoutable: false })]);
		setStatusMutate.mockRejectedValue(new Error('Enrollment with ID "enr-1" not found'));
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		fireEvent.click(
			await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' }),
		);

		expect(await screen.findByText('Enrollment with ID "enr-1" not found')).toBeDefined();
		expect(
			(
				await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' })
			).getAttribute('aria-checked'),
		).toBe('false');
	});

	it('withholds the switch while the roster query is delayed rather than implying a suspension', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		rosterQueryFn.mockReturnValue(new Promise(() => {}));
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		expect(screen.queryByRole('switch')).toBeNull();
		expect(screen.getAllByTitle('Enrollment status unavailable').length).toBeGreaterThan(0);
	});

	it('shows an em dash for a registered-but-un-enrolled machine', () => {
		renderTable(<WorkersTable workers={[makeWorker({ enrollments: [] })]} />);

		expect(screen.queryByRole('switch')).toBeNull();
		expect(screen.queryByText('Pending')).toBeNull();
	});

	// Both switch columns share one confirmation, and this column's mutation also
	// carries the direct reactivation of every other row — so a reactivation landing
	// mid-flight must leave another enrollment's open confirmation entirely alone.
	it('leaves a second enrollment’s confirmation open when an unrelated reactivation lands', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		rosterQueryFn.mockImplementation(async ({ projectId }: { projectId: string }) =>
			projectId === 'proj-a'
				? [makeRosterEntry()]
				: [
						makeRosterEntry({
							enrollmentId: 'enr-2',
							projectId: 'proj-b',
							status: 'suspended',
							isRoutable: false,
						}),
					],
		);
		let settleReactivation: () => void = () => {};
		setStatusMutate.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					settleReactivation = () =>
						resolve({ ...updatedEnrollment('active'), id: 'enr-2', projectId: 'proj-b' });
				}),
		);
		setStatusMutate.mockResolvedValue(updatedEnrollment('suspended'));
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({
						enrollments: [
							{ projectId: 'proj-a', status: 'active', allowedClis: ['claude'] },
							{ projectId: 'proj-b', status: 'suspended', allowedClis: ['claude'] },
						],
					}),
				]}
			/>,
		);

		// Reactivate proj-b directly — no dialog — and leave it in flight.
		fireEvent.click(
			await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-b' }),
		);
		// Then open proj-a's suspension confirmation while that request is outstanding.
		fireEvent.click(
			await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' }),
		);
		const confirmButton = screen.getByRole('button', { name: 'Suspend enrollment' });
		// The dialog reports its own action only: the outstanding write is not its own.
		expect((confirmButton as HTMLButtonElement).disabled).toBe(false);
		expect(setStatusMutate).toHaveBeenCalledTimes(1);

		settleReactivation();
		await waitFor(() =>
			expect(
				(
					screen.getByRole('switch', {
						name: 'Enrollment of ada-laptop in proj-b',
					}) as HTMLButtonElement
				).disabled,
			).toBe(false),
		);

		// proj-a's confirmation survived the unrelated success, and still sends its own
		// write — the one the operator confirmed — when it is finally confirmed.
		expect(screen.getByRole('heading', { name: 'Suspend this enrollment?' })).toBeDefined();
		expect(setStatusMutate).toHaveBeenCalledTimes(1);

		fireEvent.click(screen.getByRole('button', { name: 'Suspend enrollment' }));
		await waitFor(() =>
			expect(screen.queryByRole('heading', { name: 'Suspend this enrollment?' })).toBeNull(),
		);
		expect(setStatusMutate).toHaveBeenLastCalledWith({
			enrollmentId: 'enr-1',
			status: 'suspended',
		});
	});

	it('keeps the two axes apart: suspending never touches sharing consent', async () => {
		viewerAccessQueryFn.mockResolvedValue({ canAdminister: true });
		listMineQueryFn.mockResolvedValue([makeOwnerWorker()]);
		rosterQueryFn.mockResolvedValueOnce([makeRosterEntry()]).mockReturnValue(new Promise(() => {}));
		setStatusMutate.mockResolvedValue(updatedEnrollment('suspended'));
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		fireEvent.click(
			await screen.findByRole('switch', { name: 'Enrollment of ada-laptop in proj-a' }),
		);
		fireEvent.click(screen.getByRole('button', { name: 'Suspend enrollment' }));

		expect(setConsentMutate).not.toHaveBeenCalled();
		// The owner's consent switch is still on — the server said so, and the
		// optimistic patch restates it rather than guessing.
		expect(
			(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' })).getAttribute(
				'aria-checked',
			),
		).toBe('true');
	});
});

describe('WorkersTable read-only surface for non-owners', () => {
	it('offers no operable control when the viewer owns no worker', async () => {
		projectsListQueryFn.mockResolvedValue([
			{ id: 'proj-a', name: 'Widgets', repositories: [{ repo: 'acme/widgets' }] },
		]);
		listMineQueryFn.mockResolvedValue([]);
		rosterQueryFn.mockResolvedValue([makeRosterEntry()]);
		renderTable(<WorkersTable workers={[makeWorker({ currentRun: makeActiveRun() })]} />);

		const readOnly = await screen.findByRole('switch', {
			name: /Sharing of ada-laptop with/,
		});
		expect((readOnly as HTMLButtonElement).disabled).toBe(true);
		expect(screen.queryAllByRole('textbox')).toHaveLength(0);
		expect(screen.queryAllByRole('combobox')).toHaveLength(0);
		// Only the job's own links navigate: the run detail page and the work item.
		const row = screen.getAllByRole('row')[1];
		expect(
			within(row)
				.getAllByRole('link')
				.map((link) => link.getAttribute('href')),
		).toEqual(['/runs/run-7', 'https://github.com/acme/widgets/issues/42']);
	});
});

// Issue #925 — the mark, and only the mark: which build, and what it was compared
// against, are the detail view's.
describe('WorkersTable build mark (issue #925)', () => {
	/** The `Outdated` badge, found by its own tooltip rather than by its word. */
	const BADGE = /differs from the control plane/;

	it('marks a machine whose build is not the control plane’s, beside its name', () => {
		renderTable(<WorkersTable workers={[makeWorker({ buildIsCurrent: false })]} />);

		const badge = screen.getByTitle(BADGE);
		expect(badge.textContent).toBe('Outdated');
		// In the Machine cell, next to the name — not a cell of its own.
		expect(badge.closest('td')?.textContent).toContain('ada-laptop');
	});

	it('marks no one else: not a current machine, and not one whose verdict is unknown', () => {
		renderTable(
			<WorkersTable
				workers={[
					makeWorker({ buildIsCurrent: true }),
					makeWorker({ workerId: 'worker-2', displayName: 'grace-box', buildIsCurrent: null }),
					// A machine that declared no build at all — the server has no verdict either.
					makeWorker({
						workerId: 'worker-3',
						displayName: 'linux-box',
						build: null,
						buildIsCurrent: null,
					}),
				]}
			/>,
		);

		expect(screen.queryAllByTitle(BADGE)).toHaveLength(0);
	});

	it('adds no column — the mark rides in the Machine cell', () => {
		renderTable(<WorkersTable workers={[makeWorker({ buildIsCurrent: false })]} />);

		expect(screen.getAllByRole('columnheader')).toHaveLength(7);
		expect(screen.getAllByRole('row')[1].querySelectorAll('td')).toHaveLength(7);
	});
});

// Issue #978 — the second mark beside a machine's name. "Behind and nobody has
// noticed" and "behind and already being fixed" used to read as one state.
describe('WorkersTable updating mark (issue #978)', () => {
	/** Each mark by its own tooltip, which is also what tells the two apart. */
	const OUTDATED = /differs from the control plane/;
	const UPDATING = /asked to move to/;

	/** A machine's update state as `workers.list` serializes it (issue #933). */
	function makeUpdate(overrides: Partial<WorkerUpdate> = {}): WorkerUpdate {
		return {
			// Non-null: the machine still owes an answer.
			requestId: 'a1b2c3d4-0000-4000-8000-000000000000',
			target: 'main',
			requestedAt: NOW.toISOString(),
			requestedByUserId: 'u1',
			status: null,
			message: null,
			reportedAt: null,
			...overrides,
		};
	}

	it('marks a machine whose request is still outstanding, naming the build and when', () => {
		renderTable(<WorkersTable workers={[makeWorker({ update: makeUpdate() })]} />);

		const badge = screen.getByTitle(UPDATING);
		expect(badge.textContent).toBe('Updating');
		expect(badge.getAttribute('title')).toContain('main');
		expect(badge.getAttribute('title')).toContain(NOW.toLocaleString());
		// In the Machine cell, beside the name — not a cell of its own.
		expect(badge.closest('td')?.textContent).toContain('ada-laptop');
	});

	it('stops marking one that has reported — the request id is the pending marker', () => {
		renderTable(
			<WorkersTable
				workers={[
					// `target` still names the build the answered request concerned, so a mark
					// keyed on the value's presence would never clear.
					makeWorker({
						update: makeUpdate({
							requestId: null,
							status: 'applied',
							reportedAt: NOW.toISOString(),
						}),
					}),
				]}
			/>,
		);

		expect(screen.queryAllByTitle(UPDATING)).toHaveLength(0);
	});

	it('marks nothing for a machine nobody has ever asked', () => {
		renderTable(<WorkersTable workers={[makeWorker({ update: null })]} />);

		expect(screen.queryAllByTitle(UPDATING)).toHaveLength(0);
	});

	// The regression this phase exists to prevent: the two are different facts, and
	// a machine waiting on a request it has not answered carries both.
	it('shows both marks, distinctly, for a machine that is outdated and updating', () => {
		renderTable(
			<WorkersTable workers={[makeWorker({ buildIsCurrent: false, update: makeUpdate() })]} />,
		);

		const updating = screen.getByTitle(UPDATING);
		const outdated = screen.getByTitle(OUTDATED);
		expect(updating.textContent).toBe('Updating');
		expect(outdated.textContent).toBe('Outdated');
		expect(updating.getAttribute('title')).not.toBe(outdated.getAttribute('title'));
		// Two marks in the one Machine cell, not one combined pill.
		expect(updating.closest('td')).toBe(outdated.closest('td'));
	});

	// An unknown staleness verdict is still "no answer" — and says nothing about
	// whether a request is outstanding.
	it('keeps Updating when the staleness verdict is unknown', () => {
		renderTable(
			<WorkersTable workers={[makeWorker({ buildIsCurrent: null, update: makeUpdate() })]} />,
		);

		expect(screen.getByTitle(UPDATING).textContent).toBe('Updating');
		expect(screen.queryAllByTitle(OUTDATED)).toHaveLength(0);
	});
});

describe('WorkersTable row navigation (issue #477)', () => {
	it('opens the worker detail view on a row click', () => {
		const onSelectWorker = vi.fn();
		renderTable(<WorkersTable workers={[makeWorker()]} onSelectWorker={onSelectWorker} />);

		// A cell carrying no control of its own, so this exercises the row handler
		// rather than the Machine cell's button.
		fireEvent.click(screen.getByText('Ada Lovelace'));

		expect(onSelectWorker).toHaveBeenCalledWith('worker-1');
	});

	// Issue #752 removed the trailing chevron cell this control used to live in.
	// The guarantee it carried did not move out of the table, only into the
	// Machine cell: keyboard/AT users still have one explicitly named control.
	it('gives keyboard/AT users an explicitly named control on the machine name', () => {
		const onSelectWorker = vi.fn();
		renderTable(<WorkersTable workers={[makeWorker()]} onSelectWorker={onSelectWorker} />);

		const control = screen.getByRole('button', { name: 'Open ada-laptop details' });
		expect(control.textContent).toBe('ada-laptop');
		fireEvent.click(control);

		// Once, not twice: the button stops the click from also reaching the row.
		expect(onSelectWorker).toHaveBeenCalledTimes(1);
		expect(onSelectWorker).toHaveBeenCalledWith('worker-1');
	});

	it('renders no trailing arrow column at all', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} onSelectWorker={vi.fn()} />);

		// The row's last cell is Available (the consent switch's), not a chevron's.
		const cells = screen.getAllByRole('row')[1].querySelectorAll('td');
		expect(cells).toHaveLength(7);
		expect(screen.queryByText('Open')).toBeNull();
	});

	it('keeps the Available toggle working without navigating', async () => {
		const onSelectWorker = vi.fn();
		listMineQueryFn.mockResolvedValue([makeOwnerWorker()]);
		rosterQueryFn.mockResolvedValue([makeRosterEntry()]);
		renderTable(<WorkersTable workers={[makeWorker()]} onSelectWorker={onSelectWorker} />);

		fireEvent.click(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' }));

		// The confirmation opened (the switch did its own job) and the row did not
		// navigate out from under it.
		expect(screen.getByText('Stop sharing this worker?')).toBeDefined();
		expect(onSelectWorker).not.toHaveBeenCalled();
	});

	it('keeps the Active job links working without navigating', async () => {
		const onSelectWorker = vi.fn();
		projectsListQueryFn.mockResolvedValue([
			{ id: 'proj-a', name: 'Widgets', repositories: [{ repo: 'acme/widgets' }] },
		]);
		renderTable(
			<WorkersTable
				workers={[makeWorker({ currentRun: makeActiveRun() })]}
				onSelectWorker={onSelectWorker}
			/>,
		);

		fireEvent.click(await screen.findByRole('link', { name: 'Teach the dispatcher to count' }));
		fireEvent.click(await screen.findByRole('link', { name: /Issue: #42/ }));

		expect(onSelectWorker).not.toHaveBeenCalled();
	});

	it('renders no row-open control when the caller offers no detail view', () => {
		renderTable(<WorkersTable workers={[makeWorker()]} />);

		expect(screen.queryByRole('button', { name: /Open ada-laptop/ })).toBeNull();
		// …but the machine is still named, as plain text.
		expect(screen.getByText('ada-laptop')).toBeDefined();
	});
});

describe('WorkersTable reorder controls (issue #750 phase 2)', () => {
	const THREE = [
		makeWorker(),
		makeWorker({ workerId: 'worker-2', displayName: 'grace-box' }),
		makeWorker({ workerId: 'worker-3', displayName: 'linus-rack' }),
	];

	it('renders no reorder control at all without the prop (the global screen, a non-admin)', () => {
		renderTable(<WorkersTable workers={THREE} onSelectWorker={vi.fn()} />);

		expect(screen.queryByRole('button', { name: /^Move / })).toBeNull();
		expect(screen.queryByText('Reorder')).toBeNull();
	});

	it('gives every row both arrows, each naming its machine', () => {
		renderTable(<WorkersTable workers={THREE} reorder={{ onMove: vi.fn() }} />);

		for (const name of ['ada-laptop', 'grace-box', 'linus-rack']) {
			expect(screen.getByRole('button', { name: `Move ${name} up` })).toBeDefined();
			expect(screen.getByRole('button', { name: `Move ${name} down` })).toBeDefined();
		}
	});

	it('disables the first row’s up and the last row’s down, and nothing in between', () => {
		renderTable(<WorkersTable workers={THREE} reorder={{ onMove: vi.fn() }} />);

		const disabled = (name: string) =>
			(screen.getByRole('button', { name }) as HTMLButtonElement).disabled;
		expect(disabled('Move ada-laptop up')).toBe(true);
		expect(disabled('Move ada-laptop down')).toBe(false);
		expect(disabled('Move grace-box up')).toBe(false);
		expect(disabled('Move grace-box down')).toBe(false);
		expect(disabled('Move linus-rack up')).toBe(false);
		expect(disabled('Move linus-rack down')).toBe(true);
	});

	it('reports the move by worker id and direction, without navigating', () => {
		const onMove = vi.fn();
		const onSelectWorker = vi.fn();
		renderTable(
			<WorkersTable workers={THREE} onSelectWorker={onSelectWorker} reorder={{ onMove }} />,
		);

		fireEvent.click(screen.getByRole('button', { name: 'Move grace-box up' }));
		fireEvent.click(screen.getByRole('button', { name: 'Move grace-box down' }));

		expect(onMove.mock.calls).toEqual([
			['worker-2', 'up'],
			['worker-2', 'down'],
		]);
		// The arrows stop propagation, so a reorder never opens the detail view.
		expect(onSelectWorker).not.toHaveBeenCalled();
	});

	it('renders the rows in the order it was handed, never re-sorting them itself', () => {
		renderTable(<WorkersTable workers={THREE} reorder={{ onMove: vi.fn() }} />);

		const names = screen
			.getAllByRole('row')
			.slice(1)
			// The name line alone — the checkout repositories sit under it (issue #1228).
			.map((row) => row.querySelector('td > div')?.textContent);
		expect(names).toEqual(['ada-laptop', 'grace-box', 'linus-rack']);
	});

	it('disables the whole column while a move is in flight, not just its own row', () => {
		renderTable(
			<WorkersTable workers={THREE} reorder={{ onMove: vi.fn(), pendingWorkerId: 'worker-2' }} />,
		);

		for (const name of ['ada-laptop', 'grace-box', 'linus-rack']) {
			expect(
				(screen.getByRole('button', { name: `Move ${name} up` }) as HTMLButtonElement).disabled,
			).toBe(true);
			expect(
				(screen.getByRole('button', { name: `Move ${name} down` }) as HTMLButtonElement).disabled,
			).toBe(true);
		}
	});

	it('surfaces a rejected move inline on the row it was attempted from', () => {
		renderTable(
			<WorkersTable
				workers={THREE}
				reorder={{
					onMove: vi.fn(),
					error: { workerId: 'worker-2', message: 'Project with ID "proj-a" not found' },
				}}
			/>,
		);

		const message = screen.getByText('Project with ID "proj-a" not found');
		expect(message.closest('tr')).toBe(screen.getAllByRole('row')[2]);
	});
});

describe('WorkersTable polling and delayed/error roster query behavior', () => {
	it('polls supplemental queries and updates availability on cadence', async () => {
		listMineQueryFn.mockResolvedValue([makeOwnerWorker()]);
		// The next roster response revokes consent server-side; the switch must
		// follow on the polled cadence without the row remounting.
		rosterQueryFn
			.mockResolvedValueOnce([makeRosterEntry({ sharingConsent: true, isRoutable: true })])
			.mockResolvedValueOnce([makeRosterEntry({ sharingConsent: false, isRoutable: false })]);

		renderTable(<WorkersTable workers={[makeWorker()]} refetchInterval={100} />);

		const initialRow = (await screen.findByText('ada-laptop')).closest('tr');
		expect(
			(await screen.findByRole('switch', { name: 'Share ada-laptop with proj-a' })).getAttribute(
				'aria-checked',
			),
		).toBe('true');

		// After the poll interval, the second roster response flips the switch.
		await vi.waitFor(() => {
			expect(
				screen
					.getByRole('switch', { name: 'Share ada-laptop with proj-a' })
					.getAttribute('aria-checked'),
			).toBe('false');
		});

		// Same row element throughout — the update was a refetch, not a remount.
		expect((await screen.findByText('ada-laptop')).closest('tr')).toBe(initialRow);
		// The owner query (workers.listMine) refetches on the same cadence too.
		expect(listMineQueryFn.mock.calls.length).toBeGreaterThanOrEqual(2);
	});

	it('withholds the switch while the roster query is delayed rather than implying a state', async () => {
		listMineQueryFn.mockResolvedValue([
			makeOwnerWorker({
				enrollments: [
					{
						enrollmentId: 'enr-1',
						projectId: 'proj-a',
						status: 'active',
						allowedClis: ['claude'],
						allowedPhases: ['implementation'],
						concurrencyAllocation: 1,
						sharingConsent: true,
						isRoutable: true,
					},
				],
			}),
		]);
		// Definite-assignment assertion: the Promise executor runs synchronously,
		// so `resolveRoster` is assigned before any code below invokes it — but
		// TypeScript can't prove that through the closure, so assert it.
		let resolveRoster!: (value: WorkerRosterEntry[]) => void;
		const rosterPromise = new Promise<WorkerRosterEntry[]>((resolve) => {
			resolveRoster = resolve;
		});
		rosterQueryFn.mockReturnValue(rosterPromise);

		renderTable(<WorkersTable workers={[makeWorker()]} />);

		// listMine resolved, so the row shows — but consent is unknown until the
		// roster lands, so no switch is drawn, just an explained em dash.
		expect(await screen.findByTitle('Sharing state unavailable')).toBeDefined();
		expect(screen.queryByRole('switch')).toBeNull();

		resolveRoster([makeRosterEntry({ sharingConsent: true, isRoutable: true })]);

		const toggle = await screen.findByRole('switch', {
			name: 'Share ada-laptop with proj-a',
		});
		expect(toggle.getAttribute('aria-checked')).toBe('true');
		expect(screen.queryByTitle('Sharing state unavailable')).toBeNull();
	});

	it('withholds the switch when the roster query fails', async () => {
		listMineQueryFn.mockResolvedValue([makeOwnerWorker()]);
		rosterQueryFn.mockRejectedValue(new Error('Roster query failed'));

		renderTable(<WorkersTable workers={[makeWorker()]} />);

		expect(await screen.findByTitle('Sharing state unavailable')).toBeDefined();
		expect(screen.queryByRole('switch')).toBeNull();
	});
});
