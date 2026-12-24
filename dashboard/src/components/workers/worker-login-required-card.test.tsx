// @vitest-environment jsdom

import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerLoginRequiredCli } from '@/types/workers.js';
import { WorkerLoginRequiredCard } from './worker-login-required-card.js';

const NOW = new Date('2026-07-01T12:00:00.000Z');

function record(overrides: Partial<WorkerLoginRequiredCli> = {}): WorkerLoginRequiredCli {
	return {
		cli: 'claude',
		observedAt: new Date('2026-07-01T10:00:00.000Z').toISOString(),
		lastObservedAt: new Date('2026-07-01T11:30:00.000Z').toISOString(),
		detail: 'exited with code 1 (authentication failed)',
		...overrides,
	};
}

beforeEach(() => {
	// Fake only `Date`, as the sibling cards' tests do, so relative times are fixed.
	vi.useFakeTimers({ toFake: ['Date'] });
	vi.setSystemTime(NOW);
});

afterEach(() => {
	vi.useRealTimers();
});

// Issue #1503: the Workers screen's persistent, once-per-outage answer to "which
// machine needs which CLI logged in" — the fix is named, and the work resumes alone.
describe('WorkerLoginRequiredCard', () => {
	it('renders nothing when no CLI needs a login', () => {
		const { container } = render(<WorkerLoginRequiredCard loginRequiredClis={[]} />);
		expect(container.innerHTML).toBe('');
	});

	it('names the CLI, how long it has been logged out, the run headline and the fix', () => {
		render(<WorkerLoginRequiredCard loginRequiredClis={[record()]} />);

		expect(screen.getAllByRole('listitem')).toHaveLength(1);
		expect(
			screen.getByRole('heading', { name: 'claude is logged out on this machine' }),
		).toBeDefined();
		expect(screen.getByText('2h ago')).toBeDefined();
		expect(screen.getByText('30m ago')).toBeDefined();
		expect(screen.getByText('exited with code 1 (authentication failed)')).toBeDefined();
		expect(screen.getByText('claude auth login')).toBeDefined();
		expect(screen.getByText(/resumes\s+by itself/)).toBeDefined();
		// An action item for a human on the host, not a SWARM control.
		expect(screen.queryByRole('button')).toBeNull();
	});

	it('renders one entry per logged-out CLI, naming a login command only where one is known', () => {
		render(
			<WorkerLoginRequiredCard
				loginRequiredClis={[
					record(),
					record({ cli: 'codex', detail: null, lastObservedAt: record().observedAt }),
				]}
			/>,
		);

		expect(screen.getAllByRole('listitem')).toHaveLength(2);
		expect(
			screen.getByRole('heading', { name: 'codex is logged out on this machine' }),
		).toBeDefined();
		// Only Claude's command is stated; codex gets the generic instruction alone.
		expect(screen.getAllByText('claude auth login')).toHaveLength(1);
		// No headline, and a single observation, render no empty lines for either.
		expect(screen.getAllByText(/Reported by the run/)).toHaveLength(1);
		expect(screen.getAllByText(/last reported/)).toHaveLength(1);
	});
});
