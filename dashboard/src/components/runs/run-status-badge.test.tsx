// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { type ForceReReviewRunState, isManualActionRequired } from '@/lib/force-re-review.js';
import { RunStatusBadge } from './run-status-badge.js';

describe('RunStatusBadge', () => {
	describe('completed Review runs show the submitted verdict (issue #218)', () => {
		it('renders an approval as a green "Approved" badge', () => {
			render(<RunStatusBadge status="completed" phase="review" reviewVerdict="approve" />);
			const badge = screen.getByText('Approved');
			expect(badge.className).toContain('text-emerald-400');
			expect(screen.queryByText('Completed')).toBeNull();
		});

		it('renders a changes-requested verdict as an amber "Changes requested" badge', () => {
			render(<RunStatusBadge status="completed" phase="review" reviewVerdict="request-changes" />);
			const badge = screen.getByText('Changes requested');
			expect(badge.className).toContain('text-amber-400');
		});

		it('renders a comment verdict as a distinct violet "Commented" badge', () => {
			render(<RunStatusBadge status="completed" phase="review" reviewVerdict="comment" />);
			const badge = screen.getByText('Commented');
			expect(badge.className).toContain('text-violet-400');
		});

		it('falls back to a violet, humanized label for an unknown verdict', () => {
			render(<RunStatusBadge status="completed" phase="review" reviewVerdict="needs-info" />);
			const badge = screen.getByText('Needs info');
			expect(badge.className).toContain('text-violet-400');
		});
	});

	describe('review-cap manual intervention (issue #242)', () => {
		it('renders a distinct "Manual action required" badge for the cap-stopping second changes-requested verdict', () => {
			render(
				<RunStatusBadge
					status="completed"
					phase="review"
					reviewVerdict="request-changes"
					reviewAutomationOutcome="manual-intervention-required"
				/>,
			);
			const badge = screen.getByText('Manual action required');
			expect(badge.className).toContain('text-red-400');
			expect(screen.queryByText('Changes requested')).toBeNull();
		});

		it('retains the underlying request-changes context in the title', () => {
			render(
				<RunStatusBadge
					status="completed"
					phase="review"
					reviewVerdict="request-changes"
					reviewAutomationOutcome="manual-intervention-required"
				/>,
			);
			const badge = screen.getByText('Manual action required');
			expect(badge.getAttribute('title')).toMatch(/changes-requested/i);
		});

		it('shows the ordinary "Changes requested" badge for a first changes-requested verdict (no cap outcome)', () => {
			render(<RunStatusBadge status="completed" phase="review" reviewVerdict="request-changes" />);
			const badge = screen.getByText('Changes requested');
			expect(badge.className).toContain('text-amber-400');
		});

		it('ignores the cap outcome for an approval verdict', () => {
			render(
				<RunStatusBadge
					status="completed"
					phase="review"
					reviewVerdict="approve"
					reviewAutomationOutcome="manual-intervention-required"
				/>,
			);
			expect(screen.getByText('Approved')).not.toBeNull();
			expect(screen.queryByText('Manual action required')).toBeNull();
		});
	});

	describe('a superseded approval (issue #1080)', () => {
		it('reads as approved-but-superseded, with a title saying no cap slot was spent', () => {
			render(
				<RunStatusBadge
					status="completed"
					phase="review"
					reviewVerdict="approve"
					reviewSupersededAt="2026-01-01T00:10:00.000Z"
				/>,
			);
			const badge = screen.getByText('Approved · superseded');
			expect(badge.getAttribute('title')).toMatch(/did not spend a review-cap slot/);
			expect(screen.queryByText('Approved')).toBeNull();
		});

		it('keeps the plain approval badge for an approval that counted', () => {
			render(
				<RunStatusBadge
					status="completed"
					phase="review"
					reviewVerdict="approve"
					reviewSupersededAt={null}
				/>,
			);
			expect(screen.getByText('Approved')).not.toBeNull();
		});

		it('never relabels a non-approval, or a run that is not completed', () => {
			const { rerender } = render(
				<RunStatusBadge
					status="completed"
					phase="review"
					reviewVerdict="request-changes"
					reviewSupersededAt="2026-01-01T00:10:00.000Z"
				/>,
			);
			expect(screen.getByText('Changes requested')).not.toBeNull();
			rerender(
				<RunStatusBadge
					status="running"
					phase="review"
					reviewVerdict="approve"
					reviewSupersededAt="2026-01-01T00:10:00.000Z"
				/>,
			);
			expect(screen.getByText('Running')).not.toBeNull();
		});
	});

	// Issue #1378: the cap-spent approval stop reads as the stop the run-detail
	// callout describes, not as "Approved · superseded".
	describe('the cap-spent approval stop (issue #1378)', () => {
		const CAP_SPENT = {
			status: 'completed',
			phase: 'review',
			reviewVerdict: 'approve',
			reviewMergeOutcome: 'not-eligible',
			reviewSupersededAt: '2026-01-01T00:10:00.000Z',
			reviewCapSpent: true,
		} as const;

		it('renders a superseded-bound stop as "Manual action required", naming the bound', () => {
			render(<RunStatusBadge {...CAP_SPENT} reviewCapStop="superseded-bound" />);
			const badge = screen.getByText('Manual action required');
			expect(badge.className).toContain('text-red-400');
			expect(badge.getAttribute('title')).toMatch(/head moved out from under too many approvals/);
			expect(badge.getAttribute('title')).toMatch(/Force re-review/);
			expect(screen.queryByText('Approved · superseded')).toBeNull();
		});

		it('renders a verdict-cap stop as "Manual action required", naming the spent allowance', () => {
			render(<RunStatusBadge {...CAP_SPENT} reviewCapStop="verdict-cap" />);
			const badge = screen.getByText('Manual action required');
			expect(badge.getAttribute('title')).toMatch(/review allowance is spent/);
		});

		it('reverts to "Approved · superseded" once the allowance is no longer spent (after Force re-review)', () => {
			const { rerender } = render(
				<RunStatusBadge {...CAP_SPENT} reviewCapSpent={false} reviewCapStop="superseded-bound" />,
			);
			expect(screen.getByText('Approved · superseded')).not.toBeNull();
			rerender(<RunStatusBadge {...CAP_SPENT} reviewCapSpent={undefined} />);
			expect(screen.getByText('Approved · superseded')).not.toBeNull();
			expect(screen.queryByText('Manual action required')).toBeNull();
		});

		it('reads "Manual action required" exactly when the run-detail predicate does', () => {
			const fixtures: ForceReReviewRunState[] = [
				{ ...CAP_SPENT, reviewCapStop: 'superseded-bound' },
				{ ...CAP_SPENT, reviewCapStop: 'verdict-cap' },
				{ ...CAP_SPENT, reviewCapStop: null },
				{ ...CAP_SPENT, reviewCapSpent: false },
				{ ...CAP_SPENT, reviewCapSpent: null },
				{ ...CAP_SPENT, reviewMergeOutcome: 'merged' },
				{ ...CAP_SPENT, status: 'running' },
				{ ...CAP_SPENT, reviewCapSpent: false, reviewCapOverrideOutstanding: true },
				{
					status: 'completed',
					phase: 'review',
					reviewVerdict: 'request-changes',
					reviewAutomationOutcome: 'manual-intervention-required',
				},
				{ status: 'completed', phase: 'review', reviewVerdict: 'request-changes' },
				{ status: 'completed', phase: 'review', reviewVerdict: 'approve' },
				{ status: 'completed', phase: 'implementation', reviewVerdict: 'approve' },
			];
			for (const fixture of fixtures) {
				const { unmount } = render(
					<RunStatusBadge
						status={fixture.status as 'completed' | 'running'}
						phase={fixture.phase}
						reviewVerdict={fixture.reviewVerdict}
						reviewAutomationOutcome={fixture.reviewAutomationOutcome}
						reviewMergeOutcome={fixture.reviewMergeOutcome}
						reviewCapSpent={fixture.reviewCapSpent}
						reviewCapStop={fixture.reviewCapStop}
						reviewSupersededAt={
							'reviewSupersededAt' in fixture ? CAP_SPENT.reviewSupersededAt : null
						}
					/>,
				);
				expect(screen.queryByText('Manual action required') !== null, JSON.stringify(fixture)).toBe(
					isManualActionRequired(fixture),
				);
				unmount();
			}
		});
	});

	describe('checkpointed runs read distinctly from deferred (issues #503, #504)', () => {
		it('renders a "Checkpointed" badge in its own hue, not the amber Deferred one', () => {
			render(<RunStatusBadge status="checkpointed" phase="implementation" />);
			const badge = screen.getByText('Checkpointed');
			expect(badge.className).toContain('text-sky-400');
			expect(badge.className).not.toContain('amber');
			expect(screen.queryByText('Deferred')).toBeNull();
		});

		it('says in its title that it waits on a continuation rather than on quota', () => {
			render(<RunStatusBadge status="checkpointed" phase="implementation" />);
			const title = screen.getByText('Checkpointed').getAttribute('title') ?? '';
			expect(title).toMatch(/continued/i);
			expect(title).toMatch(/not waiting on quota/i);
		});

		it('does not pulse — no live agent is running', () => {
			const { container } = render(<RunStatusBadge status="checkpointed" />);
			expect(container.querySelector('.animate-pulse')).toBeNull();
		});
	});

	describe('a resumable wall-clock kill reads as a timeout (issue #600)', () => {
		it('names the timeout on a deferred run while keeping the amber deferred hue', () => {
			render(<RunStatusBadge status="deferred" phase="implementation" timedOut />);
			const badge = screen.getByText('Timed out · retrying');
			expect(badge.className).toContain('text-amber-400');
			expect(screen.queryByText('Deferred')).toBeNull();
			// The terminal-failure orange stays reserved for the non-resumable kill.
			expect(badge.className).not.toContain('orange');
		});

		it('names the timeout on a checkpointed run while keeping the sky checkpointed hue', () => {
			render(<RunStatusBadge status="checkpointed" phase="implementation" timedOut />);
			const badge = screen.getByText('Timed out · checkpointed');
			expect(badge.className).toContain('text-sky-400');
			expect(screen.queryByText('Checkpointed')).toBeNull();
			expect(badge.className).not.toContain('orange');
		});

		it('keeps the retry state readable in the title of each', () => {
			const { rerender } = render(<RunStatusBadge status="deferred" timedOut />);
			const deferredTitle = screen.getByText('Timed out · retrying').getAttribute('title') ?? '';
			expect(deferredTitle).toMatch(/wall-clock timeout/i);
			expect(deferredTitle).toMatch(/retry/i);

			rerender(<RunStatusBadge status="checkpointed" timedOut />);
			const checkpointedTitle =
				screen.getByText('Timed out · checkpointed').getAttribute('title') ?? '';
			expect(checkpointedTitle).toMatch(/wall-clock timeout/i);
			expect(checkpointedTitle).toMatch(/checkpoint/i);
		});

		it('leaves a deferred or checkpointed run that did not time out unchanged', () => {
			const { rerender } = render(<RunStatusBadge status="deferred" phase="implementation" />);
			expect(screen.getByText('Deferred').className).toContain('text-amber-400');
			expect(screen.queryByText(/Timed out/)).toBeNull();

			rerender(<RunStatusBadge status="checkpointed" phase="implementation" />);
			expect(screen.getByText('Checkpointed').className).toContain('text-sky-400');
			expect(screen.queryByText(/Timed out/)).toBeNull();
		});

		it('leaves the terminal timed-out failure badge unchanged', () => {
			render(<RunStatusBadge status="failed" phase="implementation" timedOut />);
			const badge = screen.getByText('Timed out');
			expect(badge.className).toContain('text-orange-400');
		});

		it('does not divert a completed Review run away from its verdict badge', () => {
			render(<RunStatusBadge status="completed" phase="review" timedOut reviewVerdict="approve" />);
			expect(screen.getByText('Approved')).not.toBeNull();
			expect(screen.queryByText(/Timed out/)).toBeNull();
		});
	});

	describe('a Resolve problem hand-off to a person (issue #1462)', () => {
		it('renders a handed-off attempt as an amber "Handed off" badge, not "Completed"', () => {
			render(
				<RunStatusBadge
					status="completed"
					phase="resolve-problem"
					resolveProblemOutcome="handed-off"
				/>,
			);
			const badge = screen.getByText('Handed off');
			expect(badge.className).toContain('text-amber-400');
			expect(badge.getAttribute('title')).toMatch(/a person must act/);
			expect(screen.queryByText('Completed')).toBeNull();
		});

		it('keeps "Completed" for a resolved or already-resolved attempt', () => {
			render(
				<>
					<RunStatusBadge
						status="completed"
						phase="resolve-problem"
						resolveProblemOutcome="resolved"
					/>
					<RunStatusBadge
						status="completed"
						phase="resolve-problem"
						resolveProblemOutcome="already-resolved"
					/>
				</>,
			);
			expect(screen.getAllByText('Completed')).toHaveLength(2);
			expect(screen.queryByText('Handed off')).toBeNull();
		});

		it('keeps a failed attempt red "Failed"', () => {
			render(<RunStatusBadge status="failed" phase="resolve-problem" />);
			expect(screen.getByText('Failed').className).toContain('text-red-400');
		});
	});

	describe('cancelled runs (issue #1453)', () => {
		it('renders a cancelled failure as an orange "Canceled" badge, not "Failed"', () => {
			render(<RunStatusBadge status="failed" cancelled />);
			const badge = screen.getByText('Canceled');
			expect(badge.className).toContain('text-orange-400');
			expect(badge.getAttribute('title')).toMatch(/on purpose/);
			expect(screen.queryByText('Failed')).toBeNull();
		});

		it('keeps a genuine failure red "Failed"', () => {
			render(<RunStatusBadge status="failed" />);
			const badge = screen.getByText('Failed');
			expect(badge.className).toContain('text-red-400');
			expect(screen.queryByText('Canceled')).toBeNull();
		});

		it('names the cancellation over a timeout flag on the same run', () => {
			render(<RunStatusBadge status="failed" cancelled timedOut />);
			expect(screen.getByText('Canceled')).not.toBeNull();
			expect(screen.queryByText('Timed out')).toBeNull();
		});

		it('keeps the lifecycle badge for a non-failed status', () => {
			const { rerender } = render(<RunStatusBadge status="completed" cancelled />);
			expect(screen.getByText('Completed')).not.toBeNull();
			rerender(<RunStatusBadge status="running" cancelled />);
			expect(screen.getByText('Running')).not.toBeNull();
			expect(screen.queryByText('Canceled')).toBeNull();
		});
	});

	describe('lifecycle status is kept where a verdict must not show', () => {
		it('shows "Completed" for a completed non-Review run even if a verdict slipped through', () => {
			render(<RunStatusBadge status="completed" phase="implementation" reviewVerdict="approve" />);
			expect(screen.getByText('Completed')).not.toBeNull();
			expect(screen.queryByText('Approved')).toBeNull();
		});

		it('shows "Completed" for a completed Review run that has no verdict (older rows)', () => {
			render(<RunStatusBadge status="completed" phase="review" reviewVerdict={null} />);
			expect(screen.getByText('Completed')).not.toBeNull();
		});

		it('shows lifecycle "Failed", not a stale verdict, for a failed Review run', () => {
			render(<RunStatusBadge status="failed" phase="review" reviewVerdict="approve" />);
			expect(screen.getByText('Failed')).not.toBeNull();
			expect(screen.queryByText('Approved')).toBeNull();
		});

		it('shows lifecycle status for running and deferred Review runs', () => {
			const { rerender } = render(<RunStatusBadge status="running" phase="review" />);
			expect(screen.getByText('Running')).not.toBeNull();
			rerender(<RunStatusBadge status="deferred" phase="review" />);
			expect(screen.getByText('Deferred')).not.toBeNull();
		});

		it('still renders "Timed out" for a timed-out failure regardless of phase (issue #165)', () => {
			render(<RunStatusBadge status="failed" phase="review" timedOut reviewVerdict="approve" />);
			expect(screen.getByText('Timed out')).not.toBeNull();
		});
	});
	// Issue #1510 — a worker-update run reads what became of the machine, in the words
	// the Workers screen uses, never "Completed" on the strength of an `applied` alone.
	describe('worker-update runs', () => {
		it('reads a running run whose machine applied as "Restarting", still pulsing', () => {
			render(
				<RunStatusBadge status="running" phase="worker-update" maintenanceOutcome="restarting" />,
			);
			const badge = screen.getByText('Restarting');
			expect(badge.className).toContain('text-blue-400');
			expect(badge.getAttribute('title')).toMatch(/not confirmed until it comes back/);
			expect(screen.queryByText('Completed')).toBeNull();
		});

		it('reads a run whose machine came back on the requested build as "Updated"', () => {
			render(
				<RunStatusBadge status="completed" phase="worker-update" maintenanceOutcome="updated" />,
			);
			expect(screen.getByText('Updated').className).toContain('text-emerald-400');
		});

		it('reads a run whose machine was already current as "Already current"', () => {
			render(
				<RunStatusBadge
					status="completed"
					phase="worker-update"
					maintenanceOutcome="already-current"
				/>,
			);
			expect(screen.getByText('Already current')).not.toBeNull();
		});

		it('reads a run given up on as "Never came back", in red', () => {
			render(
				<RunStatusBadge
					status="failed"
					phase="worker-update"
					maintenanceOutcome="never-came-back"
				/>,
			);
			const badge = screen.getByText('Never came back');
			expect(badge.className).toContain('text-red-400');
			expect(badge.getAttribute('title')).toMatch(/whether it runs the requested build is unknown/);
		});

		it('keeps "Failed" for a refused or failed update', () => {
			render(<RunStatusBadge status="failed" phase="worker-update" maintenanceOutcome="failed" />);
			expect(screen.getByText('Failed')).not.toBeNull();
		});

		it('keeps the lifecycle badge when the outcome disagrees with the status, or is unknown', () => {
			const { rerender } = render(
				<RunStatusBadge status="failed" phase="worker-update" maintenanceOutcome="restarting" />,
			);
			expect(screen.getByText('Failed')).not.toBeNull();
			rerender(
				<RunStatusBadge
					status="completed"
					phase="worker-update"
					maintenanceOutcome="quarantined"
				/>,
			);
			expect(screen.getByText('Completed')).not.toBeNull();
		});
	});
});
