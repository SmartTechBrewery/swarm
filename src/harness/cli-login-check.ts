/**
 * Ask an installed agent CLI whether it is logged in, **without running an agent
 * turn** (issue #1501, phase 2 of #1500).
 *
 * A worker daemon runs these probes on its own host and reports a successful one
 * to the control plane (`../transport/cli-login-reporting.ts`), which then releases
 * the `worker_cli_login_required` record a real run's `auth` failure wrote. A probe
 * is a release signal only: an answer of "logged out", or no answer at all, changes
 * nothing, because only a real run's failure may create or extend a record.
 *
 * Every command, exit code and output shape below was verified against a real
 * binary rather than inferred from a flag name (ai/RULES.md §6):
 *
 *  - **Claude** (2.1.335, 2.1.347): `claude auth status --json` — `--json` is the
 *    declared default, passed explicitly so a future default change cannot reach
 *    the parser. A stored claude.ai login: exit 0 and `{"loggedIn":true,
 *    "authMethod":"claude.ai",…,"loginExpiresAt":"<ISO>"}`. Logged out: exit 1 and
 *    `{"loggedIn":false,"authMethod":"none",…}`. The read is local (≈50 ms, no
 *    network), so it validates nothing: with `CLAUDE_CODE_OAUTH_TOKEN` or
 *    `ANTHROPIC_API_KEY` in the environment it answers exit 0, `loggedIn: true`,
 *    `authMethod: "oauth_token"` / `"api_key"` and `loginExpiresAt: null` for **any**
 *    value, an invalid or revoked one included (verified with deliberately invalid
 *    values). A `true` there would release the record a real run's 401 just wrote,
 *    and the next run would fail the same way every check interval (PR #1505
 *    review). So only `authMethod: "claude.ai"` with a readable `loginExpiresAt` is
 *    trusted: a future expiry reads as logged in, a past one as logged out. Every
 *    other method — env token, API key, anything unknown — is "cannot tell" and
 *    stays on the hourly backstop. A claude.ai login the server revoked before its
 *    stored expiry is still invisible to this command.
 *  - **Codex** (0.163.0): `codex login status` — logged in with ChatGPT: exit 0 and
 *    `Logged in using ChatGPT`; logged out: exit 1 and `Not logged in`. Both lines
 *    go to **stderr**, so both streams are read. Only the ChatGPT answer counts as
 *    logged in: an API-key login (`Logged in using an API key …`) is read from
 *    local state as well and cannot tell an invalid key from a valid one — the
 *    Claude env-token trap again — so it is "cannot tell" and stays on the
 *    backstop.
 *  - **Antigravity** (`agy` 1.6.4): `agy login --status`, declared by `agy help
 *    login` as "Check current authentication status and exit (0 if signed in, 1
 *    otherwise)". Signed in: exit 0 and `Signed in as …`; signed out: exit 1 and
 *    `Error: not signed in; run 'agy login' to sign in`. Gated on that help line,
 *    because on a build without the flag a bare `agy login` is the interactive
 *    sign-in flow — the one thing a background probe must never start.
 *
 * Each probe answers `true` (logged in), `false` (logged out), or `undefined` —
 * "cannot tell": the binary is missing, the command timed out, or its answer was
 * not one of the verified shapes. Requiring both the exit code *and* the output
 * to agree keeps a reworded release from ever reading as a login.
 *
 * Depends on nothing beyond `node:child_process`, so the DB-free daemon can use it
 * without pulling in the datastore (ADR-003 §1).
 */

import { execFile } from 'node:child_process';

import type { AgentCli } from './agent-cli.js';

/** Budget for one status command. They answer locally in well under a second. */
export const CLI_LOGIN_CHECK_TIMEOUT_MS = 15_000;

/** Output cap for one status command — the answers are a few hundred bytes. */
const MAX_OUTPUT_BYTES = 64 * 1024;

/** How a status command ended, however it ended. */
export interface StatusCommandOutcome {
	/** The process's exit code; `null` when it never exited normally (missing, killed). */
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

/** Run one status command. Resolves, never rejects. Injected in tests. */
export type RunStatusCommand = (command: string, args: string[]) => Promise<StatusCommandOutcome>;

/** The default runner: `execFile` with a budget, stdin closed, nothing thrown. */
export const runStatusCommand: RunStatusCommand = (command, args) =>
	new Promise((resolve) => {
		const child = execFile(
			command,
			args,
			{ timeout: CLI_LOGIN_CHECK_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES },
			(err, stdout, stderr) => {
				const failure = err as (NodeJS.ErrnoException & { code?: unknown }) | null;
				// A non-zero exit puts the numeric code on the error; a missing binary
				// (`ENOENT`), a timeout kill or an output overflow does not.
				const exitCode = !failure ? 0 : typeof failure.code === 'number' ? failure.code : null;
				resolve({ exitCode, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
			},
		);
		child.stdin?.end();
	});

/** Binary per CLI — the same mapping `./agent-cli.ts` launches. */
const CLI_BINARY: Record<AgentCli, string> = {
	claude: 'claude',
	antigravity: 'agy',
	codex: 'codex',
};

/** The first JSON object in a command's output, or `undefined`. */
function firstJsonObject(text: string): Record<string, unknown> | undefined {
	const start = text.indexOf('{');
	const end = text.lastIndexOf('}');
	if (start === -1 || end <= start) return undefined;
	try {
		const parsed: unknown = JSON.parse(text.slice(start, end + 1));
		return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

/** Read `claude auth status --json`. */
export function readClaudeAuthStatus(
	outcome: StatusCommandOutcome,
	now: Date = new Date(),
): boolean | undefined {
	const status = firstJsonObject(outcome.stdout);
	if (!status || typeof status.loggedIn !== 'boolean') return undefined;
	if (status.loggedIn === false) return outcome.exitCode === 1 ? false : undefined;
	if (outcome.exitCode !== 0) return undefined;
	// Only a stored claude.ai login carries an expiry this local read can see; an
	// env token or API key reads `loggedIn: true` whether or not it is valid.
	if (status.authMethod !== 'claude.ai' || typeof status.loginExpiresAt !== 'string') {
		return undefined;
	}
	const expiresAt = Date.parse(status.loginExpiresAt);
	if (!Number.isFinite(expiresAt)) return undefined;
	return expiresAt > now.getTime();
}

/** Read `codex login status` (its answer is on stderr). */
export function readCodexLoginStatus(outcome: StatusCommandOutcome): boolean | undefined {
	const text = `${outcome.stdout}\n${outcome.stderr}`;
	// An API-key login is answered from local state and validates nothing.
	if (outcome.exitCode === 0 && /^\s*Logged in using ChatGPT\b/m.test(text)) return true;
	if (outcome.exitCode === 1 && /^\s*Not logged in\b/m.test(text)) return false;
	return undefined;
}

/** Read `agy login --status`. */
export function readAntigravityLoginStatus(outcome: StatusCommandOutcome): boolean | undefined {
	const text = `${outcome.stdout}\n${outcome.stderr}`;
	if (outcome.exitCode === 0 && /^\s*Signed in\b/m.test(text)) return true;
	if (outcome.exitCode === 1 && /\bnot signed in\b/i.test(text)) return false;
	return undefined;
}

/**
 * A help line *declaring* `--status`, anchored like `./antigravity-capabilities.ts`
 * anchors its flags so another flag's prose cannot pass for it.
 */
const AGY_STATUS_FLAG_LINE_RE = /^\s*--status\b/m;

/**
 * Whether each `agy` command declares `login --status`, settled once per process
 * like `./antigravity-capabilities.ts`'s probe — an in-place upgrade is noticed at
 * the daemon's next restart, and until then this CLI simply stays on the backstop.
 */
const agyStatusSupport = new Map<string, Promise<boolean>>();

/** Forget the cached `agy help login` answers. Tests only. */
export function resetCliLoginCheckCache(): void {
	agyStatusSupport.clear();
}

function agyDeclaresLoginStatus(command: string, run: RunStatusCommand): Promise<boolean> {
	let probe = agyStatusSupport.get(command);
	if (!probe) {
		probe = run(command, ['help', 'login']).then(({ stdout, stderr }) =>
			AGY_STATUS_FLAG_LINE_RE.test(`${stdout}\n${stderr}`),
		);
		agyStatusSupport.set(command, probe);
	}
	return probe;
}

/**
 * Whether `cli` is logged in on this host: `true`, `false`, or `undefined` when the
 * answer is not known (see the module comment). Never throws.
 */
export async function checkCliLogin(
	cli: AgentCli,
	run: RunStatusCommand = runStatusCommand,
): Promise<boolean | undefined> {
	const command = CLI_BINARY[cli];
	try {
		switch (cli) {
			case 'claude':
				return readClaudeAuthStatus(await run(command, ['auth', 'status', '--json']));
			case 'codex':
				return readCodexLoginStatus(await run(command, ['login', 'status']));
			case 'antigravity':
				if (!(await agyDeclaresLoginStatus(command, run))) return undefined;
				return readAntigravityLoginStatus(await run(command, ['login', '--status']));
		}
	} catch {
		return undefined;
	}
}
