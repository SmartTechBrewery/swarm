/**
 * Resources an agent run creates **outside** its worktree, and their release
 * (issue #1484).
 *
 * An agent can start things a worktree removal never reaches — the motivating
 * case is a test database a project's `npm run test:db:up` brings up through
 * `docker compose`, whose containers and networks are not child processes of the
 * agent and outlive both the run and the checkout. Left alone they accumulate on
 * the worker machine until the container engine runs out of address pools.
 *
 * SWARM stays project-agnostic about *what* those resources are. It contributes
 * two things only:
 *
 * - **A deterministic name** ({@link taskResourceName}), exported to every agent
 *   run as {@link TASK_RESOURCE_NAME_ENV}. It is derived from the project and the
 *   task alone, so the project's own scripts can name what they create after it
 *   (`COMPOSE_PROJECT_NAME=${SWARM_RESOURCE_NAME:-…}`), and a cleanup run long
 *   after the agent — by a sweep on a restarted worker — finds the same resources
 *   without relying on the agent's own choices.
 * - **The project's declared cleanup command**
 *   (`repositories[].worktreeCleanupCommand`), run by
 *   {@link runWorktreeCleanupCommand} with the worktree as `cwd` and that name in
 *   its environment. `GitWorktreeManager` (`../worker/git-worktree-manager.ts`)
 *   calls it when a run's checkout is preserved (a deferred, timed-out or cancelled
 *   run) and before any checkout is removed (a finished run, a reclaim, a retention
 *   or abandoned sweep, a discard), so a run that ends however it ends — and a
 *   checkout left by a crash — is released at the latest when it is cleaned up.
 *
 * The command is best-effort by contract: it is bounded by
 * {@link WORKTREE_CLEANUP_TIMEOUT_MS}, its failure or timeout is logged, and
 * {@link runWorktreeCleanupCommand} never throws — a resource the project could
 * not release must never fail the phase, its delivery or the worktree removal.
 */

import { spawn } from 'node:child_process';
import { describeError } from '../lib/errors.js';
import { logger } from '../lib/logger.js';

/** The env var carrying {@link taskResourceName} into an agent run and its cleanup command. */
export const TASK_RESOURCE_NAME_ENV = 'SWARM_RESOURCE_NAME';

/**
 * The longest a cleanup command may run before it is killed. Generous for what it
 * is meant for (tearing down a compose project takes seconds), because a slow
 * engine under load is the case the command exists for — and still short enough
 * that a hanging command delays the phase's settle only by this much.
 */
export const WORKTREE_CLEANUP_TIMEOUT_MS = 2 * 60_000;

/** How long a timed-out command's process group gets after SIGTERM before SIGKILL. */
const KILL_GRACE_MS = 5_000;

/** How much of the command's combined output is kept for the log line. */
const OUTPUT_TAIL_BYTES = 2_000;

/**
 * Lower-case a fragment and reduce it to the characters every likely consumer
 * accepts — a compose project name allows only `[a-z0-9_-]`, and so does nearly
 * every other resource namespace a project might map this onto.
 */
function nameFragment(value: string): string {
	return value
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, '-')
		.replace(/-{2,}/g, '-')
		.replace(/^-+|-+$/g, '');
}

/**
 * The per-task resource name: `swarm-<project id>-<task id>`, lower-cased and
 * restricted to `[a-z0-9_-]` — e.g. `swarm-under-control-platform-2627`, or
 * `swarm-acme-vt-1538` for a Jira-keyed task.
 *
 * Deterministic from the project and the task alone, never from the run: every
 * phase of a task — and a cleanup run by a later sweep — must arrive at the same
 * name. The project id is part of it because two projects on one worker can have
 * a task with the same id.
 */
export function taskResourceName(projectId: string, taskId: string): string {
	return ['swarm', nameFragment(projectId), nameFragment(taskId)].filter(Boolean).join('-');
}

/** The env SWARM adds for an agent run (and its cleanup command) on `taskId`. */
export function taskResourceEnv(project: { id: string }, taskId: string): Record<string, string> {
	return { [TASK_RESOURCE_NAME_ENV]: taskResourceName(project.id, taskId) };
}

/** What a cleanup run came to — returned for tests and callers that want to log more. */
export type WorktreeCleanupOutcome = 'skipped' | 'succeeded' | 'failed' | 'timed-out';

export interface RunWorktreeCleanupCommandOptions {
	/** The project's declared command; blank or absent is a no-op. */
	command: string | undefined;
	/** The project the task belongs to — only its id is read, for the resource name. */
	project: { id: string };
	taskId: string;
	/** The worktree the command runs in (its `cwd`). */
	cwd: string;
	/** Why the command runs now — logged so a release is attributable to its trigger. */
	reason: string;
	/** Override of {@link WORKTREE_CLEANUP_TIMEOUT_MS}, for tests. */
	timeoutMs?: number;
}

/**
 * Run the project's cleanup command for one task worktree, bounded in time.
 * **Never throws** and never rejects: every failure — a non-zero exit, a spawn
 * error, a timeout — is logged at `warn` with the tail of the command's output and
 * reported as the outcome.
 *
 * The command runs through the shell with the worktree as `cwd` and the worker's
 * own environment plus {@link taskResourceEnv} — deliberately *not* the agent's
 * persona token, which releasing local resources has no use for. It is started in
 * its own process group so a timeout kills whatever it spawned (`docker compose`
 * and the like), not just the shell.
 */
export async function runWorktreeCleanupCommand(
	options: RunWorktreeCleanupCommandOptions,
): Promise<WorktreeCleanupOutcome> {
	const command = options.command?.trim();
	if (!command) return 'skipped';
	const { project, taskId, cwd, reason } = options;
	const timeoutMs = options.timeoutMs ?? WORKTREE_CLEANUP_TIMEOUT_MS;
	const env = taskResourceEnv(project, taskId);
	const logFields = {
		projectId: project.id,
		taskId,
		cwd,
		reason,
		command,
		resourceName: env[TASK_RESOURCE_NAME_ENV],
	};
	const startedAt = Date.now();

	return new Promise<WorktreeCleanupOutcome>((resolvePromise) => {
		let output = '';
		let settled = false;
		let timedOut = false;
		const append = (chunk: Buffer) => {
			output = (output + chunk.toString('utf8')).slice(-OUTPUT_TAIL_BYTES);
		};
		const finish = (outcome: WorktreeCleanupOutcome, detail: Record<string, unknown> = {}) => {
			if (settled) return;
			settled = true;
			// The SIGKILL follow-up of a timeout is left scheduled on purpose: settling
			// early is what bounds the wait, the escalation is what ends the group.
			clearTimeout(timer);
			const fields = { ...logFields, durationMs: Date.now() - startedAt, ...detail };
			if (outcome === 'succeeded') logger.info('Worktree cleanup command finished', fields);
			else
				logger.warn(
					outcome === 'timed-out'
						? 'Worktree cleanup command timed out and was killed — continuing without it'
						: 'Worktree cleanup command failed — continuing without it',
					{ ...fields, output: output.trim() || undefined },
				);
			resolvePromise(outcome);
		};

		let child: ReturnType<typeof spawn>;
		try {
			child = spawn(command, {
				cwd,
				env: { ...process.env, ...env },
				shell: true,
				detached: process.platform !== 'win32',
				stdio: ['ignore', 'pipe', 'pipe'],
			});
		} catch (error) {
			// `finish` reads `timer`; nothing is scheduled yet, so settle directly.
			settled = true;
			logger.warn('Worktree cleanup command could not be started — continuing without it', {
				...logFields,
				error: describeError(error),
			});
			resolvePromise('failed');
			return;
		}

		const killGroup = (signal: NodeJS.Signals) => {
			try {
				if (child.pid !== undefined && process.platform !== 'win32')
					process.kill(-child.pid, signal);
				else child.kill(signal);
			} catch {
				// Already gone.
			}
		};

		const timer = setTimeout(() => {
			timedOut = true;
			killGroup('SIGTERM');
			setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS).unref();
			// Settle now rather than on `close`: a descendant that ignores SIGTERM can
			// hold the pipes open for the whole grace, and the bound is the point.
			finish('timed-out', { timeoutMs });
		}, timeoutMs);

		child.stdout?.on('data', append);
		child.stderr?.on('data', append);
		child.on('error', (error) => finish('failed', { error: describeError(error) }));
		child.on('close', (exitCode, signal) => {
			if (timedOut) return;
			if (exitCode === 0) finish('succeeded');
			else finish('failed', { exitCode, signal: signal ?? undefined });
		});
	});
}
