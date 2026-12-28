/**
 * Agent-CLI execution engine.
 *
 * Given a worktree directory and which agent CLI to run, spawn the CLI as a
 * child process with the worktree as its CWD, stream its stdout/stderr, and
 * capture the exit code. This is the "agent execution" half of Phase 3 — the
 * worker (SWARM-17) provisions a worktree (SWARM-14/15) and then calls this;
 * prompt construction, persona/token wiring, and queue consumption all live
 * elsewhere.
 *
 * Built on Node's `child_process.spawn` rather than a subprocess library:
 * SWARM keeps its dependency set small, and "spawn a binary, stream its output,
 * read its exit code" is exactly what the built-in covers.
 */

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';

import { logger } from '@/lib/logger.js';
import { antigravityCapabilities } from './antigravity-capabilities.js';
import { detectNewConversationId, snapshotConversationIds } from './antigravity-session.js';
import { createAntigravityStreamNormalizer } from './antigravity-stream.js';
import { createClaudeStreamNormalizer, findClaudeRateLimitReset } from './claude-stream.js';
import {
	type AgentContainment,
	resolveAgentContainment,
	resolveContainmentPlan,
} from './containment.js';
import { type ReasoningLevel, resolveModelLaunch } from './models.js';
import {
	type AgentUsage,
	parseAgentOutput,
	selfTimeoutFromLine,
	sessionIdFromLine,
} from './usage.js';

/** Agent CLIs the harness knows how to launch. Source of truth for the set. */
export const AgentCliSchema = z.enum(['claude', 'antigravity', 'codex']);
export type AgentCli = z.infer<typeof AgentCliSchema>;

/**
 * Human-readable "cli (model, reasoning)" label for a phase's start-of-run log
 * line, e.g. `antigravity (gemini-4-hydrogen, high)` or `claude (sonnet)`. Omits
 * the parens entirely when no model override is set, rather than naming the
 * CLI's own default — the harness never queries what that default resolves to
 * (see `model` on {@link RunAgentCliOptions}), so there's nothing accurate to
 * print. Reasoning is appended only when explicitly set.
 */
export function describeAgent(cli: AgentCli, model?: string, reasoning?: ReasoningLevel): string {
	if (!model) return cli;
	return reasoning ? `${cli} (${model}, ${reasoning})` : `${cli} (${model})`;
}

/**
 * Default binary name per agent CLI; override per call via `command`.
 * Antigravity's actual CLI binary is `agy`, not `antigravity` — the enum value
 * above is SWARM's internal identifier for the harness, not the binary name.
 * Codex's binary is `codex`.
 */
const DEFAULT_COMMAND: Record<AgentCli, string> = {
	claude: 'claude',
	antigravity: 'agy',
	codex: 'codex',
};

/**
 * The subcommand args that put each CLI into non-interactive mode, prepended
 * ahead of everything else so no phase has to remember them. Only codex needs
 * one: it has no `-p` print flag at all (its `-p` is `--profile`, entirely
 * unrelated), and non-interactive mode is the `exec` subcommand —
 * `codex exec <prompt>`, with the prompt a trailing positional. claude and agy
 * take a flag instead (see PRINT_FLAG below), so their entries are empty.
 *
 * The permission/sandbox flags that used to live here are **not** constants any
 * more: they are resolved per run by `./containment.ts` and inserted directly
 * after these args, in the position the old bypass flag occupied (issue #614).
 * Every run through this harness still happens inside a disposable git worktree
 * with stdin closed (`stdio: ['ignore', ...]` below), so there is no terminal to
 * approve a tool call and *something* must make tool calls run unattended —
 * confirmed live: a Planning run produced a complete plan, then reported the
 * write to `proposed_plan.md` as "blocked pending your permission approval" in
 * its final response and exited 0 having written nothing. What changed is only
 * *which* answer a deployment gives: the blanket bypass (still the default) or
 * the CLI's own worktree-scoped sandbox.
 *
 * claude and agy also expose a `-p`/`--print` flag for one-shot,
 * non-interactive output (`claude --help`: "starts an interactive session by
 * default, use -p/--print for non-interactive output"; `agy --help` has the
 * identical flag name). But the two parsers treat it differently: claude's
 * `-p` is a bare boolean — the prompt is a separate positional argument, so
 * `-p`'s position relative to other flags doesn't matter. agy's
 * `-p`/`--print`/`--prompt` is a *value* flag whose value is the prompt
 * itself — confirmed live: an Implementation run on `agy -p
 * --dangerously-skip-permissions --model <m> "<the real prompt>"` had `-p`
 * swallow the literal string `--dangerously-skip-permissions` as its prompt,
 * ran a one-off Q&A about that flag, and exited 0 having done none of the
 * actual task. So `-p` must be the *last* flag, immediately before the
 * prompt, for claude and agy — safe for claude (position-independent) and
 * required for agy.
 *
 * See PRINT_FLAG below; don't add a fourth CLI's flags to this map without
 * checking its own `--help`, not assuming it matches another CLI's
 * (ai/RULES.md).
 */
const SUBCOMMAND_ARGS: Record<AgentCli, string[]> = {
	claude: [],
	antigravity: [],
	codex: ['exec'],
};

/**
 * The non-interactive-mode flag, inserted immediately before the prompt (see
 * SUBCOMMAND_ARGS above for why the position is load-bearing for agy).
 *
 * Codex has no print flag — non-interactive mode is via the `exec` subcommand
 * (already in SUBCOMMAND_ARGS), so PRINT_FLAG is empty for it. The assembly
 * logic in `runAgentCli` filters out empty strings, so no stray '' arg leaks
 * into the spawn call.
 */
const PRINT_FLAG: Record<AgentCli, string> = {
	claude: '-p',
	antigravity: '-p',
	codex: '',
};

/**
 * Per-CLI flag(s) requesting machine-readable output, inserted after
 * `modelArgs` and before `PRINT_FLAG`/the prompt — never between `PRINT_FLAG`
 * and the prompt, which is the only position load-bearing for agy (see
 * PRINT_FLAG above), so this map is safe to extend without disturbing that.
 *
 * `claude --help`: combined with `-p`, `--output-format stream-json` emits one
 * NDJSON protocol record per event as it happens, and requires `--verbose`.
 * SWARM used `json` here originally, but that format is defined as a single
 * final result: Claude buffers it until the process exits, so a run's live log
 * stayed empty for its entire duration and got exactly one output event, at
 * termination (issue #356). Streaming lets `./claude-stream.js` forward
 * readable progress while the run is alive, and its terminal `result` record
 * still carries everything the single document did — final text, session id,
 * usage — which `./usage.js` extracts unchanged.
 *
 * `codex exec --json` emits JSONL events; `./usage.js` extracts the final
 * `turn.completed` usage and readable agent-message text.
 *
 * `agy --output-format text|json|stream-json` exists too, as of some release at
 * or before 1.1.10 (issue #465). SWARM asks for `stream-json` for the same
 * reason it does for claude — `json` buffers until exit — but the two protocols
 * only share the flag *name*: agy's events are `{"event":"step_update",…}`
 * records streaming *deltas*, decoded by its own `./antigravity-stream.js`
 * (ai/RULES.md §6). Notably it needs **no** `--verbose`; that is claude's
 * requirement alone. Because agy 1.1.3 has no such flag, this entry is the only
 * one gated at runtime: `runAgentCli` drops it when `./antigravity-capabilities.js`
 * reports the installed binary doesn't advertise it, so an older worker keeps
 * today's plain-text behavior instead of being handed an unknown flag.
 */
const OUTPUT_FORMAT_ARGS: Record<AgentCli, string[]> = {
	claude: ['--output-format', 'stream-json', '--verbose'],
	antigravity: ['--output-format', 'stream-json'],
	codex: ['--json'],
};

/**
 * How long to wait after SIGTERM before escalating to SIGKILL when a run is
 * killed by `timeoutMs` or an aborted `signal`. Agent CLIs may need a moment to
 * flush/clean up; SIGKILL is the backstop if they ignore SIGTERM.
 */
const KILL_GRACE_MS = 5_000;

/**
 * How much slack `agy --print-timeout` gets over SWARM's own `timeoutMs`, so
 * the harness's timer is the one that fires (issue #999).
 *
 * `agy --help` on the builds this was observed on (1.1.5 onward; 1.6.1 differs,
 * below): `--print-timeout  Timeout for print mode wait (default 5m0s)`. On
 * those builds that self-cap is applied whether or not SWARM sets a budget, and
 * it is *not* an error: agy prints whatever the turn produced so far, emits
 * `print timeout after 5m0s with turn in progress; returning partial output` on
 * stderr, and exits 0. Confirmed live on 2026-09-15 — four `resolve-conflicts`
 * runs configured for far longer all died at exactly 5 minutes on work that
 * takes ~4.3 minutes, while the same phase on `claude` (which declares no
 * timeout flag of its own, nor does `codex exec`) finished. agy 1.6.1 dropped
 * the hidden cap (`Optional time limit for print mode; 0 waits until the turn
 * completes (default 0s)`, issue #1486), but SWARM still passes its budget:
 * workers may run an older build, and the explicit limit is correct on both.
 *
 * Passing the budget *exactly* would leave two deadlines racing at the same
 * instant, and agy winning that race reports a truncated run as a success. A
 * minute of slack makes SWARM's SIGTERM authoritative, so an over-budget run
 * settles through {@link AgentCliResult.timedOut} — deferred and resumable —
 * instead of being mistaken for a finished one.
 */
const PRINT_TIMEOUT_MARGIN_MS = 60_000;

/**
 * SWARM's millisecond budget as a Go `time.ParseDuration` string, which is what
 * `agy --print-timeout` parses (verified against agy 1.1.5: a bad value is
 * rejected with `time: invalid duration "…"`, Go's own message). Milliseconds
 * are a valid unit there, so the budget is passed through exactly rather than
 * rounded into minutes.
 */
const goDuration = (ms: number): string => `${ms}ms`;

/**
 * One HTTP MCP server to attach to a run, authenticated with a bearer token
 * (issue #1394). The harness is generic: it knows nothing about *which* server
 * this is, only how each CLI is told about one.
 *
 * `requiredTools` is not read by the attachment itself — it is what
 * `./mcp-probe.ts`'s `probeMcpServer` checks for, carried here so a caller
 * states the server once and probes and attaches the same thing.
 */
export interface AgentMcpServer {
	/** The key the CLI lists the server under — `[A-Za-z0-9_-]+`, since codex embeds it in a TOML dotted path. */
	name: string;
	/** The server's Streamable HTTP endpoint. */
	url: string;
	/** Sent as `Authorization: Bearer <token>`. Never placed in argv or logged. */
	bearerToken: string;
	/** Tools the caller needs the server to expose (see `probeMcpServer`). */
	requiredTools: string[];
}

/**
 * The server name has to be a TOML bare key for codex's `-c mcp_servers.<name>.…`
 * dotted path — a `.` would silently address a different table — so the set is
 * restricted to the characters every CLI accepts as-is.
 */
const MCP_SERVER_NAME_RE = /^[A-Za-z0-9_-]+$/;

/**
 * The child-only env var codex reads the bearer token from (its
 * `bearer_token_env_var`). Fixed rather than derived from the server name:
 * a run attaches at most one server, and a fixed name cannot collide with an
 * operator variable shaped like a server name.
 */
export const MCP_BEARER_TOKEN_ENV_VAR = 'SWARM_MCP_BEARER_TOKEN';

/**
 * Whether this CLI can be handed an extra MCP server for one run — the single
 * place the capability is declared (issue #1394). Each answer was checked
 * against the CLI's own `--help`, never inferred from another CLI's shape
 * (ai/RULES.md §6):
 *
 *  - **claude** (2.1.322): `--mcp-config <configs...>  Load MCP servers from JSON
 *    files or strings`. SWARM passes a file path, never the JSON string, so the
 *    token stays out of argv. `--strict-mcp-config` is deliberately *not* passed:
 *    the operator's own MCP servers stay available alongside the attached one.
 *  - **codex** (0.167.0): `-c, --config <key=value>` overrides any config key;
 *    `codex mcp add --url <URL> --bearer-token-env-var <ENV_VAR>` writes exactly
 *    `mcp_servers.<name>.url` and `mcp_servers.<name>.bearer_token_env_var`, and
 *    `codex mcp get <name> --json -c mcp_servers.<name>.url=… -c
 *    mcp_servers.<name>.bearer_token_env_var=…` resolves those overrides to a
 *    `streamable_http` transport — so the token travels by env var name only.
 *    `codex exec resume --help` accepts the same `-c`.
 *  - **antigravity**: `agy --help` (1.1.5, 1.1.10) declares no flag that loads an
 *    MCP server for a run, so the capability is refused rather than launching
 *    agy without the server the caller asked for.
 */
export function cliSupportsMcpServer(cli: AgentCli): boolean {
	return cli === 'claude' || cli === 'codex';
}

/** A TOML basic string — codex parses a `-c` value as TOML. */
const tomlString = (value: string): string => JSON.stringify(value);

/**
 * The per-run wiring for an attached MCP server: the argv to add, the env to set
 * on the child alone, and what to undo once the run settles.
 */
interface McpAttachment {
	args: string[];
	env: Record<string, string>;
	cleanup(): Promise<void>;
}

/**
 * Wire `server` into a run of `cli` without the token ever reaching argv:
 *
 *  - claude gets `--mcp-config <file>`, where the file — mode 0600, in the run's
 *    `cwd`, named per run so concurrent runs never share one — is
 *    `{ mcpServers: { <name>: { type: 'http', url, headers: { Authorization } } } }`
 *    and is removed by `cleanup`;
 *  - codex gets `-c mcp_servers.<name>.url=…` plus a `bearer_token_env_var` naming
 *    {@link MCP_BEARER_TOKEN_ENV_VAR}, which only the child's env carries.
 */
async function prepareMcpAttachment(
	cli: AgentCli,
	server: AgentMcpServer,
	cwd: string,
): Promise<McpAttachment> {
	if (cli === 'claude') {
		const file = path.join(cwd, `.swarm-mcp-${randomUUID()}.json`);
		const config = {
			mcpServers: {
				[server.name]: {
					type: 'http',
					url: server.url,
					headers: { Authorization: `Bearer ${server.bearerToken}` },
				},
			},
		};
		// `wx` refuses to follow or overwrite anything already at the path, and the
		// mode is applied at creation, so the token is never readable by others —
		// not even for the instant a create-then-chmod would leave open.
		await writeFile(file, JSON.stringify(config), { encoding: 'utf8', mode: 0o600, flag: 'wx' });
		return {
			args: ['--mcp-config', file],
			env: {},
			// Never throws: a failed removal must not replace the run's own outcome,
			// but a token file left in a worktree is worth a loud line (path only).
			cleanup: async () => {
				try {
					await rm(file, { force: true });
				} catch (err) {
					logger.warn('could not remove the MCP config file after an agent run', {
						file,
						error: err instanceof Error ? err.message : String(err),
					});
				}
			},
		};
	}
	const key = `mcp_servers.${server.name}`;
	return {
		args: [
			'-c',
			`${key}.url=${tomlString(server.url)}`,
			'-c',
			`${key}.bearer_token_env_var=${tomlString(MCP_BEARER_TOKEN_ENV_VAR)}`,
		],
		env: { [MCP_BEARER_TOKEN_ENV_VAR]: server.bearerToken },
		cleanup: async () => {},
	};
}

/**
 * The child's env: the parent's, with the caller's extras and the attachment's
 * token var (codex) merged over it. That var is set on this child alone, never
 * on `process.env`, so no other run and not SWARM's own process can see it. A
 * run with neither keeps the parent env object itself.
 */
function childEnv(
	extra: Record<string, string> | undefined,
	mcpEnv: Record<string, string>,
): NodeJS.ProcessEnv {
	if (!extra && Object.keys(mcpEnv).length === 0) return process.env;
	return { ...process.env, ...extra, ...mcpEnv };
}

/**
 * Refuse an MCP attachment the run could not honour, before anything is spawned:
 * a CLI that cannot attach one (never launched without it), or a server name
 * that is not a safe config key.
 */
function assertMcpServerAttachable(cli: AgentCli, server: AgentMcpServer): void {
	if (!cliSupportsMcpServer(cli)) throw new Error(`${cli} cannot attach an MCP server`);
	if (!MCP_SERVER_NAME_RE.test(server.name)) {
		throw new Error(`MCP server name "${server.name}" must match ${MCP_SERVER_NAME_RE}`);
	}
}

export interface RunAgentCliOptions {
	/** Which agent CLI to launch. */
	cli: AgentCli;
	/** Worktree directory — becomes the child process CWD. */
	cwd: string;
	/** Arguments passed to the CLI (prompt, flags, …). */
	args?: string[];
	/** Provider-specific flags inserted before output/session/print arguments. */
	providerArgs?: string[];
	/**
	 * Logical model for this session (`src/harness/models.ts`) — `claude`/`codex`
	 * aliases/ids, or an antigravity logical id (`gemini-4-hydrogen`). The harness
	 * resolves it plus {@link reasoning} into the concrete launch args via
	 * `resolveModelLaunch`: `claude`/`codex` get `--model <id>`, antigravity gets
	 * `--model "<combined variant>"`. Omit to run on the CLI's own default.
	 */
	model?: string;
	/**
	 * Normalized reasoning level for this session (`src/harness/models.ts`). Maps
	 * per-CLI at launch: `claude` → `--effort <level>`, `codex` →
	 * `-c model_reasoning_effort="<level>"`, `antigravity` → folded into the
	 * combined `--model` variant string (no flag). Omit to inherit the CLI's own
	 * default reasoning.
	 */
	reasoning?: ReasoningLevel;
	/**
	 * Session UUID to *assign* to a fresh run. Only `claude` supports assigning
	 * an id up front (`--session-id`); `codex` and `agy` generate their own, so
	 * this is ignored for them (their id is captured post-run into
	 * {@link AgentCliResult.sessionId} instead). Mutually exclusive with
	 * {@link resumeSessionId} — a run either starts fresh or resumes.
	 */
	sessionId?: string;
	/**
	 * Existing session/thread id to *resume*, threaded into the CLI's own resume
	 * mechanism: `claude --resume <id>`, `agy --conversation <id>`, or
	 * `codex exec resume <id>` (a subcommand, not a flag — see the assembly in
	 * {@link runAgentCli}). Ignored when {@link sessionId} is also set.
	 */
	resumeSessionId?: string;
	/**
	 * How far outside {@link cwd} this run may reach (`./containment.ts`).
	 * Omit to take the deployment's own setting (`SWARM_AGENT_CONTAINMENT`,
	 * default `bypass` — today's behavior). Pass it explicitly when the caller
	 * has a stricter policy of its own than the host default: dashboard chat
	 * (ADR-005 open question 2), which has no worktree at all, is the case this
	 * exists for. A CLI that cannot be contained falls back to `bypass` and logs
	 * why, rather than failing the run.
	 */
	containment?: AgentContainment;
	/** Extra env vars, merged over (and overriding) the parent process env. */
	env?: Record<string, string>;
	/**
	 * One HTTP MCP server to attach to this run (issue #1394). Only CLIs for
	 * which {@link cliSupportsMcpServer} answers `true` can take one; asking any
	 * other CLI rejects with "<cli> cannot attach an MCP server" before anything
	 * is spawned. The bearer token reaches the CLI through a 0600 file or a
	 * child-only env var, never argv. Run `probeMcpServer` (`./mcp-probe.ts`)
	 * first to fail fast on an unreachable server or a bad credential.
	 */
	mcpServer?: AgentMcpServer;
	/** Override the binary to launch — mainly for tests/deployment. Defaults per `cli`. */
	command?: string;
	/**
	 * Called once per complete stdout line as it streams in. For `claude` the
	 * lines are the decoded, human-readable form of its stream-json protocol
	 * (assistant progress, tool starts/outcomes, terminal errors) rather than the
	 * raw protocol records — see `./claude-stream.ts`.
	 */
	onStdout?: (line: string) => void;
	/** Called once per complete stderr line as it streams in. */
	onStderr?: (line: string) => void;
	/**
	 * Cap on how many bytes of stdout/stderr are retained in the returned result
	 * (each stream counted independently). Once a stream crosses the cap the
	 * captured buffer stops growing and `outputTruncated` is set; the per-line
	 * `onStdout`/`onStderr` callbacks keep firing regardless, so a caller that
	 * streams output is unaffected. Omit for unbounded capture — sensible for
	 * short runs, but the worker (SWARM-17) driving long, chatty agents should
	 * set this to bound memory.
	 */
	maxOutputBytes?: number;
	/**
	 * Echo every output line to the logger at `debug`. Off by default: the logger
	 * has no level gating (see src/lib/logger.ts), so leaving this on floods the
	 * daemon console for a verbose agent. Opt in when debugging a run; production
	 * callers consume output via the `onStdout`/`onStderr` callbacks instead.
	 */
	logLines?: boolean;
	/**
	 * Extra fields merged into this run's `agent run finished` log line. The
	 * harness is generic — it doesn't know which task/phase it's serving — so a
	 * caller that runs concurrently with other phases (the worker, when several
	 * phases run at once) passes `{ taskId, phase, … }` here so its
	 * finish line is attributable in an interleaved log. Without it, two phases'
	 * `agent run finished` lines are indistinguishable and read as an out-of-order
	 * pipeline (the "review before implementation" false alarm this closes).
	 */
	logContext?: Record<string, unknown>;
	/** Kill the run if it exceeds this many ms. Omit for no timeout. */
	timeoutMs?: number;
	/** External cancellation — aborting kills the child. */
	signal?: AbortSignal;
}

export interface AgentCliResult {
	cli: AgentCli;
	/** Exit code, or null when the process was terminated by a signal. */
	exitCode: number | null;
	/** Terminating signal, or null on a normal exit. */
	signal: NodeJS.Signals | null;
	/**
	 * Captured stdout/stderr for logs (stdout is human-readable when a CLI emits
	 * structured output and the harness can normalize it — for `claude` that is
	 * the run's final text, or the decoded transcript when it produced none).
	 */
	stdout: string;
	stderr: string;
	/**
	 * Codex's original JSONL stdout before log normalization. Its structured
	 * failure events are retained here so failure classification can inspect them
	 * even when `stdout` contains only an earlier agent message.
	 */
	rawStdout?: string;
	/** Wall-clock duration of the run, in ms. */
	durationMs: number;
	/**
	 * True when `timeoutMs` elapsed and the run was killed for it. Authoritative
	 * on the timeout having fired; if a process happens to exit on its own at the
	 * same instant the timeout elapses this can still read `true` (the deadline
	 * genuinely passed), so don't treat it as "the timeout is the sole reason the
	 * process is gone".
	 */
	timedOut: boolean;
	/**
	 * True when the run was killed because the caller's `signal` fired (never set
	 * by `timeoutMs` — see {@link timedOut} for that case). This is the harness's
	 * only way to tell "the caller cancelled this deliberately" apart from "the
	 * process exited on its own for some other reason": the two can look
	 * identical downstream (an aborted `claude`/`agy` run has been observed to
	 * exit 143 with `signal: null`, trapping SIGTERM and calling `process.exit`
	 * itself rather than being torn down by the OS). Callers that classify
	 * failures (`src/harness/agent-failure.ts`) need this to avoid treating a
	 * worker-shutdown-induced abort as an unexplained agent error.
	 */
	aborted: boolean;
	/**
	 * True when `maxOutputBytes` was hit and `stdout`/`stderr` below were
	 * truncated. The per-line callbacks still saw the full stream.
	 */
	outputTruncated: boolean;
	/**
	 * The CLI session/thread id this run used, to `--resume` it later. Captured
	 * per CLI: `claude` echoes it in its JSON output (and SWARM assigned it via
	 * `--session-id`), `codex` emits it as its `thread.started` event, and
	 * `antigravity` prints its `conversation_id` on its own stream — falling back
	 * to a diff of its on-disk conversation store ({@link ./antigravity-session.ts})
	 * when that stream is unavailable or was cut off. For the two CLIs that mint
	 * their own id, the primary source is the *live* line stream rather than the
	 * captured text ({@link ./usage.ts}'s `sessionIdFromLine`): both announce it in
	 * their opening event, which a run flooding `maxOutputBytes` drops from the
	 * latched head and from the rolling tail alike. Absent when the CLI produced no
	 * recoverable id — an unsupported/older CLI, malformed output, or a run that
	 * never got far enough to create a session.
	 */
	sessionId?: string;
	/**
	 * Normalized token usage extracted from this run's stdout (`./usage.js`),
	 * or `undefined` when the CLI/output didn't yield any — an `agy` too old for
	 * `--output-format`, malformed output, or a run that never produced output at
	 * all. A truncated run (`outputTruncated`) can still report usage: the
	 * trailing usage summary is recovered from the retained tail of stdout,
	 * unless it too was cut off.
	 */
	usage?: AgentUsage;
	/**
	 * When the CLI last reported its own usage window resets. Only `claude`
	 * reports one (its `rate_limit_event` records — see `./claude-stream.ts`),
	 * and only failure classification reads it, to defer a rate-limited run to an
	 * exact instant instead of parsing a human "resets …" hint.
	 */
	rateLimitResetAt?: Date;
	/**
	 * For Claude: structural terminal failure info if the run failed structurally
	 * (i.e. with a failed terminal `result` event).
	 */
	claudeFailure?: {
		subtype?: string;
		message?: string;
	};
	/**
	 * For Antigravity: the equivalent signal from its terminal `result` event —
	 * a `status` other than `SUCCESS` (observed: `ERROR`), with whatever detail
	 * the event carried. Set only when the run streamed structured output, so
	 * its absence means "no structural verdict", never "the run succeeded".
	 */
	antigravityFailure?: {
		status?: string;
		message?: string;
	};
	/**
	 * For Codex: its own terminal failure record — a top-level `error` event, or
	 * the `turn.failed` that ends a failed turn ({@link ./usage.ts}). Kept
	 * because Codex's `stdout` here is the normalized `logText`, which holds only
	 * `agent_message` items: without this field, whether a quota failure reached
	 * the classifier depended on whether the agent happened to speak first
	 * (issue #963). Sourced from the same `captured` text usage is, so a
	 * truncated run's retained *tail* still carries the terminal event that
	 * {@link rawStdout}'s latched head would have lost.
	 */
	codexFailure?: {
		message?: string;
	};
	/**
	 * The CLI's own verbatim notice that it ended the turn itself rather than
	 * finishing it — agy's `[agy] print timeout after 5m0s with turn in progress;
	 * returning partial output`, which it writes on stderr **while exiting 0**
	 * (issue #1000). Set only when such a line was seen, so its absence means "the
	 * CLI did not say it cut the turn", never "the run succeeded".
	 *
	 * Sniffed off the *live* stderr line stream for the same reason
	 * {@link sessionId} is sniffed off stdout's (issue #867): a run that floods
	 * `maxOutputBytes` latches its head buffer, and a marker printed at the very
	 * end falls outside it. **stderr only, deliberately** — that is where the
	 * observed notice is written, it is low-volume enough to scan per line, and it
	 * keeps an agent that quotes the phrase in its own stdout transcript from
	 * self-reporting a timeout.
	 */
	cliSelfTimeout?: string;
}

/**
 * A captured agent run, or a stand-in rebuilt from a *report* of one — a worker's
 * terminal result frame (`../transport/protocol.ts`), on a control plane that ran
 * no agent itself. The two fields a report can legitimately not know are optional
 * here, so a settle can tell "ran 0 ms and did not time out" from "the frame never
 * said" and leave the run row's column alone instead of asserting a default
 * (issue #596). Every real {@link AgentCliResult} is assignable to it unchanged.
 */
export type ReportedAgentResult = Omit<AgentCliResult, 'durationMs' | 'timedOut'> &
	Partial<Pick<AgentCliResult, 'durationMs' | 'timedOut'>>;

/**
 * Accumulate stream chunks into a single string, capped at `maxBytes`. Once the
 * cap is crossed the buffer stops growing and `truncated` latches — bounding
 * memory for a runaway, chatty agent without disturbing the line callbacks that
 * consume the live stream elsewhere.
 */
function cappedBuffer(maxBytes: number | undefined) {
	let text = '';
	let bytes = 0;
	let truncated = false;
	return {
		add(chunk: string): void {
			if (truncated) return;
			text += chunk;
			if (maxBytes !== undefined) {
				bytes += Buffer.byteLength(chunk);
				if (bytes >= maxBytes) truncated = true;
			}
		},
		get text(): string {
			return text;
		},
		get truncated(): boolean {
			return truncated;
		},
	};
}

/**
 * Rolling buffer that retains only the last `maxBytes` of a stream, dropping
 * the oldest chunks as newer ones arrive. Where {@link cappedBuffer} keeps the
 * *head* (the display log, latched once full), this keeps the *tail* — the one
 * place a CLI reports token usage (claude's final JSON, codex's trailing
 * `turn.completed` event). It lets a run that floods the head cap — e.g. a
 * large test suite printing ~1MB — still recover its usage summary, which is
 * always emitted last. `undefined` maxBytes means the head buffer already
 * captured everything, so the tail is left empty (unused).
 */
function tailBuffer(maxBytes: number | undefined) {
	const chunks: string[] = [];
	let bytes = 0;
	return {
		add(chunk: string): void {
			if (maxBytes === undefined) return;
			chunks.push(chunk);
			bytes += Buffer.byteLength(chunk);
			while (bytes > maxBytes && chunks.length > 1) {
				bytes -= Buffer.byteLength(chunks[0]);
				chunks.shift();
			}
		},
		get text(): string {
			return chunks.join('');
		},
	};
}

/**
 * Cap on a single *unterminated* line held in {@link lineForwarder}'s buffer.
 * Claude's stream-json records can be enormous (a tool result echoing a large
 * file), and one that never terminates would grow the buffer without bound. An
 * over-long line is dropped from the forwarded stream only — the capped capture
 * buffers above still see every chunk, so usage parsing is unaffected.
 */
const MAX_FORWARDED_LINE_CHARS = 1_000_000;

/**
 * Split an incoming stream of chunks into complete lines, invoking `onLine` for
 * each. Partial lines are buffered until the next chunk (or `flush()` at close),
 * and a trailing `\r` (CRLF) is stripped so callers see clean lines. A line that
 * grows past {@link MAX_FORWARDED_LINE_CHARS} without terminating is discarded
 * along with the rest of that line, including when a single chunk exceeds the
 * cap on its own.
 */
function lineForwarder(onLine: (line: string) => void) {
	let buffer = '';
	let overflowed = false;
	const emit = (line: string): void => {
		if (overflowed) {
			overflowed = false;
			return;
		}
		onLine(line.replace(/\r$/, ''));
	};
	return {
		push(chunk: string): void {
			buffer += chunk;
			let idx = buffer.indexOf('\n');
			while (idx !== -1) {
				emit(buffer.slice(0, idx));
				buffer = buffer.slice(idx + 1);
				idx = buffer.indexOf('\n');
			}
			if (buffer.length > MAX_FORWARDED_LINE_CHARS) {
				overflowed = true;
				buffer = '';
			}
		},
		flush(): void {
			if (buffer.length === 0 && !overflowed) return;
			const line = buffer;
			buffer = '';
			emit(line);
		},
	};
}

/**
 * Spawn an agent CLI in the given worktree, stream its output, and resolve with
 * the captured result.
 *
 * A non-zero exit code is a normal outcome (the agent ran and failed) and is
 * returned in the result for the caller to act on — it is *not* thrown. A spawn
 * failure (e.g. ENOENT because the CLI isn't installed) is a deployment/config
 * error and rejects the promise, per ai/CODING_STANDARDS.md "Error handling".
 */
/**
 * The base subcommand args plus the resume/assign session flags for one run,
 * per CLI (ai/RULES.md §6: the three CLIs don't share resume shapes):
 *  - codex resumes via a *subcommand* — `codex exec resume <id> …` — so a resume
 *    rewrites the base `exec` args entirely, and adds no separate session flag;
 *  - claude/agy resume via a *flag* (`--resume` / `--conversation`) inserted
 *    after the output-format flags, leaving their base args unchanged;
 *  - a resume id always wins over an assign id — a run either continues an
 *    existing session or starts a fresh one, never both.
 *
 * The permission/sandbox args are **not** repeated here any more: `runAgentCli`
 * appends one resolved containment plan after whatever this returns, so a resume
 * is contained exactly like a fresh run instead of carrying its own duplicated
 * copy of the bypass flag (issue #614).
 */
function buildSessionArgs(
	cli: AgentCli,
	resumeId: string | undefined,
	assignId: string | undefined,
): { baseArgs: string[]; sessionArgs: string[] } {
	if (cli === 'codex') {
		return {
			baseArgs: resumeId ? ['exec', 'resume', resumeId] : SUBCOMMAND_ARGS.codex,
			sessionArgs: [],
		};
	}
	if (cli === 'claude') {
		const sessionArgs = resumeId
			? ['--resume', resumeId]
			: assignId
				? ['--session-id', assignId]
				: [];
		return { baseArgs: SUBCOMMAND_ARGS.claude, sessionArgs };
	}
	// antigravity: resume by conversation id; no assign-upfront flag exists.
	return {
		baseArgs: SUBCOMMAND_ARGS.antigravity,
		sessionArgs: resumeId ? ['--conversation', resumeId] : [],
	};
}

/**
 * Whether a *fresh* run on this CLI can later be resumed with the id SWARM
 * handed it. Only claude accepts one up front (`--session-id`, see
 * {@link buildSessionArgs}); codex and antigravity mint their own
 * thread/conversation id and never learn SWARM's, so resuming with an assigned
 * id addresses a session that never existed on that side — `codex exec resume
 * <swarm-id>` is refused with "no rollout found for thread id" and exits 1 in
 * ~200 ms without ever reaching the model (issue #865, run 27b0dc2e-… on PR
 * #860).
 *
 * The asymmetry itself is expressed above; this is the read side, for a caller
 * deciding whether an *assigned* id is a usable resume handle at all. A refused
 * resume that slips through anyway — Codex's (issue #1266) or Claude's (issue
 * #1512) — falls back to a fresh session inside {@link runAgentCli}.
 * `buildSessionArgs` keeps its own branching, so a fourth CLI still has to state
 * its resume shape there rather than inherit one from here.
 */
export function acceptsAssignedSessionId(cli: AgentCli): boolean {
	return cli === 'claude';
}

/**
 * The two `agy` flags SWARM has to *ask* for rather than assume, resolved from
 * one `agy --help` probe (`./antigravity-capabilities.ts`):
 *
 *  - `--output-format` — absent on 1.1.3 (issue #465), so an older binary keeps
 *    the plain-text path instead of being handed an unknown flag;
 *  - `--print-timeout` — raises agy's own 5-minute print-mode cap to this run's
 *    budget, so the phase's configured timeout is what bounds an Antigravity run
 *    (issue #999). Omitted when the caller set no budget: there is nothing to
 *    derive a duration from, and inventing one is not this harness's policy.
 *
 * Both land among the leading flags, never between `-p` and the prompt — the one
 * position that is load-bearing for agy (see SUBCOMMAND_ARGS/PRINT_FLAG above).
 */
async function resolveAntigravityArgs(
	command: string,
	timeoutMs: number | undefined,
): Promise<{ outputFormatArgs: string[]; printTimeoutArgs: string[] }> {
	const caps = await antigravityCapabilities(command);
	return {
		outputFormatArgs: caps.outputFormat ? OUTPUT_FORMAT_ARGS.antigravity : [],
		printTimeoutArgs:
			caps.printTimeout && timeoutMs !== undefined
				? ['--print-timeout', goDuration(timeoutMs + PRINT_TIMEOUT_MARGIN_MS)]
				: [],
	};
}

/**
 * What `codex exec resume <id>` prints, on stderr, when it has no rollout for the
 * thread it was asked to resume — an id Codex never minted (issue #865's assigned
 * id, issue #1266's run id) or a rollout since pruned. Observed verbatim:
 * `Error: thread/resume: thread/resume failed: no rollout found for thread id <id>
 * (code -32600)`, exit 1 in well under a second without reaching the model.
 */
const CODEX_NO_ROLLOUT = /no rollout found for thread id/i;

/**
 * Claude's twin of {@link CODEX_NO_ROLLOUT}: what `claude -p --resume <id>` prints
 * on stderr for a session it has never stored — most often an id SWARM assigned to
 * an agent it then never started (a delivery retry's re-merge pass, issue #1512).
 * Observed verbatim on 2.1.335: `No conversation found with session ID: <id>`, exit
 * 1 with no model turn; the terminal `result` record says only
 * `error_during_execution`, which is why the run headline read "no detail reported".
 */
const CLAUDE_NO_CONVERSATION = /No conversation found with session ID/i;

/** Each self-reporting CLI's refused-resume line, matched against its own stderr only. */
const REFUSED_RESUME: Partial<Record<AgentCli, RegExp>> = {
	codex: CODEX_NO_ROLLOUT,
	claude: CLAUDE_NO_CONVERSATION,
};

/**
 * Whether a run was a resume the CLI refused because it holds no such session —
 * the one failure {@link runAgentCli} answers by starting a fresh session rather
 * than reporting it. Only a genuine exit of its own counts: a timed-out or
 * aborted run stopped for SWARM's reasons, not the CLI's. The line is matched on
 * **stderr** alone, so an agent quoting it in its own transcript never triggers a
 * second run.
 */
function isRefusedResume(options: RunAgentCliOptions, result: AgentCliResult): boolean {
	const refusal = REFUSED_RESUME[result.cli];
	return (
		refusal !== undefined &&
		options.resumeSessionId !== undefined &&
		!result.timedOut &&
		!result.aborted &&
		options.signal?.aborted !== true &&
		result.exitCode !== 0 &&
		refusal.test(result.stderr)
	);
}

/**
 * Run an agent CLI to completion. A resume the CLI refused for want of the session
 * (Codex's "no rollout found", issue #1266; Claude's "No conversation found", issue
 * #1512) is retried once, in the same call, as a fresh session: the checkout and the
 * phase prompt are both still there, so a fresh turn is strictly better than a
 * failure that would be deferred into the same refusal again. The fresh run reports
 * the CLI's own session, which is what a later resume then uses.
 */
export async function runAgentCli(options: RunAgentCliOptions): Promise<AgentCliResult> {
	const result = await runAgentCliOnce(options);
	if (!isRefusedResume(options, result)) return result;
	logger.warn(
		`${options.cli} refused to resume a session it does not hold; starting a fresh session`,
		{
			...options.logContext,
			resumeSessionId: options.resumeSessionId,
		},
	);
	return runAgentCliOnce({ ...options, resumeSessionId: undefined });
}

/** The attachment of a run that asked for no MCP server. */
const NO_MCP_ATTACHMENT: McpAttachment = { args: [], env: {}, cleanup: async () => {} };

/**
 * One run, with its MCP server attached when it asked for one (issue #1394). A
 * CLI that cannot take the server is refused here, before any capability probe
 * or spawn — it must never run without it — and the attachment (claude's token
 * file) is undone however the run settles: a finished run, a failed one, or a
 * launch that never started. A run that asked for none goes straight to
 * {@link spawnAgentCli}, so it still reaches `spawn` synchronously.
 */
async function runAgentCliOnce(options: RunAgentCliOptions): Promise<AgentCliResult> {
	if (!options.mcpServer) return spawnAgentCli(options, NO_MCP_ATTACHMENT);
	const cli = AgentCliSchema.parse(options.cli);
	assertMcpServerAttachable(cli, options.mcpServer);
	const mcp = await prepareMcpAttachment(cli, options.mcpServer, options.cwd);
	try {
		return await spawnAgentCli(options, mcp);
	} finally {
		await mcp.cleanup();
	}
}

async function spawnAgentCli(
	options: RunAgentCliOptions,
	mcp: McpAttachment,
): Promise<AgentCliResult> {
	const cli = AgentCliSchema.parse(options.cli);
	const command = options.command ?? DEFAULT_COMMAND[cli];
	// Resolve the logical (model, reasoning) into the concrete `--model` value and
	// per-CLI reasoning args (claude `--effort`, codex `-c model_reasoning_effort`,
	// antigravity's combined variant string). Re-computed every run — including a
	// resume — so a continued session keeps its original effective model/reasoning.
	const launch = resolveModelLaunch(cli, options.model, options.reasoning);
	// The configured model was withdrawn by its provider and this run is on the
	// replacement (`RETIRED_ANTIGRAVITY_MODELS`, issue #892; `RETIRED_CODEX_MODELS`,
	// issue #893). Say so: the run is not on the model the config names, and the
	// config is what has to be fixed.
	if (launch.retiredModel) {
		logger.warn('configured model is retired; launching its replacement', {
			...options.logContext,
			cli,
			retiredModel: launch.retiredModel,
			model: launch.model,
		});
	}
	const modelArgs = launch.model ? ['--model', launch.model] : [];
	const resumeId = options.resumeSessionId;
	const { baseArgs, sessionArgs } = buildSessionArgs(cli, resumeId, options.sessionId);
	// The permission/sandbox answer for this run (issue #614) — the caller's own
	// policy if it has one, otherwise the deployment's `SWARM_AGENT_CONTAINMENT`.
	// Resolved once and used for a resume exactly as for a fresh run.
	const containment = resolveContainmentPlan({
		cli,
		mode: options.containment ?? resolveAgentContainment(),
		cwd: options.cwd,
	});
	if (containment.unavailableReason) {
		logger.warn('agent run is not contained', {
			...options.logContext,
			cli,
			requested: containment.requested,
			applied: containment.applied,
			reason: containment.unavailableReason,
		});
	}
	const printFlag = PRINT_FLAG[cli];
	// Antigravity's `agy --print` runs the agent from its own scratch dir
	// (`~/.gemini/antigravity-cli/scratch`), NOT the `cwd` we spawn it with —
	// confirmed live on agy v1.1.3 (issue #226). So, unlike claude/codex which do
	// inherit `cwd`, agy cannot see the task worktree unless it is granted access
	// explicitly: `--add-dir <cwd>` opens exactly the provisioned worktree. The
	// phase prompt (built by the caller) names that same absolute path and requires
	// all edits and the hand-off file be written there, so SWARM's delivery
	// validation finds the hand-off in the worktree it provisioned. Grouped with the
	// leading flags — never between `-p` and the prompt, the one position that is
	// load-bearing for agy (see SUBCOMMAND_ARGS/PRINT_FLAG above).
	const addDirArgs = cli === 'antigravity' ? ['--add-dir', options.cwd] : [];
	// agy is the one CLI whose flags have to be asked for rather than assumed (see
	// {@link resolveAntigravityArgs}); claude/codex are never probed, so their path
	// stays synchronous through to `spawn`.
	const { outputFormatArgs, printTimeoutArgs } =
		cli === 'antigravity'
			? await resolveAntigravityArgs(command, options.timeoutMs)
			: { outputFormatArgs: OUTPUT_FORMAT_ARGS[cli], printTimeoutArgs: [] };
	// Empty only for an agy that didn't advertise the flag — that run prints plain
	// text and keeps every pre-#465 behavior below.
	const agyStreams = cli === 'antigravity' && outputFormatArgs.length > 0;
	const args = [
		...baseArgs,
		...containment.args,
		...addDirArgs,
		...printTimeoutArgs,
		...modelArgs,
		...launch.providerArgs,
		...(options.providerArgs ?? []),
		// claude's `--mcp-config` is variadic (`<configs...>`), so it must be
		// followed by another flag — `outputFormatArgs` below is never empty for
		// claude — rather than by the prompt, which it would swallow as a second
		// config. Never between `-p` and the prompt either (PRINT_FLAG above).
		...mcp.args,
		...outputFormatArgs,
		...sessionArgs,
		...(printFlag ? [printFlag] : []),
		...(options.args ?? []),
	];
	const start = Date.now();

	// Antigravity has no flag to *assign* a conversation id, so a fresh run learns
	// its own only after the fact. The stream's `conversation_id` is the primary
	// source (see {@link resolveSessionId}); this snapshot backs the fallback for
	// the two cases that stream can't cover — an `agy` predating
	// `--output-format`, and a run killed before its opening event was captured
	// (precisely the rate-limited/timed-out runs resume exists for). Taken
	// synchronously immediately before spawn so the "after" diff in the close
	// handler attributes only this run's new conversation; it is a cheap local
	// `readdir`, so paying for it unconditionally is cheaper than being wrong. A
	// resume run reuses the existing conversation and creates no new file — its id
	// is `resumeId`, so we skip the snapshot entirely in that case.
	const antigravityBefore =
		cli === 'antigravity' && !resumeId ? snapshotConversationIds() : undefined;

	return new Promise<AgentCliResult>((resolve, reject) => {
		const child = spawn(command, args, {
			cwd: options.cwd,
			env: childEnv(options.env, mcp.env),
			stdio: ['ignore', 'pipe', 'pipe'],
		});

		const stdout = cappedBuffer(options.maxOutputBytes);
		const stderr = cappedBuffer(options.maxOutputBytes);
		// Retains the tail of stdout so a trailing usage summary survives even when
		// the head-capped `stdout` buffer truncates (see {@link tailBuffer}).
		const stdoutTail = tailBuffer(options.maxOutputBytes);
		// A structured CLI's stdout is NDJSON protocol, not text: it is decoded into
		// readable lines as it streams (issue #356), kept separately from the raw
		// capture above so the run's stored log never contains protocol records —
		// and so a raw stream flooding its cap doesn't drag the far smaller readable
		// transcript down with it. Each protocol gets its own decoder: the flag name
		// is shared but the event shapes are not (ai/RULES.md §6). Codex has no
		// decoder — its readable text is extracted after the fact by `./usage.js`.
		const streamNormalizer =
			cli === 'claude'
				? createClaudeStreamNormalizer()
				: agyStreams
					? createAntigravityStreamNormalizer()
					: undefined;
		const display = cappedBuffer(options.maxOutputBytes);
		let timedOut = false;
		let aborted = false;
		let killRequested = false;
		let settled = false;
		let timeoutTimer: NodeJS.Timeout | undefined;
		let graceTimer: NodeJS.Timeout | undefined;

		// The session id of a CLI that mints its own, taken off the live line stream
		// rather than out of either capture buffer. `codex` and `agy` announce it in
		// their *first* event, while the head buffer latches once a chatty run floods
		// `maxOutputBytes` and the rolling tail keeps only the last bytes — so on a
		// truncated run the two windows never overlap and the opening event falls
		// between them, losing the run's resume handle. The live line callback below
		// sees every line exactly once, whichever buffer later truncates. It costs one
		// `JSON.parse` per line only until the id is found, which is the first line on
		// both CLIs; `claude` never matches and is answered from its assigned id.
		let streamedSessionId: string | undefined;

		/**
		 * One-shot sniff of the raw protocol line, read before the normalizer
		 * translates it — the readable transcript no longer carries the id.
		 */
		const sniffSessionId = (raw: string): void => {
			if (streamedSessionId === undefined) streamedSessionId = sessionIdFromLine(cli, raw);
		};

		const forwardStdout = lineForwarder((raw) => {
			sniffSessionId(raw);
			for (const line of streamNormalizer ? streamNormalizer.translate(raw) : [raw]) {
				if (streamNormalizer) display.add(`${line}\n`);
				if (options.logLines) logger.debug('agent stdout', { cli, line });
				options.onStdout?.(line);
			}
		});
		// The CLI's own "I cut this turn short" notice (issue #1000), latched off the
		// live stderr lines for the same reason the session id is latched off stdout's:
		// a chatty run's head buffer stops growing long before a notice written at the
		// very end of the run. First one wins — the cause is the first cap that fired.
		let cliSelfTimeout: string | undefined;

		const forwardStderr = lineForwarder((line) => {
			if (cliSelfTimeout === undefined) cliSelfTimeout = selfTimeoutFromLine(cli, line);
			if (options.logLines) logger.debug('agent stderr', { cli, line });
			options.onStderr?.(line);
		});

		child.stdout?.setEncoding('utf8');
		child.stderr?.setEncoding('utf8');
		child.stdout?.on('data', (chunk: string) => {
			stdout.add(chunk);
			stdoutTail.add(chunk);
			forwardStdout.push(chunk);
		});
		child.stderr?.on('data', (chunk: string) => {
			stderr.add(chunk);
			forwardStderr.push(chunk);
		});

		// SIGTERM first, then SIGKILL after a grace period if it's ignored. Guarded
		// so a timeout racing with an abort only schedules one escalation.
		const killChild = (): void => {
			if (killRequested) return;
			killRequested = true;
			child.kill('SIGTERM');
			graceTimer = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
		};

		if (options.timeoutMs !== undefined) {
			timeoutTimer = setTimeout(() => {
				timedOut = true;
				killChild();
			}, options.timeoutMs);
		}

		const onAbort = (): void => {
			aborted = true;
			killChild();
		};
		if (options.signal) {
			if (options.signal.aborted) onAbort();
			else options.signal.addEventListener('abort', onAbort, { once: true });
		}

		const cleanup = (): void => {
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (graceTimer) clearTimeout(graceTimer);
			options.signal?.removeEventListener('abort', onAbort);
		};

		child.on('error', (err) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(new Error(`Failed to launch ${cli} ("${command}"): ${err.message}`));
		});

		child.on('close', (code, signal) => {
			if (settled) return;
			settled = true;
			cleanup();
			forwardStdout.flush();
			forwardStderr.flush();
			// A CLI reports token usage at the very END of its output. When a chatty
			// run floods the head-capped `stdout` buffer, that trailing summary is
			// dropped from `stdout.text` — but the rolling `stdoutTail` still holds
			// it, so parse usage from the tail in that case (a big test suite exiting
			// 0 would otherwise lose its usage). `stdoutTail.text` is the last
			// `maxOutputBytes`, so it starts mid-line/mid-JSON; for codex (and a
			// plain-text agy) only usage is trusted from it and the log stays the
			// (truncated) head text, while a decoded run's log comes from the
			// normalizer either way (see {@link resolveLogText}). A non-truncated run
			// parses the full text.
			const captured = stdout.truncated ? stdoutTail.text : stdout.text;
			const parsed = parseAgentOutput(cli, captured);
			// Resolve the resumable session id per CLI. All three emit it in their
			// output (`parsed.sessionId`) when running structured; claude also falls
			// back to the id SWARM assigned/resumed with, in case an older build omits
			// it, and antigravity falls back to its conversation-store diff — or, on a
			// resume run, keeps the id we resumed with.
			const sessionId = resolveSessionId(parsed.sessionId);
			const result: AgentCliResult = {
				cli,
				exitCode: code,
				signal,
				stdout: resolveLogText(parsed.logText),
				stderr: stderr.text,
				...(cli === 'codex' ? { rawStdout: stdout.text } : {}),
				durationMs: Date.now() - start,
				timedOut,
				aborted,
				// A decoded run's visible log is the transcript, so its truncation —
				// not the raw protocol stream's — is what a reader lost.
				outputTruncated:
					(streamNormalizer ? display.truncated : stdout.truncated) || stderr.truncated,
				usage: parsed.usage,
				sessionId,
				...(cli === 'claude' ? { rateLimitResetAt: findClaudeRateLimitReset(captured) } : {}),
				...(cli === 'claude' && parsed.claudeFailure
					? { claudeFailure: parsed.claudeFailure }
					: {}),
				...(cli === 'antigravity' && parsed.antigravityFailure
					? { antigravityFailure: parsed.antigravityFailure }
					: {}),
				...(cli === 'codex' && parsed.codexFailure ? { codexFailure: parsed.codexFailure } : {}),
				// `forwardStderr.flush()` above has already run, so a notice written
				// without a trailing newline is latched by the time this is read.
				...(cliSelfTimeout ? { cliSelfTimeout } : {}),
			};
			logger.debug('agent run finished', {
				...options.logContext,
				cli,
				exitCode: result.exitCode,
				signal: result.signal,
				durationMs: result.durationMs,
				timedOut,
				cliSelfTimeout,
				aborted,
				outputTruncated: result.outputTruncated,
				sessionId,
			});
			resolve(result);
		});

		/**
		 * The human-readable text to store as this run's log. A decoded run never
		 * falls back to its raw stdout — that is NDJSON protocol — so it keeps the
		 * decoded transcript when the terminal record carried no final text (a
		 * killed or errored run). Codex, and an `agy` too old to stream, keep
		 * today's behavior: a truncated head stays the log, since their tail-parsed
		 * text is partial.
		 */
		function resolveLogText(logText: string | undefined): string {
			if (streamNormalizer) return logText ?? display.text;
			return stdout.truncated ? stdout.text : (logText ?? stdout.text);
		}

		/**
		 * Per-CLI resolution of the id to resume this run with (see close handler).
		 * The captured output is asked first so a resume run's re-emitted id still
		 * wins and nothing about the non-truncated path changes;
		 * {@link streamedSessionId} — the live sniff — backs it for the two
		 * self-minting CLIs, whose opening event a truncated run's buffers drop.
		 */
		function resolveSessionId(parsedSessionId?: string): string | undefined {
			if (cli === 'claude') return parsedSessionId ?? resumeId ?? options.sessionId;
			if (cli === 'antigravity') {
				if (resumeId) return resumeId;
				// The stream's own `conversation_id` first, from the capture or from the
				// live sniff; the store diff only when neither saw one — an `agy`
				// predating `--output-format`, or a run killed before its opening event
				// reached us.
				return (
					parsedSessionId ??
					streamedSessionId ??
					(antigravityBefore ? detectNewConversationId(antigravityBefore) : undefined)
				);
			}
			// codex: `thread.started` re-emits the same id on resume, so the parsed
			// value already reflects a resumed session; the sniffed id covers a run
			// whose flood pushed that event out of both buffers, and resumeId a run
			// that never emitted it at all.
			return parsedSessionId ?? streamedSessionId ?? resumeId;
		}
	});
}
