import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';

import type { AgentCli } from '@/harness/agent-cli.js';
import {
	startWorkerCliLoginReporting,
	WORKER_CLI_LOGIN_CHECK_INTERVAL_MS,
	WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS,
	type WorkerCliLoginReportingOptions,
} from '@/transport/cli-login-reporting.js';

const NOW = new Date('2026-12-24T12:00:00.000Z');

type ProbeMock = Mock<NonNullable<WorkerCliLoginReportingOptions['probe']>>;
type PostMock = Mock<NonNullable<WorkerCliLoginReportingOptions['post']>>;

function start(overrides: Partial<WorkerCliLoginReportingOptions> = {}) {
	const probe: ProbeMock =
		(overrides.probe as ProbeMock | undefined) ??
		vi.fn<NonNullable<WorkerCliLoginReportingOptions['probe']>>().mockResolvedValue(true);
	const post: PostMock =
		(overrides.post as PostMock | undefined) ??
		vi
			.fn<NonNullable<WorkerCliLoginReportingOptions['post']>>()
			.mockResolvedValue({ released: [] });
	const handle = startWorkerCliLoginReporting({
		controlPlaneUrl: 'https://swarm.example',
		workerCredential: 'raw-worker-credential-secret',
		clis: ['claude'],
		...overrides,
		probe,
		post,
	});
	return { probe, post, handle };
}

describe('startWorkerCliLoginReporting', () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it('checks once shortly after startup, then on every interval', async () => {
		const { probe, post, handle } = start();

		await vi.advanceTimersByTimeAsync(0);
		expect(probe).not.toHaveBeenCalled();

		await vi.advanceTimersByTimeAsync(WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS);
		expect(post).toHaveBeenCalledTimes(1);
		expect(post).toHaveBeenLastCalledWith([
			{
				cli: 'claude',
				loggedIn: true,
				checkedAt: new Date(NOW.getTime() + WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS).toISOString(),
			},
		]);

		await vi.advanceTimersByTimeAsync(WORKER_CLI_LOGIN_CHECK_INTERVAL_MS);
		expect(post).toHaveBeenCalledTimes(2);
		handle.stop();
	});

	it('reports every declared CLI it can answer for and leaves out the rest', async () => {
		const answers: Record<AgentCli, boolean | undefined> = {
			claude: true,
			codex: false,
			antigravity: undefined,
		};
		const probe = vi.fn(async (cli: AgentCli) => answers[cli]);
		const { post, handle } = start({ clis: ['claude', 'codex', 'antigravity'], probe });

		await vi.advanceTimersByTimeAsync(WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS);

		expect(probe).toHaveBeenCalledTimes(3);
		expect(post.mock.calls[0]?.[0].map(({ cli, loggedIn }) => ({ cli, loggedIn }))).toEqual([
			{ cli: 'claude', loggedIn: true },
			{ cli: 'codex', loggedIn: false },
		]);
		handle.stop();
	});

	it('posts nothing when no CLI could be checked', async () => {
		const probe = vi.fn().mockResolvedValue(undefined);
		const { post, handle } = start({ probe });

		await vi.advanceTimersByTimeAsync(WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS);

		expect(probe).toHaveBeenCalledTimes(1);
		expect(post).not.toHaveBeenCalled();
		handle.stop();
	});

	it('swallows a failed post and tries again next interval', async () => {
		const post = vi
			.fn<NonNullable<WorkerCliLoginReportingOptions['post']>>()
			.mockRejectedValueOnce(new Error('404 — route not served'))
			.mockResolvedValue({ released: ['claude'] });
		const { handle } = start({ post });

		await vi.advanceTimersByTimeAsync(WORKER_CLI_LOGIN_FIRST_CHECK_DELAY_MS);
		expect(post).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(WORKER_CLI_LOGIN_CHECK_INTERVAL_MS);
		expect(post).toHaveBeenCalledTimes(2);
		handle.stop();
	});

	it('stops checking once stopped, the pending first check included', async () => {
		const { probe, handle } = start();

		handle.stop();
		await vi.advanceTimersByTimeAsync(WORKER_CLI_LOGIN_CHECK_INTERVAL_MS * 3);

		expect(probe).not.toHaveBeenCalled();
	});
});
