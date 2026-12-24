import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
	checkCliLogin,
	type RunStatusCommand,
	resetCliLoginCheckCache,
	type StatusCommandOutcome,
} from '@/harness/cli-login-check.js';

/**
 * The output shapes below were captured from real binaries (claude 2.1.347 and
 * 2.1.335, codex 0.163.0, agy 1.6.4) logged in and logged out — never inferred from
 * a flag name. The claude.ai expiry is pushed far into the future so the fixture
 * does not start reading as expired on the real date it was captured with.
 */
const CLAUDE_LOGGED_IN = JSON.stringify(
	{
		loggedIn: true,
		authMethod: 'claude.ai',
		apiProvider: 'firstParty',
		loginExpiresAt: '2999-01-19T21:54:19.991Z',
		subscriptionType: 'max',
	},
	null,
	2,
);
const CLAUDE_LOGGED_OUT = JSON.stringify(
	{ loggedIn: false, authMethod: 'none', apiProvider: 'firstParty', loginExpiresAt: null },
	null,
	2,
);
/** `CLAUDE_CODE_OAUTH_TOKEN=<invalid> claude auth status --json` (claude 2.1.335). */
const CLAUDE_ENV_OAUTH_TOKEN = JSON.stringify(
	{ loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty', loginExpiresAt: null },
	null,
	2,
);
/** `ANTHROPIC_API_KEY=<invalid> claude auth status --json` (claude 2.1.335). */
const CLAUDE_ENV_API_KEY = JSON.stringify(
	{
		loggedIn: true,
		authMethod: 'api_key',
		apiProvider: 'firstParty',
		loginExpiresAt: null,
		apiKeySource: 'ANTHROPIC_API_KEY',
	},
	null,
	2,
);
const AGY_HELP_LOGIN = `Usage: agy login [flags]

Sign in to your account

Flags:
  -h            Show help
  --help        Show help
  --no-browser  Print the sign-in URL and paste the authorization code instead of opening a browser
  --status      Check current authentication status and exit (0 if signed in, 1 otherwise)
`;

function outcome(overrides: Partial<StatusCommandOutcome> = {}): StatusCommandOutcome {
	return { exitCode: 0, stdout: '', stderr: '', ...overrides };
}

/** A runner answering by the joined `command args`, recording every call. */
function runner(answers: Record<string, StatusCommandOutcome>) {
	return vi.fn<RunStatusCommand>(async (command, args) => {
		const key = [command, ...args].join(' ');
		return answers[key] ?? outcome({ exitCode: null });
	});
}

const MISSING = outcome({ exitCode: null });

describe('checkCliLogin', () => {
	beforeEach(() => {
		resetCliLoginCheckCache();
	});

	describe('claude', () => {
		const KEY = 'claude auth status --json';

		it('is logged in on exit 0 with loggedIn: true', async () => {
			const run = runner({ [KEY]: outcome({ stdout: CLAUDE_LOGGED_IN }) });
			expect(await checkCliLogin('claude', run)).toBe(true);
			expect(run).toHaveBeenCalledWith('claude', ['auth', 'status', '--json']);
		});

		it('is logged out on exit 1 with loggedIn: false', async () => {
			const run = runner({ [KEY]: outcome({ exitCode: 1, stdout: CLAUDE_LOGGED_OUT }) });
			expect(await checkCliLogin('claude', run)).toBe(false);
		});

		it('reads a stored login past its expiry as logged out', async () => {
			const expired = JSON.stringify({
				loggedIn: true,
				authMethod: 'claude.ai',
				loginExpiresAt: '2020-01-01T00:00:00Z',
			});
			const run = runner({ [KEY]: outcome({ stdout: expired }) });
			expect(await checkCliLogin('claude', run)).toBe(false);
		});

		// `claude auth status` validates nothing for an env-supplied credential: it
		// answers loggedIn: true for an invalid one too, so trusting it would release
		// the record a real run's 401 just wrote (PR #1505 review).
		it('cannot tell for an env-supplied CLAUDE_CODE_OAUTH_TOKEN', async () => {
			const run = runner({ [KEY]: outcome({ stdout: CLAUDE_ENV_OAUTH_TOKEN }) });
			expect(await checkCliLogin('claude', run)).toBeUndefined();
		});

		it('cannot tell for an env-supplied ANTHROPIC_API_KEY', async () => {
			const run = runner({ [KEY]: outcome({ stdout: CLAUDE_ENV_API_KEY }) });
			expect(await checkCliLogin('claude', run)).toBeUndefined();
		});

		it('cannot tell for an unknown authMethod, even with a future expiry', async () => {
			const unknown = JSON.stringify({
				loggedIn: true,
				authMethod: 'something-new',
				loginExpiresAt: '2999-01-01T00:00:00Z',
			});
			const run = runner({ [KEY]: outcome({ stdout: unknown }) });
			expect(await checkCliLogin('claude', run)).toBeUndefined();
		});

		it('cannot tell for a claude.ai login with no readable expiry', async () => {
			for (const loginExpiresAt of [null, 'not-a-date']) {
				const stdout = JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', loginExpiresAt });
				const run = runner({ [KEY]: outcome({ stdout }) });
				expect(await checkCliLogin('claude', run)).toBeUndefined();
			}
		});

		it('cannot tell when the binary is missing', async () => {
			expect(await checkCliLogin('claude', runner({ [KEY]: MISSING }))).toBeUndefined();
		});

		it('cannot tell from unparseable output', async () => {
			const run = runner({ [KEY]: outcome({ stdout: 'error: unknown command "auth"' }) });
			expect(await checkCliLogin('claude', run)).toBeUndefined();
		});

		it('cannot tell when the exit code contradicts the answer', async () => {
			const run = runner({ [KEY]: outcome({ exitCode: 1, stdout: CLAUDE_LOGGED_IN }) });
			expect(await checkCliLogin('claude', run)).toBeUndefined();
		});
	});

	describe('codex', () => {
		const KEY = 'codex login status';

		it('is logged in on exit 0 with "Logged in using ChatGPT" on stderr', async () => {
			const run = runner({ [KEY]: outcome({ stderr: 'Logged in using ChatGPT\n' }) });
			expect(await checkCliLogin('codex', run)).toBe(true);
		});

		// An API-key login is read from local state and cannot tell an invalid key
		// from a valid one — the same trap as Claude's env token.
		it('cannot tell for an API-key login', async () => {
			const run = runner({
				[KEY]: outcome({ stderr: 'Logged in using an API key - sk-proj-***ABCDE\n' }),
			});
			expect(await checkCliLogin('codex', run)).toBeUndefined();
		});

		it('is logged out on exit 1 with "Not logged in"', async () => {
			const run = runner({ [KEY]: outcome({ exitCode: 1, stderr: 'Not logged in\n' }) });
			expect(await checkCliLogin('codex', run)).toBe(false);
		});

		it('cannot tell when the binary is missing', async () => {
			expect(await checkCliLogin('codex', runner({ [KEY]: MISSING }))).toBeUndefined();
		});

		it('cannot tell from unparseable output', async () => {
			const run = runner({ [KEY]: outcome({ stderr: 'error: unrecognized subcommand' }) });
			expect(await checkCliLogin('codex', run)).toBeUndefined();
		});
	});

	describe('antigravity', () => {
		const HELP = 'agy help login';
		const KEY = 'agy login --status';

		it('is logged in on exit 0 with "Signed in as"', async () => {
			const run = runner({
				[HELP]: outcome({ stdout: AGY_HELP_LOGIN }),
				[KEY]: outcome({ stdout: 'Signed in as someone@example.com (Google OAuth).\n' }),
			});
			expect(await checkCliLogin('antigravity', run)).toBe(true);
		});

		it('is logged out on exit 1 with "not signed in"', async () => {
			const run = runner({
				[HELP]: outcome({ stdout: AGY_HELP_LOGIN }),
				[KEY]: outcome({
					exitCode: 1,
					stderr: "Error: not signed in; run 'agy login' to sign in\n",
				}),
			});
			expect(await checkCliLogin('antigravity', run)).toBe(false);
		});

		it('never runs `agy login` on a build whose help does not declare --status', async () => {
			// A bare `agy login` is the interactive sign-in flow.
			const run = runner({
				[HELP]: outcome({ stdout: 'Usage: agy login [flags]\n  --no-browser\n' }),
			});
			expect(await checkCliLogin('antigravity', run)).toBeUndefined();
			expect(run).not.toHaveBeenCalledWith('agy', ['login', '--status']);
		});

		it('cannot tell when the binary is missing', async () => {
			expect(await checkCliLogin('antigravity', runner({}))).toBeUndefined();
		});

		it('reads `agy help login` once per process', async () => {
			const run = runner({
				[HELP]: outcome({ stdout: AGY_HELP_LOGIN }),
				[KEY]: outcome({ stdout: 'Signed in as someone@example.com\n' }),
			});
			await checkCliLogin('antigravity', run);
			await checkCliLogin('antigravity', run);
			expect(run.mock.calls.filter(([, args]) => args[0] === 'help')).toHaveLength(1);
		});
	});

	it('cannot tell when the runner itself throws', async () => {
		const run = vi.fn<RunStatusCommand>().mockRejectedValue(new Error('boom'));
		expect(await checkCliLogin('codex', run)).toBeUndefined();
	});
});
