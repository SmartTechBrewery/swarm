import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/lib/logger.js';
import {
	runWorktreeCleanupCommand,
	TASK_RESOURCE_NAME_ENV,
	taskResourceEnv,
	taskResourceName,
} from '@/worktree/task-resources.js';

describe('taskResourceName', () => {
	it('is derived from the project and the task alone, in [a-z0-9_-]', () => {
		expect(taskResourceName('under-control-platform', '2627')).toBe(
			'swarm-under-control-platform-2627',
		);
		expect(taskResourceName('Acme Corp', 'VT-1538')).toBe('swarm-acme-corp-vt-1538');
		expect(taskResourceName('a//b', '..42..')).toBe('swarm-a-b-42');
	});

	it('is exported to an agent run as SWARM_RESOURCE_NAME', () => {
		expect(TASK_RESOURCE_NAME_ENV).toBe('SWARM_RESOURCE_NAME');
		expect(taskResourceEnv({ id: 'swarm' }, '1484')).toEqual({
			SWARM_RESOURCE_NAME: 'swarm-swarm-1484',
		});
	});
});

describe('runWorktreeCleanupCommand', () => {
	let cwd: string;
	let warn: ReturnType<typeof vi.spyOn>;

	beforeEach(() => {
		cwd = mkdtempSync(join(tmpdir(), 'swarm-task-resources-'));
		warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
		vi.spyOn(logger, 'info').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(cwd, { recursive: true, force: true });
	});

	const run = (command: string | undefined, timeoutMs?: number) =>
		runWorktreeCleanupCommand({
			command,
			project: { id: 'acme' },
			taskId: '42',
			cwd,
			reason: 'test',
			timeoutMs,
		});

	it('skips a blank or absent command without spawning anything', async () => {
		await expect(run(undefined)).resolves.toBe('skipped');
		await expect(run('   ')).resolves.toBe('skipped');
	});

	it('runs in the worktree with the task resource name in its environment', async () => {
		await expect(run('printf "%s" "$SWARM_RESOURCE_NAME" > marker')).resolves.toBe('succeeded');
		expect(readFileSync(join(cwd, 'marker'), 'utf8')).toBe('swarm-acme-42');
	});

	it('logs a failing command with its output and never throws', async () => {
		await expect(run('echo boom >&2; exit 3')).resolves.toBe('failed');
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining('failed'),
			expect.objectContaining({ exitCode: 3, output: 'boom', taskId: '42' }),
		);
	});

	it('kills a hanging command at its bound and reports a timeout', async () => {
		const startedAt = Date.now();
		await expect(run('sleep 30', 200)).resolves.toBe('timed-out');
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(warn).toHaveBeenCalledWith(
			expect.stringContaining('timed out'),
			expect.objectContaining({ timeoutMs: 200 }),
		);
	});
});
