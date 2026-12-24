/**
 * Server-side delivery API for the operations a federated worker cannot perform
 * itself — the metadata GitHub writes whose credential stays on the server
 * (ADR-004 §2), plus the review-verdict ledger reads/writes whose *database*
 * stays on the server (ADR-003 §2).
 *
 * The two metadata-only SCM
 * delivery calls — submit a review, post a PR comment — run *here*, on the
 * router, under a credential the server resolves, instead of on a federated
 * worker holding that token. The review route always writes as the **per-project
 * reviewer PAT**; the PR-comment route writes as the persona its request names —
 * the reviewer for a Review's comment, the implementer for a Respond-to-review
 * reply — defaulting to the reviewer when a client sends none (issue #444). The
 * implementer is the **requesting worker's own stored operator credential** for
 * the project's SCM provider (issue #1152) — the account that worker pushed and
 * opened the PR as — never an account of the control plane's own. A worker sends
 * only the verdict + comment body + PR number (+ that persona) up the transport
 * (`../scm/transport-delivery.ts`); this module performs the SCM write and
 * returns the created review/comment id. Every credential is resolved *inside*
 * this process and never leaves it, and only metadata crosses the wire — the
 * repository tree never does (the local-first boundary, ai/RULES.md §1).
 *
 * The review still lands on the PR as a genuine GitHub review, so the existing
 * `pull_request_review`-driven respond-to-review trigger (PROJECT.md §5.4) keeps
 * working unchanged.
 *
 * The independent Phase 2/2 half does the same for the two metadata-only **PM**
 * board writes — move a card, comment on the backing Issue/PR — under the
 * **per-project PM credential** the server resolves via
 * `requireProjectPMProvider(project)`; the worker sends only the canonical
 * status key / comment body up the transport (`../pm/transport-delivery.ts`).
 * The PM credential is resolved *inside* this process and never leaves it, and
 * the status crossing the wire is a canonical `PmStatusKey`, never a board
 * option ID (ai/RULES.md §2) — the adapter resolves it server-side.
 *
 * The last three routes front the **review-verdict ledger** — the `review_verdicts`
 * table (`../db/repositories/reviewVerdictsRepository.ts`) a Review run consults
 * for the review-verdict safety cap (issue #235) and the prior-submitted-verdict
 * re-review signal (issue #328). A DB-free remote worker holds no `DATABASE_URL`,
 * so those three calls run here instead (`../transport/review-ledger-delivery.ts`
 * is the client). No credential is involved: what stays server-side is the
 * database. The worker sends only PR coordinates and the run's repository; the
 * ledger key's `projectId` is taken from the **authenticated** enrollment — never
 * from the request — and the repository is accepted only when that project owns it
 * (issue #1055), so a worker cannot key a row to a project it isn't enrolled in or
 * a repository that project does not declare.
 *
 * The last route fronts neither a credential nor a table but the **dispatch store
 * and queue**: a `fixed` Respond-to-review response owes its newly pushed commit
 * exactly one follow-up Review (issue #241), which the default scheduler
 * (`../pipeline/follow-up-review.ts`) delivers by writing a dispatch row and
 * enqueueing a synthetic event. A DB-free worker can do neither, so it POSTs the
 * PR coordinates and this route performs that same enqueue — for the
 * **authenticated** project, never one named in the request, and for the run's own
 * repository of it (issue #1055).
 *
 * The five `pm/{find-comment,create-item,update-item,label,blocked-by}` routes are
 * the **Planning** phase's board surface (issue #536) — the split that creates
 * sibling cards, chains them as dependencies, marks an item `planned`, and finds
 * its own plan comment to stay idempotent on a retry. They front the same
 * per-project PM credential as the two writes above and are authorized identically;
 * what they add is width, which is what had kept Planning off a DB-free worker.
 * Planning is the only phase that *creates* board structure, so two properties
 * matter more here than for the narrower routes: the project is the authenticated
 * enrollment's (a worker cannot create a card on a board it isn't enrolled in), and
 * each write is idempotent at the provider, so a replayed request cannot fork the
 * board.
 *
 * The nineteenth route fronts the **`cli_quotas` table** (issue #825, phase 2 of
 * #823). A worker daemon probes its own machine's agent CLIs — the only process
 * that can, since the control plane is nobody's worker — and reports the snapshots
 * here. Like the ledger routes it fronts a database rather than a credential, and
 * unlike every other route it is **not project-scoped**: an allowance is a fact
 * about a machine, not about a project, so it authenticates the worker alone
 * ({@link authenticateWorker}) and persists each snapshot under the worker the
 * credential resolved to — never a worker id the request names, which it cannot
 * even carry (`../transport/protocol.ts`).
 *
 * The twentieth route is the self-update report (issue #933) and shares every one of
 * those properties: it fronts the `workers` row a DB-free worker cannot reach,
 * it is about a machine rather than a project, and the row it writes is the one the
 * credential resolved to. It is a *route* rather than a stream frame precisely
 * because this feature is deployed control plane first, so a daemon newly restarted
 * into a newer build talking to an older router is the expected skew — and an
 * unserved route is a 404 the daemon survives where an unparseable stream frame
 * closes the socket (`../transport/protocol.ts`).
 *
 * The `cli-login` route (issue #1501, phase 2 of #1500) shares those
 * properties too: a daemon asks each agent CLI on its own host whether it is logged
 * in, and a `loggedIn: true` answer deletes the `worker_cli_login_required` record
 * a real run's `auth` failure wrote for that worker and CLI — keyed on the worker
 * the credential resolved to, so no worker can release another's — then wakes the
 * dispatches waiting on that worker. Anything else it reports changes nothing.
 *
 * Twenty-three routes, all under `/worker/delivery`:
 *   - `POST /worker/delivery/review` — submit a review (verdict + body).
 *   - `POST /worker/delivery/pr-comment` — post a top-level PR comment.
 *   - `POST /worker/delivery/pm/move` — move a board card to a canonical status.
 *   - `POST /worker/delivery/pm/comment` — comment on the item's backing Issue/PR.
 *   - `POST /worker/delivery/pm/blockers` — read the item's open prerequisites.
 *   - `POST /worker/delivery/pm/dependents` — read the items it blocks (the cycle backstop).
 *   - `POST /worker/delivery/pm/find-item` — resolve one card by its backing URL's tail.
 *   - `POST /worker/delivery/pm/find-artifact` — resolve one card by a repository-scoped artifact.
 *   - `POST /worker/delivery/pm/find-item-by-marker` — resolve one card by a marker in its description.
 *   - `POST /worker/delivery/pm/find-comment` — find one comment by its idempotency marker.
 *   - `POST /worker/delivery/pm/create-item` — create one card (Planning's split children).
 *   - `POST /worker/delivery/pm/update-item` — patch a card's title/description.
 *   - `POST /worker/delivery/pm/label` — apply one label by name.
 *   - `POST /worker/delivery/pm/blocked-by` — record a blocked-by dependency edge.
 *   - `POST /worker/delivery/follow-up-review` — schedule the follow-up Review a fix owes.
 *   - `POST /worker/delivery/review-ledger/prior` — the PR's prior submitted verdict.
 *   - `POST /worker/delivery/review-ledger/mark` — mark this PR/head's slot submitted.
 *   - `POST /worker/delivery/review-ledger/abandon` — release a pending slot.
 *   - `POST /worker/delivery/quota` — store this worker's own host's CLI quota snapshots.
 *   - `POST /worker/delivery/cli-login` — release this worker's logged-out CLI records
 *     its own login check found logged in again, and wake what waited on them.
 *   - `POST /worker/delivery/update-report` — record what became of a requested
 *     self-update, and advance the fleet rollout that was waiting for the answer.
 *   - `POST /worker/delivery/worktree-sweep-report` — record what a machine removed
 *     when it was asked to sweep its own abandoned checkouts.
 *   - `POST /worker/delivery/checkout-discard-report` — settle a reset's request that a
 *     machine discard the checkout it held for a run moved elsewhere (issue #1402).
 *
 * **Every project-scoped route is fenced on the dispatch it is called for** (issue
 * #1073). An assignment stamps its `dispatchId` on each call
 * (`../transport/delivery-client.ts`). A call naming a dispatch this router settled
 * because the calling worker's transport was lost (`./transport-loss-reaper.ts`) is
 * refused with a `409` before anything else is resolved. That reap ends the control
 * plane's wait, not the agent, so a worker that only slept would otherwise finish
 * the phase and apply its board writes for a run already recorded as failed. Its
 * result is dropped, so nothing would dispatch the follow-up those writes imply,
 * and the card would strand. A call naming no dispatch (a worker predating #1073)
 * and a call naming one this router has no record of are served as before. The
 * worker-scoped routes act for a machine rather than an assignment, so they
 * are not fenced. Nor is a call for a *trusted* orphan (issue #1076): while its
 * dispatch waits for the automatic retry the late phase may still settle the run, so
 * its board writes are the run's own; the fence applies once the retry takes over.
 *
 * **A suspension lets the phase in flight finish** (issue #1129). Suspending an
 * enrollment or revoking its sharing consent stops *new* work reaching the worker —
 * the claim and the eligibility gate refuse it — and promises the run already
 * executing finishes normally. So a project-scoped call from a worker whose
 * enrollment is held but not routable is still served when its `dispatchId` names
 * that worker's own `leased`/`running` dispatch in this project, and refused with a
 * distinct `403` otherwise. The claim is read from the dispatch row; the request's id
 * is only a key. A worker with **no** enrollment row in the project (never enrolled,
 * or removed) is refused as before, whatever dispatch it names. Nothing here needs to
 * take effect immediately: a removed worker's credential no longer resolves (`401`),
 * a deleted project is a `404`, and an operator who needs the work stopped now
 * cancels the run.
 *
 * Mirrors `./worker-transport.ts`: the request logic is factored out of the HTTP
 * glue into pure, injectable functions (`handleSubmitReview`,
 * `handlePostComment`, `handleMoveWorkItem`, `handleAddPmComment`,
 * `handleListBlockers`, `handleListDependents`, `handleFindWorkItem`, `handleFindWorkItemByMarker`,
 * `handleFindWorkItemForArtifact`, `handleFindPmComment`, `handleCreateWorkItem`, `handleUpdateWorkItem`,
 * `handleAddPmLabel`, `handleAddBlockedBy`, `handleScheduleFollowUpReview`,
 * `handlePriorReview`, `handleMarkReviewVerdict`, `handleAbandonReviewVerdict`,
 * `handleReportCliQuota`, `handleReportCliLogin`, `handleReportWorkerUpdate`, `handleReportWorktreeSweep`) so tests drive them with fake
 * deps and never need a live
 * router; collaborators default to the real services and are overridden in tests.
 * Credential handling matches the handshake's contract — the raw credential
 * appears only in the `Authorization: Bearer` header, is never logged, never
 * placed in a URL, and never reflected in a response body.
 */

import type { Context, Hono } from 'hono';

import { findProjectRepository, scopeProjectToRepository } from '../config/project-repository.js';
import type { ProjectConfig, ProjectRecord } from '../config/schema.js';
import { settleCheckoutDiscard } from '../db/repositories/checkoutDiscardsRepository.js';
import { upsertCliQuota } from '../db/repositories/cliQuotasRepository.js';
import { type DispatchRow, getDispatchById } from '../db/repositories/dispatchesRepository.js';
import { findProjectRecordByIdFromDb } from '../db/repositories/projectsRepository.js';
import {
	abandonReviewVerdict,
	getPriorSubmittedReview,
	markReviewVerdictSubmitted,
} from '../db/repositories/reviewVerdictsRepository.js';
import { releaseWorkerCliLoggedOut } from '../db/repositories/workerCliLoginRequiredRepository.js';
import { getEnrollment } from '../db/repositories/workerEnrollmentsRepository.js';
import { promoteAvailabilityWaitsForWorker } from '../dispatch/dispatcher.js';
import type { AgentCli } from '../harness/agent-cli.js';
import type { Worker } from '../identity/worker.js';
import { isRoutable, type WorkerEnrollment } from '../identity/worker-enrollment.js';
import {
	MissingWorkerScmCredentialError,
	missingOperatorCredentialReason,
	requireWorkerScmCredential,
} from '../identity/worker-scm-credential.js';
import {
	recordWorkerUpdateReport,
	recordWorktreeSweepReport,
	resolveWorkerByCredential,
} from '../identity/worker-service.js';
// Side-effect import: registers every PM and SCM provider manifest into its
// registry before defaultDeps() resolves the project's SCM provider below. This
// module reads the registry at request time, so it must not rely on a sibling
// module having loaded the entrypoint first (matching `./webhook-receiver.ts`).
import '../integrations/entrypoint.js';
import { requireProjectPMProvider } from '../integrations/pm/index.js';
import {
	requireProjectSCMProvider,
	requireProjectSCMProviderId,
} from '../integrations/scm/registry.js';
import { logger } from '../lib/logger.js';
import {
	type ScheduleFollowUpReview,
	scheduleFollowUpReviewDefault,
} from '../pipeline/follow-up-review.js';
import type { ReviewVerdictLedger } from '../pipeline/review-ledger.js';
import type { PMProvider, WorkItem } from '../pm/types.js';
import type { ScmDeliveryProvider } from '../scm/delivery.js';
import type { ScmPersona } from '../scm/types.js';
import {
	AbandonReviewLedgerRequestSchema,
	AddBlockedByDeliveryRequestSchema,
	AddPmCommentDeliveryRequestSchema,
	AddPmLabelDeliveryRequestSchema,
	CreateWorkItemDeliveryRequestSchema,
	FindPmCommentDeliveryRequestSchema,
	FindWorkItemByMarkerDeliveryRequestSchema,
	FindWorkItemDeliveryRequestSchema,
	FindWorkItemForArtifactDeliveryRequestSchema,
	FollowUpReviewDeliveryRequestSchema,
	type FoundWorkItem,
	ListBlockersDeliveryRequestSchema,
	ListDependentsDeliveryRequestSchema,
	MarkReviewLedgerRequestSchema,
	MoveWorkItemDeliveryRequestSchema,
	PostCommentDeliveryRequestSchema,
	PriorReviewLedgerRequestSchema,
	ReportCheckoutDiscardDeliveryRequestSchema,
	ReportCliLoginDeliveryRequestSchema,
	ReportCliQuotaDeliveryRequestSchema,
	ReportWorkerUpdateDeliveryRequestSchema,
	ReportWorktreeSweepDeliveryRequestSchema,
	SubmitReviewDeliveryRequestSchema,
	TRANSPORT_PROTOCOL_VERSION,
	UpdateWorkItemDeliveryRequestSchema,
} from '../transport/protocol.js';
import { isDispatchOrphanedFrom } from './dispatch-results.js';
import { advanceWorkerRollout } from './worker-rollout-advance.js';

/**
 * Why a fenced call is refused (issue #1073). The worker's delivery client puts it in
 * the thrown error, so the late phase fails with this in its log rather than a bare
 * status.
 */
export const ORPHANED_DISPATCH_DELIVERY_REASON =
	"this phase's dispatch was already settled when the worker's transport was lost — its run is settled without this attempt, so its board and review writes are refused";

/**
 * Why a call from a worker whose enrollment is held but not routable is refused
 * (issue #1129). Distinct from the no-enrollment reason on purpose: this worker *is*
 * enrolled, and may still finish the phase already running on it, but this call is
 * not for that phase.
 */
export const NON_ROUTABLE_ENROLLMENT_DELIVERY_REASON =
	"this worker's enrollment in this project is suspended or not shared — it may only finish a phase already running on it, and this call is not for one";

/**
 * Collaborators the delivery API depends on, defaulted to the real services so
 * production wiring is a bare `registerWorkerDelivery(app)`; tests inject fakes.
 * Mirrors `WorkerTransportDeps` in `./worker-transport.ts`.
 */
export interface WorkerDeliveryDeps {
	resolveWorkerByCredential: (rawCredential: string) => Promise<Worker | undefined>;
	/**
	 * The whole project **record** — its repository list included — so a run-scoped
	 * route can scope to the repository the run is for (issue #1055) and a board route
	 * to the default entry, from one read.
	 */
	findProjectRecordById: (id: string) => Promise<ProjectRecord | undefined>;
	/** The worker's enrollment in the project — any status — or `undefined` when it holds none (issue #1129). */
	findEnrollment: (
		workerId: string,
		projectId: string,
	) => Promise<Pick<WorkerEnrollment, 'status' | 'sharingConsent'> | undefined>;
	/**
	 * Whether `dispatchId` is `workerId`'s executing claim in `projectId` — read from
	 * the dispatch row, never taken from the request (issue #1129). Consulted only for
	 * an enrollment that is held but not routable, so the hot path never reads it.
	 */
	isDispatchInFlightOn: (
		workerId: string,
		projectId: string,
		dispatchId: string,
	) => Promise<boolean>;
	/**
	 * Whether `dispatchId` is one this router settled because `workerId`'s transport
	 * was lost, is not awaiting on that worker again (issue #1073), and no longer
	 * trusts to finish while its automatic retry is pending (issue #1076). Defaulted to
	 * the in-process registry (`./dispatch-results.ts`). It is in-memory, like the
	 * reap that records it, so it needs no I/O on a hot path every delivery call
	 * crosses.
	 */
	isDispatchOrphaned: (workerId: string, dispatchId: string) => boolean;
	/**
	 * Build the server-side SCM delivery provider for a project + persona. Consulted
	 * for the **reviewer** persona only (resolves the per-project reviewer PAT here);
	 * an implementer write goes through {@link buildOperatorScmDelivery}.
	 */
	buildScmDelivery: (project: ProjectConfig, persona: ScmPersona) => Promise<ScmDeliveryProvider>;
	/**
	 * Build the SCM delivery provider an **implementer**-persona write runs under: the
	 * requesting worker's own stored operator credential for the project's SCM
	 * provider (issue #1152) — the account that worker pushed and opened the PR as —
	 * never an account of the control plane's own.
	 */
	buildOperatorScmDelivery: (
		project: ProjectConfig,
		worker: Worker,
	) => Promise<ScmDeliveryProvider>;
	/** Build the server-side PM provider for a project (resolves the per-project PM credential here). */
	buildPmProvider: (project: ProjectConfig) => PMProvider;
	/**
	 * The review-verdict ledger, defaulted to the repository this process reaches
	 * over `DATABASE_URL`. Injected as one object so the three routes below cannot
	 * drift from the contract the Review phase programs against.
	 */
	reviewLedger: ReviewVerdictLedger;
	/**
	 * Schedule the follow-up Review a pushed fix owes (issue #241), defaulted to
	 * the same dispatch+queue enqueue the local host worker runs in-process — the
	 * exact operation a DB-free worker cannot perform itself.
	 */
	scheduleFollowUpReview: ScheduleFollowUpReview;
	/**
	 * Store one worker's quota snapshot for one CLI, defaulted to the repository
	 * this process reaches over `DATABASE_URL` — the write a DB-free worker cannot
	 * perform itself. Injected so {@link handleReportCliQuota} is testable without a
	 * database.
	 */
	persistCliQuota: typeof upsertCliQuota;
	/**
	 * Delete one worker's logged-out record for one CLI when its login check started
	 * after the record's last observation (issue #1501); `true` back means a row was
	 * deleted. Injected so {@link handleReportCliLogin} is testable without a database.
	 */
	releaseCliLoggedOut: typeof releaseWorkerCliLoggedOut;
	/**
	 * Wake the dispatches waiting on a worker that just became available (issue
	 * #610) — here, because one of its CLIs is logged in again. Best-effort by
	 * contract: it swallows its own failures.
	 */
	promoteAvailabilityWaits: typeof promoteAvailabilityWaitsForWorker;
	/**
	 * Record what a machine reported became of the self-update it was asked for
	 * (issue #933), defaulted to the service seam this process reaches over
	 * `DATABASE_URL` — the write a DB-free worker cannot perform itself. `undefined`
	 * back means the report answers no outstanding request.
	 */
	recordWorkerUpdateReport: typeof recordWorkerUpdateReport;
	/**
	 * Record what a machine reported it removed when asked to sweep its abandoned
	 * worktrees (issue #955), defaulted to the service seam this process reaches over
	 * `DATABASE_URL` — the write a DB-free worker cannot perform itself. `undefined`
	 * back means the report answers no outstanding request.
	 */
	recordWorktreeSweepReport: typeof recordWorktreeSweepReport;
	/**
	 * Settle a pending checkout discard with what the machine reported (issue #1402).
	 * Scoped to the reporting worker; `false` back means nothing pending was settled.
	 */
	settleCheckoutDiscard: (
		workerId: string,
		requestId: string,
		outcome: string,
		detail: string | null,
	) => Promise<boolean>;
	/**
	 * Move on the fleet rollout the reporting machine belongs to, if its operator has
	 * one under way (issue #941, `./worker-rollout-advance.ts`). A report *is* the
	 * answer the advance's first step reads off the `workers` row, so it landing here
	 * is the moment that answer became readable — without this hook a rollout moves
	 * only when the operator re-runs the command.
	 *
	 * Fire-and-forget by contract, like the transport's connection hooks: it returns
	 * `void` and swallows its own failures, so a rollout can never fail a machine's
	 * report.
	 */
	advanceWorkerRollout: (workerId: string) => void;
}

/**
 * Whether a dispatch row is `workerId`'s **executing claim** in `projectId` (issue
 * #1129): the project's, selected for that worker, and `leased` or `running`. The
 * row's state is the authority — an expired lease is moved out of those states by
 * the lease reaper — so no lease-expiry comparison is made here.
 */
export function isExecutingClaimOf(
	dispatch: Pick<DispatchRow, 'projectId' | 'selectedWorkerId' | 'state'> | undefined,
	workerId: string,
	projectId: string,
): boolean {
	return (
		dispatch?.projectId === projectId &&
		dispatch.selectedWorkerId === workerId &&
		(dispatch.state === 'leased' || dispatch.state === 'running')
	);
}

function defaultDeps(): WorkerDeliveryDeps {
	return {
		resolveWorkerByCredential,
		findProjectRecordById: findProjectRecordByIdFromDb,
		findEnrollment: getEnrollment,
		isDispatchInFlightOn: async (workerId, projectId, dispatchId) =>
			isExecutingClaimOf(await getDispatchById(dispatchId), workerId, projectId),
		isDispatchOrphaned: isDispatchOrphanedFrom,
		buildScmDelivery: (project, persona) =>
			requireProjectSCMProvider(project).deliveryProvider(project, persona),
		buildOperatorScmDelivery,
		buildPmProvider: requireProjectPMProvider,
		reviewLedger: { getPriorSubmittedReview, markReviewVerdictSubmitted, abandonReviewVerdict },
		scheduleFollowUpReview: scheduleFollowUpReviewDefault,
		persistCliQuota: upsertCliQuota,
		releaseCliLoggedOut: releaseWorkerCliLoggedOut,
		promoteAvailabilityWaits: promoteAvailabilityWaitsForWorker,
		recordWorkerUpdateReport,
		recordWorktreeSweepReport,
		settleCheckoutDiscard,
		advanceWorkerRollout,
	};
}

/**
 * A delivery outcome: the HTTP status and the JSON body to return.
 *
 * `503` is the one server-fault member: a persona credential this host cannot
 * resolve, or a stored operator credential the requesting worker lacks
 * ({@link resolvePersonaDelivery}). It is answered rather than thrown so
 * the worker learns *why* its write failed — an escaped throw becomes the app-level
 * `internal error` 500, whose body carries no reason at all — except a provider's own
 * server error (issue #1274), which the app-level handler answers as a `502` flagged
 * `providerUnavailable` and naming the provider's failure
 * (`./webhook-receiver.ts`), so the worker defers the phase rather than failing it.
 *
 * `409` is the dispatch fence (issue #1073): the call is for a dispatch this router
 * already settled, so it conflicts with the run's recorded state. It is not a `403`,
 * because the worker is allowed to deliver to this project. This one call was made
 * for a phase the control plane has given up on.
 */
export interface DeliveryResult {
	status: 200 | 400 | 401 | 403 | 404 | 409 | 503;
	json: Record<string, unknown>;
}

/** The fields of a parsed request the project-scoped prelude reads. */
interface ProjectDeliveryRequest {
	projectId: string;
	/** The assignment the call is made for (issue #1073); absent from an older worker. */
	dispatchId?: string;
}

/** A run-scoped request also names the repository its run is for (issue #1055). */
interface RunDeliveryRequest extends ProjectDeliveryRequest {
	repository?: string;
}

/**
 * The default {@link WorkerDeliveryDeps.buildOperatorScmDelivery}: the project's SCM
 * provider's operator delivery provider, authenticated with the credential stored
 * for `worker` on that provider (issue #1152). Resolved exactly as the dispatcher
 * resolves the credential it hands the phase (`resolveOperatorCredential`,
 * `./dispatcher.ts`), so the reply is authored by the same account that pushed the
 * fix. No env fallback: one would quietly restore the single-account authorship
 * this replaced. A worker with none throws {@link MissingWorkerScmCredentialError}.
 *
 * `project` is already scoped to the run's repository ({@link authenticateRunDelivery}).
 */
export async function buildOperatorScmDelivery(
	project: ProjectConfig,
	worker: Worker,
): Promise<ScmDeliveryProvider> {
	const scmProviderId = requireProjectSCMProviderId(project);
	const credential = await requireWorkerScmCredential({
		workerId: worker.id,
		workerName: worker.displayName,
		scmProviderId,
	});
	return requireProjectSCMProvider(project).operatorDeliveryProvider(project.repo, credential);
}

/**
 * Resolve the SCM delivery provider for one persona, converting a credential this
 * host cannot resolve into an answerable `503` instead of an escaped throw.
 *
 * Both SCM routes need this because the credential is only discovered at call
 * time and its absence is ordinary misconfiguration, not a bug: the reviewer PAT
 * is a per-project secret that may be missing, and `implementer` is the requesting
 * worker's stored operator credential (issue #1152), which an operator can remove
 * between the dispatch that checked it and the reply. Without this, the phase's
 * only symptom is `… failed with status 500` in the worker's log, with the
 * actionable cause visible solely in the router's own logs — for a
 * Respond-to-review that has already pushed its fix and now gets neither a reply
 * nor a re-review.
 *
 * A missing stored credential is recognized by type and answered with
 * {@link missingOperatorCredentialReason}, which names what to set. Any other
 * caught error is logged server-side and never returned: it can name the
 * credential the module is contracted not to reflect.
 */
async function resolvePersonaDelivery(
	deps: WorkerDeliveryDeps,
	project: ProjectConfig,
	worker: Worker,
	persona: ScmPersona,
	route: string,
): Promise<ScmDeliveryProvider | DeliveryResult> {
	try {
		return persona === 'implementer'
			? await deps.buildOperatorScmDelivery(project, worker)
			: await deps.buildScmDelivery(project, persona);
	} catch (error) {
		if (error instanceof MissingWorkerScmCredentialError) {
			logger.warn('worker-delivery: requesting worker has no stored operator credential', {
				route,
				projectId: project.id,
				workerId: error.workerId,
				scmProviderId: error.scmProviderId,
				persona,
			});
			return { status: 503, json: { reason: missingOperatorCredentialReason(error), persona } };
		}

		const message = error instanceof Error ? error.message : String(error);
		const isIdentityUnresolved = message.toLowerCase().includes('identity');

		if (isIdentityUnresolved) {
			logger.error('worker-delivery: persona identity unresolved', {
				route,
				projectId: project.id,
				persona,
				error: message,
			});
			return { status: 503, json: { reason: 'persona identity unresolved', persona } };
		}

		logger.error('worker-delivery: persona credential unavailable', {
			route,
			projectId: project.id,
			persona,
			error: message,
		});
		return { status: 503, json: { reason: 'persona credential unavailable', persona } };
	}
}

/**
 * Authenticate a delivery request and resolve the project **record** it targets —
 * the part of the prelude every project-scoped route shares. Returns the
 * authenticated `{ worker, record }` on success, or a {@link DeliveryResult} to
 * return verbatim on any refusal. The credential is never reflected in a body.
 *
 * The dispatch fence (issue #1073) is checked straight after the worker is known, and
 * before anything is read: a call for a phase this router already settled is refused
 * whatever project it names. It runs only for the worker the credential resolved to,
 * so one worker can never trip another's fence, and an unauthenticated caller
 * learns nothing about which dispatches were settled.
 *
 * The enrollment check then tells three cases apart (issue #1129). No enrollment row
 * — never enrolled, or removed — is refused `403 worker is not enrolled in this
 * project`, with no dispatch read. A routable enrollment is served. An enrollment the
 * worker still holds but that is not routable (suspended, consent revoked, pending)
 * is served only when the call's `dispatchId` names this worker's executing claim in
 * this project, read server-side from the dispatch row; anything else is refused with
 * {@link NON_ROUTABLE_ENROLLMENT_DELIVERY_REASON}.
 */
async function authenticateProject(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	request: ProjectDeliveryRequest,
): Promise<{ worker: Worker; record: ProjectRecord } | DeliveryResult> {
	const worker = credential ? await deps.resolveWorkerByCredential(credential) : undefined;
	if (!worker) return { status: 401, json: { authenticated: false } };

	const { projectId, dispatchId } = request;
	if (dispatchId !== undefined && deps.isDispatchOrphaned(worker.id, dispatchId)) {
		logger.warn(
			'worker-delivery: refusing a call for a dispatch settled while its worker was away',
			{
				workerId: worker.id,
				dispatchId,
				projectId,
			},
		);
		return { status: 409, json: { reason: ORPHANED_DISPATCH_DELIVERY_REASON } };
	}

	const record = await deps.findProjectRecordById(projectId);
	if (!record) return { status: 404, json: { reason: 'unknown project' } };

	// A valid worker credential is not enough: the worker must hold an enrollment in
	// *this* project, so one worker can't deliver to a project it isn't enrolled in.
	const enrollment = await deps.findEnrollment(worker.id, record.id);
	if (!enrollment)
		return { status: 403, json: { reason: 'worker is not enrolled in this project' } };

	// Held but not routable (suspended, consent revoked, pending): served only for
	// this worker's own executing claim in this project, so a suspension stops new
	// work without failing the phase already in flight (issue #1129).
	if (
		!isRoutable(enrollment) &&
		!(
			dispatchId !== undefined &&
			(await deps.isDispatchInFlightOn(worker.id, record.id, dispatchId))
		)
	) {
		logger.warn('worker-delivery: refusing a call outside the phase in flight', {
			workerId: worker.id,
			dispatchId,
			projectId: record.id,
			enrollmentStatus: enrollment.status,
			sharingConsent: enrollment.sharingConsent,
		});
		return { status: 403, json: { reason: NON_ROUTABLE_ENROLLMENT_DELIVERY_REASON } };
	}

	return { worker, record };
}

/**
 * The prelude for a **board** route: the project scoped to its default (first)
 * repository entry. The PM provider is project-wide and a card is routed to a
 * repository at ingress (#686), so no board write depends on which entry this is.
 */
async function authenticateDelivery(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	request: ProjectDeliveryRequest,
): Promise<{ worker: Worker; project: ProjectConfig } | DeliveryResult> {
	const authed = await authenticateProject(deps, credential, request);
	if ('status' in authed) return authed;
	return { worker: authed.worker, project: scopeProjectToRepository(authed.record) };
}

/**
 * The prelude for a **run-scoped** route — review, PR comment, follow-up Review and
 * the three ledger routes (issue #1055): the project scoped to the repository the
 * run is for, as the request names it.
 *
 * Never falls back to the default entry. Acting there would land a review or comment
 * on another repository's PR that happens to share the number, and key the ledger on
 * a row the control plane never reserved — leaving the run's own slot unmarked. So a
 * repository the project does not own is refused (403), and on a multi-repository
 * project a request naming none — a worker predating #1055 — is refused with an
 * "upgrade the worker" reason (400). A single-repository project with no repository
 * named is today's behaviour. Neither refusal is a 404, which the worker's client
 * rewrites as "route not served" and would discard this reason with. The check runs
 * after enrollment, so an unenrolled worker learns nothing about the repositories.
 */
async function authenticateRunDelivery(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	request: RunDeliveryRequest,
): Promise<{ worker: Worker; project: ProjectConfig } | DeliveryResult> {
	const authed = await authenticateProject(deps, credential, request);
	if ('status' in authed) return authed;
	const { worker, record } = authed;
	const { repository } = request;

	if (repository !== undefined) {
		if (!findProjectRepository(record, repository))
			return {
				status: 403,
				json: { reason: `project '${record.id}' does not own repository '${repository}'` },
			};
		return { worker, project: scopeProjectToRepository(record, repository) };
	}

	if (record.repositories.length > 1)
		return {
			status: 400,
			json: {
				reason:
					`project '${record.id}' has ${record.repositories.length} repositories and this ` +
					'request names none (issue #1055) — upgrade the worker',
			},
		};
	return { worker, project: scopeProjectToRepository(record) };
}

/**
 * The prelude for a **board** route that names the repository a card's backing
 * artifact belongs in — Planning's split child, created and re-found beside the item
 * it was split from (issue #1085). A named repository the project does not own is
 * refused (403), exactly as on a run-scoped route, since the provider would otherwise
 * create an issue wherever the board credential can write; the project is then scoped
 * to it, so the provider and the repository it is handed agree.
 *
 * Naming none is {@link authenticateDelivery} unchanged — the default entry — and,
 * unlike {@link authenticateRunDelivery}, not a refusal on a multi-repository
 * project: the default entry is the provider contract's own answer for an unnamed
 * repository (`CreateWorkItemInput.repository`, `../pm/types.ts`), and refusing would
 * fail a worker predating #1085 on every split, including the primary repository's.
 */
async function authenticateItemRepositoryDelivery(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	request: RunDeliveryRequest,
): Promise<{ worker: Worker; project: ProjectConfig } | DeliveryResult> {
	const authed = await authenticateProject(deps, credential, request);
	if ('status' in authed) return authed;
	const { worker, record } = authed;
	const { repository } = request;
	if (repository === undefined) return { worker, project: scopeProjectToRepository(record) };
	if (!findProjectRepository(record, repository))
		return {
			status: 403,
			json: { reason: `project '${record.id}' does not own repository '${repository}'` },
		};
	return { worker, project: scopeProjectToRepository(record, repository) };
}

/**
 * Authenticate a delivery request that targets **no project** — the prelude for a
 * route whose subject is the worker itself rather than something it is enrolled
 * in. Returns the authenticated worker, or a {@link DeliveryResult} to return
 * verbatim. The credential is never reflected in a body.
 *
 * Deliberately *not* a relaxation of {@link authenticateDelivery}: the enrollment
 * check there is what stops a worker delivering into a project it isn't enrolled
 * in — or, while its enrollment is suspended or not shared, into anything but the
 * phase already running on it (issue #1129) — and every project-scoped route keeps it.
 */
async function authenticateWorker(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
): Promise<{ worker: Worker } | DeliveryResult> {
	const worker = credential ? await deps.resolveWorkerByCredential(credential) : undefined;
	if (!worker) return { status: 401, json: { authenticated: false } };
	return { worker };
}

/**
 * Submit a review as a pure function of its deps, the raw bearer credential, and
 * the request body: validate → authenticate → resolve the project → perform the
 * review write under the reviewer PAT. Returns the status/body for the route to
 * send; never throws for an expected failure (bad request, bad credential,
 * unknown project, not enrolled, or a persona credential this host cannot
 * resolve), and never reflects the credential in the body.
 */
export async function handleSubmitReview(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = SubmitReviewDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	// The wire schema still accepts `comment` so that an older worker gets this
	// legible reason rather than a schema-level "invalid delivery request", and so
	// that removing the verdict needed no `TRANSPORT_PROTOCOL_VERSION` bump (which
	// would reject every frame from that worker, not just this one). SWARM stopped
	// producing the verdict in issue #470: it clears no review gate and dispatches
	// no follow-up, so submitting it strands the PR.
	if (request.verdict === 'comment')
		return {
			status: 400,
			json: {
				reason: 'the comment verdict was removed (issue #470) — upgrade the worker',
			},
		};

	const authed = await authenticateRunDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	// The reviewer PAT is resolved inside this process by `buildScmDelivery` and
	// never leaves it; only the metadata below is written to GitHub.
	const delivery = await resolvePersonaDelivery(
		deps,
		authed.project,
		authed.worker,
		'reviewer',
		'/worker/delivery/review',
	);
	if ('status' in delivery) return delivery;
	const reviewId = await delivery.submitReview({
		prNumber: request.prNumber,
		verdict: request.verdict,
		body: request.body,
		deliveryId: request.deliveryId,
	});
	return { status: 200, json: { reviewId } };
}

/**
 * Post a top-level PR comment as a pure function of its deps, the raw bearer
 * credential, and the request body. Same prelude and contract as
 * {@link handleSubmitReview}; the persona's credential is resolved server-side.
 *
 * The author persona comes from the **request**, not from this handler: a Review
 * comments as the reviewer, while a Respond-to-review reply is the implementer
 * answering that review, and inferring `reviewer` here had the reviewer answering
 * itself (issue #444). The schema defaults the field to `reviewer`, so a client
 * that sends no persona behaves exactly as before. `implementer` resolves to the
 * **requesting worker's** stored operator credential for the project's SCM provider
 * (issue #1152, {@link buildOperatorScmDelivery}), so on a control plane several
 * operators share, each reply is authored by the operator whose worker did the work
 * — not by one account the control plane holds for everyone (it holds none since
 * issue #1249). Like the reviewer PAT, that credential is resolved inside
 * this process and never leaves it. A worker with none, or a credential that cannot
 * be resolved, answers `503` with a reason rather than throwing
 * ({@link resolvePersonaDelivery}).
 */
export async function handlePostComment(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = PostCommentDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateRunDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const delivery = await resolvePersonaDelivery(
		deps,
		authed.project,
		authed.worker,
		request.persona,
		'/worker/delivery/pr-comment',
	);
	if ('status' in delivery) return delivery;
	const commentId = await delivery.postComment({
		prNumber: request.prNumber,
		body: request.body,
		deliveryId: request.deliveryId,
	});
	return { status: 200, json: { commentId } };
}

/**
 * Move a board card to a canonical pipeline status as a pure function of its
 * deps, the raw bearer credential, and the request body. Same prelude and
 * contract as {@link handleSubmitReview}; the per-project PM credential is
 * resolved server-side by `buildPmProvider` and never leaves this process, and
 * the adapter resolves the canonical status key to its board option ID.
 */
export async function handleMoveWorkItem(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = MoveWorkItemDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	await pm.moveWorkItem(request.itemId, request.status);
	return { status: 200, json: {} };
}

/**
 * Post a comment on a work item's backing Issue/PR as a pure function of its
 * deps, the raw bearer credential, and the request body. Same prelude and
 * contract as {@link handleMoveWorkItem}; returns the created comment's id.
 */
export async function handleAddPmComment(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = AddPmCommentDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	const commentId = await pm.addComment(request.itemId, request.body);
	return { status: 200, json: { commentId } };
}

/**
 * Read the items a work item *blocks* — the reverse edge of
 * {@link handleListBlockers}, served for the same reason: the dependency gate runs
 * on the worker, and without this the cycle backstop (issue #639) would be inert on
 * the federated path, which is exactly where the deadlock it prevents was observed.
 * Same prelude and contract as {@link handleMoveWorkItem}; the PM credential is
 * resolved server-side and the answer is `PMProvider.listDependents`'s
 * provider-neutral shape.
 */
export async function handleListDependents(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = ListDependentsDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	// `[]` for a provider that models no dependencies is the interface's own
	// contract (`../pm/types.ts`), so no capability branch is needed here.
	const dependents = await pm.listDependents(request.itemId);
	return { status: 200, json: { dependents } };
}

/**
 * Read a work item's blockers — the one PM **read** the delivery API serves, so a
 * federated worker's Implementation run still gates on unfinished prerequisites
 * (issue #330) instead of skipping the check it has no credential for. Same
 * prelude and contract as {@link handleMoveWorkItem}; the PM credential is
 * resolved server-side, and the blockers come back in the provider-neutral shape
 * `PMProvider.listBlockers` defines.
 */
export async function handleListBlockers(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = ListBlockersDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	// `[]` for a provider that models no dependencies is the interface's own
	// contract (`../pm/types.ts`), so no capability branch is needed here.
	const blockers = await pm.listBlockers(request.itemId);
	return { status: 200, json: { blockers } };
}

/**
 * Resolve one board card by the tail of its backing Issue/PR URL — the second PM
 * **read** the delivery API serves, so a federated worker's Respond-to-review run
 * can still report In progress / In review on the board it holds no credential
 * for. Same prelude and contract as {@link handleMoveWorkItem}; the match runs
 * inside the provider (`PMProvider.findWorkItemByUrlSuffix`), so nothing here
 * pattern-matches a provider-specific URL shape (ai/RULES.md §2), and
 * `item: null` is the ordinary "no card wraps that URL" answer rather than a 404.
 */
export async function handleFindWorkItem(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = FindWorkItemDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	const item = await pm.findWorkItemByUrlSuffix(request.urlSuffix);
	return { status: 200, json: { item: item ? projectFoundWorkItem(item) : null } };
}

/**
 * Narrow a `WorkItem` onto the wire frame the three card-returning routes share
 * (`FoundWorkItemSchema`): identity, title, URL, and the status pair when the
 * provider resolved one. Description, labels, and assignees are dropped rather
 * than sent — a worker needs none of them to address a card, and assignees must
 * not cross the wire at all (ai/RULES.md §2). Factored out so a field can't be
 * added to one route's projection and missed by the others.
 */
function projectFoundWorkItem(item: WorkItem): FoundWorkItem {
	return {
		id: item.id,
		title: item.title,
		url: item.url,
		...(item.status !== undefined && { status: item.status }),
		...(item.statusId !== undefined && { statusId: item.statusId }),
	};
}

/**
 * Resolve one board card by a marker in its description — the read that makes
 * Planning's split **resumable** instead of duplicating a child it already created
 * (issue #543; `applySplit`, `../pipeline/planning.ts`). Same prelude, contract, and
 * narrow card projection as {@link handleFindWorkItem}: the match runs inside the
 * provider, so nothing here knows how a provider stores a description, and
 * `item: null` is the ordinary "no card carries that marker" answer the caller acts
 * on by creating one. It looks in the repository the request names — the one
 * {@link handleCreateWorkItem} created the child in — under the same ownership check
 * ({@link authenticateItemRepositoryDelivery}, issue #1085).
 */
export async function handleFindWorkItemByMarker(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = FindWorkItemByMarkerDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;
	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};
	const authed = await authenticateItemRepositoryDelivery(deps, credential, request);
	if ('status' in authed) return authed;
	const item = await deps
		.buildPmProvider(authed.project)
		.findWorkItemByDescriptionMarker(request.marker, request.repository);
	return { status: 200, json: { item: item ? projectFoundWorkItem(item) : null } };
}

/** Resolve one board card by its repository-scoped backing artifact. */
export async function handleFindWorkItemForArtifact(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = FindWorkItemForArtifactDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;
	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};
	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;
	const item = await deps.buildPmProvider(authed.project).findWorkItemForArtifact({
		repository: request.repository,
		kind: request.kind,
		number: request.number,
	});
	return { status: 200, json: { item: item ? projectFoundWorkItem(item) : null } };
}

/**
 * Find one comment on a work item's backing Issue/PR by its idempotency marker —
 * the read that makes a **replayed Planning delivery** a no-op instead of a second
 * plan comment and a duplicated split (`planDeliveryMarker`,
 * `../pipeline/planning.ts`). Same prelude and contract as
 * {@link handleMoveWorkItem}; `commentId: null` is the ordinary "this delivery has
 * not posted yet" answer rather than a 404, because that is exactly how the caller
 * reads it — it posts.
 *
 * Only the comment's *id* comes back, never its body: the caller asks whether its
 * own marker is present, and returning the text would put a board comment on the
 * wire for no reader.
 */
export async function handleFindPmComment(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = FindPmCommentDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	const commentId = await pm.findComment(request.itemId, request.marker);
	return { status: 200, json: { commentId: commentId ?? null } };
}

/**
 * Create one board card — the sibling task Planning's split spawns (`createWorkItem`).
 * Same prelude and contract as {@link handleMoveWorkItem}, and the authorization
 * matters most here of all the PM routes: the board written to is the
 * **authenticated** enrollment's project, so a worker credential cannot mint cards
 * on a board it isn't enrolled in even if its request names one.
 *
 * The canonical status key and the label *names* cross the wire; resolving them to
 * a board option id and to provider label objects stays inside the adapter
 * (ai/RULES.md §2). The created card comes back on the same narrow frame the
 * lookups use, which is all Planning reads off a fresh sibling.
 *
 * The repository the request names — the split parent's — is where the backing
 * artifact is created, and is held to the same rule as the board: a worker cannot
 * mint an issue in a repository its project does not own
 * ({@link authenticateItemRepositoryDelivery}, issue #1085).
 */
export async function handleCreateWorkItem(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = CreateWorkItemDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateItemRepositoryDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	const item = await pm.createWorkItem({
		title: request.title,
		description: request.description,
		status: request.status,
		...(request.labels !== undefined && { labels: request.labels }),
		...(request.repository !== undefined && { repository: request.repository }),
	});
	return { status: 200, json: { item: projectFoundWorkItem(item) } };
}

/**
 * Patch a card's mutable title/description — how Planning re-scopes the original
 * item into the smaller first task, and how it embeds a split child's preplan
 * marker in the child's body. Same prelude and contract as
 * {@link handleMoveWorkItem}; the two fields are forwarded only when the request
 * carries them, so an omitted field stays unchanged rather than being written as
 * `undefined`.
 */
export async function handleUpdateWorkItem(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = UpdateWorkItemDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	await pm.updateWorkItem(request.itemId, {
		...(request.title !== undefined && { title: request.title }),
		...(request.description !== undefined && { description: request.description }),
	});
	return { status: 200, json: {} };
}

/**
 * Apply one label by name to a card's backing artifact — the `planned` completion
 * marker (issue #384) and the automation label a split child needs to be dispatchable
 * (issue #131). Same prelude and contract as {@link handleMoveWorkItem}; the
 * provider both creates a missing label and makes a repeat a no-op, so a retried
 * request is harmless.
 */
export async function handleAddPmLabel(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = AddPmLabelDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	await pm.addLabel(request.itemId, request.name);
	return { status: 200, json: {} };
}

/**
 * Record one blocked-by dependency edge — how a split records a phase's dependency on
 * an earlier one, so it cannot start before that phase lands (issues #330, #1176). Same prelude and
 * contract as {@link handleMoveWorkItem}. No capability branch is needed: the
 * interface's own contract makes this a no-op on a provider that models no
 * dependencies (`../pm/types.ts`), exactly as `listBlockers` returns `[]` there.
 */
export async function handleAddBlockedBy(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = AddBlockedByDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const pm = deps.buildPmProvider(authed.project);
	await pm.addBlockedBy(request.itemId, request.blockerId);
	return { status: 200, json: {} };
}

/**
 * Schedule the one follow-up Review a `fixed` Respond-to-review response owes its
 * newly pushed commit (issue #241) — the dispatch row + queue enqueue a DB-free
 * worker cannot perform. Same prelude and contract as {@link handleSubmitReview};
 * the project comes from the **authenticated** enrollment, never from the request,
 * so a worker cannot schedule a dispatch into a project it isn't enrolled in, and
 * the repository is the run's own, checked against that project's list (issue
 * #1055). The scheduler's deterministic dispatch identity absorbs a retried call,
 * so this route is safe to re-send.
 */
export async function handleScheduleFollowUpReview(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = FollowUpReviewDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateRunDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	await deps.scheduleFollowUpReview({
		project: authed.project,
		prNumber: request.prNumber,
		prBranch: request.prBranch,
		headSha: request.headSha,
	});
	return { status: 200, json: {} };
}

/**
 * Read the PR's prior submitted verdict from the ledger — the re-review signal
 * (issue #328) a DB-free worker cannot look up itself. Same prelude and contract
 * as {@link handleSubmitReview}; the ledger key's project comes from the
 * authenticated enrollment and its repository is the run's own, accepted only when
 * that project owns it (issue #1055). Returns
 * `{ record: null }` when the PR has no earlier submitted verdict.
 */
export async function handlePriorReview(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = PriorReviewLedgerRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateRunDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const record = await deps.reviewLedger.getPriorSubmittedReview(
		authed.project.id,
		authed.project.repo,
		request.prNumber,
		request.currentHeadSha,
	);
	return { status: 200, json: { record: record ?? null } };
}

/**
 * Mark this PR/head's reserved ledger slot `submitted` and return it, so the
 * worker's Review run learns its ordinal — the verdict-cap signal (issue
 * #235). Same prelude and contract as {@link handlePriorReview}; `{ slot: null }`
 * when no record exists for this PR/head.
 */
export async function handleMarkReviewVerdict(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = MarkReviewLedgerRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateRunDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	const slot = await deps.reviewLedger.markReviewVerdictSubmitted(
		{
			projectId: authed.project.id,
			repository: authed.project.repo,
			prNumber: request.prNumber,
			headSha: request.headSha,
		},
		{ verdict: request.verdict, reviewId: request.reviewId },
	);
	return { status: 200, json: { slot: slot ?? null } };
}

/**
 * Release this PR/head's still-pending ledger slot after a Review run that
 * certainly submitted nothing. Same prelude and contract as
 * {@link handlePriorReview}; idempotent, and a no-op on an already-submitted slot.
 */
export async function handleAbandonReviewVerdict(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = AbandonReviewLedgerRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateRunDelivery(deps, credential, request);
	if ('status' in authed) return authed;

	await deps.reviewLedger.abandonReviewVerdict({
		projectId: authed.project.id,
		repository: authed.project.repo,
		prNumber: request.prNumber,
		headSha: request.headSha,
	});
	return { status: 200, json: {} };
}

/**
 * Store the CLI quota snapshots a worker probed on its **own** host (issue #825).
 *
 * The attribution is the whole point of the route: every row is keyed on
 * `worker.id` — the worker the *credential* resolved to — so a daemon can only
 * ever overwrite its own machine's allowance. The request carries no worker id to
 * honour or ignore (`../transport/protocol.ts`), which is what makes that
 * unspoofable rather than merely unspoofed.
 *
 * Not project-scoped, so it runs {@link authenticateWorker} rather than
 * {@link authenticateDelivery}: an allowance describes a machine, and a worker
 * enrolled in no project still has one worth reporting. An empty `snapshots` array
 * is a successful no-op — discovery answering nothing is not a failure to report.
 */
export async function handleReportCliQuota(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = ReportCliQuotaDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateWorker(deps, credential);
	if ('status' in authed) return authed;

	for (const snapshot of request.snapshots) {
		await deps.persistCliQuota(authed.worker.id, snapshot.cli, snapshot.status, snapshot);
	}
	return { status: 200, json: { stored: request.snapshots.length } };
}

/**
 * Release the logged-out CLI records a worker's **own** login check found logged in
 * again (issue #1501, phase 2 of #1500), then wake the dispatches waiting on it.
 *
 * Attributed exactly like the quota route: every release is keyed on the worker the
 * *credential* resolved to, and the request carries no worker id, so a daemon can
 * only ever release its own machine's records. Not project-scoped — a login is a
 * fact about a machine — so it runs {@link authenticateWorker}.
 *
 * Only `loggedIn: true` does anything, and only when the check started after the
 * record's last observation (the repository's conditional delete). `loggedIn:
 * false` never creates or extends a record: only a real run's failure does. A
 * `checkedAt` ahead of this process's clock is clamped to now, so a worker clock
 * running fast cannot reach past a record observed after this request arrived.
 *
 * Waits are promoted once, after every release, and only when something was
 * released — a worker whose CLIs were all logged in already has nothing waiting on
 * it for this reason.
 */
export async function handleReportCliLogin(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
	now: () => Date = () => new Date(),
): Promise<DeliveryResult> {
	const parsed = ReportCliLoginDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateWorker(deps, credential);
	if ('status' in authed) return authed;

	const released: AgentCli[] = [];
	for (const result of request.results) {
		if (!result.loggedIn) continue;
		const receivedAt = now();
		const reported = new Date(result.checkedAt);
		const checkedAt = reported.getTime() > receivedAt.getTime() ? receivedAt : reported;
		if (
			await deps.releaseCliLoggedOut({ workerId: authed.worker.id, cli: result.cli, checkedAt })
		) {
			released.push(result.cli);
			logger.info('Agent CLI on a worker is logged in again — returning it to rotation', {
				worker: authed.worker.displayName,
				workerId: authed.worker.id,
				cli: result.cli,
			});
		}
	}
	if (released.length > 0)
		await deps.promoteAvailabilityWaits(authed.worker.id, 'cli-login-restored');
	return { status: 200, json: { released } };
}

/**
 * Record what a machine reported became of the self-update it was asked for (issue
 * #933).
 *
 * Attribution works exactly as the quota route's does, and for the same reason: the
 * row written is the one the *credential* resolved to, and the request carries no
 * worker id to honour or ignore (`../transport/protocol.ts`), so a daemon can only
 * ever report on itself. Not project-scoped either — being asked to update is a fact
 * about a machine — so it runs {@link authenticateWorker}.
 *
 * `recorded: false` is a **success**, not a refusal: the report named a request the
 * row is no longer waiting on — an operator re-targeted the machine, or this is a
 * duplicate of one already recorded — so the pending request was left standing for
 * the push that will answer it. The daemon treats it as information, never as a
 * failure to retry.
 */
export async function handleReportWorkerUpdate(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = ReportWorkerUpdateDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const request = parsed.data;

	if (request.protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateWorker(deps, credential);
	if ('status' in authed) return authed;

	const updated = await deps.recordWorkerUpdateReport(
		authed.worker.id,
		request.requestId,
		request.status,
		request.message,
	);
	logger.info('worker update: a machine reported the outcome of a requested update', {
		workerId: authed.worker.id,
		requestId: request.requestId,
		target: request.target,
		status: request.status,
		recorded: updated !== undefined,
	});
	// The outcome is now on the row, so a rollout waiting on this machine can read it
	// (issue #941). Deliberately not gated on `recorded`: the outcome is written either
	// way, and the advance decides everything from durable state, so a report that
	// closed no pending request is still a reason to look again.
	deps.advanceWorkerRollout(authed.worker.id);
	return { status: 200, json: { recorded: updated !== undefined } };
}

/**
 * Settle a reset's request that this machine discard the checkout it held for a run
 * the reset moved elsewhere (issue #1402). Worker-scoped like the sweep report: the
 * credential names the machine, and the settle is conditional on the request being
 * that machine's and still pending, so a duplicate or foreign report changes nothing.
 * Logged at `warn` when a checkout was actually discarded, since that destroyed work.
 */
export async function handleReportCheckoutDiscard(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = ReportCheckoutDiscardDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const { requestId, outcome, detail, protocolVersion } = parsed.data;

	if (protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateWorker(deps, credential);
	if ('status' in authed) return authed;

	const recorded = await deps.settleCheckoutDiscard(authed.worker.id, requestId, outcome, detail);
	const line = 'checkout discard: a machine reported what became of a reset run’s checkout';
	const meta = { workerId: authed.worker.id, requestId, outcome, detail, recorded };
	if (outcome === 'discarded' || outcome === 'failed') logger.warn(line, meta);
	else logger.info(line, meta);
	return { status: 200, json: { recorded } };
}

/**
 * Record what a machine removed when it was asked to sweep its own abandoned
 * worktrees (issue #955).
 *
 * Attribution works exactly as the update and quota routes' does, and for the same
 * reason: the row written is the one the *credential* resolved to, and the request
 * carries no worker id to honour or ignore (`../transport/protocol.ts`), so a daemon
 * can only ever report on itself. Not project-scoped either — the report spans every
 * project the machine was asked about — so it runs {@link authenticateWorker}.
 *
 * `recorded: false` is a **success**, not a refusal, exactly as it is above: the
 * outcome named a request the row is no longer waiting on, so the pending request
 * was left standing for the push that will answer it.
 *
 * No rollout is advanced here, unlike the update report: there is no staged rollout
 * for a sweep, because a sweep has no bad-build risk to stage against.
 */
export async function handleReportWorktreeSweep(
	deps: WorkerDeliveryDeps,
	credential: string | undefined,
	body: unknown,
): Promise<DeliveryResult> {
	const parsed = ReportWorktreeSweepDeliveryRequestSchema.safeParse(body);
	if (!parsed.success) return { status: 400, json: { reason: 'invalid delivery request' } };
	const { requestId, status, protocolVersion, ...result } = parsed.data;

	if (protocolVersion !== TRANSPORT_PROTOCOL_VERSION)
		return {
			status: 400,
			json: { reason: 'unsupported protocol version', protocolVersion: TRANSPORT_PROTOCOL_VERSION },
		};

	const authed = await authenticateWorker(deps, credential);
	if ('status' in authed) return authed;

	const updated = await deps.recordWorktreeSweepReport(authed.worker.id, requestId, status, result);
	// Logged at `warn` when anything was actually removed, on the mechanism's own
	// reasoning (`../worktree/abandoned.ts`): an age-based sweep destroys uncommitted
	// and unpushed work by design, so the control plane's own record of it must not be
	// the quietest line in the log either.
	const line = 'worktree sweep: a machine reported what it removed';
	const meta = {
		workerId: authed.worker.id,
		requestId,
		status,
		removedCount: result.removedCount,
		keptLiveCount: result.keptLiveCount,
		failedCount: result.failedCount,
		recorded: updated !== undefined,
	};
	if (result.removedCount > 0) logger.warn(line, meta);
	else logger.info(line, meta);
	return { status: 200, json: { recorded: updated !== undefined } };
}

/** Extract the raw credential from an `Authorization: Bearer <credential>` header. */
function extractBearerCredential(authorization: string | undefined): string | undefined {
	if (!authorization) return undefined;
	const match = /^Bearer\s+(.+)$/i.exec(authorization.trim());
	return match ? match[1] : undefined;
}

/**
 * Wire the delivery routes onto the router's Hono `app`, next to
 * `registerWorkerTransport`. Pass `overrides` to substitute collaborators in
 * tests; omit for production wiring.
 */
export function registerWorkerDelivery(
	app: Hono,
	overrides: Partial<WorkerDeliveryDeps> = {},
): void {
	const deps = { ...defaultDeps(), ...overrides };

	const parseBody = async (c: Context): Promise<unknown> => {
		try {
			return await c.req.json();
		} catch {
			return undefined;
		}
	};

	app.post('/worker/delivery/review', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleSubmitReview(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pr-comment', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handlePostComment(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/move', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleMoveWorkItem(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/comment', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleAddPmComment(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/blockers', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleListBlockers(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/dependents', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleListDependents(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/find-item', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleFindWorkItem(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/find-item-by-marker', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleFindWorkItemByMarker(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/find-artifact', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleFindWorkItemForArtifact(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/find-comment', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleFindPmComment(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/create-item', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleCreateWorkItem(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/update-item', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleUpdateWorkItem(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/label', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleAddPmLabel(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/pm/blocked-by', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleAddBlockedBy(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/follow-up-review', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleScheduleFollowUpReview(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/review-ledger/prior', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handlePriorReview(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/review-ledger/mark', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleMarkReviewVerdict(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/review-ledger/abandon', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleAbandonReviewVerdict(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/quota', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleReportCliQuota(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/cli-login', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleReportCliLogin(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/update-report', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleReportWorkerUpdate(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/worktree-sweep-report', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleReportWorktreeSweep(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});

	app.post('/worker/delivery/checkout-discard-report', async (c) => {
		const credential = extractBearerCredential(c.req.header('authorization'));
		const result = await handleReportCheckoutDiscard(deps, credential, await parseBody(c));
		return c.json(result.json, result.status);
	});
}
