import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectRecord } from '@/config/schema.js';
import type { CliQuotaSnapshot } from '@/harness/quota.js';
import { DEFAULT_WORKER_SUPPORTED_PHASES, type Worker } from '@/identity/worker.js';
import {
	MissingWorkerScmCredentialError,
	missingOperatorCredentialReason,
} from '@/identity/worker-scm-credential.js';
import type { ReviewVerdictLedger } from '@/pipeline/review-ledger.js';
import type { PMProvider } from '@/pm/types.js';
import {
	type DeliveryResult,
	handleAbandonReviewVerdict,
	handleAddBlockedBy,
	handleAddPmComment,
	handleAddPmLabel,
	handleCreateWorkItem,
	handleFindPmComment,
	handleFindWorkItem,
	handleFindWorkItemByMarker,
	handleFindWorkItemForArtifact,
	handleListBlockers,
	handleListDependents,
	handleMarkReviewVerdict,
	handleMoveWorkItem,
	handlePostComment,
	handlePriorReview,
	handleReportCheckoutDiscard,
	handleReportCliLogin,
	handleReportCliQuota,
	handleReportWorkerUpdate,
	handleReportWorktreeSweep,
	handleScheduleFollowUpReview,
	handleSubmitReview,
	handleUpdateWorkItem,
	isExecutingClaimOf,
	NON_ROUTABLE_ENROLLMENT_DELIVERY_REASON,
	ORPHANED_DISPATCH_DELIVERY_REASON,
	type WorkerDeliveryDeps,
} from '@/router/worker-delivery.js';
import type { ScmDeliveryProvider } from '@/scm/delivery.js';
import { TRANSPORT_PROTOCOL_VERSION } from '@/transport/protocol.js';
import {
	createMockProjectConfig,
	createMockProjectRecord,
	createMockPullRequestContext,
	createMockPullRequestReview,
	createMockWorkItem,
	toProjectRecord,
} from '../../helpers/factories.js';

const WORKER_ID = '11111111-1111-4111-8111-111111111111';
const OWNER_ID = '22222222-2222-4222-8222-222222222222';
const CREDENTIAL = 'raw-worker-credential-secret';
const RESOLVED_PAT = 'ghp-reviewer-pat-should-never-leak';
/** A GitHub board Status option ID — must never be what crosses the wire (RULES.md §2). */
const BOARD_OPTION_ID = '47fc9ee4';

function makeWorker(overrides: Partial<Worker> = {}): Worker {
	const worker: Worker = {
		id: WORKER_ID,
		ownerUserId: OWNER_ID,
		displayName: 'ada-laptop',
		capabilities: ['claude'],
		// No declaration (issue #783), so the probe is the effective set.
		probedCapabilities: ['claude'],
		declaredCapabilities: null,
		supportedPhases: [...DEFAULT_WORKER_SUPPORTED_PHASES],
		repositories: [],
		hostname: null,
		drainingSince: null,
		update: null,
		version: null,
		worktreeSweep: null,
		build: null,
		supervision: 'unknown',
		createdAt: new Date('2026-01-01T00:00:00Z'),
		updatedAt: new Date('2026-01-01T00:00:00Z'),
		...overrides,
	};
	// Keep the two CLI fields in step when a test overrides only `capabilities`.
	return { ...worker, probedCapabilities: overrides.probedCapabilities ?? worker.capabilities };
}

/** A delivery provider whose metadata ops record their input and return fixed ids. */
function makeDelivery(overrides: Partial<ScmDeliveryProvider> = {}): ScmDeliveryProvider {
	return {
		commitIdentity: { name: 'reviewer', email: 'reviewer@users.noreply.github.com' },
		findPullRequest: vi.fn(),
		createPullRequest: vi.fn(),
		pushBranch: vi.fn(),
		submitReview: vi.fn().mockResolvedValue(77),
		readPullRequestContext: vi.fn(async () => createMockPullRequestContext()),
		readReview: vi.fn(async () => createMockPullRequestReview()),
		postComment: vi.fn().mockResolvedValue(88),
		...overrides,
	};
}

/** A PM provider whose write ops record their input and return a fixed comment id. */
function makePmProvider(overrides: Partial<PMProvider> = {}): PMProvider {
	return {
		type: 'github-projects',
		supportsAssignees: true,
		supportsDependencies: true,
		getWorkItem: vi.fn(),
		listWorkItems: vi.fn(),
		findWorkItemByUrlSuffix: vi.fn().mockResolvedValue(undefined),
		findWorkItemForArtifact: vi.fn().mockResolvedValue(undefined),
		findWorkItemByDescriptionMarker: vi.fn().mockResolvedValue(undefined),
		moveWorkItem: vi.fn().mockResolvedValue(undefined),
		closeWorkItem: vi.fn().mockResolvedValue(undefined),
		addComment: vi.fn().mockResolvedValue('IC_kwComment'),
		findComment: vi.fn(),
		createWorkItem: vi.fn(),
		updateWorkItem: vi.fn(),
		addLabel: vi.fn(),
		listBlockers: vi.fn(),
		listDependents: vi.fn(),
		addBlockedBy: vi.fn(),
		resolveItemRepository: vi.fn(),
		...overrides,
	};
}

/** A review-verdict ledger whose ops record their input and return fixed slots. */
function makeReviewLedger(overrides: Partial<ReviewVerdictLedger> = {}): ReviewVerdictLedger {
	return {
		getPriorSubmittedReview: vi.fn().mockResolvedValue(undefined),
		markReviewVerdictSubmitted: vi.fn().mockResolvedValue({ id: 'verdict-1', ordinal: 1 }),
		abandonReviewVerdict: vi.fn().mockResolvedValue(undefined),
		...overrides,
	};
}

function makeDeps(overrides: Partial<WorkerDeliveryDeps> = {}): WorkerDeliveryDeps {
	const record = toProjectRecord(createMockProjectConfig());
	return {
		resolveWorkerByCredential: vi.fn().mockResolvedValue(makeWorker()),
		findProjectRecordById: vi.fn(
			async (id: string): Promise<ProjectRecord | undefined> =>
				id === record.id ? record : undefined,
		),
		findEnrollment: vi.fn().mockResolvedValue({ status: 'active', sharingConsent: true }),
		isDispatchInFlightOn: vi.fn().mockResolvedValue(false),
		// No dispatch is orphaned unless a test says so (issue #1073).
		isDispatchOrphaned: vi.fn().mockReturnValue(false),
		buildScmDelivery: vi.fn().mockResolvedValue(makeDelivery()),
		buildOperatorScmDelivery: vi.fn().mockResolvedValue(makeDelivery()),
		buildPmProvider: vi.fn(() => makePmProvider()),
		reviewLedger: makeReviewLedger(),
		scheduleFollowUpReview: vi.fn().mockResolvedValue(undefined),
		persistCliQuota: vi.fn().mockResolvedValue(undefined),
		releaseCliLoggedOut: vi.fn().mockResolvedValue(false),
		promoteAvailabilityWaits: vi.fn().mockResolvedValue(0),
		recordWorkerUpdateReport: vi.fn().mockResolvedValue(makeWorker()),
		recordWorktreeSweepReport: vi.fn().mockResolvedValue(makeWorker()),
		settleCheckoutDiscard: vi.fn().mockResolvedValue(true),
		advanceWorkerRollout: vi.fn(),
		...overrides,
	};
}

function reviewBody(overrides: Record<string, unknown> = {}) {
	return {
		projectId: 'swarm',
		prNumber: 42,
		verdict: 'approve',
		body: 'Looks good',
		deliveryId: 'delivery-1',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	};
}

function commentBody(overrides: Record<string, unknown> = {}) {
	return {
		projectId: 'swarm',
		prNumber: 42,
		body: 'Addressed the review',
		deliveryId: 'delivery-2',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	};
}

function moveBody(overrides: Record<string, unknown> = {}) {
	return {
		projectId: 'swarm',
		itemId: 'PVTI_item1',
		status: 'inReview',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	};
}

function pmCommentBody(overrides: Record<string, unknown> = {}) {
	return {
		projectId: 'swarm',
		itemId: 'PVTI_item1',
		body: 'Plan posted',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	};
}

describe('handleSubmitReview', () => {
	beforeEach(() => vi.clearAllMocks());

	// The wire schema still accepts `comment` so an older worker's frame isn't
	// rejected wholesale, but SWARM stopped producing the verdict (issue #470): it
	// clears no review gate and dispatches no follow-up, so submitting one strands
	// the PR. The rejection is explicit here rather than schema-level so the worker
	// gets a legible reason.
	it('rejects the removed comment verdict with a legible reason, before authenticating', async () => {
		const submitReview = vi.fn();
		const buildScmDelivery = vi.fn().mockResolvedValue(makeDelivery({ submitReview }));
		const deps = makeDeps({ buildScmDelivery });

		const result = await handleSubmitReview(deps, CREDENTIAL, reviewBody({ verdict: 'comment' }));

		expect(result.status).toBe(400);
		expect(result.json).toEqual({
			reason: 'the comment verdict was removed (issue #470) — upgrade the worker',
		});
		expect(submitReview).not.toHaveBeenCalled();
		expect(buildScmDelivery).not.toHaveBeenCalled();
	});

	it('submits the review under the reviewer persona and returns the id', async () => {
		const submitReview = vi.fn().mockResolvedValue(77);
		const buildScmDelivery = vi.fn().mockResolvedValue(makeDelivery({ submitReview }));
		const deps = makeDeps({ buildScmDelivery });

		const result = await handleSubmitReview(deps, CREDENTIAL, reviewBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ reviewId: 77 });
		expect(buildScmDelivery).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm' }),
			'reviewer',
		);
		expect(deps.buildOperatorScmDelivery).not.toHaveBeenCalled();
		expect(submitReview).toHaveBeenCalledWith({
			prNumber: 42,
			verdict: 'approve',
			body: 'Looks good',
			deliveryId: 'delivery-1',
		});
	});

	it('rejects an unknown credential with 401 and never echoes the credential or PAT', async () => {
		const deps = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });

		const result = await handleSubmitReview(deps, 'bogus', reviewBody());

		expect(result.status).toBe(401);
		expect(result.json).toEqual({ authenticated: false });
		const serialized = JSON.stringify(result.json);
		expect(serialized).not.toContain('bogus');
		expect(serialized).not.toContain(RESOLVED_PAT);
		expect(deps.buildScmDelivery).not.toHaveBeenCalled();
	});

	it('rejects an absent credential with 401 without resolving a worker', async () => {
		const deps = makeDeps();
		const result = await handleSubmitReview(deps, undefined, reviewBody());
		expect(result.status).toBe(401);
		expect(deps.resolveWorkerByCredential).not.toHaveBeenCalled();
	});

	it('returns 404 for an unknown project', async () => {
		const deps = makeDeps();
		const result = await handleSubmitReview(deps, CREDENTIAL, reviewBody({ projectId: 'nope' }));
		expect(result.status).toBe(404);
		expect(deps.buildScmDelivery).not.toHaveBeenCalled();
	});

	it('returns 403 when the worker is not enrolled in the project', async () => {
		const deps = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		const result = await handleSubmitReview(deps, CREDENTIAL, reviewBody());
		expect(result.status).toBe(403);
		expect(deps.buildScmDelivery).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body', async () => {
		const deps = makeDeps();
		const result = await handleSubmitReview(deps, CREDENTIAL, reviewBody({ verdict: 'lgtm' }));
		expect(result.status).toBe(400);
		expect(deps.resolveWorkerByCredential).not.toHaveBeenCalled();
	});

	it('returns 400 for a protocol-version mismatch', async () => {
		const deps = makeDeps();
		const result = await handleSubmitReview(
			deps,
			CREDENTIAL,
			reviewBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
		);
		expect(result.status).toBe(400);
		expect(result.json).toMatchObject({ protocolVersion: TRANSPORT_PROTOCOL_VERSION });
		expect(deps.resolveWorkerByCredential).not.toHaveBeenCalled();
	});

	it('answers 503 with persona credential unavailable when the reviewer PAT is missing', async () => {
		const deps = makeDeps({
			buildScmDelivery: vi
				.fn()
				.mockRejectedValue(new Error(`No reviewer credential configured: ${RESOLVED_PAT}`)),
		});

		const result = await handleSubmitReview(deps, CREDENTIAL, reviewBody());

		expect(result.status).toBe(503);
		expect(result.json).toEqual({ reason: 'persona credential unavailable', persona: 'reviewer' });
		expect(JSON.stringify(result.json)).not.toContain(RESOLVED_PAT);
	});

	it('answers 503 with persona identity unresolved when buildScmDelivery fails with a non-credential error', async () => {
		const deps = makeDeps({
			buildScmDelivery: vi
				.fn()
				.mockRejectedValue(
					new Error(`Could not resolve GitHub identity for reviewer persona: ${RESOLVED_PAT}`),
				),
		});

		const result = await handleSubmitReview(deps, CREDENTIAL, reviewBody());

		expect(result.status).toBe(503);
		expect(result.json).toEqual({ reason: 'persona identity unresolved', persona: 'reviewer' });
		expect(JSON.stringify(result.json)).not.toContain(RESOLVED_PAT);
	});
});

describe('handlePostComment', () => {
	beforeEach(() => vi.clearAllMocks());

	it('posts the comment and returns the id', async () => {
		const postComment = vi.fn().mockResolvedValue(88);
		const deps = makeDeps({
			buildScmDelivery: vi.fn().mockResolvedValue(makeDelivery({ postComment })),
		});

		const result = await handlePostComment(deps, CREDENTIAL, commentBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ commentId: 88 });
		expect(postComment).toHaveBeenCalledWith({
			prNumber: 42,
			body: 'Addressed the review',
			deliveryId: 'delivery-2',
		});
	});

	it("posts an implementer reply with the requesting worker's stored operator credential (issue #1152)", async () => {
		const postComment = vi.fn().mockResolvedValue(88);
		const buildOperatorScmDelivery = vi.fn().mockResolvedValue(makeDelivery({ postComment }));
		const deps = makeDeps({ buildOperatorScmDelivery });

		const result = await handlePostComment(
			deps,
			CREDENTIAL,
			commentBody({ persona: 'implementer' }),
		);

		expect(result.status).toBe(200);
		expect(buildOperatorScmDelivery).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm' }),
			expect.objectContaining({ id: WORKER_ID }),
		);
		expect(deps.buildScmDelivery).not.toHaveBeenCalled();
		expect(postComment).toHaveBeenCalledTimes(1);
	});

	it('authors the reply as whichever worker the credential resolved to, not a fixed host account', async () => {
		const otherWorkerId = '33333333-3333-4333-8333-333333333333';
		const deps = makeDeps({
			resolveWorkerByCredential: vi
				.fn()
				.mockResolvedValue(makeWorker({ id: otherWorkerId, displayName: 'grace-desktop' })),
		});

		const result = await handlePostComment(
			deps,
			CREDENTIAL,
			commentBody({ persona: 'implementer' }),
		);

		expect(result.status).toBe(200);
		expect(deps.buildOperatorScmDelivery).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ id: otherWorkerId, displayName: 'grace-desktop' }),
		);
	});

	it('falls back to the reviewer persona for a client that sends none', async () => {
		const buildScmDelivery = vi.fn().mockResolvedValue(makeDelivery());
		const deps = makeDeps({ buildScmDelivery });

		expect((await handlePostComment(deps, CREDENTIAL, commentBody())).status).toBe(200);
		expect(buildScmDelivery).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm' }),
			'reviewer',
		);
		expect(deps.buildOperatorScmDelivery).not.toHaveBeenCalled();
	});

	it('enforces auth and enrollment before touching the PAT', async () => {
		const unknown = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });
		expect(
			(await handlePostComment(unknown, 'bogus', commentBody({ persona: 'implementer' }))).status,
		).toBe(401);
		expect(unknown.buildOperatorScmDelivery).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handlePostComment(unenrolled, CREDENTIAL, commentBody())).status).toBe(403);
		expect(unenrolled.buildScmDelivery).not.toHaveBeenCalled();
		expect(
			(await handlePostComment(unenrolled, CREDENTIAL, commentBody({ persona: 'implementer' })))
				.status,
		).toBe(403);
		expect(unenrolled.buildOperatorScmDelivery).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body', async () => {
		const deps = makeDeps();
		const result = await handlePostComment(deps, CREDENTIAL, commentBody({ body: '' }));
		expect(result.status).toBe(400);
	});

	it('returns 400 for an unknown persona rather than guessing one', async () => {
		const deps = makeDeps();
		const result = await handlePostComment(deps, CREDENTIAL, commentBody({ persona: 'operator' }));
		expect(result.status).toBe(400);
		expect(deps.buildScmDelivery).not.toHaveBeenCalled();
	});

	it('answers an actionable 503 when the requesting worker has no stored operator credential', async () => {
		// The credential can be removed between the dispatch that checked it and the
		// reply. Letting the throw escape makes it a reason-less 500, so the worker's
		// log — and the failed run's comment — would never name what to set.
		const error = new MissingWorkerScmCredentialError(
			WORKER_ID,
			'ada-laptop',
			'github',
			`No operator SCM credential stored (${RESOLVED_PAT})`,
		);
		const deps = makeDeps({ buildOperatorScmDelivery: vi.fn().mockRejectedValue(error) });

		const result = await handlePostComment(
			deps,
			CREDENTIAL,
			commentBody({ persona: 'implementer' }),
		);

		expect(result.status).toBe(503);
		expect(result.json).toEqual({
			reason: missingOperatorCredentialReason(error),
			persona: 'implementer',
		});
		expect(result.json.reason).toContain(`/workers/${WORKER_ID}`);
		expect(result.json.reason).toContain('github');
		expect(result.json.reason).toContain('set-scm-credential');
		expect(JSON.stringify(result.json)).not.toContain(RESOLVED_PAT);
		expect(JSON.stringify(result.json)).not.toContain(CREDENTIAL);
	});

	it('answers 503 persona identity unresolved when the stored credential resolves no account', async () => {
		const deps = makeDeps({
			buildOperatorScmDelivery: vi
				.fn()
				.mockRejectedValue(
					new Error(`Could not resolve GitHub identity for the operator token ${RESOLVED_PAT}`),
				),
		});

		const result = await handlePostComment(
			deps,
			CREDENTIAL,
			commentBody({ persona: 'implementer' }),
		);

		expect(result.status).toBe(503);
		expect(result.json).toEqual({ reason: 'persona identity unresolved', persona: 'implementer' });
		expect(JSON.stringify(result.json)).not.toContain(RESOLVED_PAT);
	});

	it('answers 503 with a generic reason when the operator credential cannot be resolved', async () => {
		const deps = makeDeps({
			buildOperatorScmDelivery: vi
				.fn()
				.mockRejectedValue(new Error(`Failed to decrypt stored credential: ${RESOLVED_PAT}`)),
		});

		const result = await handlePostComment(
			deps,
			CREDENTIAL,
			commentBody({ persona: 'implementer' }),
		);

		expect(result.status).toBe(503);
		expect(result.json).toEqual({
			reason: 'persona credential unavailable',
			persona: 'implementer',
		});
		expect(JSON.stringify(result.json)).not.toContain(RESOLVED_PAT);
		expect(JSON.stringify(result.json)).not.toContain(CREDENTIAL);
	});
});

describe('control-plane delivery seam', () => {
	beforeEach(() => vi.clearAllMocks());

	it('carries only the review metadata to the reviewer PAT and round-trips the id', async () => {
		// A `buildScmDelivery` standing in for the server-side reviewer-PAT write:
		// it asserts exactly the verdict + body reached it (proving only metadata
		// crossed, never a repository tree) and returns a review id.
		const submitReview = vi.fn(
			async (input: { prNumber: number; verdict: string; body: string; deliveryId: string }) => {
				expect(input).toEqual({
					prNumber: 42,
					verdict: 'request-changes',
					body: 'Please fix the null check',
					deliveryId: 'delivery-9',
				});
				return 4242;
			},
		);
		const deps = makeDeps({
			buildScmDelivery: vi.fn().mockResolvedValue(makeDelivery({ submitReview })),
		});

		const result = await handleSubmitReview(
			deps,
			CREDENTIAL,
			reviewBody({
				verdict: 'request-changes',
				body: 'Please fix the null check',
				deliveryId: 'delivery-9',
			}),
		);

		expect(result.json).toEqual({ reviewId: 4242 });
	});
});

describe('handleMoveWorkItem', () => {
	beforeEach(() => vi.clearAllMocks());

	it('moves the card under the server-side PM credential and returns an empty body', async () => {
		const moveWorkItem = vi.fn().mockResolvedValue(undefined);
		const buildPmProvider = vi.fn(() => makePmProvider({ moveWorkItem }));
		const deps = makeDeps({ buildPmProvider });

		const result = await handleMoveWorkItem(deps, CREDENTIAL, moveBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({});
		expect(buildPmProvider).toHaveBeenCalledWith(expect.objectContaining({ id: 'swarm' }));
		// The canonical status key crosses the wire, never a board option ID (RULES.md §2);
		// resolving it to an option ID is the adapter's job, server-side.
		expect(moveWorkItem).toHaveBeenCalledWith('PVTI_item1', 'inReview');
		expect(moveWorkItem).not.toHaveBeenCalledWith('PVTI_item1', BOARD_OPTION_ID);
	});

	it('rejects an unknown credential with 401 and never echoes the credential or PM credential', async () => {
		const deps = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });

		const result = await handleMoveWorkItem(deps, 'bogus', moveBody());

		expect(result.status).toBe(401);
		expect(result.json).toEqual({ authenticated: false });
		const serialized = JSON.stringify(result.json);
		expect(serialized).not.toContain('bogus');
		expect(serialized).not.toContain(RESOLVED_PAT);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});

	it('rejects an absent credential with 401 without resolving a worker', async () => {
		const deps = makeDeps();
		const result = await handleMoveWorkItem(deps, undefined, moveBody());
		expect(result.status).toBe(401);
		expect(deps.resolveWorkerByCredential).not.toHaveBeenCalled();
	});

	it('returns 404 for an unknown project', async () => {
		const deps = makeDeps();
		const result = await handleMoveWorkItem(deps, CREDENTIAL, moveBody({ projectId: 'nope' }));
		expect(result.status).toBe(404);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});

	it('returns 403 when the worker is not enrolled in the project', async () => {
		const deps = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		const result = await handleMoveWorkItem(deps, CREDENTIAL, moveBody());
		expect(result.status).toBe(403);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body', async () => {
		const deps = makeDeps();
		const result = await handleMoveWorkItem(deps, CREDENTIAL, moveBody({ itemId: '' }));
		expect(result.status).toBe(400);
		expect(deps.resolveWorkerByCredential).not.toHaveBeenCalled();
	});

	it('returns 400 for a protocol-version mismatch', async () => {
		const deps = makeDeps();
		const result = await handleMoveWorkItem(
			deps,
			CREDENTIAL,
			moveBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
		);
		expect(result.status).toBe(400);
		expect(result.json).toMatchObject({ protocolVersion: TRANSPORT_PROTOCOL_VERSION });
		expect(deps.resolveWorkerByCredential).not.toHaveBeenCalled();
	});
});

describe('handleAddPmComment', () => {
	beforeEach(() => vi.clearAllMocks());

	it('posts the comment on the backing item and returns the created id', async () => {
		const addComment = vi.fn().mockResolvedValue('IC_kw42');
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ addComment })) });

		const result = await handleAddPmComment(deps, CREDENTIAL, pmCommentBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ commentId: 'IC_kw42' });
		expect(addComment).toHaveBeenCalledWith('PVTI_item1', 'Plan posted');
	});

	it('enforces auth and enrollment before touching the PM credential', async () => {
		const unknown = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });
		expect((await handleAddPmComment(unknown, 'bogus', pmCommentBody())).status).toBe(401);
		expect(unknown.buildPmProvider).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleAddPmComment(unenrolled, CREDENTIAL, pmCommentBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body', async () => {
		const deps = makeDeps();
		const result = await handleAddPmComment(deps, CREDENTIAL, pmCommentBody({ body: '' }));
		expect(result.status).toBe(400);
	});
});

/** A ledger request body — the worker sends PR coordinates only, never the repository. */
function priorReviewBody(overrides: Record<string, unknown> = {}) {
	return {
		projectId: 'swarm',
		prNumber: '42',
		currentHeadSha: 'deadbeef',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	};
}

function markLedgerBody(overrides: Record<string, unknown> = {}) {
	return {
		projectId: 'swarm',
		prNumber: '42',
		headSha: 'deadbeef',
		verdict: 'request-changes',
		reviewId: '9911',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	};
}

describe('handlePriorReview', () => {
	beforeEach(() => vi.clearAllMocks());

	it('reads the prior verdict with a key derived from the authenticated project', async () => {
		const record = {
			ordinal: 1,
			state: 'submitted' as const,
			verdict: 'request-changes',
			headSha: 'cafe',
		};
		const reviewLedger = makeReviewLedger({
			getPriorSubmittedReview: vi.fn().mockResolvedValue(record),
		});
		const deps = makeDeps({ reviewLedger });

		const result = await handlePriorReview(deps, CREDENTIAL, priorReviewBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ record });
		// projectId + repository come from the project the credential authorized, not
		// from the request — a worker cannot key a row to another project or repo.
		expect(reviewLedger.getPriorSubmittedReview).toHaveBeenCalledWith(
			'swarm',
			'SmartTechBrewery/swarm',
			'42',
			'deadbeef',
		);
	});

	it('answers a first review with an explicit null record', async () => {
		const result = await handlePriorReview(makeDeps(), CREDENTIAL, priorReviewBody());
		expect(result.json).toEqual({ record: null });
	});

	it('enforces auth and enrollment before reading the ledger', async () => {
		const unknownWorker = makeReviewLedger();
		expect(
			(
				await handlePriorReview(
					makeDeps({
						reviewLedger: unknownWorker,
						resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
					}),
					'bogus',
					priorReviewBody(),
				)
			).status,
		).toBe(401);
		expect(unknownWorker.getPriorSubmittedReview).not.toHaveBeenCalled();

		const unenrolledLedger = makeReviewLedger();
		expect(
			(
				await handlePriorReview(
					makeDeps({
						reviewLedger: unenrolledLedger,
						findEnrollment: vi.fn().mockResolvedValue(undefined),
					}),
					CREDENTIAL,
					priorReviewBody(),
				)
			).status,
		).toBe(403);
		expect(unenrolledLedger.getPriorSubmittedReview).not.toHaveBeenCalled();

		expect(
			(await handlePriorReview(makeDeps(), CREDENTIAL, priorReviewBody({ projectId: 'nope' })))
				.status,
		).toBe(404);
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();
		expect(
			(await handlePriorReview(deps, CREDENTIAL, priorReviewBody({ prNumber: '' }))).status,
		).toBe(400);
		expect(
			(
				await handlePriorReview(
					deps,
					CREDENTIAL,
					priorReviewBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.reviewLedger.getPriorSubmittedReview).not.toHaveBeenCalled();
	});
});

describe('handleMarkReviewVerdict', () => {
	beforeEach(() => vi.clearAllMocks());

	it('marks the slot submitted and returns its ordinal', async () => {
		const reviewLedger = makeReviewLedger({
			markReviewVerdictSubmitted: vi.fn().mockResolvedValue({ id: 'verdict-2', ordinal: 2 }),
		});

		const result = await handleMarkReviewVerdict(
			makeDeps({ reviewLedger }),
			CREDENTIAL,
			markLedgerBody(),
		);

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ slot: { id: 'verdict-2', ordinal: 2 } });
		expect(reviewLedger.markReviewVerdictSubmitted).toHaveBeenCalledWith(
			{
				projectId: 'swarm',
				repository: 'SmartTechBrewery/swarm',
				prNumber: '42',
				headSha: 'deadbeef',
			},
			{ verdict: 'request-changes', reviewId: '9911' },
		);
	});

	it('reports an absent slot as an explicit null rather than omitting it', async () => {
		const reviewLedger = makeReviewLedger({
			markReviewVerdictSubmitted: vi.fn().mockResolvedValue(undefined),
		});
		const result = await handleMarkReviewVerdict(
			makeDeps({ reviewLedger }),
			CREDENTIAL,
			markLedgerBody(),
		);
		expect(result.json).toEqual({ slot: null });
	});

	it('accepts a mark with no review id yet', async () => {
		const reviewLedger = makeReviewLedger();
		const body = markLedgerBody();
		delete (body as Record<string, unknown>).reviewId;
		const result = await handleMarkReviewVerdict(makeDeps({ reviewLedger }), CREDENTIAL, body);

		expect(result.status).toBe(200);
		expect(reviewLedger.markReviewVerdictSubmitted).toHaveBeenCalledWith(expect.anything(), {
			verdict: 'request-changes',
			reviewId: undefined,
		});
	});

	it('enforces auth and enrollment before writing the ledger', async () => {
		const unauthenticated = makeReviewLedger();
		expect(
			(
				await handleMarkReviewVerdict(
					makeDeps({
						reviewLedger: unauthenticated,
						resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
					}),
					'bogus',
					markLedgerBody(),
				)
			).status,
		).toBe(401);
		expect(unauthenticated.markReviewVerdictSubmitted).not.toHaveBeenCalled();

		const unenrolled = makeReviewLedger();
		expect(
			(
				await handleMarkReviewVerdict(
					makeDeps({
						reviewLedger: unenrolled,
						findEnrollment: vi.fn().mockResolvedValue(undefined),
					}),
					CREDENTIAL,
					markLedgerBody(),
				)
			).status,
		).toBe(403);
		expect(unenrolled.markReviewVerdictSubmitted).not.toHaveBeenCalled();
	});
});

describe('handleAbandonReviewVerdict', () => {
	beforeEach(() => vi.clearAllMocks());

	it('releases the pending slot for the authenticated project', async () => {
		const reviewLedger = makeReviewLedger();
		const result = await handleAbandonReviewVerdict(
			makeDeps({ reviewLedger }),
			CREDENTIAL,
			priorReviewBody({ headSha: 'deadbeef', currentHeadSha: undefined }),
		);

		expect(result.status).toBe(200);
		expect(result.json).toEqual({});
		expect(reviewLedger.abandonReviewVerdict).toHaveBeenCalledWith({
			projectId: 'swarm',
			repository: 'SmartTechBrewery/swarm',
			prNumber: '42',
			headSha: 'deadbeef',
		});
	});

	it('enforces auth and enrollment before releasing the slot', async () => {
		const unauthenticated = makeReviewLedger();
		expect(
			(
				await handleAbandonReviewVerdict(
					makeDeps({
						reviewLedger: unauthenticated,
						resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
					}),
					'bogus',
					priorReviewBody({ headSha: 'deadbeef' }),
				)
			).status,
		).toBe(401);
		expect(unauthenticated.abandonReviewVerdict).not.toHaveBeenCalled();

		const unenrolled = makeReviewLedger();
		expect(
			(
				await handleAbandonReviewVerdict(
					makeDeps({
						reviewLedger: unenrolled,
						findEnrollment: vi.fn().mockResolvedValue(undefined),
					}),
					CREDENTIAL,
					priorReviewBody({ headSha: 'deadbeef' }),
				)
			).status,
		).toBe(403);
		expect(unenrolled.abandonReviewVerdict).not.toHaveBeenCalled();
	});
});

describe('handleListBlockers', () => {
	beforeEach(() => vi.clearAllMocks());

	function blockersBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			itemId: 'PVTI_item1',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('reads the item’s blockers under the server-side PM credential', async () => {
		const blockers = [
			{
				id: 'PVTI_blocker',
				reference: '#319',
				url: 'https://github.com/SmartTechBrewery/swarm/issues/319',
				title: 'Prerequisite',
				open: true,
				source: 'dependency' as const,
			},
		];
		const listBlockers = vi.fn().mockResolvedValue(blockers);
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ listBlockers })) });

		const result = await handleListBlockers(deps, CREDENTIAL, blockersBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ blockers });
		expect(listBlockers).toHaveBeenCalledWith('PVTI_item1');
	});

	it('passes through an empty list for an item nothing gates', async () => {
		const deps = makeDeps({
			buildPmProvider: vi.fn(() => makePmProvider({ listBlockers: vi.fn().mockResolvedValue([]) })),
		});
		expect((await handleListBlockers(deps, CREDENTIAL, blockersBody())).json).toEqual({
			blockers: [],
		});
	});

	it('enforces auth and enrollment before touching the PM credential', async () => {
		const unknownWorker = makeDeps({
			resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
		});
		expect((await handleListBlockers(unknownWorker, 'bogus', blockersBody())).status).toBe(401);
		expect(unknownWorker.buildPmProvider).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleListBlockers(unenrolled, CREDENTIAL, blockersBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect(
			(await handleListBlockers(deps, CREDENTIAL, blockersBody({ projectId: 'nope' }))).status,
		).toBe(404);
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();
		expect((await handleListBlockers(deps, CREDENTIAL, blockersBody({ itemId: '' }))).status).toBe(
			400,
		);
		expect(
			(
				await handleListBlockers(
					deps,
					CREDENTIAL,
					blockersBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

// Issue #639 — the reverse edge, served for the same reason as the blockers read:
// the cycle backstop runs inside the phase, so it runs on the worker.
describe('handleListDependents', () => {
	beforeEach(() => vi.clearAllMocks());

	function dependentsBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			itemId: 'PVTI_item1',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('reads the items it blocks under the server-side PM credential', async () => {
		const dependents = [
			{
				reference: '#631',
				url: 'https://github.com/SmartTechBrewery/swarm/issues/631',
				title: 'Per-provider PM credentials',
				open: true,
			},
		];
		const listDependents = vi.fn().mockResolvedValue(dependents);
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ listDependents })) });

		const result = await handleListDependents(deps, CREDENTIAL, dependentsBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ dependents });
		expect(listDependents).toHaveBeenCalledWith('PVTI_item1');
	});

	it('passes through an empty list for an item that blocks nothing', async () => {
		const deps = makeDeps({
			buildPmProvider: vi.fn(() =>
				makePmProvider({ listDependents: vi.fn().mockResolvedValue([]) }),
			),
		});
		expect((await handleListDependents(deps, CREDENTIAL, dependentsBody())).json).toEqual({
			dependents: [],
		});
	});

	it('enforces auth and enrollment before touching the PM credential', async () => {
		const unknownWorker = makeDeps({
			resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
		});
		expect((await handleListDependents(unknownWorker, 'bogus', dependentsBody())).status).toBe(401);
		expect(unknownWorker.buildPmProvider).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleListDependents(unenrolled, CREDENTIAL, dependentsBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect(
			(await handleListDependents(deps, CREDENTIAL, dependentsBody({ projectId: 'nope' }))).status,
		).toBe(404);
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();
		expect(
			(await handleListDependents(deps, CREDENTIAL, dependentsBody({ itemId: '' }))).status,
		).toBe(400);
		expect(
			(
				await handleListDependents(
					deps,
					CREDENTIAL,
					dependentsBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleFindWorkItem', () => {
	beforeEach(() => vi.clearAllMocks());

	function findBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			urlSuffix: '/issues/21',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('resolves the card under the server-side PM credential and projects onto the narrow wire frame', async () => {
		const item = createMockWorkItem({
			id: 'ITEM_21',
			url: 'https://github.com/SmartTechBrewery/swarm/issues/21',
			description: 'Sensitive body text that should not cross wire',
			labels: [{ id: 'l1', name: 'bug' }],
			assignees: [{ handle: 'octocat' }],
		});
		const findWorkItemByUrlSuffix = vi.fn().mockResolvedValue(item);
		const deps = makeDeps({
			buildPmProvider: vi.fn(() => makePmProvider({ findWorkItemByUrlSuffix })),
		});

		const result = await handleFindWorkItem(deps, CREDENTIAL, findBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({
			item: {
				id: 'ITEM_21',
				title: item.title,
				url: 'https://github.com/SmartTechBrewery/swarm/issues/21',
				status: item.status,
				statusId: item.statusId,
			},
		});
		expect(findWorkItemByUrlSuffix).toHaveBeenCalledWith('/issues/21');
	});

	it('answers item: null when no card wraps that URL — an ordinary miss, not a 404', async () => {
		const deps = makeDeps();
		const result = await handleFindWorkItem(deps, CREDENTIAL, findBody());
		expect(result.status).toBe(200);
		expect(result.json).toEqual({ item: null });
	});

	it('enforces auth and enrollment before touching the PM credential', async () => {
		const unknownWorker = makeDeps({
			resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
		});
		expect((await handleFindWorkItem(unknownWorker, 'bogus', findBody())).status).toBe(401);
		expect(unknownWorker.buildPmProvider).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleFindWorkItem(unenrolled, CREDENTIAL, findBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect(
			(await handleFindWorkItem(deps, CREDENTIAL, findBody({ projectId: 'nope' }))).status,
		).toBe(404);
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();
		expect((await handleFindWorkItem(deps, CREDENTIAL, findBody({ urlSuffix: '' }))).status).toBe(
			400,
		);
		expect(
			(
				await handleFindWorkItem(
					deps,
					CREDENTIAL,
					findBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleFindWorkItemByMarker', () => {
	// Issue #543: the read Planning's retried split resolves its already-created
	// child through. Narrow in the same sense as the URL-suffix lookup — one marker
	// in, one card out — so the card comes back on the same projected frame.
	const MARKER = '<!-- swarm-split-child:run-1:0 -->';

	it('resolves the card through the provider and projects the narrow frame', async () => {
		const findWorkItemByDescriptionMarker = vi
			.fn()
			.mockResolvedValue(createMockWorkItem({ id: 'ITEM_61', description: `body\n\n${MARKER}` }));
		const deps = makeDeps({
			buildPmProvider: vi.fn(() => makePmProvider({ findWorkItemByDescriptionMarker })),
		});

		const result = await handleFindWorkItemByMarker(deps, CREDENTIAL, {
			projectId: 'swarm',
			marker: MARKER,
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		});

		expect(result.status).toBe(200);
		// No repository named, so none is passed: the provider looks in its default.
		expect(findWorkItemByDescriptionMarker).toHaveBeenCalledWith(MARKER, undefined);
		// The description the marker was matched on is deliberately not sent back.
		expect(result.json).toMatchObject({ item: { id: 'ITEM_61' } });
		expect((result.json as { item: Record<string, unknown> }).item).not.toHaveProperty(
			'description',
		);
	});

	it('answers a miss with an explicit null card', async () => {
		const deps = makeDeps({
			buildPmProvider: vi.fn(() =>
				makePmProvider({ findWorkItemByDescriptionMarker: vi.fn().mockResolvedValue(undefined) }),
			),
		});

		const result = await handleFindWorkItemByMarker(deps, CREDENTIAL, {
			projectId: 'swarm',
			marker: MARKER,
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		});

		expect(result).toMatchObject({ status: 200, json: { item: null } });
	});

	it('rejects a mismatched protocol version before touching the board', async () => {
		const deps = makeDeps();

		const result = await handleFindWorkItemByMarker(deps, CREDENTIAL, {
			projectId: 'swarm',
			marker: MARKER,
			protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1,
		});

		expect(result.status).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleFindWorkItemForArtifact', () => {
	it('resolves the card through the repository-scoped provider lookup', async () => {
		const item = createMockWorkItem({ id: 'ITEM_21' });
		const findWorkItemForArtifact = vi.fn().mockResolvedValue(item);
		const deps = makeDeps({
			buildPmProvider: vi.fn(() => makePmProvider({ findWorkItemForArtifact })),
		});

		const result = await handleFindWorkItemForArtifact(deps, CREDENTIAL, {
			projectId: 'swarm',
			repository: 'SmartTechBrewery/swarm',
			kind: 'issue',
			number: '21',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		});

		expect(result.status).toBe(200);
		expect(findWorkItemForArtifact).toHaveBeenCalledWith({
			repository: 'SmartTechBrewery/swarm',
			kind: 'issue',
			number: '21',
		});
	});
});

/**
 * The Planning routes (issue #536). Planning is the only phase that *creates* board
 * structure, so beyond the shared prelude every one of these asserts the two
 * properties that keep a bug from writing wrong structure onto a live board: the
 * board written to is the **authenticated** project's, and no provider-native shape
 * (a board option id, a label object) is what crosses the wire.
 */
describe('handleFindPmComment', () => {
	beforeEach(() => vi.clearAllMocks());

	function findCommentBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			itemId: 'PVTI_item1',
			marker: 'swarm-planning-delivery:run-1',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('returns the matching comment id under the server-side PM credential', async () => {
		const findComment = vi.fn().mockResolvedValue('IC_kw77');
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ findComment })) });

		const result = await handleFindPmComment(deps, CREDENTIAL, findCommentBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({ commentId: 'IC_kw77' });
		expect(findComment).toHaveBeenCalledWith('PVTI_item1', 'swarm-planning-delivery:run-1');
	});

	it('answers commentId: null for an unposted delivery — an ordinary miss, not a 404', async () => {
		const deps = makeDeps({
			buildPmProvider: vi.fn(() =>
				makePmProvider({ findComment: vi.fn().mockResolvedValue(undefined) }),
			),
		});
		const result = await handleFindPmComment(deps, CREDENTIAL, findCommentBody());
		expect(result.status).toBe(200);
		expect(result.json).toEqual({ commentId: null });
	});

	it('enforces auth and enrollment before touching the PM credential', async () => {
		const unknownWorker = makeDeps({
			resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
		});
		expect((await handleFindPmComment(unknownWorker, 'bogus', findCommentBody())).status).toBe(401);
		expect(unknownWorker.buildPmProvider).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleFindPmComment(unenrolled, CREDENTIAL, findCommentBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect(
			(await handleFindPmComment(deps, CREDENTIAL, findCommentBody({ projectId: 'nope' }))).status,
		).toBe(404);
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();
		expect(
			(await handleFindPmComment(deps, CREDENTIAL, findCommentBody({ marker: '' }))).status,
		).toBe(400);
		expect(
			(
				await handleFindPmComment(
					deps,
					CREDENTIAL,
					findCommentBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleCreateWorkItem', () => {
	beforeEach(() => vi.clearAllMocks());

	function createBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			title: 'Phase 2 of 3 — extract the reader',
			description: 'child body',
			status: 'backlog',
			labels: ['swarm', 'swarm:split-child'],
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('creates the card on the authenticated project and projects it onto the narrow frame', async () => {
		const created = createMockWorkItem({
			id: 'ITEM_61',
			url: 'https://github.com/SmartTechBrewery/swarm/issues/61',
			description: 'child body the worker already has',
			labels: [{ id: 'l1', name: 'swarm' }],
			assignees: [{ handle: 'octocat' }],
		});
		const createWorkItem = vi.fn().mockResolvedValue(created);
		const project = createMockProjectConfig();
		const buildPmProvider = vi.fn(() => makePmProvider({ createWorkItem }));
		const deps = makeDeps({ buildPmProvider });

		const result = await handleCreateWorkItem(deps, CREDENTIAL, createBody());

		expect(result.status).toBe(200);
		// Description, labels and assignees deliberately stay off the wire.
		expect(result.json).toEqual({
			item: {
				id: 'ITEM_61',
				title: created.title,
				url: 'https://github.com/SmartTechBrewery/swarm/issues/61',
				status: created.status,
				statusId: created.statusId,
			},
		});
		// A canonical status key and label names in; the adapter resolves them.
		expect(createWorkItem).toHaveBeenCalledWith({
			title: 'Phase 2 of 3 — extract the reader',
			description: 'child body',
			status: 'backlog',
			labels: ['swarm', 'swarm:split-child'],
		});
		// The board is the authenticated enrollment's project, never one the body names.
		expect(buildPmProvider).toHaveBeenCalledWith(project);
	});

	it('omits labels entirely when the request names none', async () => {
		const createWorkItem = vi.fn().mockResolvedValue(createMockWorkItem());
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ createWorkItem })) });

		await handleCreateWorkItem(deps, CREDENTIAL, createBody({ labels: undefined }));

		expect(createWorkItem).toHaveBeenCalledWith({
			title: 'Phase 2 of 3 — extract the reader',
			description: 'child body',
			status: 'backlog',
		});
	});

	it('creates nothing for an unauthenticated, unenrolled or unknown-project request', async () => {
		const unknownWorker = makeDeps({
			resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
		});
		expect((await handleCreateWorkItem(unknownWorker, 'bogus', createBody())).status).toBe(401);
		expect(unknownWorker.buildPmProvider).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleCreateWorkItem(unenrolled, CREDENTIAL, createBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect(
			(await handleCreateWorkItem(deps, CREDENTIAL, createBody({ projectId: 'nope' }))).status,
		).toBe(404);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();
		expect((await handleCreateWorkItem(deps, CREDENTIAL, createBody({ title: '' }))).status).toBe(
			400,
		);
		expect((await handleCreateWorkItem(deps, CREDENTIAL, createBody({ status: '' }))).status).toBe(
			400,
		);
		expect(
			(
				await handleCreateWorkItem(
					deps,
					CREDENTIAL,
					createBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleUpdateWorkItem', () => {
	beforeEach(() => vi.clearAllMocks());

	function updateBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			itemId: 'PVTI_item1',
			title: 'Phase 1 of 3 — the smaller first task',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('forwards only the fields the request carries, so an omitted one stays unchanged', async () => {
		const updateWorkItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ updateWorkItem })) });

		expect((await handleUpdateWorkItem(deps, CREDENTIAL, updateBody())).status).toBe(200);
		expect(updateWorkItem).toHaveBeenCalledWith('PVTI_item1', {
			title: 'Phase 1 of 3 — the smaller first task',
		});

		// A marker embed patches only the description — and an empty one is legitimate.
		await handleUpdateWorkItem(deps, CREDENTIAL, updateBody({ title: undefined, description: '' }));
		expect(updateWorkItem).toHaveBeenLastCalledWith('PVTI_item1', { description: '' });
	});

	it('enforces auth and enrollment, and rejects a malformed body', async () => {
		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleUpdateWorkItem(unenrolled, CREDENTIAL, updateBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect((await handleUpdateWorkItem(deps, CREDENTIAL, updateBody({ itemId: '' }))).status).toBe(
			400,
		);
		// An untitled item is no provider's shape, so an empty title is a bad request
		// rather than a write that blanks the card.
		expect((await handleUpdateWorkItem(deps, CREDENTIAL, updateBody({ title: '' }))).status).toBe(
			400,
		);
		// Both fields optional means "leave this one alone", so neither means the
		// request asks for nothing — reject it rather than spend a board write on an
		// empty patch (issue #536 review).
		expect(
			(await handleUpdateWorkItem(deps, CREDENTIAL, updateBody({ title: undefined }))).status,
		).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleAddPmLabel', () => {
	beforeEach(() => vi.clearAllMocks());

	function labelBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			itemId: 'PVTI_item1',
			name: 'planned',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('applies the label by name under the server-side PM credential', async () => {
		const addLabel = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ addLabel })) });

		expect((await handleAddPmLabel(deps, CREDENTIAL, labelBody())).status).toBe(200);
		expect(addLabel).toHaveBeenCalledWith('PVTI_item1', 'planned');
	});

	it('enforces auth and enrollment, and rejects a malformed body', async () => {
		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleAddPmLabel(unenrolled, CREDENTIAL, labelBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect((await handleAddPmLabel(deps, CREDENTIAL, labelBody({ name: '' }))).status).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleAddBlockedBy', () => {
	beforeEach(() => vi.clearAllMocks());

	function blockedByBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			itemId: 'PVTI_child',
			blockerId: 'PVTI_item1',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('records the dependency edge under the server-side PM credential', async () => {
		const addBlockedBy = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps({ buildPmProvider: vi.fn(() => makePmProvider({ addBlockedBy })) });

		expect((await handleAddBlockedBy(deps, CREDENTIAL, blockedByBody())).status).toBe(200);
		expect(addBlockedBy).toHaveBeenCalledWith('PVTI_child', 'PVTI_item1');
	});

	it('needs no capability branch — a provider without dependencies no-ops by contract', async () => {
		const addBlockedBy = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps({
			buildPmProvider: vi.fn(() => makePmProvider({ supportsDependencies: false, addBlockedBy })),
		});
		expect((await handleAddBlockedBy(deps, CREDENTIAL, blockedByBody())).status).toBe(200);
		expect(addBlockedBy).toHaveBeenCalledWith('PVTI_child', 'PVTI_item1');
	});

	it('enforces auth and enrollment, and rejects a malformed body', async () => {
		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect((await handleAddBlockedBy(unenrolled, CREDENTIAL, blockedByBody())).status).toBe(403);
		expect(unenrolled.buildPmProvider).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect(
			(await handleAddBlockedBy(deps, CREDENTIAL, blockedByBody({ blockerId: '' }))).status,
		).toBe(400);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});
});

describe('handleScheduleFollowUpReview', () => {
	beforeEach(() => vi.clearAllMocks());

	function followUpBody(overrides: Record<string, unknown> = {}) {
		return {
			projectId: 'swarm',
			prNumber: '42',
			prBranch: 'issue-21',
			headSha: 'newsha',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('schedules the follow-up for the authenticated project, not one named in the body', async () => {
		const scheduleFollowUpReview = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps({ scheduleFollowUpReview });

		const result = await handleScheduleFollowUpReview(deps, CREDENTIAL, followUpBody());

		expect(result.status).toBe(200);
		expect(result.json).toEqual({});
		expect(scheduleFollowUpReview).toHaveBeenCalledWith({
			project: createMockProjectConfig(),
			prNumber: '42',
			prBranch: 'issue-21',
			headSha: 'newsha',
		});
	});

	it('enforces auth and enrollment before enqueueing anything', async () => {
		const unknownWorker = makeDeps({
			resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
		});
		expect(
			(await handleScheduleFollowUpReview(unknownWorker, 'bogus', followUpBody())).status,
		).toBe(401);
		expect(unknownWorker.scheduleFollowUpReview).not.toHaveBeenCalled();

		const unenrolled = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });
		expect(
			(await handleScheduleFollowUpReview(unenrolled, CREDENTIAL, followUpBody())).status,
		).toBe(403);
		expect(unenrolled.scheduleFollowUpReview).not.toHaveBeenCalled();

		const deps = makeDeps();
		expect(
			(await handleScheduleFollowUpReview(deps, CREDENTIAL, followUpBody({ projectId: 'nope' })))
				.status,
		).toBe(404);
		expect(deps.scheduleFollowUpReview).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();
		expect(
			(await handleScheduleFollowUpReview(deps, CREDENTIAL, followUpBody({ headSha: '' }))).status,
		).toBe(400);
		expect(
			(
				await handleScheduleFollowUpReview(
					deps,
					CREDENTIAL,
					followUpBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.scheduleFollowUpReview).not.toHaveBeenCalled();
	});
});

describe('handleReportCliLogin', () => {
	const CHECKED_AT = '2026-12-24T12:00:00.000Z';
	const RECEIVED_AT = new Date('2026-12-24T12:00:05.000Z');

	function loginBody(overrides: Record<string, unknown> = {}) {
		return {
			results: [{ cli: 'claude', loggedIn: true, checkedAt: CHECKED_AT }],
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	function report(deps: WorkerDeliveryDeps, body: unknown, credential = CREDENTIAL) {
		return handleReportCliLogin(deps, credential, body, () => RECEIVED_AT);
	}

	it('releases the record a logged-in check answers for and wakes the waiting dispatches', async () => {
		const deps = makeDeps({ releaseCliLoggedOut: vi.fn().mockResolvedValue(true) });

		const result = await report(deps, loginBody());

		expect(result).toEqual({ status: 200, json: { released: ['claude'] } });
		expect(deps.releaseCliLoggedOut).toHaveBeenCalledWith({
			workerId: WORKER_ID,
			cli: 'claude',
			checkedAt: new Date(CHECKED_AT),
		});
		expect(deps.promoteAvailabilityWaits).toHaveBeenCalledTimes(1);
		expect(deps.promoteAvailabilityWaits).toHaveBeenCalledWith(WORKER_ID, 'cli-login-restored');
	});

	it('keeps a record observed after the check started, and wakes nothing', async () => {
		// The repository's conditional delete refuses a stale `checkedAt`.
		const deps = makeDeps({ releaseCliLoggedOut: vi.fn().mockResolvedValue(false) });

		const result = await report(deps, loginBody());

		expect(result).toEqual({ status: 200, json: { released: [] } });
		expect(deps.promoteAvailabilityWaits).not.toHaveBeenCalled();
	});

	it('treats a logged-out answer as a no-op', async () => {
		const deps = makeDeps({ releaseCliLoggedOut: vi.fn().mockResolvedValue(true) });

		const result = await report(
			deps,
			loginBody({ results: [{ cli: 'codex', loggedIn: false, checkedAt: CHECKED_AT }] }),
		);

		expect(result).toEqual({ status: 200, json: { released: [] } });
		expect(deps.releaseCliLoggedOut).not.toHaveBeenCalled();
		expect(deps.promoteAvailabilityWaits).not.toHaveBeenCalled();
	});

	it("releases only the authenticated worker's records, whatever worker the body names", async () => {
		const deps = makeDeps({ releaseCliLoggedOut: vi.fn().mockResolvedValue(true) });

		await report(deps, loginBody({ workerId: '99999999-9999-4999-8999-999999999999' }));

		expect(deps.releaseCliLoggedOut).toHaveBeenCalledWith(
			expect.objectContaining({ workerId: WORKER_ID }),
		);
		expect(deps.promoteAvailabilityWaits).toHaveBeenCalledWith(WORKER_ID, 'cli-login-restored');
	});

	it('clamps a checkedAt ahead of this clock to the moment the report arrived', async () => {
		const deps = makeDeps({ releaseCliLoggedOut: vi.fn().mockResolvedValue(true) });

		await report(
			deps,
			loginBody({
				results: [{ cli: 'claude', loggedIn: true, checkedAt: '2026-12-24T13:00:00.000Z' }],
			}),
		);

		expect(deps.releaseCliLoggedOut).toHaveBeenCalledWith(
			expect.objectContaining({ checkedAt: RECEIVED_AT }),
		);
	});

	it('wakes waits once for several released CLIs', async () => {
		const deps = makeDeps({ releaseCliLoggedOut: vi.fn().mockResolvedValue(true) });

		const result = await report(
			deps,
			loginBody({
				results: [
					{ cli: 'claude', loggedIn: true, checkedAt: CHECKED_AT },
					{ cli: 'codex', loggedIn: true, checkedAt: CHECKED_AT },
				],
			}),
		);

		expect(result.json).toEqual({ released: ['claude', 'codex'] });
		expect(deps.promoteAvailabilityWaits).toHaveBeenCalledTimes(1);
	});

	it('is 401 and releases nothing for an unknown credential', async () => {
		const deps = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });

		const result = await report(deps, loginBody(), 'bogus');

		expect(result).toEqual({ status: 401, json: { authenticated: false } });
		expect(deps.releaseCliLoggedOut).not.toHaveBeenCalled();
	});

	it('is 400 for a malformed body', async () => {
		const deps = makeDeps();

		const result = await report(
			deps,
			loginBody({ results: [{ cli: 'claude', loggedIn: 'yes', checkedAt: CHECKED_AT }] }),
		);

		expect(result.status).toBe(400);
		expect(deps.releaseCliLoggedOut).not.toHaveBeenCalled();
	});

	it('needs no project enrollment — a login describes a machine', async () => {
		const deps = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });

		expect((await report(deps, loginBody())).status).toBe(200);
		expect(deps.findEnrollment).not.toHaveBeenCalled();
	});
});

describe('handleReportCliQuota', () => {
	function snapshot(overrides: Partial<CliQuotaSnapshot> = {}): CliQuotaSnapshot {
		return {
			cli: 'claude',
			status: 'available',
			source: 'live',
			remainingPercentage: 66,
			lastUpdated: '2026-08-29T09:00:00.000Z',
			...overrides,
		};
	}

	function quotaBody(overrides: Record<string, unknown> = {}) {
		return {
			snapshots: [snapshot()],
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('persists one row per snapshot under the authenticated worker', async () => {
		const deps = makeDeps();
		const snapshots = [snapshot(), snapshot({ cli: 'codex', status: 'unavailable' })];

		const result = await handleReportCliQuota(deps, CREDENTIAL, quotaBody({ snapshots }));

		expect(result).toEqual({ status: 200, json: { stored: 2 } });
		expect(deps.persistCliQuota).toHaveBeenCalledTimes(2);
		expect(deps.persistCliQuota).toHaveBeenNthCalledWith(
			1,
			WORKER_ID,
			'claude',
			'available',
			snapshots[0],
		);
		expect(deps.persistCliQuota).toHaveBeenNthCalledWith(
			2,
			WORKER_ID,
			'codex',
			'unavailable',
			snapshots[1],
		);
	});

	it('keys every row on the credential rather than on any worker the body names', async () => {
		const deps = makeDeps();

		// The frame carries no worker id at all, so one smuggled in is dropped by the
		// schema — and the row is still written under the authenticated worker.
		await handleReportCliQuota(
			deps,
			CREDENTIAL,
			quotaBody({ workerId: '99999999-9999-4999-8999-999999999999' }),
		);

		expect(deps.persistCliQuota).toHaveBeenCalledWith(
			WORKER_ID,
			'claude',
			'available',
			expect.anything(),
		);
	});

	it('is 401 and persists nothing for an unknown credential', async () => {
		const deps = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });

		const result = await handleReportCliQuota(deps, 'bogus', quotaBody());

		expect(result).toEqual({ status: 401, json: { authenticated: false } });
		expect(deps.persistCliQuota).not.toHaveBeenCalled();
	});

	it('needs no project enrollment — an allowance describes a machine', async () => {
		const deps = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });

		expect((await handleReportCliQuota(deps, CREDENTIAL, quotaBody())).status).toBe(200);
		expect(deps.findEnrollment).not.toHaveBeenCalled();
		expect(deps.persistCliQuota).toHaveBeenCalledTimes(1);
	});

	it('returns 400 for a malformed body or a protocol mismatch', async () => {
		const deps = makeDeps();

		expect((await handleReportCliQuota(deps, CREDENTIAL, { snapshots: 'nope' })).status).toBe(400);
		expect(
			(
				await handleReportCliQuota(
					deps,
					CREDENTIAL,
					quotaBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.persistCliQuota).not.toHaveBeenCalled();
	});

	it('accepts an empty report as a successful no-op', async () => {
		const deps = makeDeps();

		const result = await handleReportCliQuota(deps, CREDENTIAL, quotaBody({ snapshots: [] }));

		expect(result).toEqual({ status: 200, json: { stored: 0 } });
		expect(deps.persistCliQuota).not.toHaveBeenCalled();
	});
});

// Issue #933 — the answer to a pushed `worker-update`. Same attribution contract
// as the quota route above (the credential names the row), and the one response
// field an operator never sees: whether this report closed the request that was
// actually pending.
describe('handleReportWorkerUpdate', () => {
	const REQUEST_ID = '66666666-6666-4666-8666-666666666666';

	function updateBody(overrides: Record<string, unknown> = {}) {
		return {
			requestId: REQUEST_ID,
			target: 'main',
			status: 'applied',
			message: 'Applied: the SWARM install root moved to abc1234 and was rebuilt there.',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('records the outcome against the authenticated worker', async () => {
		const deps = makeDeps();

		const result = await handleReportWorkerUpdate(deps, CREDENTIAL, updateBody());

		expect(result).toEqual({ status: 200, json: { recorded: true } });
		expect(deps.recordWorkerUpdateReport).toHaveBeenCalledWith(
			WORKER_ID,
			REQUEST_ID,
			'applied',
			expect.stringContaining('Applied'),
		);
	});

	it('keys the row on the credential rather than on any worker the body names', async () => {
		const deps = makeDeps();

		// The frame carries no worker id at all, so one smuggled in is dropped by the
		// schema — and the row is still the authenticated worker's.
		await handleReportWorkerUpdate(
			deps,
			CREDENTIAL,
			updateBody({ workerId: '99999999-9999-4999-8999-999999999999' }),
		);

		expect(deps.recordWorkerUpdateReport).toHaveBeenCalledWith(
			WORKER_ID,
			REQUEST_ID,
			'applied',
			expect.anything(),
		);
	});

	// `recorded: false` is a success, not a refusal: the outcome is still written,
	// but the row has moved on to a request this report does not answer.
	it('answers recorded:false when the report closes no pending request', async () => {
		const deps = makeDeps({ recordWorkerUpdateReport: vi.fn().mockResolvedValue(undefined) });

		const result = await handleReportWorkerUpdate(deps, CREDENTIAL, updateBody());

		expect(result).toEqual({ status: 200, json: { recorded: false } });
	});

	it('is 401 and records nothing for an unknown credential', async () => {
		const deps = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });

		const result = await handleReportWorkerUpdate(deps, 'bogus', updateBody());

		expect(result).toEqual({ status: 401, json: { authenticated: false } });
		expect(deps.recordWorkerUpdateReport).not.toHaveBeenCalled();
		expect(deps.advanceWorkerRollout).not.toHaveBeenCalled();
	});

	// Issue #941 — the report is the answer a rollout's first step reads off the
	// `workers` row, so it landing here is what moves the rollout on. Once, and for
	// the machine the *credential* resolved to, exactly like the write above it.
	it('advances the rollout once, for the reporting machine', async () => {
		const deps = makeDeps();

		await handleReportWorkerUpdate(deps, CREDENTIAL, updateBody());

		expect(deps.advanceWorkerRollout).toHaveBeenCalledTimes(1);
		expect(deps.advanceWorkerRollout).toHaveBeenCalledWith(WORKER_ID);
	});

	// `recorded: false` still wrote the outcome, and the advance decides everything
	// from durable state, so a report that closed no pending request is still a reason
	// to look again.
	it('advances the rollout even when the report closed no pending request', async () => {
		const deps = makeDeps({ recordWorkerUpdateReport: vi.fn().mockResolvedValue(undefined) });

		await handleReportWorkerUpdate(deps, CREDENTIAL, updateBody());

		expect(deps.advanceWorkerRollout).toHaveBeenCalledWith(WORKER_ID);
	});

	it('needs no project enrollment — an update describes a machine', async () => {
		const deps = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });

		expect((await handleReportWorkerUpdate(deps, CREDENTIAL, updateBody())).status).toBe(200);
		expect(deps.findEnrollment).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body, an unknown status, or a protocol mismatch', async () => {
		const deps = makeDeps();

		expect((await handleReportWorkerUpdate(deps, CREDENTIAL, { requestId: 'nope' })).status).toBe(
			400,
		);
		expect(
			(await handleReportWorkerUpdate(deps, CREDENTIAL, updateBody({ status: 'in-progress' })))
				.status,
		).toBe(400);
		expect(
			(
				await handleReportWorkerUpdate(
					deps,
					CREDENTIAL,
					updateBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.recordWorkerUpdateReport).not.toHaveBeenCalled();
		expect(deps.advanceWorkerRollout).not.toHaveBeenCalled();
	});

	// `adopted` is in here rather than beside `applied` above even though it is the
	// *second* restarting status (issue #973): this route has no notion of restarting,
	// and what it is asserted on is that it records whatever word the daemon sends.
	it('records every outcome the daemon can report, not only the applied one', async () => {
		for (const status of ['adopted', 'already-current', 'refused', 'failed', 'declined']) {
			const deps = makeDeps();

			const result = await handleReportWorkerUpdate(
				deps,
				CREDENTIAL,
				updateBody({ status, message: `reported ${status}` }),
			);

			expect(result.status).toBe(200);
			expect(deps.recordWorkerUpdateReport).toHaveBeenCalledWith(
				WORKER_ID,
				REQUEST_ID,
				status,
				`reported ${status}`,
			);
		}
	});
});

// Issue #955 — the answer to a pushed `worktree-sweep`. The same attribution
// contract as the two routes above, and the same `recorded` semantics; what it does
// *not* do is advance a rollout, because a sweep has none.
describe('handleReportWorktreeSweep', () => {
	const REQUEST_ID = '77777777-7777-4777-8777-777777777777';

	const REMOVAL = {
		projectId: 'swarm',
		taskId: '955',
		path: '/home/ada/swarm/.swarm-workspaces/task-955',
		lastTouchedAt: '2026-08-30T09:00:00.000Z',
		ageDays: 15,
		hadUncommittedChanges: true,
		hadUnpushedCommits: false,
	};

	function sweepBody(overrides: Record<string, unknown> = {}) {
		return {
			requestId: REQUEST_ID,
			status: 'swept',
			removed: [REMOVAL],
			removedCount: 1,
			keptLiveCount: 2,
			failedCount: 0,
			message: 'Swept 1 project(s): removed 1 abandoned checkout(s), kept 2 still in use.',
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	// The whole record, not a summary of it: the paths and the work each removal
	// destroyed are what this feature exists to make readable afterwards.
	it('records what was removed against the authenticated worker', async () => {
		const deps = makeDeps();

		const result = await handleReportWorktreeSweep(deps, CREDENTIAL, sweepBody());

		expect(result).toEqual({ status: 200, json: { recorded: true } });
		expect(deps.recordWorktreeSweepReport).toHaveBeenCalledWith(WORKER_ID, REQUEST_ID, 'swept', {
			removed: [REMOVAL],
			removedCount: 1,
			keptLiveCount: 2,
			failedCount: 0,
			message: expect.stringContaining('removed 1'),
		});
	});

	it('keys the row on the credential rather than on any worker the body names', async () => {
		const deps = makeDeps();

		await handleReportWorktreeSweep(
			deps,
			CREDENTIAL,
			sweepBody({ workerId: '99999999-9999-4999-8999-999999999999' }),
		);

		expect(deps.recordWorktreeSweepReport).toHaveBeenCalledWith(
			WORKER_ID,
			REQUEST_ID,
			'swept',
			expect.anything(),
		);
	});

	// `recorded: false` is a success, not a refusal: the outcome is still written, but
	// the row has moved on to a request this report does not answer.
	it('answers recorded:false when the report closes no pending request', async () => {
		const deps = makeDeps({ recordWorktreeSweepReport: vi.fn().mockResolvedValue(undefined) });

		const result = await handleReportWorktreeSweep(deps, CREDENTIAL, sweepBody());

		expect(result).toEqual({ status: 200, json: { recorded: false } });
	});

	it('is 401 and records nothing for an unknown credential', async () => {
		const deps = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });

		const result = await handleReportWorktreeSweep(deps, 'bogus', sweepBody());

		expect(result).toEqual({ status: 401, json: { authenticated: false } });
		expect(deps.recordWorktreeSweepReport).not.toHaveBeenCalled();
	});

	it('needs no project enrollment — one report spans every project swept', async () => {
		const deps = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });

		expect((await handleReportWorktreeSweep(deps, CREDENTIAL, sweepBody())).status).toBe(200);
		expect(deps.findEnrollment).not.toHaveBeenCalled();
	});

	it('returns 400 for a malformed body, an unknown status, or a protocol mismatch', async () => {
		const deps = makeDeps();

		expect((await handleReportWorktreeSweep(deps, CREDENTIAL, { requestId: 'nope' })).status).toBe(
			400,
		);
		expect(
			(await handleReportWorktreeSweep(deps, CREDENTIAL, sweepBody({ status: 'partial' }))).status,
		).toBe(400);
		expect(
			(
				await handleReportWorktreeSweep(
					deps,
					CREDENTIAL,
					sweepBody({ protocolVersion: TRANSPORT_PROTOCOL_VERSION + 1 }),
				)
			).status,
		).toBe(400);
		expect(deps.recordWorktreeSweepReport).not.toHaveBeenCalled();
	});

	// A sweep is not a code distribution, so there is nothing to stage and nothing
	// waiting on the answer — the update report's rollout hook has no twin here.
	it('advances no rollout', async () => {
		const deps = makeDeps();

		await handleReportWorktreeSweep(
			deps,
			CREDENTIAL,
			sweepBody({ status: 'failed', failedCount: 1 }),
		);

		expect(deps.advanceWorkerRollout).not.toHaveBeenCalled();
	});
});

// Issue #1402 — a machine settles the discard a reset asked of it, and only its own.
describe('handleReportCheckoutDiscard', () => {
	const DISCARD_ID = '14021402-1402-4402-8402-140214021402';

	function discardBody(overrides: Record<string, unknown> = {}) {
		return {
			requestId: DISCARD_ID,
			outcome: 'discarded',
			detail: "Discarded the reset run's checkout of task '2119-conflicts'.",
			protocolVersion: TRANSPORT_PROTOCOL_VERSION,
			...overrides,
		};
	}

	it('settles the request against the authenticated worker', async () => {
		const deps = makeDeps();

		const result = await handleReportCheckoutDiscard(deps, CREDENTIAL, discardBody());

		expect(result).toEqual({ status: 200, json: { recorded: true } });
		expect(deps.settleCheckoutDiscard).toHaveBeenCalledWith(
			WORKER_ID,
			DISCARD_ID,
			'discarded',
			expect.stringContaining('2119-conflicts'),
		);
	});

	it('answers recorded:false for a request already settled', async () => {
		const deps = makeDeps({ settleCheckoutDiscard: vi.fn().mockResolvedValue(false) });

		const result = await handleReportCheckoutDiscard(deps, CREDENTIAL, discardBody());

		expect(result).toEqual({ status: 200, json: { recorded: false } });
	});

	it('is 401 for an unknown credential and 400 for a control-plane-only outcome', async () => {
		const deps = makeDeps({ resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined) });
		expect(await handleReportCheckoutDiscard(deps, 'bogus', discardBody())).toEqual({
			status: 401,
			json: { authenticated: false },
		});

		const fresh = makeDeps();
		expect(
			(await handleReportCheckoutDiscard(fresh, CREDENTIAL, discardBody({ outcome: 'superseded' })))
				.status,
		).toBe(400);
		expect(fresh.settleCheckoutDiscard).not.toHaveBeenCalled();
	});
});

// Issue #1055 — the run-scoped routes act on the repository the run is for, never the
// project's default (first) entry: a verdict there lands on another repository's PR
// sharing the number, and the ledger keys a row the control plane never reserved.
describe("run-scoped routes act on the run's repository (issue #1055)", () => {
	beforeEach(() => vi.clearAllMocks());

	const DEFAULT_REPO = 'SmartTechBrewery/swarm';
	const MOBILE_REPO = 'SmartTechBrewery/swarm-mobile';

	/** Deps whose project `swarm` owns two repositories, the default one first. */
	function twoRepoDeps(overrides: Partial<WorkerDeliveryDeps> = {}): WorkerDeliveryDeps {
		const record = createMockProjectRecord({
			repositories: [{ repo: DEFAULT_REPO }, { repo: MOBILE_REPO }],
		});
		return makeDeps({
			findProjectRecordById: vi.fn(async (id: string) => (id === record.id ? record : undefined)),
			...overrides,
		});
	}

	const followUpBody = (overrides: Record<string, unknown> = {}) => ({
		projectId: 'swarm',
		prNumber: '42',
		prBranch: 'issue-21',
		headSha: 'newsha',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	});
	const abandonBody = (overrides: Record<string, unknown> = {}) =>
		priorReviewBody({ headSha: 'deadbeef', currentHeadSha: undefined, ...overrides });

	/** Every run-scoped route, with the body it accepts. */
	const RUN_ROUTES = [
		['review', handleSubmitReview, reviewBody],
		['pr-comment', handlePostComment, commentBody],
		['follow-up-review', handleScheduleFollowUpReview, followUpBody],
		['review-ledger/prior', handlePriorReview, priorReviewBody],
		['review-ledger/mark', handleMarkReviewVerdict, markLedgerBody],
		['review-ledger/abandon', handleAbandonReviewVerdict, abandonBody],
	] as const;

	/** Whether any server-side action — an SCM write, a ledger op, an enqueue — ran. */
	function actedOn(deps: WorkerDeliveryDeps): boolean {
		return [
			deps.buildScmDelivery,
			deps.buildOperatorScmDelivery,
			deps.scheduleFollowUpReview,
			deps.reviewLedger.getPriorSubmittedReview,
			deps.reviewLedger.markReviewVerdictSubmitted,
			deps.reviewLedger.abandonReviewVerdict,
		].some((fn) => vi.mocked(fn).mock.calls.length > 0);
	}

	it('submits the review against the run’s repository under the reviewer persona', async () => {
		const deps = twoRepoDeps();

		const result = await handleSubmitReview(
			deps,
			CREDENTIAL,
			reviewBody({ repository: MOBILE_REPO }),
		);

		expect(result.status).toBe(200);
		expect(deps.buildScmDelivery).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm', repo: MOBILE_REPO }),
			'reviewer',
		);
	});

	it('posts a reviewer PR comment against the run’s repository', async () => {
		const deps = twoRepoDeps();

		const result = await handlePostComment(
			deps,
			CREDENTIAL,
			commentBody({ repository: MOBILE_REPO, persona: 'reviewer' }),
		);

		expect(result.status).toBe(200);
		expect(deps.buildScmDelivery).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm', repo: MOBILE_REPO }),
			'reviewer',
		);
	});

	it('posts an implementer PR comment against the run’s repository', async () => {
		const deps = twoRepoDeps();

		const result = await handlePostComment(
			deps,
			CREDENTIAL,
			commentBody({ repository: MOBILE_REPO, persona: 'implementer' }),
		);

		expect(result.status).toBe(200);
		expect(deps.buildOperatorScmDelivery).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm', repo: MOBILE_REPO }),
			expect.objectContaining({ id: WORKER_ID }),
		);
	});

	it('schedules the follow-up Review for the run’s repository', async () => {
		const deps = twoRepoDeps();

		const result = await handleScheduleFollowUpReview(
			deps,
			CREDENTIAL,
			followUpBody({ repository: MOBILE_REPO }),
		);

		expect(result.status).toBe(200);
		expect(deps.scheduleFollowUpReview).toHaveBeenCalledWith(
			expect.objectContaining({
				project: expect.objectContaining({ id: 'swarm', repo: MOBILE_REPO }),
			}),
		);
	});

	it('keys every ledger round trip on the run’s repository', async () => {
		const deps = twoRepoDeps();
		const key = { projectId: 'swarm', repository: MOBILE_REPO, prNumber: '42' };

		const prior = await handlePriorReview(
			deps,
			CREDENTIAL,
			priorReviewBody({ repository: MOBILE_REPO }),
		);
		const mark = await handleMarkReviewVerdict(
			deps,
			CREDENTIAL,
			markLedgerBody({ repository: MOBILE_REPO }),
		);
		const abandon = await handleAbandonReviewVerdict(
			deps,
			CREDENTIAL,
			abandonBody({ repository: MOBILE_REPO }),
		);

		expect([prior.status, mark.status, abandon.status]).toEqual([200, 200, 200]);
		expect(deps.reviewLedger.getPriorSubmittedReview).toHaveBeenCalledWith(
			'swarm',
			MOBILE_REPO,
			'42',
			'deadbeef',
		);
		expect(deps.reviewLedger.markReviewVerdictSubmitted).toHaveBeenCalledWith(
			{ ...key, headSha: 'deadbeef' },
			{ verdict: 'request-changes', reviewId: '9911' },
		);
		expect(deps.reviewLedger.abandonReviewVerdict).toHaveBeenCalledWith({
			...key,
			headSha: 'deadbeef',
		});
	});

	it.each(
		RUN_ROUTES,
	)('%s refuses a repository the project does not own, naming both', async (_route, handle, body) => {
		const deps = twoRepoDeps();

		const result = await handle(deps, CREDENTIAL, body({ repository: 'acme/elsewhere' }));

		expect(result.status).toBe(403);
		expect(result.json.reason).toContain("'swarm'");
		expect(result.json.reason).toContain("'acme/elsewhere'");
		expect(actedOn(deps)).toBe(false);
	});

	it.each(
		RUN_ROUTES,
	)('%s refuses an unowned repository on a single-repository project too, never defaulting', async (_route, handle, body) => {
		const deps = makeDeps();

		const result = await handle(deps, CREDENTIAL, body({ repository: 'acme/elsewhere' }));

		expect(result.status).toBe(403);
		expect(actedOn(deps)).toBe(false);
	});

	it.each(
		RUN_ROUTES,
	)('%s tells a worker that names no repository on a multi-repository project to upgrade', async (_route, handle, body) => {
		const deps = twoRepoDeps();

		const result = await handle(deps, CREDENTIAL, body());

		expect(result.status).toBe(400);
		expect(result.json.reason).toMatch(/upgrade the worker/);
		expect(actedOn(deps)).toBe(false);
	});

	it.each(
		RUN_ROUTES,
	)('%s keeps acting on the sole repository of a single-repository project when none is named', async (_route, handle, body) => {
		const deps = makeDeps();

		const result = await handle(deps, CREDENTIAL, body());

		expect(result.status).toBe(200);
		expect(actedOn(deps)).toBe(true);
	});

	it('checks enrollment before the repository, so an unenrolled worker learns nothing about it', async () => {
		const deps = twoRepoDeps({ findEnrollment: vi.fn().mockResolvedValue(undefined) });

		const result = await handleSubmitReview(
			deps,
			CREDENTIAL,
			reviewBody({ repository: 'acme/elsewhere' }),
		);

		expect(result.status).toBe(403);
		expect(result.json).toEqual({ reason: 'worker is not enrolled in this project' });
	});

	// Board routes are out of scope: a card is routed to a repository at ingress
	// (#686) and the PM provider is project-wide, so they keep the default entry and
	// must not start refusing on a multi-repository project.
	it('leaves board routes on the default entry of a multi-repository project', async () => {
		const buildPmProvider = vi.fn(() => makePmProvider());
		const deps = twoRepoDeps({ buildPmProvider });

		const result = await handleMoveWorkItem(deps, CREDENTIAL, moveBody());

		expect(result.status).toBe(200);
		expect(buildPmProvider).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm', repo: DEFAULT_REPO }),
		);
	});
});

/**
 * Planning's split child is created — and re-found on a retried delivery — in the
 * repository of the item it was split from, which the worker names (issue #1085).
 */
describe("split-child routes act on the parent's repository (issue #1085)", () => {
	beforeEach(() => vi.clearAllMocks());

	const DEFAULT_REPO = 'SmartTechBrewery/swarm';
	const MOBILE_REPO = 'SmartTechBrewery/swarm-mobile';
	const MARKER = '<!-- swarm-split-child:run-1:0 -->';

	/** Deps whose project `swarm` owns two repositories, the default one first. */
	function twoRepoDeps(overrides: Partial<WorkerDeliveryDeps> = {}): WorkerDeliveryDeps {
		const record = createMockProjectRecord({
			repositories: [{ repo: DEFAULT_REPO }, { repo: MOBILE_REPO }],
		});
		return makeDeps({
			findProjectRecordById: vi.fn(async (id: string) => (id === record.id ? record : undefined)),
			...overrides,
		});
	}

	const createBody = (overrides: Record<string, unknown> = {}) => ({
		projectId: 'swarm',
		title: 'Phase 2 of 2',
		description: `child body\n\n${MARKER}`,
		status: 'backlog',
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	});
	const markerBody = (overrides: Record<string, unknown> = {}) => ({
		projectId: 'swarm',
		marker: MARKER,
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
		...overrides,
	});

	it('creates the child in the named non-default repository', async () => {
		const createWorkItem = vi.fn().mockResolvedValue(createMockWorkItem({ id: 'ITEM_8' }));
		const buildPmProvider = vi.fn(() => makePmProvider({ createWorkItem }));
		const deps = twoRepoDeps({ buildPmProvider });

		const result = await handleCreateWorkItem(
			deps,
			CREDENTIAL,
			createBody({ repository: MOBILE_REPO }),
		);

		expect(result.status).toBe(200);
		expect(createWorkItem).toHaveBeenCalledWith(
			expect.objectContaining({ repository: MOBILE_REPO }),
		);
		expect(buildPmProvider).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm', repo: MOBILE_REPO }),
		);
	});

	it('re-finds the child in the named non-default repository', async () => {
		const findWorkItemByDescriptionMarker = vi
			.fn()
			.mockResolvedValue(createMockWorkItem({ id: 'ITEM_8' }));
		const deps = twoRepoDeps({
			buildPmProvider: vi.fn(() => makePmProvider({ findWorkItemByDescriptionMarker })),
		});

		const result = await handleFindWorkItemByMarker(
			deps,
			CREDENTIAL,
			markerBody({ repository: MOBILE_REPO }),
		);

		expect(result).toMatchObject({ status: 200, json: { item: { id: 'ITEM_8' } } });
		expect(findWorkItemByDescriptionMarker).toHaveBeenCalledWith(MARKER, MOBILE_REPO);
	});

	it.each([
		['create-item', handleCreateWorkItem, createBody],
		['find-item-by-marker', handleFindWorkItemByMarker, markerBody],
	] as const)('%s refuses a repository the project does not own, touching nothing', async (_route, handle, body) => {
		const deps = twoRepoDeps();

		const result = await handle(deps, CREDENTIAL, body({ repository: 'acme/elsewhere' }));

		expect(result.status).toBe(403);
		expect(result.json.reason).toMatch(/does not own repository 'acme\/elsewhere'/);
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
	});

	// A worker predating #1085 names none; it keeps the default entry rather than
	// failing every split, the primary repository's included.
	it('keeps the default entry when no repository is named', async () => {
		const createWorkItem = vi.fn().mockResolvedValue(createMockWorkItem());
		const buildPmProvider = vi.fn(() => makePmProvider({ createWorkItem }));
		const deps = twoRepoDeps({ buildPmProvider });

		const result = await handleCreateWorkItem(deps, CREDENTIAL, createBody());

		expect(result.status).toBe(200);
		expect(createWorkItem.mock.calls[0]?.[0]).not.toHaveProperty('repository');
		expect(buildPmProvider).toHaveBeenCalledWith(
			expect.objectContaining({ id: 'swarm', repo: DEFAULT_REPO }),
		);
	});
});

/** The dispatch a project-scoped call names (issues #1073, #1129). */
const DISPATCH_ID = '44444444-4444-4444-8444-444444444444';
const PR = { prNumber: '42', headSha: 'deadbeef' };

/** Every project-scoped route, each with a body that would otherwise be served. */
const ROUTES: Array<
	[
		string,
		(
			deps: WorkerDeliveryDeps,
			credential: string | undefined,
			body: unknown,
		) => Promise<DeliveryResult>,
		Record<string, unknown>,
	]
> = [
	['review', handleSubmitReview, reviewBody()],
	['pr-comment', handlePostComment, commentBody()],
	['pm/move', handleMoveWorkItem, moveBody()],
	['pm/comment', handleAddPmComment, pmCommentBody()],
	['pm/blockers', handleListBlockers, { projectId: 'swarm', itemId: 'PVTI_item1' }],
	['pm/dependents', handleListDependents, { projectId: 'swarm', itemId: 'PVTI_item1' }],
	['pm/find-item', handleFindWorkItem, { projectId: 'swarm', urlSuffix: '/issues/17' }],
	['pm/find-item-by-marker', handleFindWorkItemByMarker, { projectId: 'swarm', marker: 'm' }],
	[
		'pm/find-artifact',
		handleFindWorkItemForArtifact,
		{ projectId: 'swarm', repository: 'SmartTechBrewery/swarm', kind: 'issue', number: '17' },
	],
	[
		'pm/find-comment',
		handleFindPmComment,
		{ projectId: 'swarm', itemId: 'PVTI_item1', marker: 'm' },
	],
	[
		'pm/create-item',
		handleCreateWorkItem,
		{ projectId: 'swarm', title: 'Phase 2 of 2', description: 'child', status: 'backlog' },
	],
	[
		'pm/update-item',
		handleUpdateWorkItem,
		{ projectId: 'swarm', itemId: 'PVTI_item1', title: 'T' },
	],
	['pm/label', handleAddPmLabel, { projectId: 'swarm', itemId: 'PVTI_item1', name: 'planned' }],
	[
		'pm/blocked-by',
		handleAddBlockedBy,
		{ projectId: 'swarm', itemId: 'PVTI_item2', blockerId: 'PVTI_item1' },
	],
	[
		'follow-up-review',
		handleScheduleFollowUpReview,
		{ projectId: 'swarm', prNumber: '42', prBranch: 'issue-21', headSha: 'newsha' },
	],
	['review-ledger/prior', handlePriorReview, priorReviewBody()],
	['review-ledger/mark', handleMarkReviewVerdict, markLedgerBody()],
	['review-ledger/abandon', handleAbandonReviewVerdict, { projectId: 'swarm', ...PR }],
];

function withDispatch(body: Record<string, unknown>, dispatchId?: string) {
	return {
		...body,
		...(dispatchId !== undefined && { dispatchId }),
		protocolVersion: TRANSPORT_PROTOCOL_VERSION,
	};
}

/**
 * The dispatch fence (issue #1073). The transport-loss reap settles a run but cannot
 * stop its agent, so a worker that only slept comes back, finishes the phase and calls
 * these routes for a run already recorded as failed. Those calls are refused, so the
 * board and the run cannot disagree.
 */
describe('the dispatch fence on project-scoped routes (issue #1073)', () => {
	beforeEach(() => vi.clearAllMocks());

	it.each(
		ROUTES,
	)('%s refuses a call for a dispatch settled while its worker was away, touching nothing', async (_route, handle, body) => {
		const isDispatchOrphaned = vi.fn().mockReturnValue(true);
		const deps = makeDeps({ isDispatchOrphaned });

		const result = await handle(deps, CREDENTIAL, withDispatch(body, DISPATCH_ID));

		expect(result).toEqual({ status: 409, json: { reason: ORPHANED_DISPATCH_DELIVERY_REASON } });
		// Fenced on the worker the credential resolved to, never one the body names.
		expect(isDispatchOrphaned).toHaveBeenCalledWith(WORKER_ID, DISPATCH_ID);
		// Refused before anything is read or written on the run's behalf.
		expect(deps.findProjectRecordById).not.toHaveBeenCalled();
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
		expect(deps.buildScmDelivery).not.toHaveBeenCalled();
		expect(deps.scheduleFollowUpReview).not.toHaveBeenCalled();
		expect(deps.reviewLedger.markReviewVerdictSubmitted).not.toHaveBeenCalled();
		expect(deps.reviewLedger.abandonReviewVerdict).not.toHaveBeenCalled();
	});

	it.each(
		ROUTES,
	)('%s serves a call for a dispatch that is still live', async (_route, handle, body) => {
		const isDispatchOrphaned = vi.fn().mockReturnValue(false);
		const deps = makeDeps({
			isDispatchOrphaned,
			// `pm/create-item` answers with the card it created.
			buildPmProvider: vi.fn(() =>
				makePmProvider({ createWorkItem: vi.fn().mockResolvedValue(createMockWorkItem()) }),
			),
		});

		const result = await handle(deps, CREDENTIAL, withDispatch(body, DISPATCH_ID));

		expect(result.status).toBe(200);
		expect(isDispatchOrphaned).toHaveBeenCalledWith(WORKER_ID, DISPATCH_ID);
	});

	it('serves a worker predating the field exactly as before, consulting no fence', async () => {
		const moveWorkItem = vi.fn().mockResolvedValue(undefined);
		const isDispatchOrphaned = vi.fn().mockReturnValue(true);
		const deps = makeDeps({
			isDispatchOrphaned,
			buildPmProvider: vi.fn(() => makePmProvider({ moveWorkItem })),
		});

		const result = await handleMoveWorkItem(deps, CREDENTIAL, moveBody());

		expect(result.status).toBe(200);
		expect(moveWorkItem).toHaveBeenCalledWith('PVTI_item1', 'inReview');
		expect(isDispatchOrphaned).not.toHaveBeenCalled();
	});

	it('answers an unauthenticated call 401, revealing nothing about settled dispatches', async () => {
		const isDispatchOrphaned = vi.fn().mockReturnValue(true);
		const deps = makeDeps({
			isDispatchOrphaned,
			resolveWorkerByCredential: vi.fn().mockResolvedValue(undefined),
		});

		const result = await handleMoveWorkItem(deps, 'bogus', withDispatch(moveBody(), DISPATCH_ID));

		expect(result.status).toBe(401);
		expect(isDispatchOrphaned).not.toHaveBeenCalled();
	});
});

/**
 * A suspension lets the phase in flight finish (issue #1129). Suspending an enrollment
 * or revoking its consent stops new work reaching the worker, but the phase already
 * running on it keeps its deliveries until it settles. A worker with no enrollment row
 * is refused exactly as before.
 */
describe('a held but non-routable enrollment finishes the phase in flight (issue #1129)', () => {
	beforeEach(() => vi.clearAllMocks());

	const SUSPENDED = { status: 'suspended', sharingConsent: true } as const;

	/** `pm/create-item` answers with the card it created. */
	function servingPmProvider() {
		return vi.fn(() =>
			makePmProvider({ createWorkItem: vi.fn().mockResolvedValue(createMockWorkItem()) }),
		);
	}

	it.each(
		ROUTES,
	)('%s serves a suspended worker its own executing claim', async (_route, handle, body) => {
		const isDispatchInFlightOn = vi.fn().mockResolvedValue(true);
		const deps = makeDeps({
			findEnrollment: vi.fn().mockResolvedValue(SUSPENDED),
			isDispatchInFlightOn,
			buildPmProvider: servingPmProvider(),
		});

		const result = await handle(deps, CREDENTIAL, withDispatch(body, DISPATCH_ID));

		expect(result.status).toBe(200);
		// The claim is checked for the authenticated worker and the resolved project.
		expect(isDispatchInFlightOn).toHaveBeenCalledWith(WORKER_ID, 'swarm', DISPATCH_ID);
	});

	it('serves a phase in flight after the owner revokes sharing consent', async () => {
		const deps = makeDeps({
			findEnrollment: vi.fn().mockResolvedValue({ status: 'active', sharingConsent: false }),
			isDispatchInFlightOn: vi.fn().mockResolvedValue(true),
		});

		const result = await handleFindPmComment(
			deps,
			CREDENTIAL,
			withDispatch({ projectId: 'swarm', itemId: 'PVTI_item1', marker: 'm' }, DISPATCH_ID),
		);

		expect(result.status).toBe(200);
	});

	it.each(
		ROUTES,
	)('%s refuses a suspended worker a call naming no dispatch, touching nothing', async (_route, handle, body) => {
		const deps = makeDeps({ findEnrollment: vi.fn().mockResolvedValue(SUSPENDED) });

		const result = await handle(deps, CREDENTIAL, withDispatch(body));

		expect(result).toEqual({
			status: 403,
			json: { reason: NON_ROUTABLE_ENROLLMENT_DELIVERY_REASON },
		});
		expect(deps.isDispatchInFlightOn).not.toHaveBeenCalled();
		expect(deps.buildPmProvider).not.toHaveBeenCalled();
		expect(deps.buildScmDelivery).not.toHaveBeenCalled();
		expect(deps.scheduleFollowUpReview).not.toHaveBeenCalled();
		expect(deps.reviewLedger.getPriorSubmittedReview).not.toHaveBeenCalled();
		expect(deps.reviewLedger.markReviewVerdictSubmitted).not.toHaveBeenCalled();
		expect(deps.reviewLedger.abandonReviewVerdict).not.toHaveBeenCalled();
	});

	it('refuses a pending enrollment a dispatch that is not its executing claim, writing nothing', async () => {
		const moveWorkItem = vi.fn().mockResolvedValue(undefined);
		const deps = makeDeps({
			findEnrollment: vi.fn().mockResolvedValue({ status: 'pending', sharingConsent: true }),
			isDispatchInFlightOn: vi.fn().mockResolvedValue(false),
			buildPmProvider: vi.fn(() => makePmProvider({ moveWorkItem })),
		});

		const result = await handleMoveWorkItem(
			deps,
			CREDENTIAL,
			withDispatch(moveBody(), DISPATCH_ID),
		);

		expect(result).toEqual({
			status: 403,
			json: { reason: NON_ROUTABLE_ENROLLMENT_DELIVERY_REASON },
		});
		expect(moveWorkItem).not.toHaveBeenCalled();
	});

	it('refuses a worker with no enrollment row whatever dispatch it names', async () => {
		const deps = makeDeps({
			findEnrollment: vi.fn().mockResolvedValue(undefined),
			isDispatchInFlightOn: vi.fn().mockResolvedValue(true),
		});

		const result = await handleMoveWorkItem(
			deps,
			CREDENTIAL,
			withDispatch(moveBody(), DISPATCH_ID),
		);

		expect(result).toEqual({
			status: 403,
			json: { reason: 'worker is not enrolled in this project' },
		});
		expect(deps.isDispatchInFlightOn).not.toHaveBeenCalled();
	});

	it('serves a routable enrollment without reading the dispatch', async () => {
		const deps = makeDeps();

		const result = await handleMoveWorkItem(
			deps,
			CREDENTIAL,
			withDispatch(moveBody(), DISPATCH_ID),
		);

		expect(result.status).toBe(200);
		expect(deps.isDispatchInFlightOn).not.toHaveBeenCalled();
	});

	it('still fences an orphaned dispatch first, before the enrollment is read', async () => {
		const deps = makeDeps({
			isDispatchOrphaned: vi.fn().mockReturnValue(true),
			findEnrollment: vi.fn().mockResolvedValue(SUSPENDED),
			isDispatchInFlightOn: vi.fn().mockResolvedValue(true),
		});

		const result = await handleMoveWorkItem(
			deps,
			CREDENTIAL,
			withDispatch(moveBody(), DISPATCH_ID),
		);

		expect(result).toEqual({ status: 409, json: { reason: ORPHANED_DISPATCH_DELIVERY_REASON } });
		expect(deps.findEnrollment).not.toHaveBeenCalled();
	});
});

describe('isExecutingClaimOf', () => {
	const claim = (overrides: Record<string, unknown> = {}) =>
		({ projectId: 'swarm', selectedWorkerId: WORKER_ID, state: 'running', ...overrides }) as const;

	it.each([
		'leased',
		'running',
	] as const)('is true for this worker and project while %s', (state) => {
		expect(isExecutingClaimOf(claim({ state }), WORKER_ID, 'swarm')).toBe(true);
	});

	it.each([
		'pending',
		'retry-scheduled',
		'completed',
		'failed',
		'cancelled',
	] as const)('is false once the dispatch is %s', (state) => {
		expect(isExecutingClaimOf(claim({ state }), WORKER_ID, 'swarm')).toBe(false);
	});

	it('is false for no dispatch, another worker, no worker, or another project', () => {
		expect(isExecutingClaimOf(undefined, WORKER_ID, 'swarm')).toBe(false);
		expect(isExecutingClaimOf(claim({ selectedWorkerId: 'other' }), WORKER_ID, 'swarm')).toBe(
			false,
		);
		expect(isExecutingClaimOf(claim({ selectedWorkerId: null }), WORKER_ID, 'swarm')).toBe(false);
		expect(isExecutingClaimOf(claim({ projectId: 'other' }), WORKER_ID, 'swarm')).toBe(false);
	});
});
