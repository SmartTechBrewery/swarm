// @vitest-environment jsdom

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunRow } from '@/types/runs.js';

// The route module builds a real tRPC client at import time; the reset- and
// force-re-review-button tests below drive its mutations, so the whole module is
// stubbed here. Every other test in this file renders a pure callout that never
// touches it.
vi.mock('@/lib/trpc.js', () => ({
	trpcClient: {
		runs: {
			reset: { mutate: vi.fn() },
			forceReReview: { mutate: vi.fn() },
			retryNow: { mutate: vi.fn() },
			terminate: { mutate: vi.fn() },
		},
	},
	trpc: {
		runs: {
			getById: { queryKey: () => ['runs.getById'] },
			list: { queryKey: () => ['runs.list'] },
		},
	},
}));
vi.mock('@tanstack/react-router', async (importOriginal) => {
	const actual = await importOriginal<typeof import('@tanstack/react-router')>();
	return {
		...actual,
		// biome-ignore lint/suspicious/noExplicitAny: simple test stub for Link
		Link: ({ children, to, className }: any) => (
			<a href={to} className={className}>
				{children}
			</a>
		),
	};
});

import { forceReReviewConfirmMessage } from '@/lib/force-re-review.js';
import { trpcClient } from '@/lib/trpc.js';
import {
	CapSpentApprovalCallout,
	CheckpointedCallout,
	CheckpointPanel,
	FailureDiagnosisCallout,
	ForceReReviewButton,
	GitHubReferences,
	LateResultAcceptedNote,
	PreservedWorkerCallout,
	RecoverRunButton,
	RecoveryCallout,
	ResetRunButton,
	ResolveProblemLinks,
	ReviewCapCallout,
	ReviewMergeCallout,
	RunAttributionFields,
	RunDetailHeader,
	SupersededApprovalNote,
} from './$runId.js';

function makeReviewRun(overrides: Partial<RunRow> = {}): RunRow {
	return {
		id: 'run-1',
		projectId: 'project-1',
		kind: 'pipeline',
		maintenanceTarget: null,
		maintenanceRequestId: null,
		repository: 'acme/demo',
		taskId: 'task-1',
		workItemId: null,
		workItemTitle: null,
		workItemUrl: null,
		prNumber: '42',
		prTitle: 'Some PR',
		producedPrUrl: null,
		phase: 'review',
		workerId: null,
		workerUserId: null,
		engine: 'claude',
		model: 'sonnet',
		reasoning: null,
		status: 'completed',
		reviewVerdict: 'request-changes',
		reviewOrdinal: 2,
		reviewAutomationOutcome: 'manual-intervention-required',
		reviewMergeOutcome: null,
		reviewMergeMessage: null,
		reviewSupersededAt: null,
		exitCode: 0,
		timedOut: false,
		error: null,
		startedAt: '2026-01-01T00:00:00.000Z',
		completedAt: '2026-01-01T00:05:00.000Z',
		nextRetryAt: null,
		durationMs: 1000,
		usage: null,
		jobPayload: null,
		agentSessionId: null,
		failureDiagnosis: null,
		...overrides,
	};
}

describe('FailureDiagnosisCallout (issue #269)', () => {
	it('shows the confidence label, diagnosis, and recovery guidance', () => {
		render(
			<FailureDiagnosisCallout
				diagnosis={{
					kind: 'likely-scope-exceeded',
					title: 'Likely scope exceeded',
					message:
						'The agent stalled after substantial progress. This task likely exceeds the single-task scope; narrow or split it before retrying.',
					recovery: 'Narrow or split the task before retrying.',
				}}
			/>,
		);

		expect(screen.getByRole('heading', { name: 'Likely scope exceeded' })).toBeDefined();
		expect(screen.getByText(/stalled after substantial progress/i)).toBeDefined();
		expect(screen.getByText(/recommended recovery/i)).toBeDefined();
	});

	it('renders nothing for an existing run without a diagnosis', () => {
		const { container } = render(<FailureDiagnosisCallout diagnosis={null} />);

		expect(container.firstChild).toBeNull();
	});

	describe('shared check failure repair (issue #1493)', () => {
		const REPORT = {
			kind: 'shared-check-failure' as const,
			title: 'One check is failing on several pull requests',
			message: 'Check Verify fails on several approved pull requests at once (#10, #11).',
			recovery: 'Fix or de-flake the check on the base branch.',
			episodeId: 'episode-1',
		};

		it('shows a repair in progress with links to its card and pull request', () => {
			render(
				<FailureDiagnosisCallout
					diagnosis={REPORT}
					sharedCheckRepair={{
						state: 'in-progress',
						workItemUrl: 'https://github.com/acme/widgets/issues/1500',
						prUrl: 'https://github.com/acme/widgets/pull/1501',
					}}
				/>,
			);

			expect(screen.getByText('Repair in progress')).toBeDefined();
			expect(screen.getByText(/repairing this check on the base branch/i)).toBeDefined();
			expect(screen.getByRole('link', { name: /repair card/i }).getAttribute('href')).toBe(
				'https://github.com/acme/widgets/issues/1500',
			);
			expect(screen.getByRole('link', { name: /repair pull request/i }).getAttribute('href')).toBe(
				'https://github.com/acme/widgets/pull/1501',
			);
		});

		it('shows a merged repair and a report with no repair', () => {
			const { rerender } = render(
				<FailureDiagnosisCallout diagnosis={REPORT} sharedCheckRepair={{ state: 'merged' }} />,
			);
			expect(screen.getByText('Repair merged')).toBeDefined();
			expect(screen.queryByRole('link')).toBeNull();

			rerender(
				<FailureDiagnosisCallout diagnosis={REPORT} sharedCheckRepair={{ state: 'none' }} />,
			);
			expect(screen.getByText('No repair')).toBeDefined();
		});

		it('shows an exhausted repair as needing a person, with the last attempt linked', () => {
			render(
				<FailureDiagnosisCallout
					diagnosis={REPORT}
					sharedCheckRepair={{
						state: 'exhausted',
						prUrl: 'https://github.com/acme/widgets/pull/1503',
					}}
				/>,
			);
			expect(screen.getByText('Repair exhausted')).toBeDefined();
			expect(screen.getByText(/ran out of repair attempts/)).toBeDefined();
			expect(screen.getByRole('link').getAttribute('href')).toBe(
				'https://github.com/acme/widgets/pull/1503',
			);
		});

		it('shows no repair line when the server returned none, or on another diagnosis', () => {
			const { rerender } = render(
				<FailureDiagnosisCallout diagnosis={REPORT} sharedCheckRepair={null} />,
			);
			expect(screen.queryByTestId('shared-check-repair')).toBeNull();

			rerender(
				<FailureDiagnosisCallout
					diagnosis={{ ...REPORT, kind: 'user-terminated' }}
					sharedCheckRepair={{ state: 'in-progress' }}
				/>,
			);
			expect(screen.queryByTestId('shared-check-repair')).toBeNull();
		});
	});
});

describe('ReviewCapCallout (issue #242)', () => {
	// The callout hosts the "Force re-review" action (issue #511), which owns a
	// mutation — so a capped callout needs the query client the app provides.
	// The `renders nothing` cases below return before that and stay provider-free.
	function renderCapCallout(
		run: RunRow = makeReviewRun(),
		project: {
			pipeline?: { respondToReview?: { enabled?: boolean } };
		} | null = {},
	) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<ReviewCapCallout run={run} project={project} />
			</QueryClientProvider>,
		);
	}

	it('explains the cap-stopping final verdict and cites its ordinal', () => {
		renderCapCallout();

		expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
		expect(screen.getByText(/last changes-requested verdict/i)).toBeDefined();
		expect(screen.getByText(/review 2 of this PR/i)).toBeDefined();
		expect(screen.getByText(/will not automatically enqueue another/i)).toBeDefined();
	});

	it('exposes the Force re-review action from the capped callout (issue #511)', () => {
		renderCapCallout();

		expect(screen.getByRole('button', { name: /force re-review/i })).toBeDefined();
	});

	it('withholds Force re-review when Respond-to-review is disabled', () => {
		renderCapCallout(makeReviewRun(), {
			pipeline: { respondToReview: { enabled: false } },
		});

		expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
		expect(screen.queryByRole('button', { name: /force re-review/i })).toBeNull();
	});

	it("links to the PR in the run's own repository (issue #691)", () => {
		// No project at all: the link is built from the run, so the project lookup the
		// pre-#691 code needed for it is beside the point.
		renderCapCallout(makeReviewRun({ repository: 'acme/api' }), null);

		const link = screen.getByRole('link', { name: /view pr #42/i }) as HTMLAnchorElement;
		expect(link.href).toBe('https://github.com/acme/api/pull/42');
	});

	it('omits the PR link when the run recorded no repository', () => {
		renderCapCallout(makeReviewRun({ repository: '' }));

		expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
		expect(screen.queryByRole('link', { name: /view pr/i })).toBeNull();
	});

	it('renders nothing for an ordinary first changes-requested verdict', () => {
		const { container } = render(
			<ReviewCapCallout run={makeReviewRun({ reviewOrdinal: 1, reviewAutomationOutcome: null })} />,
		);

		expect(container.firstChild).toBeNull();
	});

	it('renders nothing for an approval verdict even with the outcome field set', () => {
		const { container } = render(
			<ReviewCapCallout run={makeReviewRun({ reviewVerdict: 'approve' })} />,
		);

		expect(container.firstChild).toBeNull();
	});

	it('renders nothing for a non-Review phase', () => {
		const { container } = render(
			<ReviewCapCallout run={makeReviewRun({ phase: 'respond-to-review' })} />,
		);

		expect(container.firstChild).toBeNull();
	});

	it('renders nothing for a run still in progress', () => {
		const { container } = render(<ReviewCapCallout run={makeReviewRun({ status: 'running' })} />);

		expect(container.firstChild).toBeNull();
	});
});

/**
 * The cap stop that leaves no run behind (issue #1038). Its whole job is to exist
 * on the page: without it the operator sees a merge refusal and nothing saying
 * that no further review will ever be dispatched for the pull request.
 */
describe('CapSpentApprovalCallout (issue #1038)', () => {
	/** A completed approving Review whose merge was refused on a spent allowance. */
	function makeCapSpentApprovalRun(overrides: Partial<RunRow> = {}): RunRow {
		return makeReviewRun({
			reviewVerdict: 'approve',
			reviewOrdinal: 3,
			reviewAutomationOutcome: null,
			reviewMergeOutcome: 'not-eligible',
			reviewMergeMessage: 'pull request head changed since the reviewed commit',
			reviewCapSpent: true,
			...overrides,
		});
	}

	/**
	 * The callout hosts "Force re-review" since issue #1040, which owns a mutation —
	 * so a rendered callout needs the query client the app provides. The
	 * `renders nothing` cases below return before that and stay provider-free.
	 */
	function renderCapSpentCallout(
		run: RunRow = makeCapSpentApprovalRun(),
		project: {
			pipeline?: { respondToReview?: { enabled?: boolean }; review?: { enabled?: boolean } };
		} | null = {},
	) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<CapSpentApprovalCallout run={run} project={project} />
			</QueryClientProvider>,
		);
	}

	it('names the spent allowance, the refused merge, and the consequence', () => {
		renderCapSpentCallout();

		expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
		expect(screen.getByText(/last review verdict SWARM's review safety cap allows/i)).toBeDefined();
		expect(screen.getByText(/review 3 of this PR/i)).toBeDefined();
		expect(screen.getByText(/will not dispatch another review/i)).toBeDefined();
	});

	// The copy must claim only what the row proves: `not-eligible` has five causes,
	// and naming one would mean matching a provider's own message text.
	it("claims no cause of its own and points at the merge result's", () => {
		renderCapSpentCallout();

		expect(screen.getByText(/see the merge result below/i)).toBeDefined();
		expect(screen.queryByText(/head changed/i)).toBeNull();
	});

	it("links to the PR in the run's own repository", () => {
		renderCapSpentCallout(makeCapSpentApprovalRun({ repository: 'acme/api' }));

		const link = screen.getByRole('link', { name: /view pr #42/i }) as HTMLAnchorElement;
		expect(link.href).toBe('https://github.com/acme/api/pull/42');
	});

	// Issue #1038 review pass 2: `reviewCapSpent: true` is equally the server's
	// answer for a capped pull request whose granted follow-up Review died before
	// submitting — a reservation nothing owns is not a continuation — so the run
	// detail goes back to saying a person is needed. One boolean, so this asserts
	// the callout is on the page rather than any second distinction the component
	// cannot see.
	it('renders again once a granted follow-up review has died without submitting', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={makeCapSpentApprovalRun({ reviewCapSpent: true })} project={null} />
			</QueryClientProvider>,
		);

		expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
		expect(screen.getByText(/will not dispatch another review/i)).toBeDefined();
	});

	// Phase 2's lever (issue #1040): the same component and mutation as the sibling
	// callout's, with its own confirmation copy naming *this* continuation.
	it('offers Force re-review for the superseded head', () => {
		renderCapSpentCallout();

		expect(screen.getByRole('button', { name: /force re-review/i })).toBeDefined();
	});

	it('names the current-head review, not a corrective response, in its confirmation', () => {
		renderCapSpentCallout();
		fireEvent.click(screen.getByRole('button', { name: /force re-review/i }));

		expect(screen.getByRole('heading', { name: 'Force re-review?' })).toBeDefined();
		expect(screen.getByText(/the commit that superseded the one this run approved/i)).toBeDefined();
		expect(screen.queryByText(/Respond-to-review run/i)).toBeNull();
	});

	it('withholds Force re-review when Review is disabled for the project', () => {
		renderCapSpentCallout(makeCapSpentApprovalRun(), {
			pipeline: { review: { enabled: false } },
		});

		expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
		expect(screen.queryByRole('button', { name: /force re-review/i })).toBeNull();
	});

	// The switch that gates the *other* continuation has no say over this one.
	it('still offers it when only Respond-to-review is disabled', () => {
		renderCapSpentCallout(makeCapSpentApprovalRun(), {
			pipeline: { respondToReview: { enabled: false } },
		});

		expect(screen.getByRole('button', { name: /force re-review/i })).toBeDefined();
	});

	// `reviewCapSpent: false` is the whole of "not stopped": the server resolves it
	// from the ledger, so it covers a pull request with a slot still free *and* one
	// whose granted follow-up Review is already in flight on a dispatch that is
	// still due to run (issue #1038 review passes 1–2).
	it.each([
		['a pull request that still has allowance left', { reviewCapSpent: false }],
		['a granted follow-up review in flight on a live dispatch', { reviewCapSpent: false }],
		['a row the server resolved no ledger fact for', { reviewCapSpent: null }],
		['an approval that merged', { reviewMergeOutcome: 'merged' }],
		['a changes-requested verdict', { reviewVerdict: 'request-changes' }],
		['a run still in progress', { status: 'running' }],
	])('renders nothing for %s', (_label, overrides) => {
		const { container } = render(
			<CapSpentApprovalCallout run={makeCapSpentApprovalRun(overrides)} />,
		);

		expect(container.firstChild).toBeNull();
	});

	it('is wired into the run detail header, beside the merge result', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={makeCapSpentApprovalRun()} project={null} />
			</QueryClientProvider>,
		);

		expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
		expect(
			screen.getByRole('heading', { name: /no longer eligible for automatic merge/i }),
		).toBeDefined();
	});

	/**
	 * The window the force itself opens (issue #1040 review pass 1): the grant is
	 * written and unconsumed, so the server's `reviewCapSpent` is false and
	 * `reviewCapOverrideOutstanding` is true. The panel has to stay mounted for it —
	 * the force's own report is rendered inside it, and unmounting on success would
	 * take the dispatch id with it and read as "resolved" while nothing had run.
	 */
	function makeForcedReviewPendingRun(overrides: Partial<RunRow> = {}): RunRow {
		return makeCapSpentApprovalRun({
			reviewCapSpent: false,
			reviewCapOverrideOutstanding: true,
			...overrides,
		});
	}

	describe('once the force has been made (issue #1040)', () => {
		const forceMutate = vi.mocked(trpcClient.runs.forceReReview.mutate);

		beforeEach(() => {
			forceMutate.mockReset();
		});

		it('stays on the page, saying what is actually true, while the grant is unspent', () => {
			renderCapSpentCallout(makeForcedReviewPendingRun());

			expect(screen.getByRole('heading', { name: 'Forced review pending' })).toBeDefined();
			expect(
				screen.getByText(/extra review slot is granted and waiting to be spent/i),
			).toBeDefined();
			// The stop's own copy is gone: a review *is* scheduled now.
			expect(screen.queryByText(/will not dispatch another review/i)).toBeNull();
		});

		// The repeat click the server no longer refuses: both writes are conditional,
		// so it reports the grant and dispatch it finds instead of duplicating either.
		it('keeps offering the action, and says a second force duplicates nothing', () => {
			renderCapSpentCallout(makeForcedReviewPendingRun());

			expect(screen.getByRole('button', { name: /force re-review/i })).toBeDefined();
			expect(screen.getByText(/Forcing again reports what is already scheduled/i)).toBeDefined();
		});

		// The end-to-end of the finding: click, confirm, and read the report — then
		// re-render with the state the invalidated `runs.getById` actually returns.
		it('renders the forced review report, and survives the refetch that follows', async () => {
			forceMutate.mockResolvedValue({
				runId: 'run-1',
				prNumber: '42',
				continuation: 'review' as const,
				headSha: 'cafebabe',
				reviewHeadSha: 'facef00d',
				capOverride: 'granted' as const,
				dispatch: 'scheduled' as const,
				dispatchId: 'dispatch-9',
			});
			const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
			const view = render(
				<QueryClientProvider client={queryClient}>
					<CapSpentApprovalCallout run={makeCapSpentApprovalRun()} project={{}} />
				</QueryClientProvider>,
			);

			fireEvent.click(screen.getByRole('button', { name: /force re-review/i }));
			const buttons = screen.getAllByRole('button', { name: /force re-review/i });
			fireEvent.click(buttons[buttons.length - 1]);

			await waitFor(() => {
				expect(screen.getByRole('heading', { name: 'Re-review scheduled' })).toBeDefined();
			});
			expect(
				screen.getByText(/scheduled for PR #42 .*facef00d.* as dispatch dispatch-9/i),
			).toBeDefined();

			// The refetch the mutation's own `onSuccess` triggers: the grant it just
			// wrote makes `reviewCapSpent` false, which used to unmount all of this.
			view.rerender(
				<QueryClientProvider client={queryClient}>
					<CapSpentApprovalCallout run={makeForcedReviewPendingRun()} project={{}} />
				</QueryClientProvider>,
			);

			expect(screen.getByRole('heading', { name: 'Re-review scheduled' })).toBeDefined();
			expect(
				screen.getByText(/scheduled for PR #42 .*facef00d.* as dispatch dispatch-9/i),
			).toBeDefined();
		});

		// Once the granted Review has taken the slot, SWARM is visibly working on the
		// pull request and the panel retires — the behaviour issue #1038's review
		// pass 1 settled, unchanged.
		it('retires once the granted review has consumed the slot', () => {
			const { container } = render(
				<CapSpentApprovalCallout
					run={makeForcedReviewPendingRun({ reviewCapOverrideOutstanding: false })}
				/>,
			);

			expect(container.firstChild).toBeNull();
		});
	});

	// The two cap callouts are mutually exclusive by verdict, so a capped
	// `request-changes` run must still show exactly one "Manual action required".
	it('does not double up with the request-changes cap callout', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={makeReviewRun({ reviewCapSpent: true })} project={null} />
			</QueryClientProvider>,
		);

		expect(screen.getAllByRole('heading', { name: 'Manual action required' })).toHaveLength(1);
		expect(screen.getByRole('button', { name: /force re-review/i })).toBeDefined();
	});

	/**
	 * Issue #1080: the two bounds are the same stop for very different reasons, so
	 * the callout names which one it is. The verdict-cap copy is pinned above and
	 * stays exactly what it was; this pins the superseded bound's.
	 */
	describe('a pull request stopped by the superseded bound (issue #1080)', () => {
		const supersededStop = { reviewCapStop: 'superseded-bound' as const };

		it('says the head moved too often, not that the verdict cap was spent', () => {
			renderCapSpentCallout(makeCapSpentApprovalRun(supersededStop));

			expect(
				screen.getByRole('heading', {
					name: 'Manual action required: head superseded too many times',
				}),
			).toBeDefined();
			expect(screen.getByText(/head moved out from under too many/i)).toBeDefined();
			expect(screen.getByText(/will not dispatch another review/i)).toBeDefined();
			expect(
				screen.queryByText(/last review verdict SWARM's review safety cap allows/i),
			).toBeNull();
		});

		it('keeps the verdict-cap copy for the verdict-cap stop', () => {
			renderCapSpentCallout(makeCapSpentApprovalRun({ reviewCapStop: 'verdict-cap' }));

			expect(screen.getByRole('heading', { name: 'Manual action required' })).toBeDefined();
			expect(
				screen.getByText(/last review verdict SWARM's review safety cap allows/i),
			).toBeDefined();
		});

		it('offers Force re-review with confirmation copy naming this bound', () => {
			renderCapSpentCallout(makeCapSpentApprovalRun(supersededStop));
			fireEvent.click(screen.getByRole('button', { name: /force re-review/i }));

			expect(screen.getByText(/whose head keeps moving, for PR #42/i)).toBeDefined();
			expect(screen.queryByText(/review safety cap for PR #42/i)).toBeNull();
		});

		it('stays mounted, naming the bound, through its own force', () => {
			renderCapSpentCallout(makeForcedReviewPendingRun(supersededStop));

			expect(screen.getByRole('heading', { name: 'Forced review pending' })).toBeDefined();
			expect(screen.getByText(/head moved out from under too many/i)).toBeDefined();
			expect(screen.getByRole('button', { name: /force re-review/i })).toBeDefined();
		});
	});
});

/**
 * A superseded approval has to read differently from one that counted (issue
 * #1080) — otherwise several identical "Approved" runs on one pull request look
 * like several spent reviews.
 */
describe('a superseded approval (issue #1080)', () => {
	function makeSupersededRun(overrides: Partial<RunRow> = {}): RunRow {
		return makeReviewRun({
			reviewVerdict: 'approve',
			reviewAutomationOutcome: null,
			reviewMergeOutcome: 'not-eligible',
			reviewMergeMessage: 'pull request head changed since the reviewed commit',
			reviewSupersededAt: '2026-01-01T00:10:00.000Z',
			...overrides,
		});
	}

	it('says the pass spent no review-cap slot', () => {
		render(<SupersededApprovalNote run={makeSupersededRun()} />);

		expect(screen.getByText(/This approval was superseded/)).toBeDefined();
		expect(screen.getByText(/did not spend a review-cap slot/)).toBeDefined();
	});

	it.each([
		['an approval that counted', { reviewSupersededAt: null }],
		['a run that is not completed', { status: 'running' }],
	])('renders nothing for %s', (_label, overrides) => {
		const { container } = render(<SupersededApprovalNote run={makeSupersededRun(overrides)} />);
		expect(container.firstChild).toBeNull();
	});

	it('badges the header as superseded rather than as a plain approval', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={makeSupersededRun()} project={null} />
			</QueryClientProvider>,
		);

		expect(screen.getByText('Approved · superseded')).toBeDefined();
		expect(screen.queryByText('Approved')).toBeNull();
		expect(screen.getByText(/This approval was superseded/)).toBeDefined();
	});
});

function makeRecoveryRun(recovery: RunRow['recovery'], overrides: Partial<RunRow> = {}): RunRow {
	return makeReviewRun({
		status: 'failed',
		phase: 'implementation',
		reviewVerdict: null,
		reviewOrdinal: null,
		reviewAutomationOutcome: null,
		error: 'Worktree for task 1 is protected.',
		completedAt: '2026-01-01T00:05:00.000Z',
		recovery,
		...overrides,
	});
}

// The preserved-checkout pin's operator surface (issue #567). A pinned run waits
// with no timeout, so this callout is the only thing separating "waiting for
// m3_pro_tp" from "wedged" — its presence on the page is the thing worth pinning.
// A run settled with its lost worker's late result (issue #1076) has to say so, or a
// stream ending in "the transport never returned" followed by `completed` reads as a
// contradiction.
describe('LateResultAcceptedNote (issue #1076)', () => {
	it('renders nothing for a run not settled with a late result', () => {
		const { container } = render(<LateResultAcceptedNote run={makeReviewRun()} />);
		expect(container.firstChild).toBeNull();
	});

	it('names the worker whose late result settled the run', () => {
		render(
			<LateResultAcceptedNote
				run={makeReviewRun({
					status: 'completed',
					lateResultAccepted: { workerId: 'w-1', workerName: 'm3_pro_tp' },
				})}
			/>,
		);
		expect(screen.getByText(/Settled with the late result of m3_pro_tp/)).toBeTruthy();
	});

	it('falls back to the worker id when its name did not resolve', () => {
		render(
			<LateResultAcceptedNote
				run={makeReviewRun({
					status: 'completed',
					lateResultAccepted: { workerId: 'w-1', workerName: null },
				})}
			/>,
		);
		expect(screen.getByText(/Settled with the late result of w-1/)).toBeTruthy();
	});
});

describe('ResolveProblemLinks (issue #1395)', () => {
	it('renders nothing for a run that is neither an attempt nor resolved by one', () => {
		const { container } = render(<ResolveProblemLinks run={makeReviewRun()} />);
		expect(container.firstChild).toBeNull();
	});

	it('links a Resolve problem run to the failed run it is resolving', () => {
		render(
			<ResolveProblemLinks
				run={makeReviewRun({ phase: 'resolve-problem', resolvesRunId: 'failed-run-1' })}
			/>,
		);
		expect(screen.getByTestId('resolve-problem-links').textContent).toContain(
			'Resolving run failed-run-1',
		);
		expect(screen.getByText('failed-run-1').closest('a')).toBeTruthy();
	});

	it('names the stuck ticket a ticket attempt is about (issue #1428)', () => {
		render(
			<ResolveProblemLinks
				run={makeReviewRun({
					phase: 'resolve-problem',
					resolvesRunId: null,
					resolveProblemTicket: {
						taskId: '1428',
						reason: 'stalled',
						slotOpenedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
					},
				})}
			/>,
		);
		const panel = screen.getByTestId('resolve-problem-links');
		expect(panel.textContent).toContain(
			'Resolving stuck ticket 1428 (stalled, slot held since 2h ago)',
		);
		expect(panel.textContent).not.toContain('Resolving run');
	});

	it('shows both the stuck ticket and its anchor run for an anchored ticket attempt', () => {
		render(
			<ResolveProblemLinks
				run={makeReviewRun({
					phase: 'resolve-problem',
					resolvesRunId: 'latest-run-1',
					resolveProblemTicket: {
						taskId: '1428',
						reason: 'stalled',
						slotOpenedAt: new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString(),
					},
				})}
			/>,
		);
		const panel = screen.getByTestId('resolve-problem-links');
		expect(panel.textContent).toContain('Resolving stuck ticket 1428');
		expect(panel.textContent).toContain('Resolving run latest-run-1');
		expect(screen.getByText('latest-run-1').closest('a')).toBeTruthy();
	});

	it("lists a failed run's Resolve problem attempts with their outcomes", () => {
		render(
			<ResolveProblemLinks
				run={makeReviewRun({
					status: 'failed',
					resolveProblemAttempts: [
						{
							id: 'attempt-2',
							status: 'running',
							error: null,
							startedAt: '2026-11-10T09:00:00Z',
							completedAt: null,
						},
						{
							id: 'attempt-1',
							status: 'failed',
							error: 'could not resolve',
							startedAt: '2026-11-10T08:00:00Z',
							completedAt: '2026-11-10T08:10:00Z',
						},
					],
				})}
			/>,
		);
		const panel = screen.getByTestId('resolve-problem-links');
		expect(panel.textContent).toContain('Resolve problem attempts');
		const items = Array.from(panel.querySelectorAll('li')).map((li) => li.textContent);
		expect(items).toEqual(['attempt-2 — running', 'attempt-1 — failed']);
	});
});

describe('PreservedWorkerCallout (issue #567)', () => {
	const pinned = (
		overrides: Partial<NonNullable<RunRow['preservedWorker']>> = {},
	): Partial<RunRow> => ({
		preservedWorker: {
			state: 'preserved',
			workerId: 'w-1',
			workerName: 'm3_pro_tp',
			waiting: true,
			waitEndsAt: null,
			...overrides,
		},
	});

	it('renders nothing for a run with no recorded machine', () => {
		const { container } = render(<PreservedWorkerCallout run={makeReviewRun()} />);
		expect(container.firstChild).toBeNull();
	});

	it('names the machine, the unbounded wait, and the way out while it is waiting', () => {
		render(<PreservedWorkerCallout run={makeReviewRun({ status: 'checkpointed', ...pinned() })} />);

		expect(screen.getByRole('heading', { name: /waiting for m3_pro_tp/i })).toBeDefined();
		expect(screen.getByText(/does not time out/i)).toBeDefined();
		expect(screen.getByText(/reset & restart/i)).toBeDefined();
	});

	it('states the machine without promising an unbounded wait when the pin is not what blocks it', () => {
		render(
			<PreservedWorkerCallout
				run={makeReviewRun({ status: 'deferred', ...pinned({ waiting: false }) })}
			/>,
		);

		expect(screen.getByRole('heading', { name: /preserved on m3_pro_tp/i })).toBeDefined();
		expect(screen.queryByText(/does not time out/i)).toBeNull();
	});

	it('reports after the fact that a restart discarded the preserved work', () => {
		render(
			<PreservedWorkerCallout
				run={makeReviewRun({
					status: 'running',
					...pinned({ state: 'abandoned', waiting: false }),
				})}
			/>,
		);

		expect(screen.getByRole('heading', { name: /preserved work was discarded/i })).toBeDefined();
		expect(screen.getByText(/m3_pro_tp/)).toBeDefined();
	});

	it('is wired into the run detail header, not just exported', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader
					run={makeReviewRun({ status: 'checkpointed', phase: 'implementation', ...pinned() })}
					project={null}
				/>
			</QueryClientProvider>,
		);

		expect(screen.getByRole('heading', { name: /waiting for m3_pro_tp/i })).toBeDefined();
	});
});

describe('RecoveryCallout (issue #368)', () => {
	it('renders nothing for an unrelated run with no recovery record', () => {
		const { container } = render(<RecoveryCallout run={makeReviewRun()} />);
		expect(container.firstChild).toBeNull();
	});

	it('shows the preserved state for a resumable run', () => {
		render(<RecoveryCallout run={makeRecoveryRun({ state: 'preserved' })} />);
		expect(screen.getByRole('heading', { name: /worktree preserved/i })).toBeDefined();
	});

	it('shows the recovered state', () => {
		render(<RecoveryCallout run={makeRecoveryRun({ state: 'recovered' })} />);
		expect(screen.getByRole('heading', { name: /successfully recovered/i })).toBeDefined();
	});

	it.each([
		['dirty', /uncommitted changes/i, /commit, stash, or discard/i],
		['unpushed', /never pushed/i, /push or discard those commits/i],
		['live-leased', /leased by another active run/i, /wait for that run to finish/i],
		[
			'resumable-owner',
			/pinned by another resumable run/i,
			/resume, finish, or deliberately terminate/i,
		],
		['missing-validation', /saved agent session is gone/i, /provision a fresh checkout/i],
		// Issue #502's continuation block: unlike the reasons above, no tidying of the
		// checkout restores the hand-off it no longer matches.
		[
			'checkpoint-divergent',
			/no longer describes the checkout/i,
			/start this phase over from a fresh checkout/i,
		],
	] as const)('explains the %s blocked reason and offers Recheck and retry', (blockedReason, conditionPattern, resolutionPattern) => {
		render(<RecoveryCallout run={makeRecoveryRun({ state: 'blocked', blockedReason })} />);

		expect(screen.getByRole('heading', { name: /recovery blocked/i })).toBeDefined();
		expect(screen.getByText(conditionPattern)).toBeDefined();
		expect(screen.getByText(resolutionPattern)).toBeDefined();
		expect(screen.getByText(/recheck and retry/i)).toBeDefined();
	});

	it('falls back to generic guidance for an unknown blocked reason', () => {
		render(
			<RecoveryCallout
				run={makeRecoveryRun({
					state: 'blocked',
					// A reason the union doesn't yet name must still render actionable guidance.
					blockedReason: 'something-new' as unknown as 'dirty',
				})}
			/>,
		);

		expect(screen.getByRole('heading', { name: /recovery blocked/i })).toBeDefined();
		expect(screen.getByText(/failed a safety check/i)).toBeDefined();
		expect(screen.getByText(/recheck and retry/i)).toBeDefined();
	});
});

// The Tier 2 checkpoint surface (issues #503, #504).
const CHECKPOINT: NonNullable<RunRow['checkpoint']> = {
	phase: 'implementation',
	completed: ['Added the schema field and its focused tests.'],
	remaining: ['Update the configuration table.', 'Run lint and the focused tests.'],
	decisions: ['Storage migration is out of scope.'],
	workingTree: {
		modified: ['src/config/schema.ts'],
		added: ['tests/unit/config/new.test.ts'],
		deleted: ['src/config/legacy.ts'],
	},
};

function makeCheckpointedRun(overrides: Partial<RunRow> = {}): RunRow {
	return makeReviewRun({
		status: 'checkpointed',
		phase: 'implementation',
		reviewVerdict: null,
		reviewOrdinal: null,
		reviewAutomationOutcome: null,
		error: 'Agent stopped: rate limit reached.',
		// A checkpointed row carries no session id by construction.
		agentSessionId: null,
		nextRetryAt: '2026-01-01T01:00:00.000Z',
		checkpoint: CHECKPOINT,
		continuationCount: 1,
		maxContinuations: 2,
		continuationProgressCount: 1,
		continuationNoProgressStreak: 0,
		maxContinuationsWithoutProgress: 2,
		...overrides,
	});
}

describe('CheckpointPanel (issue #504)', () => {
	it('renders nothing for a run that never handed off', () => {
		const { container } = render(<CheckpointPanel run={makeReviewRun()} />);
		expect(container.firstChild).toBeNull();
	});

	it('shows the remaining work, completed steps, decisions, and recorded working tree', () => {
		render(<CheckpointPanel run={makeCheckpointedRun()} />);

		expect(screen.getByRole('heading', { name: /checkpoint hand-off/i })).toBeDefined();
		expect(screen.getByText('Update the configuration table.')).toBeDefined();
		expect(screen.getByText('Run lint and the focused tests.')).toBeDefined();
		expect(screen.getByText('Added the schema field and its focused tests.')).toBeDefined();
		expect(screen.getByText('Storage migration is out of scope.')).toBeDefined();
		expect(screen.getByText('src/config/schema.ts')).toBeDefined();
		expect(screen.getByText('tests/unit/config/new.test.ts')).toBeDefined();
		expect(screen.getByText('src/config/legacy.ts')).toBeDefined();
	});

	it('numbers the remaining work, because its order is the order a continuation works in', () => {
		const { container } = render(<CheckpointPanel run={makeCheckpointedRun()} />);
		const ordered = container.querySelector('ol');
		expect(ordered?.querySelectorAll('li')).toHaveLength(CHECKPOINT.remaining.length);
	});

	it("reads the spent continuation count against the project's configured ceiling", () => {
		render(<CheckpointPanel run={makeCheckpointedRun()} />);
		expect(screen.getByText('Continuation 1 of 2')).toBeDefined();
	});

	it('reads the progress count and the no-progress streak against its stall limit (issue #1256)', () => {
		render(
			<CheckpointPanel
				run={makeCheckpointedRun({
					continuationCount: 3,
					maxContinuations: 6,
					continuationProgressCount: 3,
					continuationNoProgressStreak: 0,
					maxContinuationsWithoutProgress: 2,
				})}
			/>,
		);
		expect(screen.getByText('Continuation 3 of 6')).toBeDefined();
		expect(screen.getByText('3 with progress')).toBeDefined();
		expect(screen.getByText('0 of 2 without progress in a row')).toBeDefined();
	});

	it('reports bare counts when the server could not resolve the limits', () => {
		render(
			<CheckpointPanel
				run={makeCheckpointedRun({
					continuationNoProgressStreak: 1,
					maxContinuations: null,
					maxContinuationsWithoutProgress: null,
				})}
			/>,
		);
		expect(screen.getByText('Continuation 1')).toBeDefined();
		expect(screen.getByText('1 with progress')).toBeDefined();
		expect(screen.getByText('1 without progress in a row')).toBeDefined();
	});

	it('omits empty checkpoint groups rather than rendering an empty label', () => {
		render(
			<CheckpointPanel
				run={makeCheckpointedRun({
					checkpoint: {
						...CHECKPOINT,
						decisions: [],
						workingTree: { ...CHECKPOINT.workingTree, added: [], deleted: [] },
					},
				})}
			/>,
		);

		expect(screen.queryByText(/decisions carried over/i)).toBeNull();
		expect(screen.queryByText('Added')).toBeNull();
		expect(screen.queryByText('Deleted')).toBeNull();
		expect(screen.getByText('Modified')).toBeDefined();
	});

	it('still renders for a retried continuation, whose checkpoint records what it was seeded from', () => {
		// The column survives an ordinary retry, so a `running` continuation shows the
		// hand-off it is working through.
		render(<CheckpointPanel run={makeCheckpointedRun({ status: 'running' })} />);
		expect(screen.getByRole('heading', { name: /checkpoint hand-off/i })).toBeDefined();
	});
});

describe('RunDetailHeader for a Resolve problem run with nothing left to resolve (issue #1441)', () => {
	function renderHeader(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	const HEADLINE =
		'Resolve problem found nothing left to resolve — the failed run was already fixed: PR #2219 was merged outside SWARM.';

	it('shows the headline as a green success callout, not a failure', () => {
		renderHeader(
			makeReviewRun({
				phase: 'resolve-problem',
				status: 'completed',
				reviewVerdict: null,
				reviewOrdinal: null,
				reviewAutomationOutcome: null,
				error: HEADLINE,
			}),
		);

		const heading = screen.getByRole('heading', { name: 'Nothing left to resolve' });
		expect(heading.classList.contains('text-emerald-200')).toBe(true);
		expect(screen.getByText(HEADLINE)).toBeDefined();
		expect(screen.queryByRole('heading', { name: /run failure error/i })).toBeNull();
	});

	it('shows nothing for a completed Resolve problem run without a headline', () => {
		renderHeader(
			makeReviewRun({
				phase: 'resolve-problem',
				status: 'completed',
				reviewVerdict: null,
				reviewOrdinal: null,
				reviewAutomationOutcome: null,
			}),
		);

		expect(screen.queryByRole('heading', { name: 'Nothing left to resolve' })).toBeNull();
	});
});

describe('RunDetailHeader for a Resolve problem run handed to a person (issue #1462)', () => {
	function renderHeader(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	const HEADLINE =
		'Resolve problem handed the failed run to a person — Force re-review PR #7: the review-verdict cap stopped it on purpose. Tried: no recovery action.';

	it('shows the headline as an amber "A person needs to act" callout and a "Handed off" badge', () => {
		renderHeader(
			makeReviewRun({
				phase: 'resolve-problem',
				status: 'completed',
				reviewVerdict: null,
				reviewOrdinal: null,
				reviewAutomationOutcome: null,
				resolveProblemOutcome: 'handed-off',
				error: HEADLINE,
			}),
		);

		const heading = screen.getByRole('heading', { name: 'A person needs to act' });
		expect(heading.classList.contains('text-amber-200')).toBe(true);
		expect(screen.getByText(HEADLINE)).toBeDefined();
		expect(screen.getByText('Handed off')).toBeDefined();
		expect(screen.queryByRole('heading', { name: 'Nothing left to resolve' })).toBeNull();
		expect(screen.queryByRole('heading', { name: /run failure error/i })).toBeNull();
	});

	it('keeps "Nothing left to resolve" for an already-resolved headline', () => {
		renderHeader(
			makeReviewRun({
				phase: 'resolve-problem',
				status: 'completed',
				reviewVerdict: null,
				reviewOrdinal: null,
				reviewAutomationOutcome: null,
				resolveProblemOutcome: 'already-resolved',
				error: 'Resolve problem found nothing left to resolve — PR #2219 was merged.',
			}),
		);

		expect(screen.getByRole('heading', { name: 'Nothing left to resolve' })).toBeDefined();
		expect(screen.queryByRole('heading', { name: 'A person needs to act' })).toBeNull();
		expect(screen.queryByText('Handed off')).toBeNull();
	});
});

describe('RunDetailHeader for a checkpointed run (issue #504)', () => {
	function renderHeader(run: RunRow = makeCheckpointedRun()) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	it('explains it waits on a continuation rather than on quota', () => {
		renderHeader();

		const heading = screen.getByRole('heading', { name: /checkpointed — continuation scheduled/i });
		expect(heading.classList.contains('text-sky-200')).toBe(true);
		expect(screen.getByText(/not waiting on quota/i).classList.contains('text-sky-200/70')).toBe(
			true,
		);
		const callout = heading.parentElement?.parentElement;
		expect(callout?.classList.contains('bg-sky-950/20')).toBe(true);
		expect(callout?.classList.contains('border-sky-900/30')).toBe(true);
		// The badge next to the title states the same status.
		expect(screen.getByText('Checkpointed')).toBeDefined();
		// Never the amber deferred callout, which would claim a scheduled *retry*.
		expect(screen.queryByRole('heading', { name: /deferred/i })).toBeNull();
	});

	it('offers Continue now, Terminate, and Reset & restart', () => {
		renderHeader();

		expect(screen.getByRole('button', { name: /continue now/i })).toBeDefined();
		expect(screen.getByRole('button', { name: /^terminate$/i })).toBeDefined();
		expect(screen.getByRole('button', { name: /reset & restart/i })).toBeDefined();
		// A continuation is never labelled as a session resume.
		expect(screen.queryByRole('button', { name: /^resume$/i })).toBeNull();
	});

	it('fires runs.retryNow with no overrides when Continue now is clicked', async () => {
		const retryMutate = vi.mocked(trpcClient.runs.retryNow.mutate);
		retryMutate.mockReset();
		retryMutate.mockResolvedValue({ runId: 'run-1', status: 'retrying' });
		renderHeader();

		fireEvent.click(screen.getByRole('button', { name: /continue now/i }));

		// The server picks `recoveryMode: 'checkpoint'` off the row's status, so the
		// continuation is the *unchanged* retry mutation with no overrides.
		await waitFor(() => {
			expect(retryMutate).toHaveBeenCalledWith({
				runId: 'run-1',
				cli: undefined,
				model: undefined,
				reasoning: undefined,
			});
		});
	});

	// The split control is deliberately *not* the Recover popup (issue #989): its
	// plain action is a separate main button outside the popup, so the popup's own
	// submit still sends the fields unconditionally, edited or not. Pinned here
	// because the #989 refactor moved every handler in that component.
	it('submits the override popup’s fields unconditionally, unlike the Recover popup', async () => {
		const retryMutate = vi.mocked(trpcClient.runs.retryNow.mutate);
		retryMutate.mockReset();
		retryMutate.mockResolvedValue({ runId: 'run-1', status: 'retrying' });
		renderHeader();

		fireEvent.click(
			screen.getByRole('button', { name: /continue with a different model\/agent/i }),
		);
		// Two buttons read "Continue now" here — the split control's own main button and
		// the popup's submit, which renders after it. The popup's is the one under test.
		const continues = screen.getAllByRole('button', { name: /^continue now$/i });
		fireEvent.click(continues[continues.length - 1]);

		await waitFor(() => {
			expect(retryMutate).toHaveBeenCalledWith(
				expect.objectContaining({ runId: 'run-1', cli: 'claude' }),
			);
		});
	});

	it('keeps the override popup’s CLI change re-seeding the model and clearing reasoning', () => {
		renderHeader();

		fireEvent.click(
			screen.getByRole('button', { name: /continue with a different model\/agent/i }),
		);
		fireEvent.change(screen.getByLabelText('Agent CLI'), { target: { value: 'antigravity' } });

		// The model select re-seeds to the new CLI's first model rather than keeping a
		// value that CLI cannot launch, and the model-specific reasoning is dropped.
		const model = screen.getByLabelText('Model') as HTMLSelectElement;
		expect(model.value.startsWith('gemini-')).toBe(true);
		expect((screen.getByLabelText('Reasoning') as HTMLSelectElement).value).toBe('');
	});

	it('warns in the terminate confirmation that the recorded remainder is abandoned', () => {
		renderHeader();

		fireEvent.click(screen.getByRole('button', { name: /^terminate$/i }));

		expect(screen.getByRole('heading', { name: /terminate run\?/i })).toBeDefined();
		expect(screen.getByText(/scheduled continuation/i)).toBeDefined();
	});

	it('renders the checkpoint panel alongside the callout', () => {
		renderHeader();
		expect(screen.getByRole('heading', { name: /checkpoint hand-off/i })).toBeDefined();
		expect(screen.getByText('Update the configuration table.')).toBeDefined();
	});

	it('is directly renderable as its own checkpoint-specific component', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		render(
			<QueryClientProvider client={queryClient}>
				<CheckpointedCallout run={makeCheckpointedRun()} onResetSuccess={vi.fn()} />
			</QueryClientProvider>,
		);

		expect(
			screen.getByRole('heading', { name: /checkpointed — continuation scheduled/i }),
		).toBeDefined();
	});
});

// Issue #974 — a `kind = 'worker-update'` run is machine maintenance, so the header
// marks it as such and replaces the two pipeline callouts it would otherwise read
// through with maintenance-shaped ones. Neither offers a control `requirePipelineRun`
// already refuses server-side.
describe('RunDetailHeader for a maintenance run (issue #974)', () => {
	function makeMaintenanceRun(overrides: Partial<RunRow> = {}): RunRow {
		return makeReviewRun({
			kind: 'worker-update',
			phase: 'worker-update',
			repository: null,
			taskId: null,
			prNumber: null,
			prTitle: null,
			reviewVerdict: null,
			reviewAutomationOutcome: null,
			maintenanceTarget: 'main',
			maintenanceRequestId: '11111111-1111-4111-8111-111111111111',
			workerId: 'worker-a',
			attribution: {
				workerId: 'worker-a',
				workerName: 'studio-mac',
				userId: 'user-1',
				userDisplayName: 'Alice Example',
			},
			...overrides,
		});
	}

	function renderHeader(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	// The `Maintenance` pill is gone. The header already says the phase, the body says
	// what an update in progress means, and the Target build field names the build — so
	// the pill was a fourth way of saying this row is not pipeline work.
	it('carries no maintenance pill, and leaves the status axis untouched', () => {
		renderHeader(makeMaintenanceRun({ status: 'running' }));

		expect(screen.queryByTestId('run-maintenance-mark')).toBeNull();
		expect(screen.queryByText('Maintenance')).toBeNull();
		expect(screen.getByText('Running')).toBeDefined();
	});

	it('leaves a pipeline run unmarked too', () => {
		renderHeader(makeReviewRun({ status: 'running', phase: 'implementation' }));

		expect(screen.queryByTestId('run-maintenance-mark')).toBeNull();
	});

	it('explains a running update in the machine’s terms and offers no Terminate', () => {
		renderHeader(makeMaintenanceRun({ status: 'running' }));

		expect(screen.getByRole('heading', { name: /update in progress/i })).toBeDefined();
		expect(screen.getByText(/studio-mac was asked to move to/i)).toBeDefined();
		expect(screen.getByText(/asking again with a different build supersedes/i)).toBeDefined();
		// The pipeline copy claims an agent and a worker slot a maintenance run has neither of.
		expect(screen.queryByText(/frees its slot on the worker/i)).toBeNull();
		expect(screen.queryByRole('button', { name: /terminate/i })).toBeNull();
	});

	// Issue #1510 — the machine reported `applied` before it restarted, so the run is
	// open until it comes back; the header says that in the Runs list's own word.
	it('says a machine that applied is restarting, not yet updated', () => {
		renderHeader(makeMaintenanceRun({ status: 'running', maintenanceOutcome: 'restarting' }));

		expect(screen.getByRole('heading', { name: /^restarting$/i })).toBeDefined();
		expect(screen.getByText(/studio-mac applied the update to/i)).toBeDefined();
		expect(screen.getByText(/not complete until it comes back on that build/i)).toBeDefined();
		expect(screen.queryByRole('heading', { name: /update in progress/i })).toBeNull();
	});

	it('heads a run given up on "Never came back", not "Update failed"', () => {
		renderHeader(
			makeMaintenanceRun({
				status: 'failed',
				maintenanceOutcome: 'never-came-back',
				error:
					'The machine applied the update and never came back within 2 minutes, so whether it now runs main is unknown.',
			}),
		);

		expect(screen.getByRole('heading', { name: /^never came back$/i })).toBeDefined();
		expect(screen.queryByRole('heading', { name: /update failed/i })).toBeNull();
		expect(screen.getByText(/whether it now runs main is unknown/i)).toBeDefined();
	});

	it('still offers Terminate for an otherwise identical running pipeline run', () => {
		renderHeader(makeReviewRun({ status: 'running', phase: 'implementation' }));

		expect(screen.getByRole('button', { name: /^terminate$/i })).toBeDefined();
		expect(screen.queryByRole('heading', { name: /update in progress/i })).toBeNull();
	});

	it("shows the machine's own failure prose plus how to ask again, and no Recover", () => {
		renderHeader(
			makeMaintenanceRun({
				status: 'failed',
				error: 'Update failed while building /opt/swarm: `npm run build` exited 1.',
			}),
		);

		expect(screen.getByRole('heading', { name: /update failed/i })).toBeDefined();
		expect(screen.getByText(/`npm run build` exited 1/)).toBeDefined();
		expect(screen.getByText('swarm workers update worker-a main')).toBeDefined();
		expect(screen.queryByRole('button', { name: /recover/i })).toBeNull();
		// Never the pipeline failure headings, which name a run rather than an update.
		expect(screen.queryByRole('heading', { name: /run failure error/i })).toBeNull();
	});

	// A `failed` maintenance run is not always a machine-side failure: re-targeting a
	// machine settles the previous request's run as superseded. The guidance must not
	// tell that reader to fix their machine and re-issue the build they moved off — it
	// states the condition rather than asserting one, and names what asking again does.
	it('does not assert a machine-side cause, so a superseded run is not told to re-issue', () => {
		renderHeader(
			makeMaintenanceRun({
				status: 'failed',
				error: 'Superseded by a later request to move this machine to v3.',
			}),
		);

		expect(screen.getByText(/superseded by a later request/i)).toBeDefined();
		// The command is offered on a condition the superseded reader can answer "no" to…
		expect(screen.getByText(/if this machine still needs that build/i)).toBeDefined();
		// …and the consequence of pasting it anyway is stated beside it.
		expect(
			screen.getByText(/asking again supersedes any request for this machine still in flight/i),
		).toBeDefined();
		// Never the old unconditional instruction, which named a machine-side fix.
		expect(screen.queryByText(/fix the cause on the machine, then ask it again/i)).toBeNull();
	});

	it('never prints a half-formed command when the machine or the build is unknown', () => {
		renderHeader(
			makeMaintenanceRun({
				status: 'failed',
				error: 'The machine never answered.',
				workerId: null,
				maintenanceTarget: null,
				attribution: null,
			}),
		);

		expect(screen.getByText('swarm workers update <worker-id> <ref>')).toBeDefined();
	});

	it('keeps the pipeline failure callout, with Recover, for a failed pipeline run', () => {
		renderHeader(makeReviewRun({ status: 'failed', phase: 'implementation', error: 'some error' }));

		expect(screen.getByRole('heading', { name: /run failure error/i })).toBeDefined();
		expect(screen.getByRole('button', { name: 'Recover' })).toBeDefined();
		expect(screen.queryByRole('heading', { name: /update failed/i })).toBeNull();
	});

	// The page asks the `kind` discriminator everywhere, never a null coordinate that
	// kind implies: a maintenance run with no recorded target still reads as
	// maintenance rather than falling through to the pipeline references.
	it('reads the references cell off the kind, not off maintenanceTarget', () => {
		render(<GitHubReferences run={makeMaintenanceRun({ maintenanceTarget: null })} />);

		expect(screen.getByText(/moving this machine to/i)).toBeDefined();
		expect(screen.queryByText(/pr #/i)).toBeNull();
	});
});

describe('ReviewMergeCallout (issue #278)', () => {
	it('renders nothing when no merge automation ran', () => {
		const { container } = render(
			<ReviewMergeCallout run={makeReviewRun({ reviewMergeOutcome: null })} />,
		);

		expect(container.firstChild).toBeNull();
	});

	it('renders nothing for a non-Review phase even with an outcome set', () => {
		const { container } = render(
			<ReviewMergeCallout
				run={makeReviewRun({ phase: 'respond-to-review', reviewMergeOutcome: 'merged' })}
			/>,
		);

		expect(container.firstChild).toBeNull();
	});

	it('shows a merged callout with the PR link', () => {
		render(
			<ReviewMergeCallout
				run={makeReviewRun({
					reviewMergeOutcome: 'merged',
					reviewMergeMessage: 'Pull Request successfully merged',
				})}
			/>,
		);

		expect(screen.getByRole('heading', { name: 'Merged automatically' })).toBeDefined();
		expect(screen.getByText('Pull Request successfully merged')).toBeDefined();
		const link = screen.getByRole('link', { name: /view pr #42/i }) as HTMLAnchorElement;
		expect(link.href).toBe('https://github.com/acme/demo/pull/42');
	});

	it('shows a waiting callout for a not-ready outcome', () => {
		render(
			<ReviewMergeCallout
				run={makeReviewRun({
					reviewMergeOutcome: 'not-ready',
					reviewMergeMessage: 'required checks are still pending',
				})}
			/>,
		);

		expect(
			screen.getByRole('heading', { name: /waiting — retrying automatically/i }),
		).toBeDefined();
		expect(screen.getByText('required checks are still pending')).toBeDefined();
	});

	// Issue #923: a provider error is retried on the same bounded budget, so it
	// reads as waiting rather than as a terminal refusal.
	it('shows a retrying callout for a provider-error outcome', () => {
		render(
			<ReviewMergeCallout
				run={makeReviewRun({
					reviewMergeOutcome: 'provider-error',
					reviewMergeMessage: '502 Bad Gateway',
				})}
			/>,
		);

		expect(
			screen.getByRole('heading', {
				name: /provider error — retrying automatically/i,
			}),
		).toBeDefined();
		expect(screen.getByText('502 Bad Gateway')).toBeDefined();
	});

	// Issue #1114: the merge has not been attempted because another pull request in the
	// repository holds the merge queue — a wait, never a refusal.
	it('shows a waiting callout for a queued outcome', () => {
		const message =
			'Waiting for the merge queue of acme/demo (main): 1 pull request ahead, next #41 (dispatch d-0, retry-scheduled), which has held the queue for 4m07s.';
		render(
			<ReviewMergeCallout
				run={makeReviewRun({ reviewMergeOutcome: 'queued', reviewMergeMessage: message })}
			/>,
		);

		expect(
			screen.getByRole('heading', { name: /waiting for its turn in the merge queue/i }),
		).toBeDefined();
		expect(screen.getByText(message)).toBeDefined();
	});

	it.each([
		['not-eligible', 'No longer eligible for automatic merge'],
		['policy-blocked', 'Blocked by repository policy'],
		['unsupported', 'Merge automation unsupported'],
		['retry-exhausted', 'Automatic merge retry budget exhausted'],
		['provider-error-exhausted', 'The source-control provider kept failing the merge'],
	])('shows a terminal callout for %s', (outcome, heading) => {
		render(
			<ReviewMergeCallout
				run={makeReviewRun({ reviewMergeOutcome: outcome, reviewMergeMessage: 'details here' })}
			/>,
		);

		expect(screen.getByRole('heading', { name: heading })).toBeDefined();
		expect(screen.getByText('details here')).toBeDefined();
	});

	// Issue #1447: on the Review run a review cap stopped, the stored message is the
	// last refusal — about a head SWARM will not act on again by itself — so the
	// callout leads with the stop and keeps the refusal beneath it as history.
	describe('on a run whose pull request a review cap stopped', () => {
		const REFUSAL =
			'Approved head is red; SWARM re-ran the failing checks moments ago; it merges this head once they pass';

		it('leads with the cap stop and shows the refusal as the last merge refusal', () => {
			render(
				<ReviewMergeCallout
					run={makeReviewRun({
						reviewVerdict: 'approve',
						reviewAutomationOutcome: null,
						reviewMergeOutcome: 'not-eligible',
						reviewMergeMessage: REFUSAL,
						reviewCapStop: 'verdict-cap',
					})}
				/>,
			);

			expect(
				screen.getByRole('heading', {
					name: /^Stopped by the review cap \(verdict-cap: .*\) — waiting on the operator \(Force re-review\)\.$/,
				}),
			).toBeDefined();
			expect(screen.getByText('Last merge refusal')).toBeDefined();
			expect(screen.getByText(REFUSAL)).toBeDefined();
			expect(screen.queryByRole('heading', { name: /no longer eligible/i })).toBeNull();
		});

		it('never presents a capped refusal as retrying automatically', () => {
			render(
				<ReviewMergeCallout
					run={makeReviewRun({
						reviewVerdict: 'approve',
						reviewMergeOutcome: 'not-ready',
						reviewMergeMessage: 'required checks are still pending',
						reviewCapStop: 'superseded-bound',
					})}
				/>,
			);

			expect(
				screen.getByRole('heading', { name: /^Stopped by the review cap \(superseded-bound: / }),
			).toBeDefined();
			expect(screen.queryByRole('heading', { name: /retrying automatically/i })).toBeNull();
		});

		it('keeps the merged callout for a run that merged on its last permitted verdict', () => {
			render(
				<ReviewMergeCallout
					run={makeReviewRun({
						reviewVerdict: 'approve',
						reviewMergeOutcome: 'merged',
						reviewMergeMessage: 'Pull Request successfully merged',
						reviewCapStop: 'verdict-cap',
					})}
				/>,
			);

			expect(screen.getByRole('heading', { name: 'Merged automatically' })).toBeDefined();
		});
	});
});

// Issue #1453 — a run an operator stopped on purpose reads "Canceled", not "Failed",
// while the recorded origin line beneath it is unchanged.
describe('RunDetailHeader for a cancelled run (issue #1453)', () => {
	function renderHeader(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	it('shows "Canceled" and keeps the board-backlog origin line', () => {
		renderHeader(
			makeReviewRun({
				status: 'failed',
				phase: 'implementation',
				error: 'Terminated',
				cancellation: { source: 'board-backlog', requestedAt: '2026-07-17T10:04:00.000Z' },
			}),
		);

		expect(screen.getByText('Canceled')).toBeDefined();
		expect(screen.queryByText('Failed')).toBeNull();
		expect(screen.getByText(/Cancelled because its board card was moved to Backlog/)).toBeDefined();
	});

	it('shows "Canceled" for a queued phase a board move retired, keeping its reason (issue #1482)', () => {
		const reason =
			'Retired — the board card moved to a status that starts no phase, so this queued Implementation phase is no longer what its column asks for.';
		renderHeader(
			makeReviewRun({
				status: 'failed',
				phase: 'implementation',
				error: reason,
				cancellation: { source: 'board-move', requestedAt: '2026-12-08T10:04:00.000Z' },
			}),
		);

		expect(screen.getByText('Canceled')).toBeDefined();
		expect(screen.queryByText('Failed')).toBeNull();
		expect(screen.getByText(reason)).toBeDefined();
		expect(screen.getByText(/left the column that asked for it/)).toBeDefined();
	});

	it('keeps "Failed" for a failed run with no recorded origin', () => {
		renderHeader(makeReviewRun({ status: 'failed', phase: 'implementation', error: 'boom' }));

		expect(screen.getByText('Failed')).toBeDefined();
		expect(screen.queryByText('Canceled')).toBeNull();
	});
});

describe('RunAttributionFields (issue #446)', () => {
	it('names the worker and its owning SWARM user', () => {
		render(
			<RunAttributionFields
				run={makeReviewRun({
					workerId: 'worker-1',
					workerUserId: 'user-1',
					attribution: {
						workerId: 'worker-1',
						workerName: 'alice-macbook',
						userId: 'user-1',
						userDisplayName: 'Alice Example',
					},
				})}
			/>,
		);

		expect(screen.getByText('Worker')).toBeDefined();
		expect(screen.getByText('alice-macbook')).toBeDefined();
		expect(screen.getByText('Worker owner')).toBeDefined();
		expect(screen.getByText('Alice Example')).toBeDefined();
		// Neither id is exposed once both names resolve.
		expect(screen.queryByText('worker-1')).toBeNull();
		expect(screen.queryByText('user-1')).toBeNull();
	});

	// Issue #971 — deleting a worker nulls the run's `worker_id`, and the machine is a
	// maintenance run's whole subject. The server resolves the name the run itself
	// recorded into this same `workerName`, so the cell names the retired machine rather
	// than falling through to the neutral dash.
	it('names a retired machine on a maintenance run, with no id to fall back to', () => {
		render(
			<RunAttributionFields
				run={makeReviewRun({
					kind: 'worker-update',
					phase: 'worker-update',
					repository: null,
					taskId: null,
					maintenanceTarget: 'main',
					workerId: null,
					workerUserId: 'user-1',
					attribution: {
						workerId: null,
						workerName: 'studio-mac',
						userId: 'user-1',
						userDisplayName: 'Alice Example',
					},
				})}
			/>,
		);

		expect(screen.getByText('studio-mac')).toBeDefined();
		expect(screen.queryByText('—')).toBeNull();
	});

	it('renders the neutral dash — never an id — for a run with no recorded worker', () => {
		render(<RunAttributionFields run={makeReviewRun({ attribution: null })} />);

		expect(screen.getAllByText('—')).toHaveLength(2);
	});

	it('renders the neutral dash for a pre-existing row that carries no attribution field', () => {
		render(<RunAttributionFields run={makeReviewRun()} />);

		expect(screen.getAllByText('—')).toHaveLength(2);
	});

	it('falls back to the recorded ids when the worker/user rows no longer resolve', () => {
		render(
			<RunAttributionFields
				run={makeReviewRun({
					workerId: 'worker-gone',
					workerUserId: 'user-gone',
					attribution: {
						workerId: 'worker-gone',
						workerName: null,
						userId: 'user-gone',
						userDisplayName: null,
					},
				})}
			/>,
		);

		expect(screen.getByText('worker-gone')).toBeDefined();
		expect(screen.getByText('user-gone')).toBeDefined();
		expect(screen.queryByText('—')).toBeNull();
	});
});

describe('GitHubReferences produced-PR link (issue #446)', () => {
	it('links the PR this run opened, labelled apart from the PR it acted on', () => {
		render(
			<GitHubReferences
				run={makeReviewRun({
					phase: 'implementation',
					prNumber: null,
					prTitle: null,
					producedPrUrl: 'https://github.com/acme/demo/pull/77',
				})}
			/>,
		);

		const link = screen.getByRole('link', { name: /pr opened by this run/i }) as HTMLAnchorElement;
		expect(link.href).toBe('https://github.com/acme/demo/pull/77');
		// A run whose only reference is the PR it produced no longer reads as empty.
		expect(screen.queryByText('—')).toBeNull();
	});

	it('distinguishes the produced PR from the PR a review run acted on', () => {
		render(
			<GitHubReferences
				run={makeReviewRun({ producedPrUrl: 'https://github.com/acme/demo/pull/77' })}
			/>,
		);

		expect(screen.getByRole('link', { name: /pr opened by this run/i })).toBeDefined();
		const actedOn = screen.getByRole('link', { name: /^PR #42$/ }) as HTMLAnchorElement;
		expect(actedOn.href).toBe('https://github.com/acme/demo/pull/42');
	});

	it('still renders the neutral dash for a run with no references at all', () => {
		const { container } = render(
			<GitHubReferences run={makeReviewRun({ prNumber: null, prTitle: null })} />,
		);

		expect(container.textContent).toBe('—');
	});

	// Issue #971 — a maintenance run references neither a pull request nor a board
	// card, so it states the build instead of rendering the neutral dash of a run that
	// simply has nothing to say.
	it('names the build a maintenance run is moving its machine to', () => {
		const { container } = render(
			<GitHubReferences
				run={makeReviewRun({
					kind: 'worker-update',
					phase: 'worker-update',
					repository: null,
					taskId: null,
					prNumber: null,
					prTitle: null,
					maintenanceTarget: 'main',
				})}
			/>,
		);

		expect(container.textContent).toContain('main');
		expect(container.textContent).not.toBe('—');
		expect(container.querySelectorAll('a')).toHaveLength(0);
	});
});

// issue #691 — every PR link on the run detail page resolves its repository from
// the run row. The components take no project at all anymore, so a run whose
// repository differs from the one its project would have supplied still links right.
describe("run-detail PR links follow the run's repository (issue #691)", () => {
	const onOtherRepo = makeReviewRun({
		repository: 'acme/api',
		reviewMergeOutcome: 'merged',
	});

	it('builds the GitHub References PR link from the run repository', () => {
		render(<GitHubReferences run={onOtherRepo} />);

		const link = screen.getByRole('link', { name: /^PR #42$/ }) as HTMLAnchorElement;
		expect(link.href).toBe('https://github.com/acme/api/pull/42');
	});

	it('builds the merge callout PR link from the run repository', () => {
		render(<ReviewMergeCallout run={onOtherRepo} />);

		const link = screen.getByRole('link', { name: /view pr #42/i }) as HTMLAnchorElement;
		expect(link.href).toBe('https://github.com/acme/api/pull/42');
	});

	it('leaves the PR number unlinked when the run recorded no repository', () => {
		render(<GitHubReferences run={makeReviewRun({ repository: '' })} />);

		expect(screen.queryByRole('link', { name: /^PR #42$/ })).toBeNull();
		expect(screen.getByText('PR #42')).toBeDefined();
	});
});

describe('ResetRunButton (issue #428)', () => {
	const resetMutate = vi.mocked(trpcClient.runs.reset.mutate);

	beforeEach(() => {
		resetMutate.mockReset();
	});

	function renderResetButton(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<ResetRunButton run={run} />
			</QueryClientProvider>,
		);
	}

	/** Open the confirmation modal from the run-detail callout's button. */
	function openConfirm(run: RunRow = makeReviewRun({ status: 'failed', phase: 'implementation' })) {
		renderResetButton(run);
		fireEvent.click(screen.getByRole('button', { name: /reset & restart/i }));
	}

	function confirm() {
		const buttons = screen.getAllByRole('button', { name: /reset & restart/i });
		// The trigger renders first; the modal's confirm button is the last one.
		fireEvent.click(buttons[buttons.length - 1]);
	}

	// Issue #744: one button, no opt-in — the confirmation states what is destroyed
	// instead of offering the operator a way to keep it.
	it('confirms once and resets with the run id alone', async () => {
		resetMutate.mockResolvedValue({
			outcome: 'restarted',
			runId: 'run-1',
			agentStop: 'not-running',
			dispatch: 'cancelled',
			cancellationCleared: true,
			worktree: { outcome: 'blocked', blockedReason: 'dirty' },
			worktreeError: null,
			recoveryCleared: true,
			abandonedPreservedWorkerId: null,
			abandonedCheckout: 'none' as const,
			abandonedCheckoutError: null,
			dispatchId: 'dispatch-9',
		});
		openConfirm();
		expect(screen.queryByRole('checkbox')).toBeNull();
		expect(screen.getByText(/discarded permanently/i)).toBeDefined();
		expect(screen.getByText(/just claimed is cancelled/i)).toBeDefined();

		confirm();

		await waitFor(() => {
			expect(resetMutate).toHaveBeenCalledWith({ runId: 'run-1' });
		});
	});

	it('names the machine whose preserved work the restart abandons (issue #567)', () => {
		openConfirm(
			makeReviewRun({
				status: 'checkpointed',
				phase: 'implementation',
				preservedWorker: {
					state: 'preserved',
					workerId: 'w-1',
					workerName: 'm3_pro_tp',
					waiting: true,
					waitEndsAt: null,
				},
			}),
		);

		expect(screen.getByText(/work preserved on m3_pro_tp is abandoned/i)).toBeDefined();
		// The escape hatch is offered precisely when that machine is unreachable, so the
		// copy has to say it does not depend on it.
		expect(screen.getByText(/whether or not m3_pro_tp is currently reachable/i)).toBeDefined();
	});

	it('warns about no machine for a run whose preserved work was already discarded', () => {
		openConfirm(
			makeReviewRun({
				status: 'failed',
				phase: 'implementation',
				preservedWorker: {
					state: 'abandoned',
					workerId: 'w-1',
					workerName: 'm3_pro_tp',
					waiting: false,
					waitEndsAt: null,
				},
			}),
		);

		expect(screen.queryByText(/is abandoned/i)).toBeNull();
	});

	it('renders the per-step report on success', async () => {
		resetMutate.mockResolvedValue({
			outcome: 'restarted',
			runId: 'run-1',
			agentStop: 'not-running',
			dispatch: 'cancelled-claimed',
			cancellationCleared: true,
			worktree: { outcome: 'blocked', blockedReason: 'live-leased' },
			worktreeError: null,
			recoveryCleared: true,
			abandonedPreservedWorkerId: null,
			abandonedCheckout: 'none' as const,
			abandonedCheckoutError: null,
			dispatchId: 'dispatch-9',
		});
		openConfirm();
		confirm();

		await waitFor(() => {
			expect(screen.getByRole('heading', { name: 'Reset complete' })).toBeDefined();
		});
		expect(screen.getByText(/dispatch a worker had already claimed was cancelled/i)).toBeDefined();
		expect(
			screen.getByText(/Checkout: retained — a lease held by another live run/i),
		).toBeDefined();
		expect(screen.getByText(/dispatch dispatch-9/i)).toBeDefined();
		// The modal closed with the success, so its copy is gone.
		expect(screen.queryByRole('heading', { name: /reset & restart run\?/i })).toBeNull();
	});

	it("renders the server's refusal message inline", async () => {
		resetMutate.mockRejectedValue(new Error('Run "run-1" is already being restarted.'));
		openConfirm();
		confirm();

		await waitFor(() => {
			expect(screen.getByText('Run "run-1" is already being restarted.')).toBeDefined();
		});
		// A refused reset keeps the modal open so the operator can retry from it.
		expect(screen.getByRole('heading', { name: /reset & restart run\?/i })).toBeDefined();
	});

	it('preserves the success report in RunDetailHeader post-invalidation when status transitions to running', async () => {
		resetMutate.mockResolvedValue({
			outcome: 'restarted',
			runId: 'run-1',
			agentStop: 'not-running',
			dispatch: 'cancelled',
			cancellationCleared: true,
			worktree: { outcome: 'removed' },
			worktreeError: null,
			recoveryCleared: true,
			abandonedPreservedWorkerId: null,
			abandonedCheckout: 'none' as const,
			abandonedCheckoutError: null,
			dispatchId: 'dispatch-9',
		});

		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const failedRun = makeReviewRun({
			status: 'failed',
			phase: 'implementation',
			error: 'some error',
		});

		const { rerender } = render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={failedRun} />
			</QueryClientProvider>,
		);

		// A failed run reaches Reset through the unified Recover control (issue #593).
		fireEvent.click(screen.getByRole('button', { name: 'Recover' }));
		fireEvent.click(screen.getByRole('button', { name: /reset & restart/i }));
		const buttons = screen.getAllByRole('button', { name: /reset & restart/i });
		fireEvent.click(buttons[buttons.length - 1]);

		await waitFor(() => {
			expect(screen.getByRole('heading', { name: 'Reset complete' })).toBeDefined();
		});

		// Simulate background worker claiming new dispatch and updating run status to running
		const runningRun = makeReviewRun({ status: 'running', phase: 'implementation', error: null });

		rerender(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={runningRun} />
			</QueryClientProvider>,
		);

		// The success report should still be visible even though run status is running and ResetRunButton unmounted
		expect(screen.getByRole('heading', { name: 'Reset complete' })).toBeDefined();
		expect(screen.getByText(/dispatch dispatch-9/i)).toBeDefined();
	});
});

// A deferred run whose dispatch is gone (issue #1017). `nextRetryAt` survives the
// death of the attempt it named, so the amber "automatic retry scheduled" callout
// kept promising a retry that could never land — and a run with no `nextRetryAt` at
// all rendered no callout and therefore none of the controls that could move it.
describe('a deferred run with no scheduled retry (issue #1017)', () => {
	function renderHeader(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	/** The live shape: deferred by the dependency gate, its dispatch reaped afterwards. */
	function makeStrandedRun(overrides: Partial<RunRow> = {}): RunRow {
		return makeReviewRun({
			status: 'deferred',
			phase: 'implementation',
			error: 'Blocked: #191 must be done first',
			nextRetryAt: '2026-09-16T09:40:28.000Z',
			retryScheduled: false,
			...overrides,
		});
	}

	it('says nothing is scheduled instead of naming a retry that will never land', () => {
		renderHeader(makeStrandedRun());

		expect(
			screen.getByRole('heading', { name: /deferred — no retry is scheduled/i }),
		).toBeDefined();
		expect(screen.queryByRole('heading', { name: /automatic retry scheduled/i })).toBeNull();
		expect(screen.getByText(/re-queues a run left like this automatically/i)).toBeDefined();
	});

	it('offers Retry now, Terminate, and Reset & restart', () => {
		renderHeader(makeStrandedRun());

		expect(screen.getByRole('button', { name: /retry now/i })).toBeDefined();
		expect(screen.getByRole('button', { name: /^terminate$/i })).toBeDefined();
		expect(screen.getByRole('button', { name: /reset & restart/i })).toBeDefined();
	});

	it('still renders the controls when the row carries no next-retry time at all', () => {
		renderHeader(makeStrandedRun({ nextRetryAt: null }));

		expect(
			screen.getByRole('heading', { name: /deferred — no retry is scheduled/i }),
		).toBeDefined();
		expect(screen.getByRole('button', { name: /retry now/i })).toBeDefined();
	});

	it('keeps the scheduled-retry callout while a dispatch still stands behind it', () => {
		renderHeader(makeStrandedRun({ retryScheduled: true }));

		expect(
			screen.getByRole('heading', { name: /deferred — automatic retry scheduled/i }),
		).toBeDefined();
	});

	it('keeps the scheduled-retry callout when the server reports no verdict', () => {
		// An unreadable dispatch (or an older server) must not be read as "stranded".
		renderHeader(makeStrandedRun({ retryScheduled: null }));

		expect(
			screen.getByRole('heading', { name: /deferred — automatic retry scheduled/i }),
		).toBeDefined();
	});
});

// An accepted Terminate / Reset request that hasn't taken effect (issue #561):
// the button must be disabled, relabelled to the wait, and explained — driven by
// the run-scoped `pendingRequest` the server resolves, not by the mutation's own
// lifetime, so it reads the same after a reload and for a second viewer.
describe('outstanding request state (issue #561)', () => {
	const terminateMutate = vi.mocked(trpcClient.runs.terminate.mutate);
	const resetMutate = vi.mocked(trpcClient.runs.reset.mutate);

	beforeEach(() => {
		terminateMutate.mockReset();
		resetMutate.mockReset();
	});

	function renderHeader(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	it('disables Terminate, names the wait, and explains it for a running run', () => {
		renderHeader(
			makeReviewRun({
				status: 'running',
				phase: 'implementation',
				completedAt: null,
				pendingRequest: {
					action: 'terminate',
					requestedAt: '2026-01-01T00:02:00.000Z',
					waitUntil: '2026-01-01T00:30:00.000Z',
				},
			}),
		);

		const button = screen.getByRole('button', { name: /waiting to stop/i });
		expect((button as HTMLButtonElement).disabled).toBe(true);
		expect(screen.queryByRole('button', { name: /^terminate$/i })).toBeNull();
		expect(screen.getByText(/takes effect once the run’s worker sees it/i)).toBeDefined();
		expect(screen.getByText(/outer bound on that wait/i)).toBeDefined();
	});

	it('does not issue a second termination while one is outstanding', () => {
		renderHeader(
			makeReviewRun({
				status: 'running',
				phase: 'implementation',
				completedAt: null,
				pendingRequest: { action: 'terminate', requestedAt: null, waitUntil: null },
			}),
		);

		fireEvent.click(screen.getByRole('button', { name: /waiting to stop/i }));

		// No confirmation modal, and nothing recorded.
		expect(screen.queryByRole('heading', { name: /terminate run\?/i })).toBeNull();
		expect(terminateMutate).not.toHaveBeenCalled();
	});

	it('a settled run shows no wait copy and the terminal status’s own actions', () => {
		const view = renderHeader(
			makeReviewRun({
				status: 'running',
				phase: 'implementation',
				completedAt: null,
				pendingRequest: { action: 'terminate', requestedAt: null, waitUntil: null },
			}),
		);

		expect(screen.getByRole('button', { name: /waiting to stop/i })).toBeDefined();

		view.rerender(
			<QueryClientProvider
				client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
			>
				<RunDetailHeader
					run={makeReviewRun({
						status: 'failed',
						phase: 'implementation',
						error: 'boom',
						pendingRequest: null,
					})}
				/>
			</QueryClientProvider>,
		);

		// A failed run's terminal action is the unified Recover control (issue #593).
		expect(screen.getByRole('button', { name: 'Recover' })).toBeDefined();
		expect(screen.queryByText(/waiting to stop/i)).toBeNull();
		expect(screen.queryByText(/takes effect once/i)).toBeNull();
	});

	it('disables Recover and explains the queued restart for a failed run', () => {
		renderHeader(
			makeReviewRun({
				status: 'failed',
				phase: 'implementation',
				error: 'boom',
				pendingRequest: {
					action: 'restart',
					requestedAt: '2026-01-01T00:03:00.000Z',
					waitUntil: null,
				},
			}),
		);

		const button = screen.getByRole('button', { name: /waiting to restart/i });
		expect((button as HTMLButtonElement).disabled).toBe(true);
		expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
		expect(screen.queryByRole('button', { name: /reset & restart/i })).toBeNull();
		expect(screen.getByText(/queued as a fresh dispatch/i)).toBeDefined();

		fireEvent.click(button);
		expect(screen.queryByRole('heading', { name: /reset & restart run\?/i })).toBeNull();
		expect(resetMutate).not.toHaveBeenCalled();
	});

	it('keeps Terminate live for a deferred run with an outstanding restart — the escape hatch', () => {
		// Terminating cancels the dispatch the restart is waiting on, so this is the
		// one way out of a restart nothing has claimed. Only Reset is blocked.
		renderHeader(
			makeReviewRun({
				status: 'deferred',
				phase: 'implementation',
				nextRetryAt: '2026-01-01T01:00:00.000Z',
				pendingRequest: { action: 'restart', requestedAt: null, waitUntil: null },
			}),
		);

		expect(
			(screen.getByRole('button', { name: /^terminate$/i }) as HTMLButtonElement).disabled,
		).toBe(false);
		expect(
			(screen.getByRole('button', { name: /waiting to restart/i }) as HTMLButtonElement).disabled,
		).toBe(true);
	});
});

// The unified recovery control (issue #593). An errored run used to expose Retry
// and Reset & restart as two live buttons against the same row, so both could be
// submitted while the first was unresolved; these pin the one-button layout, the
// popup's choices, and the mutual exclusion that replaces it.
describe('RecoverRunButton (issue #593)', () => {
	const retryMutate = vi.mocked(trpcClient.runs.retryNow.mutate);
	const resetMutate = vi.mocked(trpcClient.runs.reset.mutate);

	/** A mutation that never settles — pins the in-flight state for an assertion. */
	const neverSettles = () => new Promise<never>(() => {});

	const RESET_REPORT = {
		outcome: 'restarted' as const,
		runId: 'run-1',
		agentStop: 'not-running' as const,
		dispatch: 'cancelled' as const,
		cancellationCleared: true,
		worktree: { outcome: 'removed' as const },
		worktreeError: null,
		recoveryCleared: true,
		abandonedPreservedWorkerId: null,
		abandonedCheckout: 'none' as const,
		abandonedCheckoutError: null,
		dispatchId: 'dispatch-9',
	};

	beforeEach(() => {
		retryMutate.mockReset();
		resetMutate.mockReset();
	});

	function failedRun(overrides: Partial<RunRow> = {}): RunRow {
		return makeReviewRun({
			status: 'failed',
			phase: 'implementation',
			reviewVerdict: null,
			reviewOrdinal: null,
			reviewAutomationOutcome: null,
			error: 'boom',
			...overrides,
		});
	}

	function renderRecover(run: RunRow = failedRun()) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RecoverRunButton run={run} />
			</QueryClientProvider>,
		);
	}

	function renderHeader(run: RunRow) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<RunDetailHeader run={run} />
			</QueryClientProvider>,
		);
	}

	/** Render, then open the recovery popup from the single trigger. */
	function openRecover(run?: RunRow) {
		renderRecover(run);
		fireEvent.click(screen.getByRole('button', { name: 'Recover' }));
	}

	it('renders one Recover button on a failed run, not the separate recovery actions', () => {
		renderHeader(failedRun());

		expect(screen.getAllByRole('button', { name: 'Recover' })).toHaveLength(1);
		expect(screen.queryByRole('button', { name: /retry now/i })).toBeNull();
		expect(screen.queryByRole('button', { name: /reset & restart/i })).toBeNull();
		expect(screen.queryByRole('button', { name: /^resume$/i })).toBeNull();
		expect(screen.queryByRole('button', { name: /recheck and retry/i })).toBeNull();
	});

	it('opens a popup carrying the eligible recovery actions and the override fields', () => {
		openRecover();

		expect(screen.getByRole('button', { name: /retry now/i })).toBeDefined();
		expect(screen.getByRole('button', { name: /reset & restart/i })).toBeDefined();
		expect(screen.getByLabelText('Agent CLI')).toBeDefined();
		expect(screen.getByLabelText('Model')).toBeDefined();
		expect(screen.getByLabelText('Reasoning')).toBeDefined();
		// One retry button, not two (issue #989): the fields drive the action above
		// them, so there is no second submit an operator can miss.
		expect(screen.queryByRole('button', { name: /retry with these settings/i })).toBeNull();
	});

	it.each([
		['preserved', /^resume$/i],
		['blocked', /recheck and retry/i],
	] as const)('names the %s run’s retry choice by its server semantics', (state, label) => {
		openRecover(failedRun({ recovery: { state } }));

		expect(screen.getByRole('button', { name: label })).toBeDefined();
	});

	it('closes the popup and submits only the chosen retry', async () => {
		retryMutate.mockResolvedValue({ runId: 'run-1', status: 'retrying' });
		openRecover();

		fireEvent.click(screen.getByRole('button', { name: /retry now/i }));

		await waitFor(() => {
			expect(retryMutate).toHaveBeenCalledWith({
				runId: 'run-1',
				cli: undefined,
				model: undefined,
				reasoning: undefined,
			});
		});
		expect(resetMutate).not.toHaveBeenCalled();
		// The popup closed with the choice, so no alternate action is still offered.
		expect(screen.queryByRole('button', { name: /reset & restart/i })).toBeNull();
	});

	it('submits the popup’s agent/model overrides with the retry', async () => {
		retryMutate.mockResolvedValue({ runId: 'run-1', status: 'retrying' });
		openRecover();

		fireEvent.change(screen.getByLabelText('Agent CLI'), { target: { value: 'codex' } });
		fireEvent.click(screen.getByRole('button', { name: /retry with these settings/i }));

		await waitFor(() => {
			expect(retryMutate).toHaveBeenCalledWith(
				expect.objectContaining({ runId: 'run-1', cli: 'codex' }),
			);
		});
		expect(resetMutate).not.toHaveBeenCalled();
	});

	// The reported defect (issue #989), confirmed on run 9865ce7a-…: the popup's one
	// prominent button called `onRetry({})` regardless of the fields below it, so an
	// operator who lowered the model re-ran the phase on the model that had just
	// failed — the rebuilt dispatch payload carried no `modelOverride` at all.
	it('carries a model-only edit on the popup’s own retry button, within the same CLI', async () => {
		retryMutate.mockResolvedValue({ runId: 'run-1', status: 'retrying' });
		openRecover(
			failedRun({ engine: 'antigravity', model: 'gemini-4-hydrogen', reasoning: 'high' }),
		);

		// Untouched, the button is still the plain retry the run's status names.
		expect(screen.getByRole('button', { name: /^retry now$/i })).toBeDefined();

		fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gemini-helium' } });

		// …and says so before it is clicked, rather than silently dropping the edit.
		expect(screen.queryByRole('button', { name: /^retry now$/i })).toBeNull();
		fireEvent.click(screen.getByRole('button', { name: /retry with these settings/i }));

		await waitFor(() => {
			expect(retryMutate).toHaveBeenCalledWith({
				runId: 'run-1',
				cli: 'antigravity',
				model: 'gemini-helium',
				reasoning: 'high',
			});
		});
	});

	// The other half of the same rule: an untouched selection must still submit
	// nothing, or every plain recovery would become an override — which the server
	// reads as "start fresh", abandoning the resume this button promises.
	it('submits no overrides when a resumable run’s fields are left untouched', async () => {
		retryMutate.mockResolvedValue({ runId: 'run-1', status: 'retrying' });
		openRecover(
			failedRun({
				recovery: { state: 'preserved' },
				engine: 'antigravity',
				model: 'gemini-4-hydrogen',
				reasoning: 'high',
			}),
		);

		fireEvent.click(screen.getByRole('button', { name: /^resume$/i }));

		await waitFor(() => {
			expect(retryMutate).toHaveBeenCalledWith({
				runId: 'run-1',
				cli: undefined,
				model: undefined,
				reasoning: undefined,
			});
		});
	});

	// An override turns a resume into a fresh start server-side, so the button must
	// stop reading as "Resume" the moment the fields say one is coming.
	it('stops offering a resume once the fields are edited', () => {
		openRecover(
			failedRun({
				recovery: { state: 'preserved' },
				engine: 'antigravity',
				model: 'gemini-4-hydrogen',
				reasoning: 'high',
			}),
		);

		fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gemini-helium' } });

		expect(screen.queryByRole('button', { name: /^resume$/i })).toBeNull();
		expect(screen.getByRole('button', { name: /retry with these settings/i })).toBeDefined();
	});

	// A blocked run's server behaviour is unchanged by an override — its protected
	// worktree is re-verified either way — so the button must not lose the only word
	// that says so.
	it('keeps a blocked run’s recheck in the label after an edit', () => {
		openRecover(
			failedRun({
				recovery: { state: 'blocked' },
				engine: 'antigravity',
				model: 'gemini-4-hydrogen',
				reasoning: 'high',
			}),
		);

		fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gemini-helium' } });

		expect(screen.getByRole('button', { name: /recheck with these settings/i })).toBeDefined();
	});

	// The inverse of the fix: an edit put back must go back to submitting nothing,
	// or a resume the operator decided against would still be abandoned.
	it('returns to the plain choice when an edit is reverted', async () => {
		retryMutate.mockResolvedValue({ runId: 'run-1', status: 'retrying' });
		openRecover(
			failedRun({
				recovery: { state: 'preserved' },
				engine: 'antigravity',
				model: 'gemini-4-hydrogen',
				reasoning: 'high',
			}),
		);

		fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gemini-helium' } });
		fireEvent.change(screen.getByLabelText('Model'), { target: { value: 'gemini-4-hydrogen' } });

		fireEvent.click(screen.getByRole('button', { name: /^resume$/i }));

		await waitFor(() => {
			expect(retryMutate).toHaveBeenCalledWith({
				runId: 'run-1',
				cli: undefined,
				model: undefined,
				reasoning: undefined,
			});
		});
	});

	it('routes the reset choice through its own confirmation before submitting', async () => {
		resetMutate.mockResolvedValue(RESET_REPORT);
		openRecover();

		fireEvent.click(screen.getByRole('button', { name: /reset & restart/i }));

		// The popup closed and the destructive action still confirms first.
		expect(screen.getByRole('heading', { name: /reset & restart run\?/i })).toBeDefined();
		expect(screen.queryByRole('button', { name: /retry now/i })).toBeNull();
		expect(resetMutate).not.toHaveBeenCalled();

		const confirms = screen.getAllByRole('button', { name: /reset & restart/i });
		fireEvent.click(confirms[confirms.length - 1]);

		await waitFor(() => {
			expect(resetMutate).toHaveBeenCalledWith({ runId: 'run-1' });
		});
		expect(retryMutate).not.toHaveBeenCalled();
	});

	it('becomes a disabled pending label naming the retry in flight', async () => {
		retryMutate.mockReturnValue(neverSettles());
		openRecover();

		fireEvent.click(screen.getByRole('button', { name: /retry now/i }));

		await waitFor(() => {
			expect(
				(screen.getByRole('button', { name: /retrying…/i }) as HTMLButtonElement).disabled,
			).toBe(true);
		});
		expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
		// The chosen action is not left exposed as a second active button either.
		expect(screen.queryByRole('button', { name: /^retry now$/i })).toBeNull();
		expect(screen.queryByRole('button', { name: /reset & restart/i })).toBeNull();
	});

	it('becomes a disabled pending label naming the reset in flight', async () => {
		resetMutate.mockReturnValue(neverSettles());
		openRecover();

		fireEvent.click(screen.getByRole('button', { name: /reset & restart/i }));
		const confirms = screen.getAllByRole('button', { name: /reset & restart/i });
		fireEvent.click(confirms[confirms.length - 1]);

		await waitFor(() => {
			// The trigger relabels; the still-open modal's confirm relabels with it.
			// Both are disabled, so a second reset can't be issued from either.
			const pendingButtons = screen.getAllByRole('button', { name: /resetting…/i });
			expect(pendingButtons).toHaveLength(2);
			expect(pendingButtons.every((button) => (button as HTMLButtonElement).disabled)).toBe(true);
		});
		expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
	});

	it('blocks both choices while a restart is outstanding for every viewer', () => {
		// The durable, server-derived fact — not this browser's mutation — so a
		// second viewer and a reloaded page see the same blocked control.
		renderRecover(
			failedRun({
				pendingRequest: {
					action: 'restart',
					requestedAt: '2026-01-01T00:03:00.000Z',
					waitUntil: null,
				},
			}),
		);

		const button = screen.getByRole('button', { name: /waiting to restart/i });
		expect((button as HTMLButtonElement).disabled).toBe(true);
		expect(screen.getByText(/queued as a fresh dispatch/i)).toBeDefined();

		fireEvent.click(button);

		expect(screen.queryByRole('button', { name: /retry now/i })).toBeNull();
		expect(screen.queryByRole('button', { name: /reset & restart/i })).toBeNull();
		expect(retryMutate).not.toHaveBeenCalled();
		expect(resetMutate).not.toHaveBeenCalled();
	});

	it('disables the choices in a popup left open when a restart becomes outstanding', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { rerender } = render(
			<QueryClientProvider client={queryClient}>
				<RecoverRunButton run={failedRun()} />
			</QueryClientProvider>,
		);
		fireEvent.click(screen.getByRole('button', { name: 'Recover' }));

		// A background refetch surfaces the request another viewer just made.
		rerender(
			<QueryClientProvider client={queryClient}>
				<RecoverRunButton
					run={failedRun({
						pendingRequest: { action: 'restart', requestedAt: null, waitUntil: null },
					})}
				/>
			</QueryClientProvider>,
		);

		const retryChoice = screen.getByRole('button', { name: /retry now/i }) as HTMLButtonElement;
		const resetChoice = screen.getByRole('button', {
			name: /reset & restart/i,
		}) as HTMLButtonElement;
		expect(retryChoice.disabled).toBe(true);
		expect(resetChoice.disabled).toBe(true);

		fireEvent.click(retryChoice);
		fireEvent.click(resetChoice);
		expect(retryMutate).not.toHaveBeenCalled();
		expect(resetMutate).not.toHaveBeenCalled();
	});

	it('returns to an enabled Recover and reports a rejected retry', async () => {
		retryMutate.mockRejectedValue(new Error('Run "run-1" is already being restarted.'));
		openRecover();

		fireEvent.click(screen.getByRole('button', { name: /retry now/i }));

		await waitFor(() => {
			expect(screen.getByText('Run "run-1" is already being restarted.')).toBeDefined();
		});
		expect((screen.getByRole('button', { name: 'Recover' }) as HTMLButtonElement).disabled).toBe(
			false,
		);
	});

	it('keeps the reset confirmation open with the server’s refusal', async () => {
		resetMutate.mockRejectedValue(new Error('Run "run-1" is already being restarted.'));
		openRecover();

		fireEvent.click(screen.getByRole('button', { name: /reset & restart/i }));
		const confirms = screen.getAllByRole('button', { name: /reset & restart/i });
		fireEvent.click(confirms[confirms.length - 1]);

		await waitFor(() => {
			expect(screen.getByText('Run "run-1" is already being restarted.')).toBeDefined();
		});
		// The operator can retry from the still-open modal.
		expect(screen.getByRole('heading', { name: /reset & restart run\?/i })).toBeDefined();
	});

	it('re-enables once the outstanding restart resolves', () => {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		const { rerender } = render(
			<QueryClientProvider client={queryClient}>
				<RecoverRunButton
					run={failedRun({
						pendingRequest: { action: 'restart', requestedAt: null, waitUntil: null },
					})}
				/>
			</QueryClientProvider>,
		);
		expect(screen.getByRole('button', { name: /waiting to restart/i })).toBeDefined();

		rerender(
			<QueryClientProvider client={queryClient}>
				<RecoverRunButton run={failedRun({ pendingRequest: null })} />
			</QueryClientProvider>,
		);

		expect((screen.getByRole('button', { name: 'Recover' }) as HTMLButtonElement).disabled).toBe(
			false,
		);
		expect(screen.queryByText(/queued as a fresh dispatch/i)).toBeNull();
	});

	it('renders nothing for a run with no eligible recovery action', () => {
		const { container } = renderRecover(makeReviewRun());

		expect(container.firstChild).toBeNull();
	});

	it('leaves the non-error recovery states with their existing side-by-side controls', () => {
		renderHeader(
			makeReviewRun({
				status: 'deferred',
				phase: 'implementation',
				error: 'rate limited',
				nextRetryAt: '2026-01-01T01:00:00.000Z',
			}),
		);

		expect(screen.getByRole('button', { name: /retry now/i })).toBeDefined();
		expect(screen.getByRole('button', { name: /^terminate$/i })).toBeDefined();
		expect(screen.getByRole('button', { name: /reset & restart/i })).toBeDefined();
		expect(screen.queryByRole('button', { name: 'Recover' })).toBeNull();
	});
});

describe('ForceReReviewButton (issue #511)', () => {
	const forceMutate = vi.mocked(trpcClient.runs.forceReReview.mutate);

	beforeEach(() => {
		forceMutate.mockReset();
	});

	function renderButton(run: RunRow = makeReviewRun()) {
		const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
		return render(
			<QueryClientProvider client={queryClient}>
				<ForceReReviewButton run={run} confirmMessage={forceReReviewConfirmMessage(run.prNumber)} />
			</QueryClientProvider>,
		);
	}

	/** Open the confirmation modal from the callout's trigger button. */
	function openConfirm(run?: RunRow) {
		renderButton(run);
		fireEvent.click(screen.getByRole('button', { name: /force re-review/i }));
	}

	function confirm() {
		const buttons = screen.getAllByRole('button', { name: /force re-review/i });
		// The trigger renders first; the modal's confirm button is the last one.
		fireEvent.click(buttons[buttons.length - 1]);
	}

	const scheduled = {
		runId: 'run-1',
		prNumber: '42',
		continuation: 'respond-to-review' as const,
		headSha: 'cafebabe',
		capOverride: 'granted' as const,
		dispatch: 'scheduled' as const,
		dispatchId: 'dispatch-9',
	};

	it('confirms before scheduling anything', async () => {
		forceMutate.mockResolvedValue(scheduled);
		openConfirm();

		expect(screen.getByRole('heading', { name: 'Force re-review?' })).toBeDefined();
		expect(screen.getByText(/bypasses SWARM's review safety cap for PR #42/i)).toBeDefined();
		expect(forceMutate).not.toHaveBeenCalled();

		confirm();

		await waitFor(() => {
			expect(forceMutate).toHaveBeenCalledWith({ runId: 'run-1' });
		});
	});

	it('renders the per-step report on success', async () => {
		forceMutate.mockResolvedValue(scheduled);
		openConfirm();
		confirm();

		await waitFor(() => {
			expect(screen.getByRole('heading', { name: 'Re-review scheduled' })).toBeDefined();
		});
		expect(screen.getByText(/one extra review slot granted/i)).toBeDefined();
		expect(screen.getByText(/scheduled for PR #42 as dispatch dispatch-9/i)).toBeDefined();
	});

	it('reports a repeated force as duplicating nothing', async () => {
		forceMutate.mockResolvedValue({
			...scheduled,
			capOverride: 'already-granted',
			dispatch: 'already-scheduled',
		});
		openConfirm();
		confirm();

		await waitFor(() => {
			expect(screen.getByText(/nothing duplicated/i)).toBeDefined();
		});
	});

	it("renders the server's refusal message and keeps the modal open", async () => {
		forceMutate.mockRejectedValue(
			new Error('Run "run-1" is not a completed Review run stopped by the review cap.'),
		);
		openConfirm();
		confirm();

		await waitFor(() => {
			expect(
				screen.getByText('Run "run-1" is not a completed Review run stopped by the review cap.'),
			).toBeDefined();
		});
		expect(screen.getByRole('heading', { name: 'Force re-review?' })).toBeDefined();
	});
});
