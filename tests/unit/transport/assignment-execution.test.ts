import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentCliResult, runAgentCli } from '@/harness/agent-cli.js';
import { AgentRunError, agentRunError } from '@/harness/agent-failure.js';
import type { SCMProviderManifest } from '@/integrations/scm/manifest.js';
import {
	_resetSCMProviderRegistryForTesting,
	registerSCMProvider,
} from '@/integrations/scm/registry.js';
import { ProviderUnavailableError } from '@/lib/provider-errors.js';
import type { Checkpoint } from '@/pipeline/checkpoint.js';
import { DependencyBlockedError } from '@/pipeline/dependency-guard.js';
import { cleanupUnlessPreserved } from '@/pipeline/resume.js';
import type { ScmDeliveryProvider } from '@/scm/delivery.js';
import { DeliveryDeferredError } from '@/scm/delivery.js';
import { buildTaskAssignment } from '@/transport/assignment.js';
import {
	cancelAssignment,
	classifyDeferrable,
	createAssignmentRunAgent,
	deferrableOrFailedResult,
	fromAssignedWorkItem,
	handleTaskCancel,
	runAssignmentDbFree,
	SUPPORTED_DB_FREE_PHASES,
	succeededResult,
} from '@/transport/assignment-execution.js';
import type { FetchLike } from '@/transport/delivery-client.js';
import { TRANSPORT_PROTOCOL_VERSION } from '@/transport/protocol.js';
import type { AssignmentSink } from '@/transport/worker-client.js';
import { ALL_TRIGGER_PHASES } from '@/triggers/types.js';
import type { AssignedPhaseInputs, PhaseRunResult } from '@/worker/consumer.js';
import type { GitWorktreeManager } from '@/worker/git-worktree-manager.js';
import {
	BranchSyncUnavailableError,
	BranchUnavailableError,
	CommitUnavailableError,
} from '@/worktree/commit-availability.js';
import { OwnRunLeaseHeldError } from '@/worktree/host-local-runtime.js';
import { BlockedRecoveryError } from '@/worktree/reclaim.js';
import {
	createMockPullRequestContext,
	createMockPullRequestReview,
	createMockTaskAssignmentInput,
	createMockWorkItem,
} from '../../helpers/factories.js';

/** The operator credential the assignment factory puts on every built frame. */
const OPERATOR_CREDENTIAL = 'operator-credential';
const CONTROL_PLANE = 'https://swarm.example';
const WORKER_CREDENTIAL = 'raw-worker-credential-secret';
/** The project id `createMockProjectConfig` carries — every delivery call is scoped to it. */
const PROJECT_ID = 'swarm';

const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };

function agentResult(overrides: Partial<AgentCliResult> = {}): AgentCliResult {
	return {
		cli: 'claude',
		exitCode: 0,
		signal: null,
		stdout: '',
		stderr: '',
		durationMs: 100,
		timedOut: false,
		aborted: false,
		outputTruncated: false,
		...overrides,
	};
}

function recordingSink(): AssignmentSink & { sent: Array<Record<string, unknown>> } {
	const sent: Array<Record<string, unknown>> = [];
	return {
		sent,
		send(frame) {
			sent.push(frame as unknown as Record<string, unknown>);
		},
	};
}

/** A `respond-to-ci` assignment carrying the PR coordinates the phase needs. */
function ciAssignment(overrides: Parameters<typeof createMockTaskAssignmentInput>[0] = {}) {
	return buildTaskAssignment(
		createMockTaskAssignmentInput({
			phase: 'respond-to-ci',
			workItem: undefined,
			pr: { prNumber: '99', prBranch: 'issue-17', headSha: 'deadbeef' },
			...overrides,
		}),
	);
}

/** A stub delivery so no real GitHub client is constructed. */
function stubDelivery(): ScmDeliveryProvider {
	return {
		commitIdentity: { name: 'op', email: 'op@users.noreply.github.com' },
		findPullRequest: vi.fn(async () => undefined),
		createPullRequest: vi.fn(async () => ({ number: 1, url: 'u' })),
		pushBranch: vi.fn(async () => {}),
		submitReview: vi.fn(async () => 1),
		readPullRequestContext: vi.fn(async () => createMockPullRequestContext()),
		readReview: vi.fn(async () => createMockPullRequestReview()),
		postComment: vi.fn(async () => 1),
	};
}

/** Default deps: a phase runner that streams one line via the base runner, plus a stub delivery. */
function depsWith(
	runPhase: (inputs: AssignedPhaseInputs) => Promise<PhaseRunResult>,
	buildDelivery: (repo: string, token: string) => Promise<ScmDeliveryProvider> = async () =>
		stubDelivery(),
	fetchImpl?: FetchLike,
) {
	return {
		runPhase,
		buildDelivery,
		fetchImpl,
		baseRunAgent: vi.fn(async (options: { onStdout?: (l: string) => void }) => {
			options.onStdout?.('working…');
			return agentResult();
		}) as never,
		logger: silentLogger,
	};
}

/** The transport coordinates every run needs — the operator credential rides the frame. */
/** A resumable session id — UUID-shaped for every CLI (`RecoveryIntentSchema`). */
const SESSION_UUID = '11111111-1111-4111-8111-111111111111';

/** The default daemon shape: one checkout whose `origin` could not be read. */
const REPO_ROOT = '/worker-local/swarm';

const RUN_OPTIONS = {
	checkouts: [{ repoRoot: REPO_ROOT }],
	controlPlaneUrl: CONTROL_PLANE,
	workerCredential: WORKER_CREDENTIAL,
} as const;

function jsonResponse(status: number, body: unknown): Awaited<ReturnType<FetchLike>> {
	return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/**
 * Deps with no `buildDelivery` override, so the operator delivery resolves the way
 * production does — through the SCM registry.
 */
function depsWithoutDeliveryOverride(
	runPhase: (inputs: AssignedPhaseInputs) => Promise<PhaseRunResult>,
) {
	return {
		runPhase,
		baseRunAgent: vi.fn(async () => agentResult()) as never,
		logger: silentLogger,
	};
}

/** What an involuntarily stopped implementation run left behind on the worker's disk. */
const CHECKPOINT: Checkpoint = {
	phase: 'implementation',
	completed: ['Wrote the schema and its tests'],
	remaining: ['Update the docs', 'Run the focused tests'],
	decisions: [],
	workingTree: { modified: ['src/config/schema.ts'], added: [], deleted: [] },
};

describe('runAssignmentDbFree', () => {
	// This file never imports the integrations entrypoint, so the registry starts
	// empty and only the tests below that register a manifest see one.
	beforeEach(_resetSCMProviderRegistryForTesting);

	it('acks, reports running, streams output, and settles succeeded for a source-only phase', async () => {
		const sink = recordingSink();
		const buildDelivery = vi.fn(async () => stubDelivery());
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => ({
			agent: await inputs.runAgent({ cli: 'claude', args: [], cwd: '/tmp' }),
		}));
		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase, buildDelivery),
		});

		const types = sink.sent.map((f) => f.type);
		expect(types[0]).toBe('task-assignment-ack');
		expect(sink.sent[0]).toMatchObject({ duplicate: false });
		expect(types).toContain('task-progress');
		expect(types).toContain('stream-log');
		expect(sink.sent.at(-1)).toMatchObject({
			type: 'task-execution-result',
			status: 'succeeded',
			phase: 'respond-to-ci',
		});
		// Delivery was built from the reconstructed project's repo + the operator
		// credential the *frame* carried (issue #765) — never a worker-local env var.
		expect(buildDelivery).toHaveBeenCalledWith('SmartTechBrewery/swarm', OPERATOR_CREDENTIAL);
		// The phase received the injected operator delivery + agent token, and no
		// PM provider — a source-only phase writes to no board.
		const inputs = runPhase.mock.calls[0][0];
		expect(inputs.agentToken).toBe(OPERATOR_CREDENTIAL);
		expect(inputs.delivery).toBeDefined();
		expect(inputs.pm).toBeUndefined();
	});

	it('defaults its operator delivery to the registered SCM provider (issue #462)', async () => {
		const operator = stubDelivery();
		const operatorDeliveryProvider = vi.fn(async () => operator);
		registerSCMProvider({
			id: 'github',
			label: 'GitHub',
			category: 'scm',
			webhookRoute: '/github/webhook',
			credentialRoles: [
				{ role: 'reviewer', envVarKey: 'GITHUB_TOKEN_REVIEWER' },
				{ role: 'webhookSecret', envVarKey: 'GITHUB_WEBHOOK_SECRET' },
			],
			provider: { type: 'github', category: 'scm', operatorDeliveryProvider },
		} as unknown as SCMProviderManifest);
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWithoutDeliveryOverride(runPhase),
		});

		// Resolved through the registry rather than by importing the GitHub
		// operator-delivery builder, and handed the neutral `owner/repo` plus the
		// operator's own credential.
		expect(operatorDeliveryProvider).toHaveBeenCalledWith(
			'SmartTechBrewery/swarm',
			OPERATOR_CREDENTIAL,
		);
		expect(runPhase.mock.calls[0][0].delivery).toBe(operator);
		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', phase: 'respond-to-ci' });
	});

	it('settles failed, not crashes, when no runtime-ready SCM provider is registered', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult() }));

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWithoutDeliveryOverride(runPhase),
		});

		// `runAssignmentDbFree` never throws — an unloaded entrypoint is reported as a
		// terminal frame naming the wiring problem, and the phase never runs.
		expect(runPhase).not.toHaveBeenCalled();
		expect(sink.sent.at(-1)).toMatchObject({ type: 'task-execution-result', status: 'failed' });
		expect(String((sink.sent.at(-1) as Record<string, unknown>).error)).toMatch(
			/Cannot resolve the SCM provider for project/i,
		);
	});

	// Issue #765's version skew case: a router that predates the field pushes a frame
	// with no credential at all. The run cannot proceed, but it must still *settle* —
	// every settlement on this path is a frame, and a throw here would leave the
	// dispatch on the control plane's back-channel timer.
	it('settles failed when the assignment carries no operator credential', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult() }));
		const { operatorCredential: _dropped, ...withoutCredential } = ciAssignment();

		await runAssignmentDbFree(withoutCredential, sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase),
		});

		expect(runPhase).not.toHaveBeenCalled();
		expect(sink.sent.at(-1)).toMatchObject({ type: 'task-execution-result', status: 'failed' });
		expect(String((sink.sent.at(-1) as Record<string, unknown>).error)).toMatch(
			/carried no operator SCM credential/,
		);
	});

	// Issue #1395: Resolve problem delivers nothing, so it runs with no operator SCM
	// credential (and resolves no delivery provider) — but never without the run-bound
	// MCP credential it works through.
	describe('a Resolve problem assignment', () => {
		function resolveProblemAssignment(swarmMcp?: { url?: string; token: string }) {
			return buildTaskAssignment(
				createMockTaskAssignmentInput({
					phase: 'resolve-problem',
					workItem: undefined,
					systemPrompt: 'Resolve run failed-run.',
					operatorCredential: undefined,
					swarmMcp,
				}),
			);
		}

		it('runs with the composed prompt and the MCP credential, and needs no operator credential', async () => {
			const sink = recordingSink();
			const buildDelivery = vi.fn(async () => stubDelivery());
			const report = { outcome: 'resolved' as const, bugReportId: 'r', actions: [], summary: 's' };
			const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({
				agent: agentResult(),
				resolveProblem: report,
			}));

			await runAssignmentDbFree(resolveProblemAssignment({ token: 'run-bound' }), sink, {
				...RUN_OPTIONS,
				deps: depsWith(runPhase, buildDelivery),
			});

			expect(buildDelivery).not.toHaveBeenCalled();
			const inputs = runPhase.mock.calls[0][0];
			expect(inputs.systemPrompt).toBe('Resolve run failed-run.');
			// No URL on the frame: the endpoint is addressed on this worker's own control plane.
			expect(inputs.swarmMcp).toEqual({
				url: `${CONTROL_PLANE.replace(/\/+$/, '')}/operator/mcp`,
				token: 'run-bound',
			});
			expect(inputs.delivery).toBeUndefined();
			expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', resolveProblem: report });
		});

		it('settles failed, running nothing, without the MCP credential', async () => {
			const sink = recordingSink();
			const runPhase = vi.fn(async () => ({ agent: agentResult() }));

			await runAssignmentDbFree(resolveProblemAssignment(), sink, {
				...RUN_OPTIONS,
				deps: depsWith(runPhase),
			});

			expect(runPhase).not.toHaveBeenCalled();
			expect(sink.sent.at(-1)).toMatchObject({ status: 'failed' });
			expect(String((sink.sent.at(-1) as Record<string, unknown>).error)).toMatch(
				/no SWARM operator MCP credential/,
			);
		});
	});

	// The *invalid* half of the same criterion: a stored credential that no longer
	// authenticates. The provider's own message names neither the machine nor the
	// provider ("Could not resolve GitHub identity for the operator token"), so the
	// seam that knows it is a stored per-worker credential re-frames it.
	it('names the SCM provider when the stored operator credential does not authenticate', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult() }));
		// Driven through the registry rather than the `buildDelivery` override, because
		// the re-framing wraps the *production* path — the one that knows which provider
		// rejected.
		registerSCMProvider({
			id: 'github',
			label: 'GitHub',
			category: 'scm',
			webhookRoute: '/github/webhook',
			credentialRoles: [
				{ role: 'reviewer', envVarKey: 'GITHUB_TOKEN_REVIEWER' },
				{ role: 'webhookSecret', envVarKey: 'GITHUB_WEBHOOK_SECRET' },
			],
			provider: {
				type: 'github',
				category: 'scm',
				operatorDeliveryProvider: vi.fn(async () => {
					throw new Error('Could not resolve GitHub identity for the operator token');
				}),
			},
		} as unknown as SCMProviderManifest);

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWithoutDeliveryOverride(runPhase),
		});

		expect(runPhase).not.toHaveBeenCalled();
		const error = String((sink.sent.at(-1) as Record<string, unknown>).error);
		expect(sink.sent.at(-1)).toMatchObject({ type: 'task-execution-result', status: 'failed' });
		expect(error).toMatch(/stored operator credential for provider 'github' did not authenticate/);
		// The provider's own wording is kept as the cause rather than swallowed.
		expect(error).toMatch(/Could not resolve GitHub identity/);
	});

	// Identity resolution is a live API call, so a retryable stop can surface at the
	// same seam. Re-framing that one as "your credential is bad" would turn a deferral
	// into a terminal failure.
	it('leaves a deferrable failure from the same seam classified as a deferral', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult() }));
		registerSCMProvider({
			id: 'github',
			label: 'GitHub',
			category: 'scm',
			webhookRoute: '/github/webhook',
			credentialRoles: [
				{ role: 'reviewer', envVarKey: 'GITHUB_TOKEN_REVIEWER' },
				{ role: 'webhookSecret', envVarKey: 'GITHUB_WEBHOOK_SECRET' },
			],
			provider: {
				type: 'github',
				category: 'scm',
				operatorDeliveryProvider: vi.fn(async () => {
					throw new AgentRunError('secondary rate limit', { kind: 'rate-limit' });
				}),
			},
		} as unknown as SCMProviderManifest);

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWithoutDeliveryOverride(runPhase),
		});

		expect(sink.sent.at(-1)).toMatchObject({
			type: 'task-execution-result',
			status: 'deferred',
			failureKind: 'rate-limit',
		});
	});

	it('injects the operator delivery into resolve-conflicts too', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));
		const assignment = buildTaskAssignment(
			createMockTaskAssignmentInput({
				phase: 'resolve-conflicts',
				workItem: undefined,
				pr: {
					prNumber: '99',
					prBranch: 'issue-17',
					headSha: 'deadbeef',
					baseBranch: 'main',
					baseSha: 'cafe',
				},
			}),
		);
		await runAssignmentDbFree(assignment, sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', phase: 'resolve-conflicts' });
		expect(runPhase.mock.calls[0][0].delivery).toBeDefined();
	});

	it('supports every pipeline phase, so the gate excludes none of them (issue #536)', () => {
		// The gate itself stays as the worker-side backstop — a daemon predating #536
		// declares only five phases — but nothing is carved out of it any more.
		expect([...SUPPORTED_DB_FREE_PHASES].sort()).toEqual([...ALL_TRIGGER_PHASES].sort());
	});

	it('still fails a phase outside the gate cleanly, before building any delivery', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn();
		const buildDelivery = vi.fn(async () => stubDelivery());
		// No real phase is excluded now, so drive the backstop with a synthetic phase
		// value: it must answer with a frame rather than crashing on a DB/Redis access.
		const assignment = {
			...ciAssignment(),
			phase: 'not-a-phase' as never,
		};
		await runAssignmentDbFree(assignment, sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase as never, buildDelivery),
		});

		expect(runPhase).not.toHaveBeenCalled();
		// The gate fails before any delivery is built (no GitHub client, no DB).
		expect(buildDelivery).not.toHaveBeenCalled();
		expect(sink.sent.at(-1)).toMatchObject({ type: 'task-execution-result', status: 'failed' });
		expect(String((sink.sent.at(-1) as Record<string, unknown>).error)).toMatch(
			/phase not-a-phase is not yet runnable on a DB-free worker/i,
		);
	});

	it('refuses an assignment for a repository it holds no checkout of (issues #688, #1058)', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn();
		const buildDelivery = vi.fn(async () => stubDelivery());

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			// This daemon's checkouts are of other repositories than the assigned project's
			// `SmartTechBrewery/swarm` — the second-enrollment case (ADR-003 §2).
			checkouts: [
				{ repoRoot: '/worker-local/backend', repository: 'acme/backend' },
				{ repoRoot: '/worker-local/cascade', repository: 'acme/cascade' },
			],
			deps: depsWith(runPhase as never, buildDelivery),
		});

		// Refused before the project is reconstructed: no delivery built, no phase run,
		// and so no worktree cut in the wrong repository.
		expect(runPhase).not.toHaveBeenCalled();
		expect(buildDelivery).not.toHaveBeenCalled();
		const result = sink.sent.at(-1) as Record<string, unknown>;
		// Terminal `failed`, never `deferred` — no retry here could give this worker a
		// checkout it was not started with.
		expect(result).toMatchObject({ type: 'task-execution-result', status: 'failed' });
		expect(sink.sent.filter((f) => f.type === 'task-execution-result')).toHaveLength(1);
		// The assigned repository and every repository this worker does hold.
		expect(String(result.error)).toContain('SmartTechBrewery/swarm');
		expect(String(result.error)).toContain('acme/backend');
		expect(String(result.error)).toContain('acme/cascade');
		// And **no host path**: this message is reported to the control plane and read by
		// whoever reads the run, where a machine's directory layout is not theirs to know.
		expect(String(result.error)).not.toContain('/worker-local');
		expect(String(result.error)).not.toContain('SWARM_WORKER_REPO_ROOT=');
	});

	it('runs an assignment whose repository differs only in case or a .git suffix', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			checkouts: [{ repoRoot: REPO_ROOT, repository: 'SmartTechBrewery/Swarm.git' }],
			deps: depsWith(runPhase),
		});

		// Both sides go through the shared normaliser, so a host's own casing and a
		// trailing `.git` are noise rather than a different repository.
		expect(runPhase).toHaveBeenCalledTimes(1);
		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', phase: 'respond-to-ci' });
	});

	it('runs the normal path when the daemon declared no repository', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));

		// A single checkout with no identifiable `origin` declares nothing (issue #687),
		// and keeps exactly today's behaviour — `assertRepoIdentity` is still the backstop.
		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			checkouts: [{ repoRoot: REPO_ROOT }],
			deps: depsWith(runPhase),
		});

		expect(runPhase).toHaveBeenCalledTimes(1);
		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', phase: 'respond-to-ci' });
	});

	// Issue #1058: the whole point of holding several checkouts — the assignment runs in
	// the one whose repository it names, not in the primary.
	it('runs each assignment in the checkout of its own repository', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			checkouts: [
				{ repoRoot: '/worker-local/backend', repository: 'acme/backend' },
				{ repoRoot: '/worker-local/swarm', repository: 'SmartTechBrewery/swarm' },
			],
			deps: depsWith(runPhase),
		});

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', phase: 'respond-to-ci' });
		// Worktree provisioning, the `origin` identity check and cleanup all follow the
		// reconstructed project's `repoRoot`, so this one value is what moves them all.
		expect(runPhase.mock.calls[0]?.[0].project.repoRoot).toBe('/worker-local/swarm');
	});

	it('runs planning with its whole board surface on the delivery API and no PM credential', async () => {
		const sink = recordingSink();
		const child = {
			id: 'ITEM_CHILD',
			title: 'Phase 2 of 2 — extract the reader',
			url: 'https://github.com/SmartTechBrewery/swarm/issues/61',
		};
		const posted: string[] = [];
		const fetchImpl = vi.fn<FetchLike>().mockImplementation(async (url, init) => {
			posted.push(url);
			if (url.endsWith('/pm/find-comment')) return jsonResponse(200, { commentId: null });
			if (url.endsWith('/pm/create-item')) return jsonResponse(200, { item: child });
			if (url.endsWith('/pm/comment')) return jsonResponse(200, { commentId: 'IC_1' });
			// Nothing on this path may carry a project credential — only the worker's own.
			expect(init.headers.authorization).toBe(`Bearer ${WORKER_CREDENTIAL}`);
			return jsonResponse(200, {});
		});
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			// What the real phase does on a split: check its own plan-delivery marker,
			// post the plan, re-scope the parent, create the child, prepare it (preplan
			// comment → marker → Planning move), label it, chain its dependency edge.
			const pm = inputs.pm as NonNullable<AssignedPhaseInputs['pm']>;
			expect(await pm.findComment('ITEM_60', 'swarm-planning-delivery:run-1')).toBeUndefined();
			await pm.addComment('ITEM_60', 'the plan');
			await pm.updateWorkItem('ITEM_60', { title: 'Phase 1 of 2 — the smaller first task' });
			const sibling = await pm.createWorkItem({
				title: child.title,
				description: 'child body',
				status: 'backlog',
				labels: ['swarm', 'swarm:split-child'],
			});
			await pm.addComment(sibling.id, 'preplan');
			await pm.updateWorkItem(sibling.id, { description: 'child body + marker' });
			await pm.moveWorkItem(sibling.id, 'planning');
			await pm.addLabel(sibling.id, 'planned');
			await pm.addBlockedBy(sibling.id, 'ITEM_60');
			await pm.addLabel('ITEM_60', 'planned');
			return { agent: agentResult() };
		});

		const assignment = buildTaskAssignment(
			createMockTaskAssignmentInput({
				phase: 'planning',
				workItem: createMockWorkItem({ id: 'ITEM_60' }),
			}),
		);
		await runAssignmentDbFree(assignment, sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase, async () => stubDelivery(), fetchImpl),
		});

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', phase: 'planning' });
		expect(posted.map((url) => url.replace(`${CONTROL_PLANE}/worker/delivery`, ''))).toEqual([
			'/pm/find-comment',
			'/pm/comment',
			'/pm/update-item',
			'/pm/create-item',
			'/pm/comment',
			'/pm/update-item',
			'/pm/move',
			'/pm/label',
			'/pm/blocked-by',
			'/pm/label',
		]);
		// Every board call is scoped to the assignment's project, which the server then
		// re-derives from the authenticated enrollment rather than trusting this field,
		// and names the assignment's dispatch, which the server fences a late return on
		// (issue #1073).
		for (const [, init] of fetchImpl.mock.calls) {
			expect(JSON.parse(init.body).projectId).toBe(PROJECT_ID);
			expect(JSON.parse(init.body).dispatchId).toBe(assignment.dispatchId);
		}
	});

	it('threads a deferred planning run’s session handle back for resumption', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));
		await runAssignmentDbFree(
			buildTaskAssignment(
				createMockTaskAssignmentInput({
					phase: 'planning',
					workItem: createMockWorkItem({ id: 'ITEM_60' }),
					session: { agentSessionId: 'session-abc', resumeSession: true },
				}),
			),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		// `runs.agent_session_id` rides the assignment, and a resumed run must receive
		// it as the CLI's *resume* id (not as a fresh session assignment) so Planning
		// reuses its preserved worktree and continues the same agent session.
		expect(runPhase.mock.calls[0][0]).toMatchObject({
			phase: 'planning',
			recovery: { resumeSessionId: 'session-abc', sessionId: undefined },
		});
	});

	// The regression test for the observed outage (issue #591): the pushed frame
	// carried `recoveryMode: 'checkpoint'` and this executor dropped it, so the
	// phase saw no recovery intent, provisioned fresh over the preserved checkout,
	// and failed with a generic worktree collision — nine dispatches running.
	it('reaches the phase with the assignment’s recovery mode (issue #591)', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));
		await runAssignmentDbFree(
			buildTaskAssignment(
				createMockTaskAssignmentInput({
					phase: 'implementation',
					workItem: createMockWorkItem({ id: 'ITEM_567' }),
					// What "Continue now" sends for a `checkpointed` run: the mode plus a
					// freshly minted session and deliberately no resume.
					session: { recoveryMode: 'checkpoint', agentSessionId: SESSION_UUID },
				}),
			),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(runPhase.mock.calls[0][0].recovery).toMatchObject({
			recoveryMode: 'checkpoint',
			// A continuation's hand-off is the checkpoint file, so its fresh id is
			// assigned rather than resumed.
			sessionId: SESSION_UUID,
			resumeSessionId: undefined,
		});
	});

	it('passes no recovery mode for an ordinary attempt', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));
		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'planning' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(runPhase.mock.calls[0][0].recovery.recoveryMode).toBeUndefined();
	});

	// The run's own repository, resolved control-plane side because this worker has
	// no run row to read it from (issue #692).
	it('reaches the phase with the assignment’s repository', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));
		await runAssignmentDbFree(ciAssignment({ repository: 'SmartTechBrewery/run-repo' }), sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase),
		});

		expect(runPhase.mock.calls[0][0].repository).toBe('SmartTechBrewery/run-repo');
	});

	// Router/worker version skew only: a router predating the field omits it, and the
	// reconstructed project's repo is the same string while a project holds one.
	it('falls back to the reconstructed project’s repo when the assignment carries none', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: AssignedPhaseInputs) => ({ agent: agentResult() }));
		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase),
		});

		expect(runPhase.mock.calls[0][0].repository).toBe('SmartTechBrewery/swarm');
	});

	it('runs respond-to-review with its card lookup, board move and follow-up on the delivery API', async () => {
		const sink = recordingSink();
		const card = {
			id: 'ITEM_17',
			title: 'Example',
			description: 'body',
			url: 'https://github.com/SmartTechBrewery/swarm/issues/17',
			labels: [],
			assignees: [],
		};
		const fetchImpl = vi.fn<FetchLike>().mockImplementation(async (url) => {
			if (url.endsWith('/pm/find-item')) return jsonResponse(200, { item: card });
			return jsonResponse(200, {});
		});
		const operator = stubDelivery();
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			// What the real phase does: resolve the card, report In progress, push the
			// fix + reply as the implementer, schedule the follow-up Review, report In
			// review.
			const item = await inputs.pm?.findWorkItemByUrlSuffix('/issues/17');
			await inputs.pm?.moveWorkItem(item?.id as string, 'inProgress');
			await inputs.delivery?.pushBranch('/tmp/wt', 'issue-17', 'fixsha');
			await inputs.delivery?.postComment({ prNumber: 99, body: 'Fixed', deliveryId: 'd1' });
			await inputs.scheduleFollowUpReview?.({
				project: inputs.project,
				prNumber: '99',
				prBranch: 'issue-17',
				headSha: 'fixsha',
			});
			await inputs.pm?.moveWorkItem(item?.id as string, 'inReview');
			return { agent: agentResult(), movedTo: 'inReview' as const };
		});

		const assignment = ciAssignment({
			phase: 'respond-to-review',
			pr: { prNumber: '99', prBranch: 'issue-17', headSha: 'deadbeef', reviewId: '7' },
		});
		await runAssignmentDbFree(assignment, sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase, async () => operator, fetchImpl),
		});

		expect(sink.sent.at(-1)).toMatchObject({
			status: 'succeeded',
			phase: 'respond-to-review',
			movedTo: 'inReview',
		});
		expect(fetchImpl.mock.calls.map(([url]) => url)).toEqual([
			`${CONTROL_PLANE}/worker/delivery/pm/find-item`,
			`${CONTROL_PLANE}/worker/delivery/pm/move`,
			`${CONTROL_PLANE}/worker/delivery/follow-up-review`,
			`${CONTROL_PLANE}/worker/delivery/pm/move`,
		]);
		expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
			projectId: PROJECT_ID,
			dispatchId: assignment.dispatchId,
			urlSuffix: '/issues/17',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		});
		// The follow-up names the run's repository so it lands on that repository's PR
		// rather than the project's default entry's (issue #1055).
		expect(JSON.parse(fetchImpl.mock.calls[2][1].body)).toEqual({
			projectId: PROJECT_ID,
			dispatchId: assignment.dispatchId,
			repository: 'SmartTechBrewery/swarm',
			prNumber: '99',
			prBranch: 'issue-17',
			headSha: 'fixsha',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		});
		// The fix commit and the implementer's reply stay on the operator's own token
		// — the reply is the implementer answering, not the reviewer.
		const inputs = runPhase.mock.calls[0][0];
		expect(inputs.delivery).toBe(operator);
		expect(inputs.agentToken).toBe(OPERATOR_CREDENTIAL);
		expect(operator.pushBranch).toHaveBeenCalledWith('/tmp/wt', 'issue-17', 'fixsha');
		expect(operator.postComment).toHaveBeenCalledTimes(1);
	});

	// Issue #1274: the pickup move to "In progress" reached the control plane, whose
	// provider call behind it answered with a server error — the run's first seconds,
	// before any agent work. It used to settle `failed` and wait for an operator.
	it.each([
		[500, { ok: false, reason: 'internal error' }],
		[
			502,
			{ ok: false, reason: 'Provider unavailable: 502 Bad Gateway', providerUnavailable: true },
		],
	])('defers an Implementation whose pickup move answered %i', async (status, body) => {
		const sink = recordingSink();
		const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(status, body));
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			await inputs.pm?.moveWorkItem('PVTI_item1', 'inProgress');
			return { agent: agentResult() };
		});

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase, async () => stubDelivery(), fetchImpl) },
		);

		expect(fetchImpl.mock.calls[0][0]).toBe(`${CONTROL_PLANE}/worker/delivery/pm/move`);
		const frame = sink.sent.at(-1) as Record<string, unknown>;
		expect(frame).toMatchObject({
			status: 'deferred',
			failureKind: 'provider-unavailable',
			resumable: false,
		});
		expect(frame.retryDelayMs as number).toBeGreaterThanOrEqual(6 * 60 * 1000);
		expect(frame.reason).toMatch(/provider unavailable/i);
		expect(frame.reason).toContain('/worker/delivery/pm/move');
	});

	it('still fails an Implementation whose pickup move the control plane refused', async () => {
		const sink = recordingSink();
		const fetchImpl = vi
			.fn<FetchLike>()
			.mockResolvedValue(jsonResponse(403, { reason: 'worker is not enrolled' }));
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			await inputs.pm?.moveWorkItem('PVTI_item1', 'inProgress');
			return { agent: agentResult() };
		});

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase, async () => stubDelivery(), fetchImpl) },
		);

		expect(sink.sent.at(-1)).toMatchObject({ status: 'failed' });
	});

	it('keeps the respond-to-review board report best-effort when the card cannot be resolved', async () => {
		const sink = recordingSink();
		// A refused lookup throws inside the phase's own try/catch, which logs and
		// skips the status report rather than failing an otherwise-good response.
		const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(500, {}));
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			let resolved: unknown;
			try {
				resolved = await inputs.pm?.findWorkItemByUrlSuffix('/issues/17');
			} catch {
				resolved = undefined;
			}
			expect(resolved).toBeUndefined();
			return { agent: agentResult() };
		});

		await runAssignmentDbFree(
			ciAssignment({
				phase: 'respond-to-review',
				pr: { prNumber: '99', prBranch: 'issue-17', headSha: 'deadbeef', reviewId: '7' },
			}),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase, undefined, fetchImpl) },
		);

		expect(sink.sent.at(-1)).toMatchObject({
			status: 'succeeded',
			phase: 'respond-to-review',
		});
		expect(sink.sent.at(-1)).not.toHaveProperty('movedTo', 'inReview');
	});

	it('runs implementation with its board writes on the control-plane PM delivery API', async () => {
		const sink = recordingSink();
		const fetchImpl = vi
			.fn<FetchLike>()
			.mockResolvedValue(jsonResponse(200, { commentId: 'IC_1' }));
		const operator = stubDelivery();
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			// What the real phase does: move the card to In progress, post the
			// implementer's comment, then move it on.
			await inputs.pm?.moveWorkItem('PVTI_item1', 'inProgress');
			await inputs.pm?.addComment('PVTI_item1', 'Implementation done');
			// Source ops stay on the operator's own token — no HTTP delivery for these.
			await inputs.delivery?.pushBranch('/tmp/wt', 'issue-17', 'deadbeef');
			return { agent: agentResult(), movedTo: 'inReview' as const };
		});

		const assignment = buildTaskAssignment(
			createMockTaskAssignmentInput({ phase: 'implementation' }),
		);
		await runAssignmentDbFree(assignment, sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase, async () => operator, fetchImpl),
		});

		expect(sink.sent.at(-1)).toMatchObject({
			status: 'succeeded',
			phase: 'implementation',
			movedTo: 'inReview',
		});
		// Both board writes went up to the control plane, project-scoped, under this
		// worker's own credential — with a canonical status key, never an option ID —
		// and naming the dispatch they are made for (issue #1073).
		expect(fetchImpl).toHaveBeenCalledTimes(2);
		const [moveUrl, moveInit] = fetchImpl.mock.calls[0];
		expect(moveUrl).toBe(`${CONTROL_PLANE}/worker/delivery/pm/move`);
		expect(moveInit.headers.authorization).toBe(`Bearer ${WORKER_CREDENTIAL}`);
		expect(JSON.parse(moveInit.body)).toEqual({
			projectId: PROJECT_ID,
			dispatchId: assignment.dispatchId,
			itemId: 'PVTI_item1',
			status: 'inProgress',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		});
		expect(fetchImpl.mock.calls[1][0]).toBe(`${CONTROL_PLANE}/worker/delivery/pm/comment`);
		// The source push ran on the operator provider, not over the wire.
		expect(operator.pushBranch).toHaveBeenCalledWith('/tmp/wt', 'issue-17', 'deadbeef');
		// Its SCM delivery is the operator provider itself: the implementer identity is
		// the operator, so nothing about it rides the transport.
		const inputs = runPhase.mock.calls[0][0];
		expect(inputs.delivery).toBe(operator);
		expect(inputs.agentToken).toBe(OPERATOR_CREDENTIAL);
	});

	it('reports the produced PR url on the result frame so the control plane can attribute it (issue #398)', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({
			agent: agentResult(),
			prUrl: 'https://github.com/o/r/pull/7',
		}));

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(sink.sent.at(-1)).toMatchObject({
			status: 'succeeded',
			prUrl: 'https://github.com/o/r/pull/7',
		});
	});

	it('reports no produced PR for a phase that creates none', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult() }));

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase),
		});

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded' });
		expect(sink.sent.at(-1)?.prUrl).toBeUndefined();
	});

	it('reports a Respond-to-CI run’s outcome so the control plane can hand a no-fix back to Review (issue #841)', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult(), ciOutcome: 'no-fix' as const }));

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase),
		});

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', ciOutcome: 'no-fix' });
	});

	it('reports a no-fix run’s diagnosis so the control plane can record it (issue #1488)', async () => {
		const sink = recordingSink();
		const ciDiagnosis = {
			headSha: 'deadbeef',
			cause: 'base-branch' as const,
			summary: 'The base branch is red.',
			failingTests: ['tests/unit/a.test.ts'],
		};
		const runPhase = vi.fn(async () => ({
			agent: agentResult(),
			ciOutcome: 'no-fix' as const,
			ciDiagnosis,
		}));

		await runAssignmentDbFree(ciAssignment(), sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase),
		});

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', ciDiagnosis });
	});

	// Issue #1117: merge automation's worker-side branch update runs here, on the
	// worker holding the checkout, and its result rides back on the frame.
	it('runs a catch-up assignment as one and reports its branch-update result', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async (_inputs: unknown) => ({
			agent: agentResult(),
			mergeCatchUp: { status: 'updated' as const, headSha: 'worker-merge' },
		}));

		await runAssignmentDbFree(
			buildTaskAssignment(
				createMockTaskAssignmentInput({
					phase: 'resolve-conflicts',
					taskId: '99-conflicts',
					workItem: undefined,
					pr: {
						prNumber: '99',
						prBranch: 'issue-17',
						headSha: 'deadbeef',
						baseBranch: 'main',
						baseSha: 'cafe',
						catchUpOnly: true,
					},
				}),
			),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(runPhase).toHaveBeenCalledWith(expect.objectContaining({ catchUpOnly: true }));
		expect(sink.sent.at(-1)).toMatchObject({
			status: 'succeeded',
			mergeCatchUp: { status: 'updated', headSha: 'worker-merge' },
		});
	});

	it('reports no CI outcome for a phase that produces none', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult() }));

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(sink.sent.at(-1)?.ciOutcome).toBeUndefined();
		expect(sink.sent.at(-1)?.ciDiagnosis).toBeUndefined();
	});

	it('reports a Review run’s fold-in declaration so the control plane can record it (issue #953)', async () => {
		const sink = recordingSink();
		const absorbed = [
			{
				url: 'https://github.com/SmartTechBrewery/swarm/issues/947',
				reference: '#947',
				evidence: 'Its criteria 1-3 are met by this diff.',
			},
		];
		const runPhase = vi.fn(async () => ({
			agent: agentResult(),
			verdict: 'approve' as const,
			absorbed,
		}));

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'review' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', absorbed });
	});

	it('reports no fold-in declaration for the reviews that declare none', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult(), verdict: 'approve' as const }));

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'review' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(sink.sent.at(-1)?.absorbed).toBeUndefined();
	});

	it('reports the split children a Planning run auto-advanced, so the control plane self-enqueues each (issue #911)', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({
			agent: agentResult(),
			movedTo: 'todo' as const,
			advancedItemIds: ['PVTI_child-one', 'PVTI_child-two'],
		}));

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'planning' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(sink.sent.at(-1)).toMatchObject({
			status: 'succeeded',
			movedTo: 'todo',
			advancedItemIds: ['PVTI_child-one', 'PVTI_child-two'],
		});
	});

	it('reports no advanced children for a run that advanced nothing but its own item', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult(), movedTo: 'todo' as const }));

		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'planning' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(sink.sent.at(-1)?.advancedItemIds).toBeUndefined();
	});

	it("keeps implementation's dependency gate working through the blockers read route", async () => {
		const sink = recordingSink();
		const blockers = [
			{
				reference: '#319',
				url: 'https://github.com/SmartTechBrewery/swarm/issues/319',
				title: 'Prerequisite',
				open: true,
				source: 'dependency' as const,
			},
		];
		const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, { blockers }));
		let pm: AssignedPhaseInputs['pm'];
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			pm = inputs.pm;
			return { agent: agentResult() };
		});
		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase, undefined, fetchImpl) },
		);

		// The gate must still gate on a DB-free worker: the capability stays on and the
		// read runs server-side under the PM credential (issue #330).
		expect(pm?.supportsDependencies).toBe(true);
		await expect(pm?.listBlockers('PVTI_item1')).resolves.toEqual(blockers);
		expect(fetchImpl.mock.calls[0][0]).toBe(`${CONTROL_PLANE}/worker/delivery/pm/blockers`);
		// Every other board read is a wiring bug here, and says so rather than lying.
		await expect(pm?.getWorkItem('PVTI_item1')).rejects.toThrow(
			/not available on a DB-free worker/i,
		);
	});

	it('runs review with submitReview on the control-plane SCM delivery API', async () => {
		const sink = recordingSink();
		const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(200, { reviewId: 4242 }));
		const operator = stubDelivery();
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			const reviewId = await inputs.delivery?.submitReview({
				prNumber: 99,
				verdict: 'approve',
				body: 'LGTM',
				deliveryId: 'run-1',
			});
			expect(reviewId).toBe(4242);
			return { agent: agentResult(), verdict: 'approve' as const };
		});

		const assignment = ciAssignment({
			phase: 'review',
			pr: { prNumber: '99', headSha: 'deadbeef' },
		});
		await runAssignmentDbFree(assignment, sink, {
			...RUN_OPTIONS,
			deps: depsWith(runPhase, async () => operator, fetchImpl),
		});

		expect(sink.sent.at(-1)).toMatchObject({
			status: 'succeeded',
			phase: 'review',
			verdict: 'approve',
		});
		// The verdict travelled up to the control plane, which submits it under the
		// per-project reviewer PAT — the worker never held that token.
		const [url, init] = fetchImpl.mock.calls[0];
		expect(url).toBe(`${CONTROL_PLANE}/worker/delivery/review`);
		expect(init.headers.authorization).toBe(`Bearer ${WORKER_CREDENTIAL}`);
		expect(JSON.parse(init.body)).toEqual({
			projectId: PROJECT_ID,
			dispatchId: assignment.dispatchId,
			repository: 'SmartTechBrewery/swarm',
			prNumber: 99,
			verdict: 'approve',
			body: 'LGTM',
			deliveryId: 'run-1',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		});
		expect(operator.submitReview).not.toHaveBeenCalled();
		// Review writes to no board, and its source-side ops still delegate locally.
		const inputs = runPhase.mock.calls[0][0];
		expect(inputs.pm).toBeUndefined();
		await inputs.delivery?.findPullRequest('issue-17');
		expect(operator.findPullRequest).toHaveBeenCalledWith('issue-17');
	});

	it('gives review a transport-backed verdict ledger instead of the Postgres one', async () => {
		const sink = recordingSink();
		// Route each call by path: the ledger and the review write have different bodies.
		const fetchImpl = vi.fn<FetchLike>().mockImplementation(async (url) => {
			if (url.endsWith('/review-ledger/prior')) return jsonResponse(200, { record: null });
			if (url.endsWith('/review-ledger/mark'))
				return jsonResponse(200, { slot: { id: 'verdict-1', ordinal: 1 } });
			if (url.endsWith('/review-ledger/abandon')) return jsonResponse(200, {});
			return jsonResponse(200, { reviewId: 4242 });
		});
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			// What `runReviewPhase` does around its verdict — none of it may reach a DB.
			await inputs.reviewLedger?.getPriorSubmittedReview(
				'swarm',
				'SmartTechBrewery/swarm',
				'99',
				'deadbeef',
			);
			const slot = await inputs.reviewLedger?.markReviewVerdictSubmitted(
				{
					projectId: 'swarm',
					repository: 'SmartTechBrewery/swarm',
					prNumber: '99',
					headSha: 'deadbeef',
				},
				{ verdict: 'request-changes', reviewId: '9911' },
			);
			expect(slot).toEqual({ id: 'verdict-1', ordinal: 1 });
			return { agent: agentResult(), verdict: 'request-changes' as const, reviewOrdinal: 1 };
		});

		await runAssignmentDbFree(
			ciAssignment({ phase: 'review', pr: { prNumber: '99', headSha: 'deadbeef' } }),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase, undefined, fetchImpl) },
		);

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded', reviewOrdinal: 1 });
		const paths = fetchImpl.mock.calls.map(([url]) => url);
		expect(paths).toEqual([
			`${CONTROL_PLANE}/worker/delivery/review-ledger/prior`,
			`${CONTROL_PLANE}/worker/delivery/review-ledger/mark`,
		]);
		// The review-verdict cap and re-review signal keep working because the ledger is
		// consulted, not skipped — only its storage moved server-side. Both calls key
		// on the run's repository, the one the control plane reserved the slot under
		// (issue #1055).
		expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toMatchObject({
			repository: 'SmartTechBrewery/swarm',
		});
		expect(JSON.parse(fetchImpl.mock.calls[1][1].body)).toMatchObject({
			projectId: PROJECT_ID,
			repository: 'SmartTechBrewery/swarm',
			prNumber: '99',
			headSha: 'deadbeef',
			verdict: 'request-changes',
			reviewId: '9911',
		});
	});

	it('leaves the verdict ledger unset for every phase but review', async () => {
		const seen: Array<[string, unknown]> = [];
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			seen.push([inputs.phase, inputs.reviewLedger]);
			return { agent: agentResult() };
		});
		for (const assignment of [
			ciAssignment(),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
		]) {
			await runAssignmentDbFree(assignment, recordingSink(), {
				...RUN_OPTIONS,
				deps: depsWith(runPhase),
			});
		}

		expect(seen).toEqual([
			['respond-to-ci', undefined],
			['implementation', undefined],
		]);
	});

	it('leaves the follow-up scheduler unset for every phase but respond-to-review', async () => {
		const seen: Array<[string, boolean]> = [];
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			seen.push([inputs.phase, inputs.scheduleFollowUpReview !== undefined]);
			return { agent: agentResult() };
		});
		for (const assignment of [
			ciAssignment(),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			ciAssignment({ phase: 'review', pr: { prNumber: '99', headSha: 'deadbeef' } }),
			ciAssignment({
				phase: 'respond-to-review',
				pr: { prNumber: '99', prBranch: 'issue-17', headSha: 'deadbeef', reviewId: '7' },
			}),
		]) {
			await runAssignmentDbFree(assignment, recordingSink(), {
				...RUN_OPTIONS,
				deps: depsWith(runPhase),
			});
		}

		expect(seen).toEqual([
			['respond-to-ci', false],
			['implementation', false],
			['review', false],
			['respond-to-review', true],
		]);
	});

	it('settles the run failed when a control-plane delivery call is refused', async () => {
		const sink = recordingSink();
		const fetchImpl = vi.fn<FetchLike>().mockResolvedValue(jsonResponse(403, {}));
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			await inputs.pm?.moveWorkItem('PVTI_item1', 'inProgress');
			return { agent: agentResult() };
		});
		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase, undefined, fetchImpl) },
		);

		expect(sink.sent.at(-1)).toMatchObject({ type: 'task-execution-result', status: 'failed' });
		expect(String((sink.sent.at(-1) as Record<string, unknown>).error)).toMatch(/403/);
	});

	it('is idempotent: a re-pushed dispatch already running acks duplicate and starts no second run', async () => {
		const inFlight = new Set<string>();
		const sink = recordingSink();
		let releaseFirst: (() => void) | undefined;
		const runPhase = vi.fn(
			() =>
				new Promise<PhaseRunResult>((resolve) => {
					releaseFirst = () => resolve({ agent: agentResult() });
				}),
		);
		const frame = ciAssignment();

		const first = runAssignmentDbFree(frame, sink, {
			...RUN_OPTIONS,
			inFlight,
			deps: depsWith(runPhase),
		});
		// Wait for the first run to actually reach the phase rather than counting
		// microtasks — how many the setup takes is an implementation detail.
		await vi.waitFor(() => expect(runPhase).toHaveBeenCalledTimes(1));
		await runAssignmentDbFree(frame, sink, {
			...RUN_OPTIONS,
			inFlight,
			deps: depsWith(runPhase),
		});

		expect(sink.sent.some((f) => f.type === 'task-assignment-ack' && f.duplicate === true)).toBe(
			true,
		);
		expect(runPhase).toHaveBeenCalledTimes(1);

		releaseFirst?.();
		await first;
	});

	it('settles deferred (delivery) for a DeliveryDeferredError, resuming delivery', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => {
			throw new DeliveryDeferredError('push failed', { cause: new Error('remote rejected') });
		});
		await runAssignmentDbFree(ciAssignment(), sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		expect(sink.sent.at(-1)).toMatchObject({
			type: 'task-execution-result',
			status: 'deferred',
			failureKind: 'delivery',
			resumeDelivery: true,
		});
	});

	it('settles deferred (dependency) for a DependencyBlockedError, reporting the blockers', async () => {
		const sink = recordingSink();
		const workItem = createMockWorkItem();
		const blocker = {
			reference: '#319',
			url: 'https://github.com/SmartTechBrewery/swarm/issues/319',
			title: 'Session auth',
			open: true,
			source: 'dependency' as const,
		};
		const runPhase = vi.fn(async () => {
			throw new DependencyBlockedError(workItem, [blocker]);
		});
		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		const result = sink.sent.at(-1) as Record<string, unknown>;
		// Deferred, not failed — the regression issue #438 fixes: the item keeps waiting
		// on its prerequisite instead of needing a manual re-dispatch.
		expect(result).toMatchObject({
			type: 'task-execution-result',
			status: 'deferred',
			failureKind: 'dependency',
			resumable: false,
		});
		// The blockers travel so the control plane's message names the prerequisite.
		expect(result.blockers).toEqual([blocker]);
		expect(result.reason).toContain('#319');
	});

	it('settles deferred with a retry hint for a rate-limit agent error', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => {
			throw new AgentRunError('rate limited', { kind: 'rate-limit' }, agentResult({ exitCode: 1 }));
		});
		await runAssignmentDbFree(ciAssignment(), sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		const result = sink.sent.at(-1) as Record<string, unknown>;
		expect(result).toMatchObject({
			status: 'deferred',
			failureKind: 'rate-limit',
			resumable: true,
		});
		expect(result.retryDelayMs as number).toBeGreaterThan(0);
	});

	// The reset the classification resolved travels too (issue #980), so the control
	// plane rebuilds the whole `AgentFailure` instead of only its kind. `retryDelayMs`
	// stays beside it as the reading an older control plane still takes.
	it('reports the resolved reset instant and hint on a rate-limit deferral', () => {
		const retryAfter = new Date(Date.now() + 5 * 60 * 60 * 1000);
		const frame = deferrableOrFailedResult(
			new AgentRunError(
				'rate limited',
				{ kind: 'rate-limit', resetHint: '1:40pm (Europe/Warsaw)', retryAfter },
				agentResult({ exitCode: 1 }),
			),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
		);

		expect(frame.retryAfter).toBe(retryAfter.toISOString());
		expect(frame.resetHint).toBe('1:40pm (Europe/Warsaw)');
		expect(frame.retryDelayMs as number).toBeGreaterThan(0);
	});

	// A hint the CLI never gave — Codex's zone-less phrasing, or no banner at all —
	// must stay absent rather than be invented.
	it('reports neither field for a rate-limit failure that resolved no reset', () => {
		const frame = deferrableOrFailedResult(
			new AgentRunError('rate limited', { kind: 'rate-limit' }, agentResult({ exitCode: 1 })),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
		);

		expect(frame.retryAfter).toBeUndefined();
		expect(frame.resetHint).toBeUndefined();
	});

	// Issue #1196: the observed Claude stop, classified from the run's own output
	// rather than a hand-built failure, settles deferred until the reset it named —
	// it used to settle terminally `failed` on its bare exit code.
	it("defers Claude's 5-hour-limit stop until the reset it named", () => {
		vi.useFakeTimers({ now: new Date('2026-07-07T10:00:00Z') });
		try {
			const banner = "You've hit your 5-hour limit · resets 3:40pm (Europe/Warsaw)";
			const frame = deferrableOrFailedResult(
				agentRunError(
					agentResult({
						exitCode: 1,
						stdout: `${banner}\nClaude run failed (success): ${banner}\n`,
						claudeFailure: { subtype: 'success', message: banner },
					}),
					'Implementation agent (claude) exited with code 1',
					" for task '1190'",
				),
				buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			);

			expect(frame).toMatchObject({
				status: 'deferred',
				failureKind: 'rate-limit',
				resumable: true,
				// 3:40pm Warsaw (UTC+2 in July) == 13:40Z.
				retryAfter: '2026-07-07T13:40:00.000Z',
				resetHint: '3:40pm (Europe/Warsaw)',
			});
			// 3h40m away: the retry lands at (or after) the reset, not on a default backoff.
			expect(frame.retryDelayMs as number).toBeGreaterThanOrEqual((3 * 60 + 40) * 60 * 1000);
		} finally {
			vi.useRealTimers();
		}
	});

	// Issue #1018. A federated worker is the only side that can see its own clone, and
	// the control plane is the only side that knows whether another machine could serve
	// the commit — so this settles as a deferral carrying the whole cause, not as a
	// terminal failure the control plane could only re-report.
	it('defers a commit this machine could not obtain, carrying the fetch failure', () => {
		const frame = deferrableOrFailedResult(
			new CommitUnavailableError('bbe9b84c4a32486778d136f4d9c0c0cbe13bbd7e', {
				repoRoot: '/Users/dev/swarm/swarm',
				taskId: '224',
				fetchError: 'Connection refused',
				fetched: true,
			}),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'review' })),
		);

		expect(frame).toMatchObject({ status: 'deferred', failureKind: 'commit-unavailable' });
		// Not resumable: nothing was provisioned, so there is no checkout to continue —
		// which is exactly what frees the retry to land on a different machine.
		expect(frame.resumable).toBe(false);
		expect(frame.reason).toContain('Connection refused');
		expect(frame.reason).not.toContain('invalid reference');
	});

	// Issue #1401: a branch phase on a federated worker that cannot reach origin defers
	// exactly as a missing commit does, so the control plane routes the retry elsewhere.
	it.each([
		[
			'resolve-conflicts' as const,
			new BranchUnavailableError('issue-2113', {
				repoRoot: '/Users/dev/uc/platform',
				taskId: '2119-conflicts',
				fetchError: 'ssh: connect to host github.com port 22: Operation timed out',
				checkoutError: 'fatal: invalid reference: issue-2113',
			}),
		],
		[
			'respond-to-review' as const,
			new BranchSyncUnavailableError('issue-1393', {
				repoRoot: '/Users/dev/swarm/swarm',
				taskId: '1398',
				fetchError: 'ssh: connect to host github.com port 22: Operation timed out',
				handoffFilename: 'respond_to_review_handoff.json',
			}),
		],
	])('defers a %s run whose PR branch this machine could not get from origin', (phase, error) => {
		const frame = deferrableOrFailedResult(
			error,
			buildTaskAssignment(createMockTaskAssignmentInput({ phase })),
		);

		expect(frame).toMatchObject({ status: 'deferred', failureKind: 'commit-unavailable' });
		expect(frame.reason).toContain('port 22: Operation timed out');
	});

	// Issue #1274: a provider server error from any call the phase made on this worker.
	it('classifies a provider server error as provider-unavailable, and a 4xx as terminal', () => {
		expect(
			classifyDeferrable(Object.assign(new Error('502 Bad Gateway'), { status: 502 })),
		).toEqual({ kind: 'provider-unavailable' });
		expect(classifyDeferrable(new ProviderUnavailableError('GitHub API unavailable'))).toEqual({
			kind: 'provider-unavailable',
		});
		expect(
			classifyDeferrable(Object.assign(new Error('Not Found'), { status: 404 })),
		).toBeUndefined();
		// A typed failure keeps its own rule even when it wraps a 5xx.
		expect(
			classifyDeferrable(
				new DeliveryDeferredError('push failed', {
					cause: Object.assign(new Error('502'), { status: 502 }),
				}),
			),
		).toEqual({ kind: 'delivery' });
		expect(
			classifyDeferrable(new AgentRunError('agent failed', { kind: 'error' })),
		).toBeUndefined();
	});

	// Issue #1421: a reset routed back to the worker that preserved the run found the
	// lease still held by that worker's own discard of the run's checkout. It is the
	// run's own collision, so it defers on the worktree-collision timer instead of
	// settling the run `failed` with no retry, as a protected checkout still does.
	it("defers a lease the run's own other owner still holds, unlike a protected collision", () => {
		const assignment = buildTaskAssignment(
			createMockTaskAssignmentInput({ phase: 'resolve-conflicts' }),
		);
		const frame = deferrableOrFailedResult(
			new OwnRunLeaseHeldError("Worktree for task '2196-conflicts' is still held"),
			assignment,
		);

		expect(frame).toMatchObject({
			status: 'deferred',
			failureKind: 'worktree-exists',
			resumable: false,
			reason: "Worktree for task '2196-conflicts' is still held",
		});
		expect(frame.retryDelayMs as number).toBeGreaterThan(0);
		expect(
			deferrableOrFailedResult(new BlockedRecoveryError('live-leased', 'held'), assignment),
		).toMatchObject({ status: 'failed', blockedReason: 'live-leased' });
	});

	it('defers a provider server error with a reason naming the provider', () => {
		const frame = deferrableOrFailedResult(
			Object.assign(new Error('Server Error'), { status: 500 }),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'planning' })),
		);

		expect(frame).toMatchObject({
			status: 'deferred',
			failureKind: 'provider-unavailable',
			resumable: false,
			reason: 'Provider unavailable: Server Error',
		});
		expect(frame.resumeDelivery).toBeUndefined();
	});

	// A delivery deferral carries no `AgentFailure` at all — this guards the `in`
	// narrowing that reads the two fields.
	it('reports neither field for a delivery deferral, which holds no failure', () => {
		const frame = deferrableOrFailedResult(
			new DeliveryDeferredError('push failed'),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
		);

		expect(frame).toMatchObject({ status: 'deferred', failureKind: 'delivery' });
		expect(frame.retryAfter).toBeUndefined();
		expect(frame.resetHint).toBeUndefined();
	});

	// Tier 2 across the wire (issue #503): only this host holds the worktree, so the
	// worker parses the checkpoint the stopped agent left in it and attaches it to the
	// deferral. The control plane owns the policy and the budget; this reports evidence.
	it('reports the Tier 2 checkpoint from its own checkout on a resumable deferral', async () => {
		const worktree = mkdtempSync(join(tmpdir(), 'swarm-dbfree-checkpoint-'));
		try {
			writeFileSync(join(worktree, 'swarm_checkpoint.json'), JSON.stringify(CHECKPOINT));
			const frame = deferrableOrFailedResult(
				new AgentRunError('rate limited', { kind: 'rate-limit' }, agentResult({ exitCode: 1 })),
				buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
				worktree,
			);

			// The wire status is unchanged — a continuation *is* a deferral — so no
			// protocol-version bump is needed for an older control plane.
			expect(frame).toMatchObject({ status: 'deferred', failureKind: 'rate-limit' });
			expect(frame.checkpoint).toEqual(CHECKPOINT);
		} finally {
			rmSync(worktree, { recursive: true, force: true });
		}
	});

	// A failure that discards the checkout has nothing to continue from, so it must not
	// report a checkpoint even if a stale file happens to be lying there.
	it('reports no checkpoint for a non-resumable deferral', () => {
		const worktree = mkdtempSync(join(tmpdir(), 'swarm-dbfree-checkpoint-'));
		try {
			writeFileSync(join(worktree, 'swarm_checkpoint.json'), JSON.stringify(CHECKPOINT));
			const frame = deferrableOrFailedResult(
				new AgentRunError('at capacity', { kind: 'capacity' }, agentResult({ exitCode: 1 })),
				buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
				worktree,
			);

			expect(frame).toMatchObject({ status: 'deferred', failureKind: 'capacity' });
			expect(frame.checkpoint).toBeUndefined();
		} finally {
			rmSync(worktree, { recursive: true, force: true });
		}
	});

	it('reports no checkpoint when the checkout carries none', () => {
		const worktree = mkdtempSync(join(tmpdir(), 'swarm-dbfree-checkpoint-'));
		try {
			const frame = deferrableOrFailedResult(
				new AgentRunError('rate limited', { kind: 'rate-limit' }, agentResult({ exitCode: 1 })),
				buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
				worktree,
			);

			expect(frame.checkpoint).toBeUndefined();
		} finally {
			rmSync(worktree, { recursive: true, force: true });
		}
	});

	it('settles terminally failed for a generic error', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => {
			throw new Error('boom');
		});
		await runAssignmentDbFree(ciAssignment(), sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		expect(sink.sent.at(-1)).toMatchObject({ status: 'failed', error: 'boom' });
	});

	it('defers an auth failure, carrying its actionable message', async () => {
		// Issue #1502: a logged-out CLI no longer fails the run. The frame defers with the
		// structural `failureKind: 'auth'` — which the control plane records the logged-out
		// (worker, CLI) pair from (issue #1500) and rebuilds as a known kind, never its
		// rate-limit fallback — and the suffixed message rides along as the `reason`, so a
		// run whose retry budget runs out still fails with the actionable headline.
		const sink = recordingSink();
		const runPhase = vi.fn(async () => {
			throw new AgentRunError(
				'Review agent (claude) exited with code 1 (authentication failed)',
				{ kind: 'auth' },
				agentResult({ exitCode: 1 }),
			);
		});
		await runAssignmentDbFree(ciAssignment(), sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		expect(sink.sent.at(-1)).toMatchObject({
			status: 'deferred',
			reason: 'Review agent (claude) exited with code 1 (authentication failed)',
			failureKind: 'auth',
			retryDelayMs: 5 * 60 * 1000,
			// Nothing of the attempt itself is resumable: the control plane carries the
			// continuation it was making from its own payload instead.
			resumable: false,
		});
		expect(sink.sent.at(-1)?.checkpoint).toBeUndefined();
		expect(sink.sent.at(-1)?.cancelled).toBeUndefined();
	});

	// Issue #1500: only the agent CLI's own structural `auth` verdict marks a CLI
	// logged out. A plain error — or an SCM/PM token failure whose message happens to
	// say "authentication failed" — settles terminal with no `failureKind` at all.
	it.each([
		['a plain error', new Error('boom')],
		[
			'an SCM token failure naming authentication',
			Object.assign(new Error('GitHub API: Bad credentials (authentication failed)'), {
				status: 401,
			}),
		],
		[
			'a non-auth agent failure',
			new AgentRunError(
				'agent exited with code 1',
				{ kind: 'error' },
				agentResult({ exitCode: 1 }),
			),
		],
	])('reports no failureKind on a terminal frame for %s', (_label, err) => {
		const frame = deferrableOrFailedResult(
			err,
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
		);

		expect(frame.status).toBe('failed');
		expect(frame.failureKind).toBeUndefined();
	});

	// Issue #952: the recovery gate is on this host, so its refusal is something only the
	// worker can see. Reporting it is what lets the control plane write a recovery record
	// instead of the null write that erases where the still-present checkout lives.
	it('reports the recovery gate’s refusal on the terminal failed frame', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => {
			throw new BlockedRecoveryError(
				'checkpoint-divergent',
				'Checkpoint no longer matches the working tree',
			);
		});
		await runAssignmentDbFree(ciAssignment(), sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		expect(sink.sent.at(-1)).toMatchObject({
			// Terminal, never `deferred`: `classifyDeferrable` does not recognise this
			// error, so retrying would only loop on the same protected checkout.
			status: 'failed',
			blockedReason: 'checkpoint-divergent',
			error: 'Checkpoint no longer matches the working tree',
		});
	});

	// A blocked adoption ran no agent, so there is no exit metadata to report and none
	// may be invented (issue #596's bar, unchanged by the field above).
	it('invents no exit metadata for a blocked adoption', () => {
		const frame = deferrableOrFailedResult(
			new BlockedRecoveryError('dirty', 'Checkout has uncommitted changes'),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
		);

		expect(frame).toMatchObject({ status: 'failed', blockedReason: 'dirty' });
		expect(frame.exitCode).toBeUndefined();
		expect(frame.timedOut).toBeUndefined();
		expect(frame.durationMs).toBeUndefined();
	});

	// Every other terminal failure keeps today's settle verbatim, so the control plane's
	// plain-`AgentRunError` path is entered exactly when it was before.
	it('leaves the blocked reason unset for a terminal failure that is not a refused adoption', () => {
		const frame = deferrableOrFailedResult(
			new Error('worktree setup failed'),
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
		);

		expect(frame.status).toBe('failed');
		expect(frame.blockedReason).toBeUndefined();
	});

	it('reports the implementation branch checkpoint as a task-progress frame', async () => {
		// The control plane persists `implementationBranchProvisioned` off this frame,
		// so a re-pushed Implementation resumes the existing branch instead of pushing
		// a second one.
		const sink = recordingSink();
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			await inputs.onBranchProvisioned?.();
			return { agent: agentResult() };
		});
		await runAssignmentDbFree(
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(
			sink.sent.some((f) => f.type === 'task-progress' && f.state === 'branch-provisioned'),
		).toBe(true);
	});

	// Issue #1241: the decided task branch rides the same frame, and a stored one
	// reaches the phase — the worker has no run row to read or write it.
	it('reports a decided task branch and hands the phase a stored one', async () => {
		const sink = recordingSink();
		let stored: string | undefined;
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			stored = inputs.taskBranch;
			await inputs.onBranchNamed?.('VT-1538/pierwsza-strona-testowa');
			return { agent: agentResult() };
		});
		await runAssignmentDbFree(
			buildTaskAssignment(
				createMockTaskAssignmentInput({ phase: 'implementation', taskBranch: 'VT-1538/stored' }),
			),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(stored).toBe('VT-1538/stored');
		expect(sink.sent).toContainEqual(
			expect.objectContaining({
				type: 'task-progress',
				state: 'branch-provisioned',
				branch: 'VT-1538/pierwsza-strona-testowa',
			}),
		);
	});

	// Issue #1242: the task's commit subject reaches the phase, and a decided one is
	// reported for the control plane to store.
	it('reports a decided commit subject and hands the phase a stored one', async () => {
		const sink = recordingSink();
		let stored: string | undefined;
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			stored = inputs.commitSubject;
			await inputs.onCommitSubjectNamed?.('VT-1538 Add the starting page');
			return { agent: agentResult() };
		});
		await runAssignmentDbFree(
			buildTaskAssignment(
				createMockTaskAssignmentInput({
					phase: 'implementation',
					commitSubject: 'VT-1538 Add the first page',
				}),
			),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(stored).toBe('VT-1538 Add the first page');
		expect(sink.sent).toContainEqual(
			expect.objectContaining({
				type: 'task-progress',
				state: 'branch-provisioned',
				commitSubject: 'VT-1538 Add the starting page',
			}),
		);
	});

	// Issue #1334: the pull request an earlier run delivered reaches the phase, which
	// tells an abandoned delivery from an interrupted one by it.
	it('hands the phase the pull request an earlier run delivered', async () => {
		const sink = recordingSink();
		let delivered: string | undefined;
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			delivered = inputs.deliveredPullRequestUrl;
			return { agent: agentResult() };
		});
		await runAssignmentDbFree(
			buildTaskAssignment(
				createMockTaskAssignmentInput({
					phase: 'implementation',
					deliveredPullRequestUrl: 'https://github.com/o/r/pull/7',
				}),
			),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(delivered).toBe('https://github.com/o/r/pull/7');
	});

	// Issue #1508: what the previous attempt deferred on reaches the gated phase, so a
	// re-check that cannot read the blockers stays held on them instead of proceeding.
	it('hands the phase the blockers its previous attempt deferred on', async () => {
		const sink = recordingSink();
		let held: AssignedPhaseInputs['heldOnDependencies'];
		const runPhase = vi.fn(async (inputs: AssignedPhaseInputs) => {
			held = inputs.heldOnDependencies;
			return { agent: agentResult() };
		});
		const blockers = [{ reference: '#1041', url: 'https://github.com/o/r/issues/1041' }];
		await runAssignmentDbFree(
			buildTaskAssignment(
				createMockTaskAssignmentInput({ phase: 'implementation', heldOnDependencies: blockers }),
			),
			sink,
			{ ...RUN_OPTIONS, deps: depsWith(runPhase) },
		);

		expect(held).toEqual(blockers);
	});

	it('routes a timed-out run through the failure path even when it exited 0', async () => {
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({
			agent: agentResult({ timedOut: true, exitCode: null }),
		}));
		await runAssignmentDbFree(ciAssignment(), sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		expect(sink.sent.at(-1)).toMatchObject({ status: 'deferred', failureKind: 'timeout' });
	});

	// Issue #1000: the worker-side twin of the in-process deferrable rule. A CLI that
	// ended its own turn exits 0, so the "genuinely interrupted" exit-code proxy cannot
	// see it — the notice is the evidence, and it has to reach the frame or the control
	// plane re-judges the deferral back into a terminal failure.
	describe('a CLI that timed itself out', () => {
		const AGY_PRINT_TIMEOUT =
			'[agy] print timeout after 5m0s with turn in progress; returning partial output';
		const selfTimeoutError = () =>
			new AgentRunError(
				`Respond-to-CI agent (antigravity) exited with code 0 (CLI timed out: ${AGY_PRINT_TIMEOUT})`,
				{ kind: 'timeout', cliSelfTimeout: AGY_PRINT_TIMEOUT },
				agentResult({ cli: 'antigravity', exitCode: 0 }),
			);

		it('classifies it as deferrable despite the exit 0', () => {
			expect(classifyDeferrable(selfTimeoutError())).toEqual({
				kind: 'timeout',
				cliSelfTimeout: AGY_PRINT_TIMEOUT,
			});
		});

		it('leaves an exit-0 timeout with no notice terminal (issue #165)', () => {
			expect(
				classifyDeferrable(
					new AgentRunError(
						'exited with code 0 (timed out)',
						{ kind: 'timeout' },
						agentResult({ exitCode: 0, timedOut: true }),
					),
				),
			).toBeUndefined();
		});

		it('puts the notice on the deferred frame so the control plane can re-apply the rule', () => {
			const frame = deferrableOrFailedResult(
				selfTimeoutError(),
				buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' })),
			);

			expect(frame).toMatchObject({
				status: 'deferred',
				failureKind: 'timeout',
				resumable: true,
				exitCode: 0,
				cliSelfTimeout: AGY_PRINT_TIMEOUT,
			});
		});
	});

	// Issue #596: the worker holds the real `AgentCliResult` at settle time, and used to
	// send none of it on a non-`succeeded` frame — which is what left the control plane
	// inventing `exit 1 / 0 ms / not timed out` over a 30-minute wall-clock kill.
	describe('reported exit metadata on a non-succeeded frame', () => {
		const ASSIGNMENT = () =>
			buildTaskAssignment(createMockTaskAssignmentInput({ phase: 'implementation' }));

		it('carries the timed-out run’s own exit metadata on a timeout deferral', () => {
			const frame = deferrableOrFailedResult(
				new AgentRunError(
					'Implementation agent (claude) exited with code 143 (timed out)',
					{ kind: 'timeout' },
					agentResult({
						exitCode: 143,
						signal: 'SIGTERM',
						timedOut: true,
						durationMs: 1_800_000,
					}),
				),
				ASSIGNMENT(),
			);

			expect(frame).toMatchObject({
				status: 'deferred',
				failureKind: 'timeout',
				exitCode: 143,
				signal: 'SIGTERM',
				timedOut: true,
				durationMs: 1_800_000,
			});
		});

		it('carries it on a rate-limit deferral too', () => {
			const frame = deferrableOrFailedResult(
				new AgentRunError(
					'rate limited',
					{ kind: 'rate-limit' },
					agentResult({ exitCode: 1, durationMs: 4_200 }),
				),
				ASSIGNMENT(),
			);

			expect(frame).toMatchObject({
				status: 'deferred',
				exitCode: 1,
				timedOut: false,
				durationMs: 4_200,
			});
		});

		it('carries it on a terminal failed frame', () => {
			const frame = deferrableOrFailedResult(
				new AgentRunError(
					'Review agent (claude) exited with code 1',
					{ kind: 'error' },
					agentResult({ exitCode: 1, durationMs: 900 }),
				),
				ASSIGNMENT(),
			);

			expect(frame).toMatchObject({
				status: 'failed',
				exitCode: 1,
				timedOut: false,
				durationMs: 900,
			});
		});

		it('carries the run’s token usage on a succeeded frame too', () => {
			const usage = { inputTokens: 1_200, outputTokens: 340, totalTokens: 1_540 };
			const frame = succeededResult(ASSIGNMENT(), {
				agent: agentResult({ usage }),
			});

			expect(frame.usage).toEqual(usage);
		});

		it('carries the run’s token usage on a deferred frame', () => {
			const usage = { inputTokens: 500, outputTokens: 20 };
			const frame = deferrableOrFailedResult(
				new AgentRunError(
					'rate limited',
					{ kind: 'rate-limit' },
					agentResult({ exitCode: 1, durationMs: 4_200, usage }),
				),
				ASSIGNMENT(),
			);

			expect(frame.usage).toEqual(usage);
		});

		// A failure that ran no agent has nothing to report, so the frame must stay
		// silent rather than assert a default the control plane would then persist.
		it.each([
			['a plain error', new Error('worktree setup failed')],
			['a delivery deferral', new DeliveryDeferredError('push rejected')],
			[
				'a dependency block',
				new DependencyBlockedError(createMockWorkItem(), [
					{
						reference: '#319',
						url: 'https://github.com/SmartTechBrewery/swarm/issues/319',
						title: 'Session auth',
						open: true,
						source: 'dependency' as const,
					},
				]),
			],
			['an agent error carrying no result', new AgentRunError('stalled', { kind: 'stalled' })],
		])('omits all five fields for %s', (_label, err) => {
			const frame = deferrableOrFailedResult(err, ASSIGNMENT());

			expect(frame.exitCode).toBeUndefined();
			expect(frame.signal).toBeUndefined();
			expect(frame.timedOut).toBeUndefined();
			expect(frame.durationMs).toBeUndefined();
			expect(frame.usage).toBeUndefined();
		});
	});
});

/**
 * A pushed `task-cancel` is the only cancellation channel a DB-free worker has
 * (issue #549) — it holds no `REDIS_URL` to read the durable marker with. What
 * matters is that the abort reaches the in-flight run's signal and that the
 * settlement is terminal-`failed` + `cancelled`, never the `deferred` that
 * `classifyDeferrable` would otherwise make of an `aborted` failure and that
 * would re-run the very phase the user killed.
 */
describe('cancelling an in-flight assignment', () => {
	beforeEach(_resetSCMProviderRegistryForTesting);

	/** A dispatch/run this worker is not executing — nothing here ever registers them. */
	const UNKNOWN_DISPATCH_ID = '66666666-6666-4666-8666-666666666666';
	const UNKNOWN_RUN_ID = '77777777-7777-4777-8777-777777777777';

	/** A phase runner that hangs until its own signal aborts, then fails like the harness does. */
	function abortableRunPhase(onStarted: (signal: AbortSignal) => void) {
		return vi.fn(
			(inputs: AssignedPhaseInputs) =>
				new Promise<PhaseRunResult>((_resolve, reject) => {
					const signal = inputs.signal as AbortSignal;
					signal.addEventListener('abort', () =>
						reject(
							new AgentRunError('aborted', { kind: 'aborted' }, agentResult({ exitCode: null })),
						),
					);
					onStarted(signal);
				}),
		);
	}

	it('aborts the run and settles failed+cancelled, never deferred', async () => {
		const sink = recordingSink();
		let started: (signal: AbortSignal) => void = () => {};
		const signalSeen = new Promise<AbortSignal>((resolve) => {
			started = resolve;
		});
		const frame = ciAssignment();
		const run = runAssignmentDbFree(frame, sink, {
			...RUN_OPTIONS,
			deps: depsWith(abortableRunPhase(started)),
		});

		const signal = await signalSeen;
		expect(cancelAssignment(frame.dispatchId)).toBe(true);
		await run;

		expect(signal.aborted).toBe(true);
		const result = sink.sent.at(-1) as Record<string, unknown>;
		expect(result).toMatchObject({
			type: 'task-execution-result',
			status: 'failed',
			cancelled: true,
			dispatchId: frame.dispatchId,
		});
		// The control plane owns the neutral terminal wording (issue #305), so the
		// frame deliberately carries no `error` of its own.
		expect(result.error).toBeUndefined();
		expect(result.retryDelayMs).toBeUndefined();
		// An ordinary abort began no delivery (issue #1053).
		expect(result.failureKind).toBeUndefined();
	});

	// Issue #1053: a phase stopped mid-delivery reports that on the cancelled frame, so
	// the control plane keeps a Review's review-dispatch claim when a verdict may
	// already be out there — still a cancellation, never a deferral.
	it('reports a cancellation that stopped the phase mid-delivery', async () => {
		const sink = recordingSink();
		let started: (signal: AbortSignal) => void = () => {};
		const signalSeen = new Promise<AbortSignal>((resolve) => {
			started = resolve;
		});
		const frame = ciAssignment();
		const run = runAssignmentDbFree(frame, sink, {
			...RUN_OPTIONS,
			deps: depsWith(
				(inputs: AssignedPhaseInputs) =>
					new Promise<PhaseRunResult>((_resolve, reject) => {
						const signal = inputs.signal as AbortSignal;
						signal.addEventListener('abort', () =>
							reject(new DeliveryDeferredError('Review delivery deferred for retry')),
						);
						started(signal);
					}),
			),
		});

		await signalSeen;
		expect(cancelAssignment(frame.dispatchId)).toBe(true);
		await run;

		expect(sink.sent.at(-1)).toMatchObject({
			type: 'task-execution-result',
			status: 'failed',
			cancelled: true,
			failureKind: 'delivery',
			dispatchId: frame.dispatchId,
		});
	});

	it('never runs the phase for an assignment cancelled before it started (issue #912)', async () => {
		// `trackAssignment` runs synchronously before the executor's first await, so a
		// cancel issued on the very next line lands in the window this guard closes:
		// before the phase — and so before the board move that used to report a pickup
		// for a run that never ran.
		const sink = recordingSink();
		const runPhase = vi.fn(async () => ({ agent: agentResult() }) as PhaseRunResult);
		const frame = ciAssignment();
		const run = runAssignmentDbFree(frame, sink, { ...RUN_OPTIONS, deps: depsWith(runPhase) });

		expect(cancelAssignment(frame.dispatchId)).toBe(true);
		await run;

		expect(runPhase).not.toHaveBeenCalled();
		// The worker never claimed to be running what it refused to start.
		expect(sink.sent.some((frame) => frame.state === 'running')).toBe(false);
		// …and settles the same terminal frame an in-flight cancellation produces.
		expect(sink.sent.at(-1)).toMatchObject({
			type: 'task-execution-result',
			status: 'failed',
			cancelled: true,
			dispatchId: frame.dispatchId,
		});
	});

	it('is a no-op for a dispatch this worker is not running', () => {
		expect(cancelAssignment(UNKNOWN_DISPATCH_ID)).toBe(false);
	});

	it('drops the assignment from the registry once it settles', async () => {
		const sink = recordingSink();
		const frame = ciAssignment();
		await runAssignmentDbFree(frame, sink, {
			...RUN_OPTIONS,
			deps: depsWith(async () => ({ agent: agentResult() })),
		});

		expect(sink.sent.at(-1)).toMatchObject({ status: 'succeeded' });
		// A cancellation arriving after the run settled finds nothing to abort.
		expect(cancelAssignment(frame.dispatchId)).toBe(false);
	});

	it('aborts a running assignment without sending a frame of its own', async () => {
		const sink = recordingSink();
		let started: (signal: AbortSignal) => void = () => {};
		const signalSeen = new Promise<AbortSignal>((resolve) => {
			started = resolve;
		});
		const frame = ciAssignment();
		const run = runAssignmentDbFree(frame, sink, {
			...RUN_OPTIONS,
			deps: depsWith(abortableRunPhase(started)),
		});

		const signal = await signalSeen;
		const cancelSink = recordingSink();
		handleTaskCancel(
			{
				type: 'task-cancel',
				dispatchId: frame.dispatchId,
				runId: frame.runId,
				phase: frame.phase,
				taskId: frame.taskId,
			},
			cancelSink,
			silentLogger,
		);
		await run;

		expect(signal.aborted).toBe(true);
		// The run's own failure path settles it; a second terminal frame from the cancel
		// handler would race that one.
		expect(cancelSink.sent).toEqual([]);
		expect(sink.sent.at(-1)).toMatchObject({ status: 'failed', cancelled: true });
	});

	// Issue #1139: the router stops a pinned continuation's orphan with
	// `preserveCheckout`, because the retry taking over is pinned to this checkout.
	// The aborted phase's real cleanup (`cleanupUnlessPreserved`) then preserves it —
	// a host-local pin for the run, lease released — instead of removing it, and the
	// terminal frame is the same cancelled one either way.
	describe('a stop that asks to keep the checkout', () => {
		let root: string | undefined;
		afterEach(() => {
			if (root) rmSync(root, { recursive: true, force: true });
			root = undefined;
		});

		/** Cancel an in-flight assignment through `handleTaskCancel`, letting its phase settle the worktree. */
		async function cancelInFlight(preserveCheckout: boolean | undefined) {
			root = mkdtempSync(join(tmpdir(), 'swarm-cancel-preserve-'));
			const sink = recordingSink();
			// The pin is keyed on the run, so the assignment names one.
			const frame = ciAssignment({ runId: '88888888-8888-4888-8888-888888888888' });
			let started: () => void = () => {};
			const running = new Promise<void>((resolve) => {
				started = resolve;
			});
			let removed = false;
			let stateRoot = '';
			const runPhase = vi.fn(
				(inputs: AssignedPhaseInputs) =>
					new Promise<PhaseRunResult>((_resolve, reject) => {
						const worktrees = inputs.worktrees as GitWorktreeManager;
						stateRoot = join(inputs.project.repoRoot, inputs.project.worktreeRoot, '.swarm-state');
						// Removing a checkout needs git; what matters is whether it is asked for.
						vi.spyOn(worktrees, 'cleanup').mockImplementation(async () => {
							removed = true;
						});
						(inputs.signal as AbortSignal).addEventListener('abort', () => {
							void cleanupUnlessPreserved(
								worktrees,
								inputs.taskId,
								false,
								'test phase',
								inputs.runId,
							).then(() =>
								reject(
									new AgentRunError(
										'aborted',
										{ kind: 'aborted' },
										agentResult({ exitCode: null }),
									),
								),
							);
						});
						started();
					}),
			);
			const run = runAssignmentDbFree(frame, sink, {
				...RUN_OPTIONS,
				checkouts: [{ repoRoot: root }],
				deps: depsWith(runPhase),
			});

			await running;
			handleTaskCancel(
				{
					type: 'task-cancel',
					dispatchId: frame.dispatchId,
					runId: frame.runId,
					phase: frame.phase,
					taskId: frame.taskId,
					...(preserveCheckout === undefined ? {} : { preserveCheckout }),
				},
				recordingSink(),
				silentLogger,
			);
			await run;

			// Nothing pinned leaves no state directory at all.
			const pins = existsSync(stateRoot)
				? readdirSync(stateRoot).filter((name) => name.endsWith('.pin.json'))
				: [];
			const pin = pins[0]
				? (JSON.parse(readFileSync(join(stateRoot, pins[0]), 'utf8')) as { ownerKey: string })
				: undefined;
			return { frame, result: sink.sent.at(-1), removed, pin };
		}

		it('preserves the checkout for the run instead of removing it', async () => {
			const { frame, result, removed, pin } = await cancelInFlight(true);

			expect(removed).toBe(false);
			expect(pin?.ownerKey).toBe(frame.runId);
			expect(result).toEqual({
				type: 'task-execution-result',
				dispatchId: frame.dispatchId,
				runId: frame.runId,
				phase: frame.phase,
				taskId: frame.taskId,
				status: 'failed',
				cancelled: true,
			});
		});

		it('removes the checkout for a stop that does not ask to keep it', async () => {
			const { frame, result, removed, pin } = await cancelInFlight(undefined);

			expect(removed).toBe(true);
			expect(pin).toBeUndefined();
			expect(result).toEqual({
				type: 'task-execution-result',
				dispatchId: frame.dispatchId,
				runId: frame.runId,
				phase: frame.phase,
				taskId: frame.taskId,
				status: 'failed',
				cancelled: true,
			});
		});
	});

	// Issue #724: the worker is the only party that knows the phase is no longer
	// executing here, so it answers rather than leaving the run on the control
	// plane's `timeoutMs + RESULT_WAIT_MARGIN_MS` timer.
	it('answers a cancel for a dispatch not running here with the terminal cancelled result', () => {
		const sink = recordingSink();
		const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

		handleTaskCancel(
			{
				type: 'task-cancel',
				dispatchId: UNKNOWN_DISPATCH_ID,
				runId: UNKNOWN_RUN_ID,
				phase: 'review',
				taskId: '724',
			},
			sink,
			logger,
		);

		expect(sink.sent).toEqual([
			{
				type: 'task-execution-result',
				dispatchId: UNKNOWN_DISPATCH_ID,
				runId: UNKNOWN_RUN_ID,
				phase: 'review',
				taskId: '724',
				status: 'failed',
				cancelled: true,
			},
		]);
		// No `error`: the control plane substitutes its own neutral wording (issue #305).
		expect(sink.sent[0].error).toBeUndefined();
		expect(logger.error).not.toHaveBeenCalled();
	});

	it('logs and ignores a cancel that names no phase/task, rather than sending a malformed frame', () => {
		const sink = recordingSink();
		const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

		// What a control plane predating issue #724 pushes.
		handleTaskCancel({ type: 'task-cancel', dispatchId: UNKNOWN_DISPATCH_ID }, sink, logger);

		expect(sink.sent).toEqual([]);
		expect(logger.info).toHaveBeenCalledTimes(1);
		expect(logger.error).not.toHaveBeenCalled();
	});
});

/**
 * The streaming wrapper both executors compose. Since the control plane owns the
 * `run_output_events` write (`@/router/stream-log-persistence.js`), a `stream-log`
 * line is the only way anything reaches the run page — which is why the silence
 * heartbeat (issue #356) lives here rather than in the worker-local batcher, and
 * why a remote worker gets it at all.
 */
describe('createAssignmentRunAgent silence heartbeat', () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	/** Every line streamed so far, across batches, in order. */
	function streamed(sink: ReturnType<typeof recordingSink>): string[] {
		return sink.sent
			.filter((f) => f.type === 'stream-log')
			.flatMap((f) => f.lines as Array<{ content: string }>)
			.map((l) => l.content);
	}

	/** A base runner that stays pending until the test finishes it. */
	function pendingBase(): {
		base: typeof runAgentCli;
		emit: (line: string) => void;
		finish: () => void;
	} {
		let onStdout: ((line: string) => void) | undefined;
		let resolve: ((result: AgentCliResult) => void) | undefined;
		const base = ((options: { onStdout?: (line: string) => void }) => {
			onStdout = options.onStdout;
			return new Promise<AgentCliResult>((r) => {
				resolve = r;
			});
		}) as unknown as typeof runAgentCli;
		return {
			base,
			emit: (line) => onStdout?.(line),
			finish: () => resolve?.(agentResult()),
		};
	}

	it('streams a still-running line for a silent claude run, and stops once it settles', async () => {
		const sink = recordingSink();
		const { base, finish } = pendingBase();
		const run = createAssignmentRunAgent(
			ciAssignment(),
			sink,
			base,
		)({
			cli: 'claude',
			args: [],
			cwd: '/wt',
		});

		// A little past each interval, so the heartbeat's own batch window flushes.
		await vi.advanceTimersByTimeAsync(30_100);
		await vi.advanceTimersByTimeAsync(30_100);
		expect(streamed(sink)).toEqual([
			'Still running — no output for 30s.\n',
			'Still running — no output for 30s.\n',
		]);

		finish();
		await run;
		const afterRun = streamed(sink).length;
		await vi.advanceTimersByTimeAsync(120_000);
		expect(streamed(sink)).toHaveLength(afterRun);
	});

	it('postpones the heartbeat whenever the run actually says something', async () => {
		const sink = recordingSink();
		const { base, emit, finish } = pendingBase();
		const run = createAssignmentRunAgent(
			ciAssignment(),
			sink,
			base,
		)({
			cli: 'claude',
			args: [],
			cwd: '/wt',
		});

		await vi.advanceTimersByTimeAsync(25_000);
		emit('Tool started: Bash');
		await vi.advanceTimersByTimeAsync(25_000);
		expect(streamed(sink)).toEqual(['Tool started: Bash\n']);

		await vi.advanceTimersByTimeAsync(5_100);
		expect(streamed(sink)).toEqual([
			'Tool started: Bash\n',
			'Still running — no output for 30s.\n',
		]);

		finish();
		await run;
	});

	it('leaves the other CLIs without a heartbeat', async () => {
		const sink = recordingSink();
		const { base, finish } = pendingBase();
		const run = createAssignmentRunAgent(
			ciAssignment(),
			sink,
			base,
		)({
			cli: 'codex',
			args: [],
			cwd: '/wt',
		});

		await vi.advanceTimersByTimeAsync(120_000);
		expect(streamed(sink)).toEqual([]);

		finish();
		await run;
	});
});

describe('fromAssignedWorkItem', () => {
	it('round-trips the transport work-item subset back to a PM WorkItem', () => {
		const workItem = fromAssignedWorkItem({
			id: 'PVTI_1',
			title: 'Do it',
			description: 'body',
			url: 'https://example.com/1',
			status: 'Planning',
			statusId: '3fe662f4',
			taskRef: '42',
			taskRepository: 'acme/backend',
			key: 'VT-1558',
			labels: [{ id: 'LA_1', name: 'swarm', color: 'ededed' }],
			assignees: [{ handle: 'octocat', displayName: 'The Octocat' }],
		});
		expect(workItem).toMatchObject({
			key: 'VT-1558',
			id: 'PVTI_1',
			title: 'Do it',
			// A bare artifact number names nothing, so the repository numbering it comes
			// back off the frame with it (issue #710).
			taskRef: '42',
			taskRepository: 'acme/backend',
			labels: [{ id: 'LA_1', name: 'swarm', color: 'ededed' }],
			assignees: [{ handle: 'octocat', displayName: 'The Octocat' }],
		});
	});

	// Router/worker version skew: the field is additive and optional in both
	// directions, so a frame from a router predating it still reconstructs.
	it('reconstructs a frame carrying neither linkage field', () => {
		const workItem = fromAssignedWorkItem({
			id: 'PVTI_1',
			title: 'Do it',
			description: 'body',
			url: 'https://example.com/1',
			labels: [],
			assignees: [],
		});
		expect(workItem.taskRef).toBeUndefined();
		expect(workItem.taskRepository).toBeUndefined();
		expect(workItem.key).toBeUndefined();
	});
});
