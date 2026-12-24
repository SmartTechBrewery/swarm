import { randomUUID } from 'node:crypto';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { findProjectByIdFromDb } from '../../db/repositories/projectsRepository.js';
import {
	findUserByIdentifier,
	getUserById,
	listUsers,
} from '../../db/repositories/usersRepository.js';
import type { WorkerCliLoggedOut } from '../../db/repositories/workerCliLoginRequiredRepository.js';
import {
	extendWorkerCliRateLimits,
	listActiveCliRateLimitsForWorkers,
	MAX_CLI_COOLDOWN_MS,
	type WorkerCliRateLimit,
} from '../../db/repositories/workerCliRateLimitsRepository.js';
import { removeWorker } from '../../db/repositories/workersRepository.js';
import { AgentCliSchema } from '../../harness/agent-cli.js';
import { isInstanceAdmin, type SwarmUser } from '../../identity/schema.js';
import {
	WorkerCapabilitiesSchema,
	WorkerCapabilityNotProbedError,
	WorkerCapabilityReductionError,
	WorkerDisplayNameSchema,
	type WorkerUpdateState,
	type WorktreeSweepResult,
	type WorktreeSweepStatus,
} from '../../identity/worker.js';
import {
	AllowedClisNotCapableError,
	approveEnrollment,
	type DashboardProjectScope,
	type DashboardWorkerView,
	deriveWorkerRunState,
	EnrollmentRepositoryMismatchError,
	enrollWorker,
	getDashboardWorkerDetail,
	getEnrollment,
	listDashboardWorkers,
	listOwnerWorkers,
	listProjectRoster,
	listProjectWorkerIdsInOrder,
	listWorkerProjectCapacity,
	moveProjectWorkerOrder,
	type RosterOwner,
	setEnrollmentStatus,
	setSharingConsent,
	updateEnrollmentConstraints,
	WorkerOrderDirectionSchema,
} from '../../identity/worker-enrollment-service.js';
import {
	declareWorkerCapabilities,
	getWorker,
	listAllWorkers,
	listWorkersForOwner,
	registerWorker,
	renameWorker,
	requestWorkerUpdate,
	requestWorktreeSweep,
	setWorkerDraining,
	type Worker,
} from '../../identity/worker-service.js';
import { RolloutWaveSizeSchema } from '../../identity/worker-update-rollout.js';
import { requireProjectSCMProviderId } from '../../integrations/scm/registry.js';
import { resolveOwnBuildIdentity, WorkerUpdateTargetSchema } from '../../lib/build-identity.js';
import { logger } from '../../lib/logger.js';
import { publishWorktreeSweepRequest } from '../../queue/worker-sweeps.js';
import { TriggerPhaseSchema } from '../../triggers/types.js';
import { listAccessibleProjectSummaries } from '../accessible-projects.js';
import {
	accessibleProjectScope,
	assertInstanceAdmin,
	assertProjectAccess,
	mayAccessProject,
} from '../authz.js';
import { authedProcedure, router } from '../trpc.js';
import { resolveStrictlyOwnedWorker, workerNotFound } from '../worker-access.js';
import { fanOutWorkerUpdate, publishWorkerUpdateWakeUp } from '../worker-update-fanout.js';
import {
	getInstallationRollout,
	getRolloutForOwner,
	type RolloutMemberView,
	type RolloutView,
	startRollout,
} from '../worker-update-rollout.js';
import { workerScmCredentialsRouter } from './workerScmCredentials.js';

/**
 * The tRPC **workers** router (#337 Phase 3) — the enrollment-side companion to
 * `routers/projects.ts`. It exposes three clearly separated surfaces, all gated
 * by the identity/authorization layers ADR-001 establishes:
 *
 * - **Installation roster** (`list`, #133): the read-only cross-project
 *   connectivity view the dashboard's global Workers screen renders — every
 *   registered worker, including un-enrolled machines — which is an operator's
 *   view of the installation and so is reserved to an `instanceAdmin`
 *   (`assertInstanceAdmin`, issue #647). Given a `projectId` (#574) the same query
 *   serves **one project's** roster instead — the project detail page's Workers
 *   tab, the view an enrolled worker owner keeps — under the project roster's own
 *   access rule. The two order differently since issue #750, which is ordering
 *   alone and no change to what is visible: the project-scoped list follows the
 *   project's configured worker order, the unscoped one still lists the caller's
 *   own machines first (#657) and groups the rest by owner (#808). `getById` (#477)
 *   returns that same row for one worker, widened with per-project enrollment
 *   detail and with what the *viewer* may change, so the detail screen offers only
 *   controls that would succeed. It stays bounded by
 *   `accessibleProjectScope` for non-owners, while a strict owner may also open
 *   their own un-enrolled worker to create its first enrollment. Both rows carry the machine's declared SWARM
 *   `build` and the server-derived `buildIsCurrent` verdict (issue #925), and
 *   `getById` alone also carries `controlPlaneBuild` — the API server's own build,
 *   which is the comparand that verdict was reached against and is one value for
 *   the whole installation rather than a per-row fact. Every one of the three is
 *   three-valued: an undeclared build and an unresolvable comparand both read as
 *   "no answer", never as stale. That same value is served on its own as
 *   `controlPlaneBuild` (issue #1009), for a surface holding rows rather than one
 *   row — the roster's installation-wide update action, which has to name the build
 *   it is about to ask for. A query rather than a roster field for the reason the
 *   detail view already states: it is one value for the whole installation, and
 *   `list` returns a bare array with no envelope to hang it off.
 *   **One installation-wide *mutation* joins them**
 *   (`requestUpdateForInstallation`, issue #922): an administrator asks every
 *   machine on the installation to move to a build, including machines they do not
 *   own. It is an administrator's call on #647's terms — `FORBIDDEN` for anybody
 *   else, never narrowed to their own machines — because it only ever *asks*, and
 *   asks for something bounded: the drain that makes a machine askable at all stays
 *   the owner's, and the machine can only be moved to a build already on the branch
 *   its install root tracks, so nothing #800 reserved to them moves.
 *   The procedure's own comment carries the full reasoning and
 *   `docs/onboarding-worker.md` states it for operators.
 *   **A *staged* installation-wide pair joins it** (`startFleetUpdateForInstallation`
 *   / `fleetUpdateStatusForInstallation`, issue #1024): the same rollout state
 *   machine `startFleetUpdate` drives, over `listAllWorkers()`, with each member
 *   labelled with its machine's owner — `instanceAdmin`-only on the same #647 terms.
 *   That one does more than ask: it *drains* machines an administrator does not own.
 *   The sentence above still holds, with one addition — an administrator may drain
 *   another owner's machine **only inside a rollout that puts it back**, which is
 *   exactly what this one does: once it is terminal and its members have settled, no
 *   machine it drained is left out of the pool, a member that settled `failed`
 *   included, which is the one behaviour it differs from the owner-scoped rollout on.
 *   `workers.setDraining` itself is untouched and stays strictly owner-only, so the
 *   standing administrative drain issue #919 refused is still refused. **A second
 *   installation-wide read joins them** (`listSweeps`, issue #956): every machine's
 *   last recorded abandoned-worktree sweep and what it removed — the readout behind
 *   `swarm workers sweeps`, and the only way to see a sweep without replacing it,
 *   which matters once the sweeps are requested by a weekly schedule rather than by
 *   the operator reading them. An administrator's on the same #647 terms, and kept
 *   off the roster rows deliberately: one report carries up to 200 removed paths,
 *   which no roster wants to be.
 * - **Owner self-service**, scoped to `ctx.user`: an owner registers a new
 *   machine (`register`, issue #799 — the network equivalent of `swarm workers
 *   register`, and the only procedure here that returns a secret), lists *their
 *   own* workers and enrollments (`listMine`), offers a worker to a project
 *   (`enroll`), renames a machine (`rename`), declares which agent CLIs it should
 *   run (`setDeclaredCapabilities`, issue #787 — the durable declaration issue
 *   #783 made survive a reconnect, cleared by passing `capabilities: null`),
 *   retires one for good (`remove`, issue #789 — the dashboard-reachable twin of
 *   `swarm workers remove`, with `previewRemove` its read-only dry run, issue
 *   #1413), takes a machine out of the dispatch pool so it can be
 *   restarted and puts it back (`setDraining`, issue #919 — reversible, sticky
 *   across the machine's reconnect, and answering with the machine's derived run
 *   state so the caller can tell when restarting is safe), asks a *drained*
 *   machine to move its SWARM install root to a build and restart into it
 *   (`requestUpdate`, issue #933 — refused with `CONFLICT` while the machine is
 *   still in the pool, since it would be given new work while it waits to
 *   restart), asks the same of *every* machine they own in one action
 *   (`requestUpdateForMine`, issue #921 — the fan-out in
 *   `../worker-update-fanout.ts`, which refuses no machine for its state and
 *   reports a disposition per machine instead), stages that same move across the
 *   whole fleet as a rollout that drains, signals, verifies and returns machines to
 *   the pool a bounded wave at a time and halts on a bad build
 *   (`startFleetUpdate` / `fleetUpdateStatus`, issue #940 — the state machine in
 *   `../worker-update-rollout.ts`; re-calling `startFleetUpdate` for the target
 *   already in progress *advances* it, and only a different target is `CONFLICT`),
 *   and controls the
 *   revocable sharing consent
 *   (`setConsent`) and execution constraints (`updateConstraints`). Ownership is
 *   checked per call. `enroll` and `remove`/`previewRemove` let an
 *   `instanceAdmin` act on any worker (layer-1 override, `resolveOwnedWorker`) —
 *   offering a worker to a project reads as administering the project side of
 *   that offer, and retiring a machine whose owner is gone is administering the
 *   installation (issue #1413); `rename`,
 *   `setDeclaredCapabilities`, `setDraining`, `requestUpdate`,
 *   `requestUpdateForMine`, `startFleetUpdate`, `fleetUpdateStatus`,
 *   `requestWorktreeSweep`, `setConsent`,
 *   and `updateConstraints`
 *   are the machine owner's own call about their own machine and admit no such
 *   override (`resolveStrictlyOwnedWorker`/`resolveOwnedEnrollment`). Either
 *   way, a caller who does not own the worker gets `NOT_FOUND`, so
 *   worker/enrollment existence never leaks across owners. The nested
 *   `scmCredentials` router (issue #766) is owner self-service too — the
 *   machine's own operator SCM credential per provider — and applies the same
 *   strict rule to *every* procedure, its read included (`./workerScmCredentials.ts`).
 * - **Project roster**, gated by `assertProjectAccess` exactly like
 *   `routers/projects.ts`: a `contributor` reads the roster (`roster`) and the
 *   SCM provider the project runs on (`projectScmProvider`, issue #799); only a
 *   `projectAdmin` approves an enrollment (`approveEnrollment`), revokes/
 *   reactivates one (`setStatus`), moves a worker through the project's
 *   configured order (`reorderProjectWorker`, issue #750), or asks every machine
 *   enrolled in the project to move to a build (`requestUpdateForProject`, issue
 *   #1010 — the third selection over the one fan-out, beside the owner-scoped and
 *   installation-wide ones above, and a project administrator's on the same terms
 *   #922 settled: it only asks, and the drain that makes a machine askable stays
 *   the owner's). A non-member gets `NOT_FOUND` (existence hidden), a member
 *   below the required role `FORBIDDEN`
 *   — with one deliberate exception, `projectScmProvider`, which since issue #899
 *   answers a non-member of a *real* project with `FORBIDDEN` naming the
 *   `swarm members add` remedy instead, because its only caller is an operator
 *   provisioning their own machine and the collapsed refusal sent one chasing a
 *   project id that was correct all along. See the procedure's own comment for
 *   the existence-oracle that buys and why it stays there.
 *
 * Two of these procedures exist for the **networked CLI** rather than for the
 * dashboard (issue #799): `register` and `projectScmProvider` are what let
 * `swarm workers` run on a machine holding only `SWARM_CONTROL_PLANE_URL` and an
 * operator token, with no `DATABASE_URL` of its own. They are reachable on the
 * router's `/operator/trpc/*` mount (`../operator-router.ts`) and on the
 * dashboard's `/trpc/*` alike — the same procedure, the same authorization, since
 * neither mount is a privileged caller.
 *
 * Read models here expose **no secrets** (the service assembles secret-free
 * views) and derive busy/current-run from run lifecycle, never from the client.
 * None of this dispatches work: revoking consent/enrollment only flips the
 * `isRoutable` predicate the #130 gate consumes — it never terminates a running
 * agent (out of scope).
 */

/** The `NOT_FOUND` a non-owner/non-member (or anyone querying an unknown id) receives for an enrollment. */
function enrollmentNotFound(enrollmentId: string): TRPCError {
	return new TRPCError({
		code: 'NOT_FOUND',
		message: `Enrollment with ID "${enrollmentId}" not found`,
	});
}

/**
 * Resolve a worker the caller may act on as its owner. An `instanceAdmin` may
 * act on any worker (layer-1 override) for the few acts that read as
 * administration rather than as owning the machine: offering a worker to a
 * project (`enroll`), an operator-set CLI cool-down (issue #1350), and retiring
 * a machine whose owner is not around to do it (`remove`, issue #1413).
 * A missing worker and a worker owned by someone else both surface the same
 * `NOT_FOUND`, so ownership never leaks which worker ids are real.
 */
async function resolveOwnedWorker(user: SwarmUser, workerId: string): Promise<Worker> {
	const worker = await getWorker(workerId);
	if (!worker || (!isInstanceAdmin(user) && worker.ownerUserId !== user.id)) {
		throw workerNotFound(workerId);
	}
	return worker;
}

/**
 * Resolve an enrollment plus its worker, hiding both behind one `NOT_FOUND`
 * unless the caller **strictly** owns the worker — no `instanceAdmin`
 * override; sharing consent and execution constraints (allowed CLIs, allowed
 * phases, concurrency) are the machine owner's own call, not an
 * administrative one. Used by the owner-scoped enrollment mutations so a
 * non-owner cannot even learn an enrollment id exists.
 */
async function resolveOwnedEnrollment(user: SwarmUser, enrollmentId: string) {
	const enrollment = await getEnrollment(enrollmentId);
	if (!enrollment) throw enrollmentNotFound(enrollmentId);
	const worker = await getWorker(enrollment.workerId);
	if (!worker || worker.ownerUserId !== user.id) {
		throw enrollmentNotFound(enrollmentId);
	}
	return { enrollment, worker };
}

/**
 * The project scope one roster read runs under. With a `projectId` this is the
 * project's own roster (issue #574) — the Workers tab on the project detail page
 * — so it applies the access rule `roster` applies, a `contributor` may read it
 * and a non-member gets `NOT_FOUND`, and scopes the read to that project alone:
 * an enrollment elsewhere, an in-flight run outside it, and the un-enrolled
 * machines an `instanceAdmin` otherwise sees all stay out. Without one it is the
 * installation-wide roster, which only an `instanceAdmin` may read (issue #647) —
 * so the unrestricted `null` scope below is never handed to a worker owner.
 */
async function resolveRosterScope(
	user: SwarmUser,
	projectId: string | undefined,
): Promise<DashboardProjectScope> {
	if (projectId) {
		await assertProjectAccess(user, projectId, 'contributor');
		return [projectId];
	}
	assertInstanceAdmin(user, 'workers');
	return null;
}

/**
 * The one collation this router's alphabetical ordering uses — accent- and
 * case-insensitive, the same `{ sensitivity: 'base' }` comparison the PM
 * providers sort their board containers by, so "ana" and "Ana" land next to each
 * other rather than in two separate stretches of the list.
 */
const byLabel = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

/**
 * Identifiers stay near case- and accent-equivalent labels, but identity needs a
 * total tie-break: distinct database-unique strings must not inherit row order.
 */
const byIdentifier = (a: string, b: string) => {
	const byBaseLabel = byLabel(a, b);
	if (byBaseLabel) return byBaseLabel;

	const byVariantLabel = a.localeCompare(b, undefined, { sensitivity: 'variant' });
	if (byVariantLabel) return byVariantLabel;

	return a < b ? -1 : a > b ? 1 : 0;
};

/**
 * The viewer's own machines first, then everyone else's grouped by owner (issues
 * #657 and #808) — presentation order only, and since issue #750 the **unscoped**
 * global `/workers` list alone. It reorders the rows `listDashboardWorkers`
 * already decided are visible and changes nothing about visibility, project
 * scoping, ownership, or authorization.
 *
 * A project's Workers tab deliberately does *not* read it: that list has a
 * configured order of its own ({@link inProjectOrder}), which is also the order
 * the dispatch gate prefers, so sorting the viewer's own machines to the top there
 * would show every operator a different sequence from the one the project is
 * actually scheduled in. The global list has no such order — it spans projects —
 * so it is ordered for scanning instead:
 *
 * 1. **The viewer's own machines**, in the read model's own oldest-first order —
 *    exactly what #657 shipped. Their order is untouched because it is the one
 *    group an operator already knows by heart; re-alphabetising it would move
 *    rows for no gain.
 * 2. **Then one contiguous run per remaining owner**, the runs ordered by owner
 *    display name and, for two owners labelled the same, by their unique
 *    `identifier` — so a name collision is broken deterministically rather than
 *    by whichever machine happened to register first.
 * 3. **Within a run, by machine display name.** Registration order says nothing
 *    an operator scanning for one machine can use.
 *
 * A row whose owner user row no longer resolves (`owner === null`) forms its own
 * run and sorts **last**: it has no label to alphabetise by, and inventing one
 * would interleave those rows through owners they have nothing to do with. It is
 * never the viewer's own — the signed-in viewer's user row resolved to produce
 * `ctx.user` — so this cannot displace group 1.
 */
function viewerWorkersFirstThenGroupedByOwner(
	workers: DashboardWorkerView[],
	viewerUserId: string,
): DashboardWorkerView[] {
	const viewers: DashboardWorkerView[] = [];
	// Keyed by owner id (the ownerless run under a key no uuid can collide with),
	// and inserted in encounter order, so the grouping itself never depends on the
	// sort below being total.
	const byOwner = new Map<string, DashboardWorkerView[]>();
	for (const worker of workers) {
		if (worker.owner?.userId === viewerUserId) {
			viewers.push(worker);
			continue;
		}
		const key = worker.owner?.userId ?? '';
		const run = byOwner.get(key);
		if (run) run.push(worker);
		else byOwner.set(key, [worker]);
	}

	const others = [...byOwner.values()]
		.sort((a, b) => {
			// An ownerless run has no label; it goes last rather than under some
			// stand-in string that would sort it among real owners.
			if (!a[0].owner || !b[0].owner) return Number(!a[0].owner) - Number(!b[0].owner);
			return (
				byLabel(a[0].owner.displayName, b[0].owner.displayName) ||
				byIdentifier(a[0].owner.identifier, b[0].owner.identifier)
			);
		})
		.flatMap((run) => [...run].sort((a, b) => byLabel(a.displayName, b.displayName)));

	return [...viewers, ...others];
}

/**
 * The project's configured worker order (issue #750) — presentation order for the
 * project-scoped list, exactly as {@link viewerWorkersFirstThenGroupedByOwner} is
 * for the global one, and the same order `workers.roster` and the dispatch gate
 * already read.
 *
 * `workerIdsInOrder` is the project's own enrollment order; the sort is stable and
 * places a worker the order does not name **last**, which is defensive rather than
 * meaningful — a project-scoped read only returns workers enrolled there, so every
 * row is named.
 */
function inProjectOrder(
	workers: DashboardWorkerView[],
	workerIdsInOrder: string[],
): DashboardWorkerView[] {
	const position = new Map(workerIdsInOrder.map((workerId, index) => [workerId, index]));
	const rank = (worker: DashboardWorkerView) =>
		position.get(worker.workerId) ?? Number.MAX_SAFE_INTEGER;
	return [...workers].sort((a, b) => rank(a) - rank(b));
}

/**
 * The roster read `list` and `state` share: {@link resolveRosterScope} decides what
 * is visible, then the list is put in the order that scope reads in — the
 * project's configured order for one project, the viewer's machines first and the
 * rest grouped by owner for the installation. The scope is returned too, for a
 * caller that reads more per row and must stay inside the same projects.
 */
async function listVisibleWorkersInOrder(
	user: SwarmUser,
	projectId: string | undefined,
): Promise<{ scope: DashboardProjectScope; workers: DashboardWorkerView[] }> {
	const scope = await resolveRosterScope(user, projectId);
	const visible = await listDashboardWorkers(scope);
	const workers = projectId
		? inProjectOrder(visible, await listProjectWorkerIdsInOrder(projectId))
		: viewerWorkersFirstThenGroupedByOwner(visible, user.id);
	return { scope, workers };
}

/**
 * The wire form of a worker's self-update state (issue #933) — the same explicit
 * ISO-timestamp treatment `lastSeenAt` and `drainingSince` get above, applied to
 * the two instants nested inside it, so a browser reads strings rather than
 * whatever the serializer makes of a `Date`.
 */
function serializeWorkerUpdate(update: WorkerUpdateState | null) {
	if (!update) return null;
	return {
		...update,
		requestedAt: update.requestedAt.toISOString(),
		reportedAt: update.reportedAt?.toISOString() ?? null,
	};
}

/**
 * The wire form of a machine's live CLI cool-downs (issue #988) — the same
 * explicit ISO-timestamp treatment {@link serializeWorkerUpdate} and
 * `drainingSince` already get, over each record's two instants.
 *
 * `workerId` is deliberately dropped: the row it hangs off already names the
 * machine, and repeating it would only invite a client to key on it. Everything
 * left is non-secret by construction — a CLI identifier, two instants, and the
 * CLI's own verbatim reset text. Ordering is the repository's (by CLI) and is not
 * re-sorted here.
 */
function serializeWorkerRateLimits(rateLimits: WorkerCliRateLimit[]) {
	return rateLimits.map((limit) => ({
		cli: limit.cli,
		expiresAt: limit.expiresAt.toISOString(),
		observedAt: limit.observedAt.toISOString(),
		resetHint: limit.resetHint,
	}));
}

/**
 * The wire form of a machine's live logged-out CLIs (issue #1503) — ISO instants,
 * and no `workerId`, for the reasons {@link serializeWorkerRateLimits} gives.
 */
function serializeWorkerLoginRequiredClis(records: WorkerCliLoggedOut[]) {
	return records.map((record) => ({
		cli: record.cli,
		observedAt: record.observedAt.toISOString(),
		lastObservedAt: record.lastObservedAt.toISOString(),
		detail: record.detail,
	}));
}

/**
 * The non-secret {@link RosterOwner} the rosters and both fan-out reports label a
 * machine's owner with — an identity, never a credential.
 */
function rosterOwnerOf(user: SwarmUser): RosterOwner {
	return { userId: user.id, identifier: user.identifier, displayName: user.displayName };
}

/**
 * Every user on the installation, keyed by id, in the non-secret {@link RosterOwner}
 * shape the rosters already report an owner in (issue #922).
 *
 * One read rather than a lookup per machine: an installation-wide fan-out labels
 * every row, and a `listUsers()` on an installation that has a handful of operators
 * is cheaper than N round trips. Nothing here decides visibility — the caller has
 * already been established as an `instanceAdmin`, for whom every machine and its
 * owner are visible anyway — and no credential material is in `SwarmUser` to leak.
 *
 * **Installation-wide callers only**, which is why `requestUpdateForProject` (issue
 * #1010) looks its owners up one at a time instead: a project administrator is not
 * an `instanceAdmin`, and reading every user on the installation to label a project's
 * roster would go well past what that caller may see.
 */
async function resolveWorkerOwners(): Promise<Map<string, RosterOwner>> {
	const users = await listUsers();
	return new Map(users.map((user) => [user.id, rosterOwnerOf(user)]));
}

/**
 * The owner map for a surface whose every machine is the caller's own — the
 * owner-scoped rollout pair (issue #1024). One entry, no read: a rollout started from
 * `listWorkersForOwner(ctx.user.id)` names nobody else, so this is the whole truth for
 * it, and {@link resolveWorkerOwners}' `listUsers()` is justified for an
 * `instanceAdmin` caller and not for this one.
 */
function ownerLabelOf(user: SwarmUser): Map<string, RosterOwner> {
	return new Map([[user.id, rosterOwnerOf(user)]]);
}

/**
 * The gate on both installation-wide rollout procedures (issue #1024).
 *
 * A bare `isInstanceAdmin` check with its own message rather than
 * `assertInstanceAdmin`'s shared wording, following `requestUpdateForInstallation` —
 * the installation-wide *mutation* this one is the staged twin of — and used for the
 * mutation and the read alike, so one caller is never refused two different ways on
 * the same screen. `remedy` is the owner-scoped command that does the equivalent over
 * the caller's own machines, which is what is actually left open to them.
 *
 * `FORBIDDEN` rather than the owner-scoped surfaces' `NOT_FOUND`, on #647's reasoning:
 * the caller named no worker id, so there is no existence to hide, and nothing about
 * the installation leaks through the refusal.
 */
function assertInstallationRolloutAdmin(user: SwarmUser, remedy: string): void {
	if (isInstanceAdmin(user)) return;
	throw new TRPCError({
		code: 'FORBIDDEN',
		message:
			`Staging a fleet update across the installation is available to instance ` +
			`administrators only. Run \`${remedy}\` for the machines you own.`,
	});
}

/**
 * The wire form of a staged fleet update (issue #940) — the same explicit
 * ISO-timestamp treatment {@link serializeWorkerUpdate} applies, over the rollout's
 * two instants and each member's two. `null` when the caller has never started one,
 * which is an honest empty answer rather than an error.
 *
 * `owners` labels each member's machine with the person who owns it (issue #1024).
 * One wire shape serves both scopes: the installation procedures pass
 * {@link resolveWorkerOwners}' map, and the owner-scoped pair passes a map holding
 * the caller alone — every member of an owner-scoped rollout is their own machine, so
 * that is the whole truth for it and costs no `listUsers()` read a non-administrator
 * has no business making. An owner that does not resolve is reported `null`, exactly
 * as the roster and both fan-out reports report one.
 */
function serializeRollout(view: RolloutView | null, owners: Map<string, RosterOwner>) {
	if (!view) return null;
	return {
		...view.rollout,
		createdAt: view.rollout.createdAt.toISOString(),
		updatedAt: view.rollout.updatedAt.toISOString(),
		members: view.members.map((member) => serializeRolloutMember(member, owners)),
	};
}

/** One member's line on the wire — the row plus its machine's label and owner, instants as ISO strings. */
function serializeRolloutMember(member: RolloutMemberView, owners: Map<string, RosterOwner>) {
	return {
		...member,
		owner: member.ownerUserId === null ? null : (owners.get(member.ownerUserId) ?? null),
		signalledAt: member.signalledAt?.toISOString() ?? null,
		settledAt: member.settledAt?.toISOString() ?? null,
	};
}

const AllowedClisInput = z.array(AgentCliSchema).min(1);
/**
 * The phases an enrollment may be given (issue #509). Non-empty for the same
 * reason `AllowedClisInput` is: "no work here" is a suspended enrollment or
 * revoked consent, not an empty constraint. The service re-validates and
 * de-duplicates (`EnrollmentAllowedPhasesSchema`); it deliberately does not check
 * the set against the machine's declared repertoire, which the daemon rewrites on
 * every reconnect.
 */
const AllowedPhasesInput = z.array(TriggerPhaseSchema).min(1);
const ConcurrencyInput = z.number().int().positive();

/**
 * The wire form of the sweep a machine last reported (issue #955), or `null` when it
 * has never answered one — which is the only thing that reads as `null` since issue
 * #956: a request outstanding beside an older outcome still answers with that
 * outcome, because asking no longer erases it (`../../db/repositories/workersRepository.ts`).
 * The caller states the outstanding request separately (`pendingRequestedAt`), so
 * "swept last week, asked again this morning, not heard from" is legible as both
 * facts rather than collapsing into "never swept".
 */
function previousSweepView(sweep: Worker['worktreeSweep']): {
	reportedAt: string;
	status: WorktreeSweepStatus;
	result: WorktreeSweepResult;
} | null {
	if (!sweep?.reportedAt || !sweep.status || !sweep.result) return null;
	return {
		reportedAt: sweep.reportedAt.toISOString(),
		status: sweep.status,
		result: sweep.result,
	};
}

/**
 * The input of an operator-set CLI cool-down (issue #1350) — `workers.previewCliRateLimit`
 * and `workers.setCliRateLimit`, and the MCP tool `cli_rate_limit_set` that wraps
 * them. A plain object rather than a refined one so the tool can reuse its shape:
 * "exactly one of `until` and `durationMinutes`" is checked by
 * {@link requestedCliRateLimitExpiry} instead, as a `BAD_REQUEST`.
 */
export const CliRateLimitInputSchema = z.object({
	workerId: z.string().uuid(),
	cli: AgentCliSchema,
	until: z.string().datetime({ offset: true }).optional(),
	durationMinutes: z.number().int().positive().optional(),
	resetHint: z.string().trim().min(1).max(500).optional(),
	scope: z.enum(['worker', 'owner']).default('worker'),
});
type CliRateLimitInput = z.infer<typeof CliRateLimitInputSchema>;

/**
 * The instant an operator asked a cool-down to last until: `until`, or `now` plus
 * `durationMinutes` — exactly one of them, in the future, and no further out than
 * {@link MAX_CLI_COOLDOWN_MS}, the same ceiling an observed reset is bounded by.
 * Refused rather than clamped, so a block never silently lasts less than was asked.
 */
function requestedCliRateLimitExpiry(input: CliRateLimitInput, now: Date): Date {
	const hasUntil = input.until !== undefined;
	const hasDuration = input.durationMinutes !== undefined;
	if (hasUntil === hasDuration) {
		throw new TRPCError({
			code: 'BAD_REQUEST',
			message: 'Give exactly one of `until` and `durationMinutes`.',
		});
	}
	const expiresAt =
		input.until !== undefined
			? new Date(input.until)
			: new Date(now.getTime() + (input.durationMinutes ?? 0) * 60_000);
	if (expiresAt.getTime() <= now.getTime()) {
		throw new TRPCError({
			code: 'BAD_REQUEST',
			message: `A CLI cool-down must end in the future; ${expiresAt.toISOString()} has passed.`,
		});
	}
	if (expiresAt.getTime() - now.getTime() > MAX_CLI_COOLDOWN_MS) {
		const limit = new Date(now.getTime() + MAX_CLI_COOLDOWN_MS);
		throw new TRPCError({
			code: 'BAD_REQUEST',
			message: `A CLI cool-down may last at most ${MAX_CLI_COOLDOWN_MS / 86_400_000} days (until ${limit.toISOString()}); ${expiresAt.toISOString()} is past that.`,
		});
	}
	return expiresAt;
}

/** What setting a cool-down does to one machine: write a new row, push one later, or leave it. */
type CliRateLimitChange = 'create' | 'extend' | 'unchanged';

/**
 * Authorize and plan one operator-set cool-down (issue #1350) — the shared first
 * half of `previewCliRateLimit` and `setCliRateLimit`, so the dry run answers for
 * exactly the machines, and under exactly the gate, the write acts on.
 *
 * The gate is {@link resolveOwnedWorker}: the machine's owner or an
 * `instanceAdmin`, and the same `NOT_FOUND` for anybody else. `scope: 'owner'`
 * widens the set to every machine **the named worker's owner** operates. SWARM
 * records no CLI-account identity, so a user's machines are the documented proxy
 * for "the same CLI account": a subscription is usually signed in on all of them.
 *
 * Each machine's `currentExpiresAt` is its **live** cool-down on that CLI, read as
 * the dispatch gate reads it; an expired row counts as none.
 */
async function planCliRateLimit(user: SwarmUser, input: CliRateLimitInput, now: Date) {
	const worker = await resolveOwnedWorker(user, input.workerId);
	const expiresAt = requestedCliRateLimitExpiry(input, now);
	const targets =
		input.scope === 'owner' ? await listWorkersForOwner(worker.ownerUserId) : [worker];
	// The named machine is always in the set, even if the owner read raced its removal.
	if (!targets.some((target) => target.id === worker.id)) targets.unshift(worker);
	const live = await listActiveCliRateLimitsForWorkers(
		targets.map((target) => target.id),
		now,
	);
	const machines = targets.map((target) => {
		const current = live.get(target.id)?.find((limit) => limit.cli === input.cli)?.expiresAt;
		return { workerId: target.id, displayName: target.displayName, current: current ?? null };
	});
	return { cli: input.cli, scope: input.scope, expiresAt, machines };
}

/** The wire form of one machine's line in a cool-down plan or result. */
function cliRateLimitLine(
	machine: { workerId: string; displayName: string; current: Date | null },
	change: CliRateLimitChange,
	expiresAt: Date,
) {
	return {
		workerId: machine.workerId,
		displayName: machine.displayName,
		currentExpiresAt: machine.current?.toISOString() ?? null,
		newExpiresAt:
			change === 'unchanged' ? (machine.current?.toISOString() ?? null) : expiresAt.toISOString(),
		change,
	};
}

/** The input of `workers.remove` / `workers.previewRemove` and the `worker_remove` MCP tool. */
export const WorkerRemoveInputSchema = z.object({ workerId: z.string().uuid() });

/**
 * Authorize one worker removal and read whether the machine is busy — the shared
 * first half of `previewRemove` and `remove` (issue #1413), so the dry run answers
 * under exactly the gate the write acts under: the machine's owner or an
 * `instanceAdmin` ({@link resolveOwnedWorker}), `NOT_FOUND` for anybody else.
 */
async function planWorkerRemoval(user: SwarmUser, workerId: string) {
	const worker = await resolveOwnedWorker(user, workerId);
	const runState = await deriveWorkerRunState(workerId);
	return { worker, runState };
}

export const workersRouter = router({
	// The worker owner's own operator SCM credential per provider (issue #766),
	// nested here the way `credentialsRouter` nests under `projectsRouter`: it is
	// worker-scoped state and belongs under the worker's own namespace. Every
	// procedure there is strictly-owner-only, reads included.
	scmCredentials: workerScmCredentialsRouter,

	// --- Installation roster (cross-project, read-only) ---

	// Every worker the caller may see, with connectivity, last-seen, capabilities,
	// in-flight run, and enrollment states — the dashboard's Workers screen (#133).
	// Scoping is delegated wholesale to `resolveRosterScope`: unscoped it is the
	// installation-wide roster (`null` — every worker, including un-enrolled
	// machines), which an `instanceAdmin` alone may read (issue #647); with a
	// `projectId` (#574) it is that one project, authorized like `roster`.
	// Read-only — no mutation, no path/credential/token, and no routing or
	// approval affordance. Ordering is a presentation concern applied after scoping
	// decided what is visible, and the two lists order differently (issue #750): a
	// project-scoped read comes back in that project's *configured* worker order —
	// the same order `roster` and the dispatch gate read — while the unscoped
	// installation roster keeps the caller's own machines first (#657) and, having no
	// project order to speak of, groups the rest by owner and alphabetises both the
	// owner groups and the machines inside them (#808).
	list: authedProcedure
		.input(z.object({ projectId: z.string().min(1) }).optional())
		.query(async ({ ctx, input }) => {
			const { workers } = await listVisibleWorkersInOrder(ctx.user, input?.projectId);
			// The service already assembled a secret-free view; the only wire-shape
			// concern here is giving the browser an explicit ISO timestamp.
			return workers.map((worker) => ({
				...worker,
				lastSeenAt: worker.lastSeenAt?.toISOString() ?? null,
				drainingSince: worker.drainingSince?.toISOString() ?? null,
				rateLimits: serializeWorkerRateLimits(worker.rateLimits),
				loginRequiredClis: serializeWorkerLoginRequiredClis(worker.loginRequiredClis),
				update: serializeWorkerUpdate(worker.update),
			}));
		}),

	// Each visible worker's **dispatch state** (issue #1341) — connected, draining,
	// what it is running, and its capacity in use per enrolled project — the read the
	// operator MCP server's `workers_state` tool serves (`src/mcp/tools/workers.ts`).
	// Its own procedure because neither roster read answers it: `list` carries
	// connection and drain but no capacity, `roster` the allocation but only a
	// boolean `busy`, and the in-flight count per project the capacity gate compares
	// against that allocation lives on `getById` alone, one worker at a time.
	//
	// Scoped exactly like `list`, through the same `resolveRosterScope`: with a
	// `projectId` a `contributor` reads that project's enrolled workers (a non-member
	// gets `NOT_FOUND`), and without one only an `instanceAdmin` may read the whole
	// installation. Each worker's enrollments are cut to that same scope, so a
	// project's contributor sees neither the machine's other projects nor what it is
	// running for them. Read-only, and as secret-free as the views it narrows.
	state: authedProcedure
		.input(z.object({ projectId: z.string().min(1) }).optional())
		.query(async ({ ctx, input }) => {
			const { scope, workers } = await listVisibleWorkersInOrder(ctx.user, input?.projectId);
			return Promise.all(
				workers.map(async (worker) => ({
					workerId: worker.workerId,
					displayName: worker.displayName,
					owner: worker.owner,
					connection: worker.connection,
					lastSeenAt: worker.lastSeenAt?.toISOString() ?? null,
					draining: Boolean(worker.drainingSince),
					drainingSince: worker.drainingSince?.toISOString() ?? null,
					currentRun: worker.currentRun,
					enrollments: await listWorkerProjectCapacity(worker.workerId, scope),
				})),
			);
		}),

	// One worker in detail (#477) — the same row `list` returns, widened with the
	// full enrollment detail per visible project and with the two capability flags
	// the detail screen needs to decide which controls to offer. Visibility is the
	// caller's `accessibleProjectScope` — deliberately *not* the installation-admin
	// rule the unscoped `list` now applies (issue #647). A strict owner can also
	// open their own un-enrolled worker to create its first enrollment; every other
	// invisible worker is `NOT_FOUND` exactly like a missing one, so existence never
	// leaks. Read-only: the flags *report* the authorization each mutation re-checks
	// for itself.
	getById: authedProcedure
		.input(z.object({ workerId: z.string().uuid() }))
		.query(async ({ ctx, input }) => {
			const scope = await accessibleProjectScope(ctx.user);
			const detail = await getDashboardWorkerDetail(input.workerId, scope, ctx.user.id);
			if (!detail) throw workerNotFound(input.workerId);
			// The owner-controlled values (display name, sharing consent, execution
			// constraints) are gated by `resolveStrictlyOwnedWorker`/`resolveOwnedEnrollment`
			// below, so the flag mirrors them exactly — no `instanceAdmin` override.
			const viewerIsOwner = detail.ownerUserId === ctx.user.id;
			const enrollments = await Promise.all(
				detail.enrollments.map(async (enrollment) => ({
					...enrollment,
					// Approval and suspend/reactivate are the project administrator's.
					viewerCanAdminister: await mayAccessProject(
						ctx.user,
						enrollment.projectId,
						'projectAdmin',
					),
				})),
			);
			return {
				...detail,
				lastSeenAt: detail.lastSeenAt?.toISOString() ?? null,
				drainingSince: detail.drainingSince?.toISOString() ?? null,
				rateLimits: serializeWorkerRateLimits(detail.rateLimits),
				loginRequiredClis: serializeWorkerLoginRequiredClis(detail.loginRequiredClis),
				update: serializeWorkerUpdate(detail.update),
				viewerIsOwner,
				enrollments,
			};
		}),

	// The build **this control plane** is running (issue #1009) — the same value
	// `getById` carries per worker, served on its own for the surfaces that hold a
	// roster rather than one machine: the `/workers` toolbar's installation-wide
	// update action has to name the build it is about to ask every machine for, and
	// the target it sends is this commit rather than a ref the browser invents.
	//
	// **Its own query rather than a roster field**, on the reasoning
	// `DashboardWorkerDetailView.controlPlaneBuild` already records: it is one value
	// for the whole installation, so repeating it on N rows would say nothing the
	// `Outdated` mark does not — and `list` answers with a bare array, so there is no
	// envelope to hang it off without reshaping every consumer of it.
	//
	// `authedProcedure` with no further gate. The same value is already served to any
	// viewer of any worker detail page, and it is a commit id rather than a secret;
	// what it enables — asking the installation to move — is gated where it is
	// decided, on `requestUpdateForInstallation` itself. `null` when this process
	// cannot read its own checkout, which is the same "no answer" every other reader
	// of that build takes, never a guess.
	controlPlaneBuild: authedProcedure.query(async () => ({
		build: (await resolveOwnBuildIdentity()) ?? null,
	})),

	// --- Owner self-service (scoped to ctx.user) ---

	// Register a machine for an owner — the network equivalent of `swarm workers
	// register` (issue #799). Until now no tRPC procedure wrapped `registerWorker`
	// at all, so registering a worker meant holding `DATABASE_URL`; that is exactly
	// what an operator on a remote machine does not have.
	//
	// **This is the one procedure in the tree that returns a secret.** The raw
	// worker credential comes back in `credential` exactly *once*: only its SHA-256
	// is persisted (`hashWorkerCredential`, `../../identity/worker-service.ts`), so
	// the value is never re-readable, no procedure exists to read it back, and a lost
	// one is replaced by registering the machine again. That is the same contract
	// `swarm workers register` already prints under. Never log it, never persist it
	// anywhere else, and do not add a read-back.
	//
	// Authorization states the CLI's own rule in tRPC terms: registering a machine
	// for *yourself* needs nothing beyond a session, while registering one for
	// somebody else is an installation-administration act — which is how
	// `swarm workers register <owner-identifier>` is used today. The `FORBIDDEN`
	// deliberately comes before the owner `NOT_FOUND`, so a caller who may not
	// register for others cannot use this as a "does this identifier exist?" oracle;
	// an `instanceAdmin` still gets the honest `NOT_FOUND` for a typo.
	//
	// It is the same layer-1 rule `assertInstanceAdmin` enforces, and the same
	// `FORBIDDEN`, but stated here rather than borrowed: that helper's copy names an
	// installation-wide *view* ("Open a project you are enrolled in to see its
	// workers"), which would misdescribe a refused registration.
	//
	// A duplicate `(owner, displayName)` is `CONFLICT`. The copy names the owner
	// rather than reusing `rename`'s "You already have a worker with this name" —
	// the collision can be on somebody else's machine here, which that wording would
	// misreport — and matches what `swarm workers register` already prints.
	register: authedProcedure
		.input(
			z.object({
				ownerIdentifier: z.string().min(1),
				displayName: WorkerDisplayNameSchema,
				// The machine's own declared repertoire, validated by the domain schema
				// `registerWorker` re-parses (it de-dupes), not by the enrollment-side
				// `AllowedClisInput` — a different constraint that happens to share a shape.
				capabilities: WorkerCapabilitiesSchema,
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const owner = await findUserByIdentifier(input.ownerIdentifier);
			if ((!owner || owner.id !== ctx.user.id) && !isInstanceAdmin(ctx.user)) {
				throw new TRPCError({
					code: 'FORBIDDEN',
					message:
						'You may only register a worker for yourself. Registering one for another owner is available to instance administrators only.',
				});
			}
			if (!owner) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `User with identifier "${input.ownerIdentifier}" not found`,
				});
			}
			try {
				return await registerWorker({
					ownerUserId: owner.id,
					displayName: input.displayName,
					capabilities: input.capabilities,
				});
			} catch (error) {
				if (isUniqueViolation(error)) {
					throw new TRPCError({
						code: 'CONFLICT',
						message: `A worker named "${input.displayName}" already exists for "${input.ownerIdentifier}".`,
					});
				}
				throw error;
			}
		}),

	// The caller's own workers and their enrollments, with derived run state. A
	// user who operates no workers gets an empty list.
	listMine: authedProcedure.query(async ({ ctx }) => {
		const workers = await listOwnerWorkers(ctx.user.id);
		// Mapped for the same reason `list` maps (issue #988), even though this view's
		// other instants reach the wire as ISO strings on `JSON.stringify` alone: the
		// serializer also drops each record's redundant `workerId`, so `swarm workers
		// list` parses **one** cool-down shape whichever of the two reads answered it.
		return workers.map((worker) => ({
			...worker,
			rateLimits: serializeWorkerRateLimits(worker.rateLimits),
		}));
	}),

	// The projects the caller may enroll a worker into — the picker `swarm-worker
	// setup` offers (issue #1311), which runs against the operator API alone, where
	// `projects.*` is deliberately not mounted (`../operator-router.ts`). It is
	// `projects.listMine`'s own read (`listAccessibleProjectSummaries`): the caller's
	// membership set, or every project for an `instanceAdmin`, as id + name + role and
	// nothing else — no repository, board or credential reference. Whether the
	// enrollment then needs a project administrator's approval stays `enroll`'s call.
	enrollableProjects: authedProcedure.query(({ ctx }) => listAccessibleProjectSummaries(ctx.user)),

	// Rename one of the caller's own workers — the machine's own label, not a
	// project-scoped fact, so it is gated by strict ownership
	// (`resolveStrictlyOwnedWorker`) rather than `resolveOwnedWorker`'s
	// `instanceAdmin` override. A name collision with another of the owner's
	// workers surfaces as `CONFLICT`, exactly like a duplicate on `enroll`.
	rename: authedProcedure
		.input(z.object({ workerId: z.string().uuid(), displayName: WorkerDisplayNameSchema }))
		.mutation(async ({ ctx, input }) => {
			await resolveStrictlyOwnedWorker(ctx.user, input.workerId);
			try {
				const updated = await renameWorker(input.workerId, input.displayName);
				if (!updated) throw workerNotFound(input.workerId);
				return updated;
			} catch (error) {
				if (isUniqueViolation(error)) {
					throw new TRPCError({
						code: 'CONFLICT',
						message: 'You already have a worker with this name.',
					});
				}
				throw error;
			}
		}),

	// Deregister a worker — the dashboard-reachable twin of `swarm workers remove`
	// (which calls this very procedure over the operator API) and of the operator
	// MCP's `worker_remove`, and the retirement half of "a worker is paired with one
	// repository, for life" (issue #789). The machine's owner or an `instanceAdmin`
	// may do it (`resolveOwnedWorker`, issue #1413): a machine that is gone, with its
	// owner not around to clean up, otherwise stays registered with no way to retire
	// it short of the database. Anybody else gets the same NOT_FOUND an unknown id does.
	//
	// Refused while the machine is executing a run, on the admin's path as on the
	// owner's: `runs.worker_id` is
	// ON DELETE SET NULL, so deleting mid-run would silently detach a live run from the
	// machine still running it. Merely being connected is fine — `worker_sessions`
	// cascades, and the daemon's next reconnect fails on a credential that no longer
	// resolves, which is what retiring a machine means. The check is advisory, not a
	// lock: a dispatch claimed between it and the delete still slips through.
	//
	// Everything else the worker carries goes with it through existing FK constraints —
	// its enrollments, its operator SCM credentials, and its session — while its runs
	// stay in history with `worker_user_id` preserving the attribution, and a
	// maintenance run (issue #971) additionally keeping the `maintenance_machine` name
	// it recorded: a run whose whole subject is a machine has to go on naming it once
	// that machine is retired, which is exactly when it gets read.
	//
	// `previewRemove` is the same gate with no write: which machine would go, and
	// whether it is busy right now (`change: 'refused-busy'`) — reported rather than
	// thrown, so a dry run states the verdict the real call would reach. It is the
	// operator MCP tool's dry run.
	previewRemove: authedProcedure.input(WorkerRemoveInputSchema).query(async ({ ctx, input }) => {
		const { worker, runState } = await planWorkerRemoval(ctx.user, input.workerId);
		return {
			workerId: worker.id,
			displayName: worker.displayName,
			ownerUserId: worker.ownerUserId,
			busy: runState.busy,
			currentRunId: runState.currentRunId,
			change: runState.busy ? ('refused-busy' as const) : ('remove' as const),
		};
	}),

	remove: authedProcedure.input(WorkerRemoveInputSchema).mutation(async ({ ctx, input }) => {
		const { runState } = await planWorkerRemoval(ctx.user, input.workerId);
		if (runState.busy) {
			throw new TRPCError({
				code: 'CONFLICT',
				message:
					'This worker is running a job right now. Wait for it to finish, or stop the run, before deleting the worker.',
			});
		}
		const removed = await removeWorker(input.workerId);
		if (!removed) throw workerNotFound(input.workerId);
		return { workerId: input.workerId };
	}),

	// State (or clear) the owner's durable declaration of which agent CLIs this
	// machine should run (issue #787, over issue #783's service seam). The
	// declaration is the machine's own fact, not a project-scoped one, so it is
	// gated by strict ownership exactly like `rename` — no `instanceAdmin`
	// override — and a caller who does not own the worker gets `NOT_FOUND`.
	//
	// `capabilities: null` clears the declaration and returns the worker to plain
	// auto-discovery; a non-empty set narrows what the machine's daemon reported.
	// Both of the service's guards are surfaced verbatim rather than pre-checked
	// here: a set dropping a CLI an active enrollment still requires is `CONFLICT`
	// (the same 409 the handshake answers the same rule with), and a set naming a
	// CLI the daemon never probed is `BAD_REQUEST` — the code
	// `AllowedClisNotCapableError` already uses for the enrollment-side twin.
	setDeclaredCapabilities: authedProcedure
		.input(
			z.object({
				workerId: z.string().uuid(),
				capabilities: z.array(AgentCliSchema).min(1).nullable(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await resolveStrictlyOwnedWorker(ctx.user, input.workerId);
			try {
				const updated = await declareWorkerCapabilities(input.workerId, input.capabilities);
				if (!updated) throw workerNotFound(input.workerId);
				return updated;
			} catch (error) {
				if (error instanceof WorkerCapabilityReductionError) {
					throw new TRPCError({ code: 'CONFLICT', message: error.message });
				}
				if (error instanceof WorkerCapabilityNotProbedError) {
					throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
				}
				throw error;
			}
		}),

	// Take one of the caller's own machines OUT of the dispatch pool, or return it
	// to the pool (issue #919). Draining is what makes restarting a worker safe: the
	// machine is given no new work from the next dispatch onward, while whatever it
	// is already running is left completely alone — the gate runs only before a phase
	// starts, and the fenced claim re-checks the same flag under the worker row's
	// lock, so an assignment already in flight is never disturbed.
	//
	// Strictly owner-only, exactly like `rename`, `setDeclaredCapabilities` and
	// `remove`: taking your own machine out of the pool so you can restart it is the
	// machine operator's call, not an administrative one, so an `instanceAdmin` who
	// does not own it gets the same NOT_FOUND a stranger does.
	//
	// Idempotent — a second drain keeps the instant the first recorded, so re-running
	// it does not restart the "draining since" clock. Deliberately **not** refused
	// while the machine is busy (unlike `remove`): being busy is the normal reason to
	// drain. That is why the server-derived run state comes back alongside the flag —
	// this one call doubles as the "has it gone idle, is it safe to restart yet?"
	// check, read from the run lifecycle exactly as `remove`'s refusal is, never
	// trusted from the caller.
	//
	// The flag is machine-wide and sticky across a reconnect: the handshake writes
	// only the daemon-declared columns, so a machine coming back does not quietly
	// rejoin the pool. Only `draining: false` returns it.
	setDraining: authedProcedure
		.input(z.object({ workerId: z.string().uuid(), draining: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			await resolveStrictlyOwnedWorker(ctx.user, input.workerId);
			const updated = await setWorkerDraining(input.workerId, input.draining);
			if (!updated) throw workerNotFound(input.workerId);
			const runState = await deriveWorkerRunState(input.workerId);
			return {
				workerId: updated.id,
				displayName: updated.displayName,
				drainingSince: updated.drainingSince?.toISOString() ?? null,
				busy: runState.busy,
				currentRunId: runState.currentRunId,
			};
		}),

	// Keep one agent CLI off a machine — or off every machine its owner operates —
	// until a given instant (issue #1350): what the dispatcher records on its own when
	// a run reports a spent allowance, set by hand for a limit SWARM has not observed
	// yet (a subscription spent from another tool, a weekly window known to be gone).
	// The block is an ordinary `worker_cli_rate_limits` row, so the dispatch gate,
	// the Workers screen and `cli_rate_limits` all treat it exactly as an observed one,
	// and it releases itself at its expiry.
	//
	// The machine's owner or an `instanceAdmin` (`resolveOwnedWorker`), and the same
	// NOT_FOUND for anybody else. **Extend only**: a machine whose live cool-down on
	// that CLI already lasts at least as long is left alone, so this can never cut
	// short a limit a real run recorded — clearing a block early is deliberately not
	// offered. Bounded by `MAX_CLI_COOLDOWN_MS`, the ceiling an observed reset has.
	//
	// `previewCliRateLimit` is the same authorization and plan with no write: each
	// machine's current and resulting expiry and whether it would be created, extended
	// or left unchanged. It is the operator MCP tool's dry run.
	previewCliRateLimit: authedProcedure
		.input(CliRateLimitInputSchema)
		.query(async ({ ctx, input }) => {
			const plan = await planCliRateLimit(ctx.user, input, new Date());
			return {
				cli: plan.cli,
				scope: plan.scope,
				requestedExpiresAt: plan.expiresAt.toISOString(),
				resetHint: input.resetHint ?? null,
				workers: plan.machines.map((machine) =>
					cliRateLimitLine(
						machine,
						machine.current === null
							? 'create'
							: machine.current < plan.expiresAt
								? 'extend'
								: 'unchanged',
						plan.expiresAt,
					),
				),
			};
		}),

	setCliRateLimit: authedProcedure
		.input(CliRateLimitInputSchema)
		.mutation(async ({ ctx, input }) => {
			const now = new Date();
			const plan = await planCliRateLimit(ctx.user, input, now);
			const written = new Set(
				await extendWorkerCliRateLimits({
					workerIds: plan.machines.map((machine) => machine.workerId),
					cli: plan.cli,
					expiresAt: plan.expiresAt,
					observedAt: now,
					resetHint: input.resetHint ?? null,
				}),
			);
			const workers = plan.machines.map((machine) =>
				cliRateLimitLine(
					machine,
					!written.has(machine.workerId)
						? 'unchanged'
						: machine.current === null
							? 'create'
							: 'extend',
					plan.expiresAt,
				),
			);
			logger.info('Operator set a CLI cool-down', {
				userId: ctx.user.id,
				workerId: input.workerId,
				cli: plan.cli,
				scope: plan.scope,
				expiresAt: plan.expiresAt.toISOString(),
				written: [...written],
			});
			return {
				cli: plan.cli,
				scope: plan.scope,
				requestedExpiresAt: plan.expiresAt.toISOString(),
				resetHint: input.resetHint ?? null,
				workers,
			};
		}),

	// Ask one of the caller's own machines to move its SWARM install root to a build
	// and restart into it (issue #933). The request is recorded on the worker row
	// together with the run that makes it visible (issue #971) and the durable
	// `worker-update` dispatch that delivers it (issue #972) — one transaction, then
	// that dispatch's wake-up is published. The router — the queue's only consumer, and
	// the process that holds worker sockets — claims it and turns it into the push
	// (`../../router/worker-update-dispatch.ts`); the machine reports back on its own
	// delivery route. It is ranked ahead of everything already queued, so a full queue
	// cannot leave a drained machine waiting on the shortest job in the system.
	//
	// Strictly owner-only, exactly like `setDraining` and `rename`: replacing the code
	// a machine runs is the machine operator's call, so an `instanceAdmin` who does not
	// own it gets the same NOT_FOUND a stranger does. That is not a formality here —
	// this is the one mutation in the tree whose effect is to run different code on
	// somebody's hardware.
	//
	// **Refused unless the machine is already draining** (issue #919), which is the
	// precondition that makes the rest of this safe rather than a policy about
	// tidiness: the daemon waits for its in-flight phases to finish before it applies
	// anything, and only draining guarantees no *new* work is dispatched into that
	// wait. The refusal names `swarm workers drain <id>` rather than draining the
	// machine itself — taking a machine out of the pool is its own decision with its
	// own idempotence, and doing it as a side effect would leave the operator with a
	// drained machine they never asked for if the update is then refused downstream.
	//
	// That precondition is *tested by the durable write itself* (issue #921), not read
	// here and trusted: `requestWorkerUpdate` carries `draining_since IS NOT NULL` in
	// its `WHERE` and answers `in-pool` when it matched nothing, so a concurrent
	// `swarm workers undrain` landing between this handler's read and its write leaves
	// the machine unasked rather than queued for a restart it is no longer drained
	// for. This handler only words the refusal; the fleet form words the same outcome
	// as an `in-pool` disposition over the same single eligibility boundary.
	//
	// **And refused for a machine that would not come back from it** (issue #997,
	// phase 2/2): the daemon applies an update by exiting, so a machine whose own
	// handshake declared that no process supervisor will start it again is told so
	// here instead of being asked and lost. Decided by the same write, for the same
	// reason the drain is, and worded below. `unknown` is never refused — it is what a
	// machine that has never connected, a daemon predating the declaration, and a
	// platform the detection cannot read all say, so treating it as a refusal would
	// let a missing fact block an operator who knows better.
	//
	// The target is validated against the shared grammar before anything is written,
	// so a malformed one is `BAD_REQUEST` here rather than a `refused` report minutes
	// later from a machine that had to be woken to say so.
	//
	// Re-issuing overwrites: the row keeps one request, and the new one's id is what
	// the next report must name. There is deliberately no cancel — a machine that has
	// not acted is left with a request nothing pushes again until it reconnects, and
	// one that has acted has already restarted.
	requestUpdate: authedProcedure
		.input(z.object({ workerId: z.string().uuid(), target: WorkerUpdateTargetSchema }))
		.mutation(async ({ ctx, input }) => {
			await resolveStrictlyOwnedWorker(ctx.user, input.workerId);
			const requestId = randomUUID();
			const result = await requestWorkerUpdate(
				input.workerId,
				requestId,
				input.target,
				ctx.user.id,
			);
			if (result.outcome === 'not-found') throw workerNotFound(input.workerId);
			if (result.outcome === 'in-pool') {
				throw new TRPCError({
					code: 'CONFLICT',
					message:
						`Worker '${result.worker.displayName}' is still in the dispatch pool, so it cannot be ` +
						`asked to update: it would be given new work while it waits to restart. Run ` +
						`\`swarm workers drain ${input.workerId}\` first, then request the update.`,
				});
			}
			// The third precondition of the mechanism (issue #997, phase 2/2), beside the
			// drain above and the ancestor check the daemon makes — not a host setting of
			// the kind ADR-006 removed, and not something this machine's owner can turn
			// off: the daemon *applies* an update by exiting, so on a machine no supervisor
			// will start again that leaves the machine gone rather than restarted. Refused
			// on the daemon's own `unsupervised` declaration alone; a machine declaring
			// `unknown` is asked exactly as a supervised one is, so a missing declaration
			// never blocks an operator who knows better.
			if (result.outcome === 'unsupervised') {
				throw new TRPCError({
					code: 'CONFLICT',
					message:
						`Worker '${result.worker.displayName}' declared that no process supervisor will ` +
						`start its daemon again after it exits, so an update applied there would leave the ` +
						`machine gone until somebody started it by hand. Install it under launchd with ` +
						`\`swarm-worker-agent install\` (see docs/launchd-worker-autostart.md), then request ` +
						`the update — or update it by hand on the machine itself ` +
						`(\`git pull && npm ci && npm run build\`, then restart it).`,
				});
			}
			// The boundary that comes with recording an update as a run (issue #971): the
			// run is scoped to the machine's own project, so a machine enrolled in none has
			// nothing for it to hang off and nothing was written.
			if (result.outcome === 'no-project') {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message:
						`Worker '${result.worker.displayName}' is enrolled in no project, so an update for ` +
						`it has no project to be recorded against and nothing was requested. Enroll the ` +
						`machine in a project first (\`swarm workers enroll ${input.workerId} <project-id>\`), ` +
						`then request the update.`,
				});
			}
			const updated = result.worker;
			// The outbox half, after the durable write (issue #972): the dispatch that
			// delivers this request is already committed, so a failed publish costs
			// promptness and nothing else — `reconcileDispatchesPeriodically` re-publishes
			// any wake-up a crash window lost, and the machine's reconnection wakes it too.
			// Swallowed for that reason: failing the mutation over the announcement would
			// tell the operator their request did not land when it did.
			await publishWorkerUpdateWakeUp(result.dispatch);
			return {
				workerId: updated.id,
				displayName: updated.displayName,
				requestId,
				target: input.target,
				requestedAt: updated.update?.requestedAt.toISOString() ?? null,
				drainingSince: updated.drainingSince?.toISOString() ?? null,
			};
		}),

	// Ask one of the caller's own machines to sweep its abandoned `task-<id>`
	// checkouts (issue #955). The request is recorded on the worker row and published;
	// the router — the process that holds worker sockets — turns that into the push
	// (`../../router/worktree-sweep-dispatch.ts`), and the machine reports back on its
	// own delivery route.
	//
	// Strictly owner-only, exactly like `requestUpdate`: removing directories from
	// somebody's hardware is the machine operator's call, so an `instanceAdmin` who
	// does not own it gets the same NOT_FOUND a stranger does.
	//
	// **Deliberately no draining precondition**, which is where this parts company
	// with `requestUpdate`. An update replaces the code under a running daemon and so
	// needs a machine no new work is dispatched to; a sweep disturbs no in-flight run,
	// because the daemon's own in-flight set is what makes a leased checkout read as
	// live and be skipped. Requiring a drain would also make phase 3's unattended
	// weekly sweep impossible — so there is no `in-pool` refusal to word here, and the
	// answer is simply the request the row now carries.
	//
	// Nothing about *what* to sweep is decided here: the projects and their thresholds
	// are read off the machine's approved enrollments when the frame is built, which is
	// what keeps a request made today from sweeping a project the machine left before
	// it next connects. Re-issuing overwrites an unanswered request, and there is no
	// cancel — a machine that has not acted is left with a request nothing pushes again
	// until it reconnects.
	requestWorktreeSweep: authedProcedure
		.input(z.object({ workerId: z.string().uuid() }))
		.mutation(async ({ ctx, input }) => {
			// Read before the write, so the answer is the record as it stood when the
			// question was asked. Since issue #956 the write no longer destroys it — a new
			// request replaces the request pair alone and the reported outcome stands until
			// the *next report* overwrites it — so this is a convenience rather than the
			// last chance to read it: one command both asks and reports, and `sweeps` reads
			// the same record without asking for anything.
			const previous = await resolveStrictlyOwnedWorker(ctx.user, input.workerId);
			const requestId = randomUUID();
			const updated = await requestWorktreeSweep(input.workerId, requestId);
			if (!updated) throw workerNotFound(input.workerId);
			// After the durable write, and never awaited for correctness: the request lives
			// on the row, so a router that misses this notification pushes it the moment the
			// machine next connects. The publish swallows its own failures for that reason.
			await publishWorktreeSweepRequest(input.workerId);
			return {
				workerId: updated.id,
				displayName: updated.displayName,
				requestId,
				requestedAt: updated.worktreeSweep?.requestedAt.toISOString() ?? null,
				// The sweep on record when this request was made, or `null` when the machine
				// has never answered one. Serialised rather than returned as the domain value,
				// like every other date on this router.
				previousSweep: previousSweepView(previous.worktreeSweep),
			};
		}),

	// What the **fleet** last deleted — every machine's most recent recorded sweep
	// (issue #956), which is the question the weekly schedule exists to make
	// answerable from one place: `swarm workers sweeps`.
	//
	// A read rather than a request: before this existed the only way to see a
	// machine's sweep was to ask it for another one, which is fine for one machine an
	// operator is standing at and wrong for a fleet nobody asked to sweep in the first
	// place. It reads the same record the weekly fan-out leaves standing — asking no
	// longer erases the answer (`../../db/repositories/workersRepository.ts`), so a
	// machine that swept last week and has not yet answered this week's ask reports
	// both facts here rather than reading as never swept.
	//
	// **Installation-wide, so an instance administrator's**, on issue #647's rule for
	// the unscoped roster: it reads across every owner's machines, which is an
	// operator's view of the installation rather than a member's view of their own
	// work. Refused outright rather than narrowed to the caller's own machines, for
	// the reason `requestUpdateForInstallation` states: a partial answer read as the
	// whole installation is worse than no answer. `FORBIDDEN` rather than
	// `NOT_FOUND` — the caller named no worker id, so there is no existence to hide.
	//
	// Ordering is `listAllWorkers`' own (oldest first) and nothing here re-sorts:
	// unlike the installation-wide *update* report there is no per-owner action to
	// take from this, so there is no owner axis to group along.
	listSweeps: authedProcedure.query(async ({ ctx }) => {
		if (!isInstanceAdmin(ctx.user)) {
			throw new TRPCError({
				code: 'FORBIDDEN',
				message:
					`Reading the installation's worktree sweeps is available to instance ` +
					`administrators only. Run \`swarm workers sweep-worktrees <worker-id>\` to ` +
					`read and refresh the sweep on a machine you own.`,
			});
		}
		const workers = await listAllWorkers();
		return {
			workers: workers.map((worker) => ({
				workerId: worker.id,
				displayName: worker.displayName,
				// The outstanding request, if any — a machine asked but not yet heard from,
				// which on a weekly unattended schedule is the ordinary state of one that has
				// been offline since the signal went out rather than an anomaly.
				pendingRequestedAt: worker.worktreeSweep?.requestId
					? (worker.worktreeSweep.requestedAt.toISOString() ?? null)
					: null,
				// The same shape `requestWorktreeSweep` returns as `previousSweep`, so one
				// reader serves both; `null` only for a machine that has never reported one,
				// never merely because the request above is still outstanding.
				lastSweep: previousSweepView(worker.worktreeSweep),
			})),
		};
	}),

	// The same request, asked of **every machine the caller owns** in one action
	// (issue #921), with a per-machine disposition saying what became of each —
	// including the machines it deliberately did not ask, and why.
	//
	// Strictly owner-scoped, and named for that scope: the set is
	// `listWorkersForOwner(ctx.user.id)` and nothing else, which inherits
	// `requestUpdate`'s owner-only rule rather than restating it. Whether an
	// `instanceAdmin` may signal machines they do not own was issue #922's question,
	// and it is answered by `requestUpdateForInstallation` below rather than here —
	// hence `ForMine` (mirroring `listMine`), which left the admin-facing name free.
	// An `instanceAdmin` calling *this* one still gets their own machines and nobody
	// else's, so the two selections stay separate procedures with separate rules.
	//
	// Unlike `requestUpdate` it refuses **no** machine for its state: a fleet action
	// that aborted on one un-drained machine would tell the operator nothing about the
	// other eleven. The dispositions and the reasoning behind them live in
	// `../worker-update-fanout.ts`; what stays here is the authorization and the wire
	// shape.
	//
	// The target is validated once, by the same `WorkerUpdateTargetSchema`
	// `requestUpdate` uses, so a malformed ref is one `BAD_REQUEST` for the whole call
	// rather than an identical refusal per machine. An operator who owns no machines
	// gets `{ target, workers: [] }` — an honest empty answer, not an error.
	requestUpdateForMine: authedProcedure
		.input(z.object({ target: WorkerUpdateTargetSchema }))
		.mutation(async ({ ctx, input }) => {
			const workers = await listWorkersForOwner(ctx.user.id);
			const entries = await fanOutWorkerUpdate(workers, input.target, ctx.user.id);
			return {
				target: input.target,
				workers: entries.map((entry) => ({
					...entry,
					update: serializeWorkerUpdate(entry.update),
				})),
			};
		}),

	// The same request, asked of **every machine on the installation** — the
	// administrator-facing selection issue #922 settled, and the answer to the
	// question `requestUpdateForMine` deliberately left open.
	//
	// **May an installation administrator ask a machine they do not own? Yes — ask,
	// and nothing further.** The codebase already held both stances and neither
	// generalises on its own: issue #800 made `set-scm-credential`, `remove`,
	// `consent` and `update-enrollment` strictly the machine owner's, while issue
	// #647 made the unfiltered roster an administrator's view. What settles this one
	// is that each of #800's four *takes something of the owner's* and keeps it — a
	// credential the administrator would then hold, the machine's existence, the
	// owner's consent to share it, the constraints their machine runs under — whereas
	// this takes nothing and decides nothing. What it *can* ask for is bounded, and the
	// one switch that decides whether a machine is asked at all stays the owner's:
	//
	// - **Draining** is still strictly the owner's (issue #919) and is *not* widened
	//   here. The fan-out asks only machines already out of the dispatch pool, so a
	//   machine its owner has not drained is reported `in-pool` and left untouched.
	//   An administrator therefore cannot take the installation's capacity down with
	//   this, and cannot move a machine whose owner has not made it askable.
	// - **The mechanism bounds the reach**, which is what makes one veto enough. The
	//   daemon's fetch is `git fetch <remote>` with no URL and no refspec, and the
	//   target must be an ancestor of the branch the install root already tracks
	//   (`../../worker/self-update.ts`), so an administrator cannot point a machine at
	//   another repository or at a side branch they pushed — only along the branch it
	//   already follows. Moving it *backwards* along that branch is what remains, and
	//   that is visible, bounded, and reversible.
	// - **A machine that would not come back is not asked either** (issue #997), which
	//   is a precondition of that same mechanism rather than a second veto: the daemon
	//   applies an update by exiting, so a machine whose daemon declared it runs under
	//   no process supervisor is reported `unsupervised` and left untouched. It is not
	//   an owner *switch* — nothing turns it off, here or on the host — and a machine
	//   declaring `unknown` is asked exactly as a supervised one is.
	//
	// Issue #975 removed the per-host opt-in that used to sit beside the drain: it
	// defaulted to off, so a host that had never been told about it declined every
	// request and drifted silently, which cost more than the veto was worth. The
	// argument above is the one it was standing in front of;
	// `docs/decisions/ADR-006-unconditional-worker-updates.md` records the decision and
	// `docs/onboarding-worker.md` states the rule for operators beside #800's.
	//
	// **A non-administrator is refused outright, never narrowed.** No fallback to the
	// caller's own machines, and no per-worker filtering — an installation-wide action
	// that silently became an owner-scoped one would be the worst of both, since the
	// operator would read a partial report as the whole installation. `FORBIDDEN`
	// rather than the owner-scoped commands' `NOT_FOUND` on #647's own reasoning:
	// the caller named no worker id, so there is no existence to hide, and nothing
	// about the installation leaks through the refusal.
	//
	// Every request records **who** made it on the machine's own row
	// (`update_requested_by_user_id`, beside the build and the instant), which is what
	// makes this auditable now that the requester and the owner can be different
	// people; the log line below is the fleet-shaped view of the same act.
	requestUpdateForInstallation: authedProcedure
		.input(z.object({ target: WorkerUpdateTargetSchema }))
		.mutation(async ({ ctx, input }) => {
			if (!isInstanceAdmin(ctx.user)) {
				throw new TRPCError({
					code: 'FORBIDDEN',
					message:
						`Requesting an update across the installation is available to instance ` +
						`administrators only. Run \`swarm workers update --all ${input.target}\` to move ` +
						`the machines you own.`,
				});
			}
			// Grouped by owner before the fan-out rather than after it: the fan-out
			// preserves input order, so ordering the selection here is what makes the
			// report read as one block per owner — which is the axis an administrator reads
			// an installation-wide report along, and the one `listAllWorkers`' oldest-first
			// order interleaves.
			const owners = await resolveWorkerOwners();
			const workers = (await listAllWorkers()).sort((a, b) =>
				byIdentifier(
					owners.get(a.ownerUserId)?.identifier ?? a.ownerUserId,
					owners.get(b.ownerUserId)?.identifier ?? b.ownerUserId,
				),
			);
			const entries = await fanOutWorkerUpdate(workers, input.target, ctx.user.id);
			const ownerOf = new Map(workers.map((worker) => [worker.id, worker.ownerUserId]));
			const reported = entries.map((entry) => {
				const ownerUserId = ownerOf.get(entry.workerId);
				return {
					...entry,
					// `null` rather than an omitted field for an owner the users read did not
					// carry — a machine deregistered mid-fan-out, say. The roster reports an
					// unresolvable owner the same way, and a reader must print "unknown" for it
					// rather than silently attribute the machine to nobody in particular.
					owner: ownerUserId === undefined ? null : (owners.get(ownerUserId) ?? null),
					update: serializeWorkerUpdate(entry.update),
				};
			});
			// The audit line for the action as a whole — who asked, for which build, for
			// which machines, and what became of each. The durable per-machine record is on
			// the rows themselves; this is what an operator greps when they want the fleet
			// action rather than one machine's history.
			logger.info('installation-wide worker update requested', {
				requestedBy: ctx.user.identifier,
				requestedByUserId: ctx.user.id,
				target: input.target,
				workers: reported.map((entry) => ({
					workerId: entry.workerId,
					owner: entry.owner?.identifier ?? null,
					disposition: entry.disposition,
				})),
			});
			return { target: input.target, requestedBy: ctx.user.identifier, workers: reported };
		}),

	// The same request, asked of **every machine enrolled in one project** (issue
	// #1010) — the third and narrowest selection over the one fan-out, and the one a
	// project's own administrator may make.
	//
	// **A new selection, never a widening.** `requestUpdate` is one machine,
	// `requestUpdateForMine` the caller's own, `requestUpdateForInstallation` the whole
	// installation, and `startFleetUpdate` an owner's fleet — none of them can name a
	// project. Giving the installation-wide one an optional `projectId` was the
	// alternative and loses: it would put two authorization rules behind one procedure
	// whose scope is decided by whether an argument is present, which is how an
	// installation-wide action ends up one omitted field away from a project
	// administrator. So this is a selection and nothing else — the same
	// `fanOutWorkerUpdate`, which takes an already-resolved worker list precisely so a
	// new set costs a set; the request/report lifecycle stays
	// `../worker-update-fanout.ts`'s and is not copied.
	//
	// **`projectAdmin`, the rule `approveEnrollment`/`setStatus`/
	// `reorderProjectWorker` already use**: a non-member gets the roster's
	// existence-hiding `NOT_FOUND`, a member below it `FORBIDDEN`. Not the machine
	// owner's, for the argument `requestUpdateForInstallation` records at length,
	// applied to a narrower set — it only ever *asks*; the drain that makes a machine
	// askable at all stays strictly the owner's (issue #919), so a machine its owner
	// has not drained comes back `in-pool` and untouched; and the mechanism bounds the
	// reach to the branch each install root already tracks
	// (`../../worker/self-update.ts`). A project administrator already decides which
	// machines this project routes work to, which is the larger of the two powers.
	//
	// **A machine enrolled in several projects is asked as a machine.** An update
	// moves its SWARM install root and restarts its daemon; there is no per-enrollment
	// SWARM to move. So a machine this project shares with another is moved for both,
	// and the dashboard's confirmation says so rather than implying a per-project
	// semantics the mechanism does not have. No dedup is needed *inside* one call — a
	// machine appears once in a project's roster.
	//
	// The set is `listProjectWorkerIdsInOrder`: the project's own configured order
	// (issue #750), which is the order its Workers tab renders and the dispatch gate
	// prefers, so the report lines up with the list the operator read it against. Never
	// the tab's search-filtered list, which is a transient text box. A machine
	// deregistered between the order read and its row read is dropped rather than given
	// a disposition — there is no machine left to say anything about, exactly as the
	// fan-out drops one that disappears under it.
	//
	// Owners are labelled one lookup per distinct owner rather than through
	// `resolveWorkerOwners()`, whose `listUsers()` reads every user on the
	// installation: that read is justified for an `instanceAdmin` caller, for whom
	// every machine and owner is visible anyway, and a project administrator is not
	// one. The project's own roster is the bound here. An owner that no longer resolves
	// is reported `null`, the way the roster and the installation-wide report report
	// one.
	//
	// The wire shape is `requestUpdateForInstallation`'s plus the `projectId` that was
	// asked about, so one dashboard report component serves both scopes.
	requestUpdateForProject: authedProcedure
		.input(z.object({ projectId: z.string().min(1), target: WorkerUpdateTargetSchema }))
		.mutation(async ({ ctx, input }) => {
			await assertProjectAccess(ctx.user, input.projectId, 'projectAdmin');
			const workerIds = await listProjectWorkerIdsInOrder(input.projectId);
			const workers: Worker[] = [];
			for (const workerId of workerIds) {
				const worker = await getWorker(workerId);
				if (worker) workers.push(worker);
			}
			// Before the fan-out, so a lookup that fails takes nothing with it that was
			// already asked for; one per distinct owner, since a project's machines are
			// commonly several people's rather than one machine each.
			const owners = new Map<string, RosterOwner | null>();
			for (const ownerUserId of new Set(workers.map((worker) => worker.ownerUserId))) {
				const user = await getUserById(ownerUserId);
				owners.set(ownerUserId, user ? rosterOwnerOf(user) : null);
			}
			const entries = await fanOutWorkerUpdate(workers, input.target, ctx.user.id);
			const ownerOf = new Map(workers.map((worker) => [worker.id, worker.ownerUserId]));
			const reported = entries.map((entry) => {
				const ownerUserId = ownerOf.get(entry.workerId);
				return {
					...entry,
					owner: ownerUserId === undefined ? null : (owners.get(ownerUserId) ?? null),
					update: serializeWorkerUpdate(entry.update),
				};
			});
			// The audit line for the action as a whole, mirroring the installation-wide one
			// and naming the project that bounded it. The durable per-machine record is on
			// the rows themselves.
			logger.info('project-wide worker update requested', {
				projectId: input.projectId,
				requestedBy: ctx.user.identifier,
				requestedByUserId: ctx.user.id,
				target: input.target,
				workers: reported.map((entry) => ({
					workerId: entry.workerId,
					owner: entry.owner?.identifier ?? null,
					disposition: entry.disposition,
				})),
			});
			return {
				projectId: input.projectId,
				target: input.target,
				requestedBy: ctx.user.identifier,
				workers: reported,
			};
		}),

	// Move **every machine the caller owns** to a build as a staged rollout (issue
	// #940) — the same per-machine request as `requestUpdateForMine`, but drained,
	// signalled, verified and returned to the pool a bounded wave at a time, and
	// stopped on its own when the build turns out to be bad. The state machine and
	// its reasoning live in `../worker-update-rollout.ts`; what stays here is the
	// authorization, the refusals and the wire shape.
	//
	// Strictly owner-scoped, inherited from `requestUpdateForMine` rather than
	// restated: the set is the caller's own machines and nothing wider, and whether an
	// installation administrator may stage a rollout over machines they do not own
	// stays issue #922's question.
	//
	// **Calling it again is how a rollout is advanced**, not an error: re-running
	// `swarm workers update --all <ref>` moves the rollout on and reports where every
	// member stands, exactly as re-running `swarm workers drain` is already the
	// supported way to poll a drain. Only a *different* target while one is in progress
	// is `CONFLICT`, and it names the status command rather than a machine — two
	// rollouts over the same machines would drain and undrain each other's members, so
	// re-targeting a fleet mid-move is refused rather than done quietly.
	//
	// The target is validated once by the same `WorkerUpdateTargetSchema`
	// `requestUpdate` uses, so a malformed ref is one `BAD_REQUEST` before any machine
	// is drained. An operator who owns no machines gets `{ rollout: null }` — an honest
	// empty answer, not an error, exactly as the fan-out gives them. So does one whose
	// every machine already declares the target commit (`action: 'all-current'`, issue
	// #1146): no rollout is recorded and nothing is drained.
	startFleetUpdate: authedProcedure
		.input(
			z.object({
				target: WorkerUpdateTargetSchema,
				// Omit for the default of one machine at a time. Ignored when this call
				// advances a rollout already in progress: that rollout's bound is the one it
				// was started with and lives on its own row, so a later call cannot widen how
				// much capacity is down mid-move.
				waveSize: RolloutWaveSizeSchema.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const result = await startRollout({
				ownerUserId: ctx.user.id,
				scope: 'owner',
				target: input.target,
				waveSize: input.waveSize,
			});
			if (result.outcome === 'no-machines') {
				return { action: 'no-machines' as const, target: input.target, rollout: null };
			}
			if (result.outcome === 'all-current') {
				return { action: 'all-current' as const, target: input.target, rollout: null };
			}
			if (result.outcome === 'conflict') {
				throw new TRPCError({
					code: 'CONFLICT',
					message:
						`A fleet update to '${result.view.rollout.target}' is already in progress, so it ` +
						`cannot be re-targeted at '${input.target}' mid-move. Run ` +
						`\`swarm workers update --status\` to see where it stands; it has to finish or ` +
						`halt before another can start.`,
				});
			}
			// The cross-scope refusal (issue #1024): an installation-wide rollout names
			// every machine, this one's included, so the two would drain and undrain each
			// other's members. The remedy is somebody else's — an administrator's — so it
			// names the read rather than an action this caller could take.
			if (result.outcome === 'blocked-by-other-scope') {
				throw new TRPCError({
					code: 'CONFLICT',
					message:
						`An installation-wide fleet update to '${result.view.rollout.target}' is in ` +
						`progress and already names your machines, so a second rollout over them cannot ` +
						`start. An instance administrator can see where it stands with ` +
						`\`workers.fleetUpdateStatusForInstallation\`; it has to finish or halt first.`,
				});
			}
			return {
				action: result.outcome,
				target: input.target,
				rollout: serializeRollout(result.view, ownerLabelOf(ctx.user)),
			};
		}),

	// Where the caller's most recent staged fleet update stands (issue #940) — every
	// member, its state, and whatever its machine reported, plus the halt reason when
	// the rollout stopped itself. Owner-scoped exactly like `startFleetUpdate`, and
	// read-only: it never drains, signals or advances anything, so an operator can look
	// without moving the fleet on.
	//
	// It answers the caller's **latest** rollout whatever its status, not only a live
	// one, because the state a halted rollout left behind is the whole point of
	// recording it. `null` when they have never started one.
	fleetUpdateStatus: authedProcedure.query(async ({ ctx }) => {
		const view = await getRolloutForOwner(ctx.user.id);
		return { rollout: serializeRollout(view, ownerLabelOf(ctx.user)) };
	}),

	// The same staged rollout over **every machine on the installation** (issue #1024)
	// — the state machine `startFleetUpdate` drives, with `listAllWorkers()` for its
	// membership instead of `listWorkersForOwner()`. It is the staged twin of
	// `requestUpdateForInstallation` above: that one asks, once, and touches nothing;
	// this one drains, signals, verifies and returns machines to the pool a bounded
	// wave at a time, and halts on a bad build.
	//
	// **An `instanceAdmin`'s, on #647's terms**, and refused outright rather than
	// narrowed for the reason `requestUpdateForInstallation` records: an
	// installation-wide action that quietly became an owner-scoped one would be read as
	// the whole installation. Both new procedures are gated by the same
	// {@link assertInstallationRolloutAdmin}, so the same caller is refused the same
	// way on both halves of one screen.
	//
	// **This is the one place an administrator may drain somebody else's machine**, and
	// `workers.setDraining` is deliberately untouched — still strictly owner-only, no
	// override. What makes the drain acceptable here is that it is bounded by a rollout
	// that gives the machine back: once this rollout is terminal and its members have
	// settled, no machine it drained is left out of the pool, a member that settled
	// `failed` included (`rolloutReleasesFailedMembers`). That is the whole difference
	// from the owner-scoped rollout, and without it this would be the standing
	// administrative drain issue #919 refused.
	//
	// `CONFLICT` twice over, each naming the status procedure: for a different target
	// while one is in progress, and for the cross-scope refusal — an installation-wide
	// rollout overlaps every owner-scoped one, so neither may start while the other is
	// moving. When every machine already declares the target commit, nothing is started
	// and nothing is drained (`action: 'all-current'`, issue #1146).
	startFleetUpdateForInstallation: authedProcedure
		.input(
			z.object({
				target: WorkerUpdateTargetSchema,
				// Omit for the default of one machine at a time, and ignored when this call
				// advances a rollout already in progress — exactly as on `startFleetUpdate`.
				waveSize: RolloutWaveSizeSchema.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			assertInstallationRolloutAdmin(ctx.user, `swarm workers update --all ${input.target}`);
			const result = await startRollout({
				ownerUserId: ctx.user.id,
				scope: 'installation',
				target: input.target,
				waveSize: input.waveSize,
			});
			if (result.outcome === 'no-machines') {
				return { action: 'no-machines' as const, target: input.target, rollout: null };
			}
			if (result.outcome === 'all-current') {
				return { action: 'all-current' as const, target: input.target, rollout: null };
			}
			if (result.outcome === 'conflict') {
				throw new TRPCError({
					code: 'CONFLICT',
					message:
						`An installation-wide fleet update to '${result.view.rollout.target}' is already ` +
						`in progress, so it cannot be re-targeted at '${input.target}' mid-move. Read ` +
						`\`workers.fleetUpdateStatusForInstallation\` to see where it stands; it has to ` +
						`finish or halt before another can start.`,
				});
			}
			if (result.outcome === 'blocked-by-other-scope') {
				throw new TRPCError({
					code: 'CONFLICT',
					message:
						`A fleet update to '${result.view.rollout.target}' is already in progress over ` +
						`one owner's machines, and an installation-wide rollout names those same ` +
						`machines, so the two cannot run at once. Read ` +
						`\`workers.fleetUpdateStatusForInstallation\` once it has finished or halted, ` +
						`or ask that owner to let theirs finish.`,
				});
			}
			const owners = await resolveWorkerOwners();
			const rollout = serializeRollout(result.view, owners);
			// The audit line for the action as a whole, mirroring
			// `installation-wide worker update requested`. The durable per-machine record is
			// on the member rows; this is what an operator greps for the fleet action.
			logger.info('installation-wide fleet update started', {
				action: result.outcome,
				requestedBy: ctx.user.identifier,
				requestedByUserId: ctx.user.id,
				target: input.target,
				rolloutId: result.view.rollout.id,
				status: result.view.rollout.status,
				waveSize: result.view.rollout.waveSize,
				workers: result.view.members.map((member) => ({
					workerId: member.workerId,
					owner: (member.ownerUserId && owners.get(member.ownerUserId)?.identifier) ?? null,
					state: member.state,
				})),
			});
			return { action: result.outcome, target: input.target, rollout };
		}),

	// Where the installation's most recent installation-wide rollout stands (issue
	// #1024) — the `instanceAdmin` twin of `fleetUpdateStatus`, with each member
	// labelled with its machine's owner, which is the only thing an administrator can
	// do about a machine the rollout could not move. Read-only: it never drains,
	// signals or advances anything.
	//
	// The **latest** whatever its status, not only a live one, for `fleetUpdateStatus`'
	// own reason: the state a halted rollout left behind is the whole point of
	// recording it. `null` when none has ever run.
	fleetUpdateStatusForInstallation: authedProcedure.query(async ({ ctx }) => {
		assertInstallationRolloutAdmin(ctx.user, 'swarm workers update --status');
		const view = await getInstallationRollout();
		if (!view) return { rollout: null };
		return { rollout: serializeRollout(view, await resolveWorkerOwners()) };
	}),

	// Offer one of the caller's workers to a project. The caller must own the
	// worker (NOT_FOUND otherwise) and be able to see the project (`contributor`,
	// so an unknown/inaccessible project is NOT_FOUND).
	//
	// What the enrollment is created as depends on whether the caller is *both*
	// parties to the two decisions routability needs (issue #784). Offering a
	// machine you do not administer the project of stays a `pending` enrollment
	// with sharing consent off, awaiting a projectAdmin's approval and the owner's
	// own consent. When the caller owns the worker *and* holds `projectAdmin` on
	// the target, both of those approvals are already theirs and were made in the
	// act of enrolling, so it is created `active` and consenting — routable with no
	// further step.
	//
	// A project declaring none of the worker's declared checkouts is refused as
	// `BAD_REQUEST` naming both sides (issues #690, #1056), exactly as allowed
	// CLIs exceeding the machine's capabilities are.
	enroll: authedProcedure
		.input(
			z.object({
				workerId: z.string().uuid(),
				projectId: z.string().min(1),
				allowedClis: AllowedClisInput,
				// Omit for every phase (issue #509) — a new enrollment constrains nothing
				// its machine's daemon and the project don't already constrain.
				allowedPhases: AllowedPhasesInput.optional(),
				// Omit for the default share of one job at a time (issue #480); there is
				// deliberately no value meaning "no per-worker cap".
				concurrencyAllocation: ConcurrencyInput.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const worker = await resolveOwnedWorker(ctx.user, input.workerId);
			await assertProjectAccess(ctx.user, input.projectId, 'contributor');
			// The ownership conjunct is load-bearing, not redundant with the resolve
			// above: `resolveOwnedWorker` admits an `instanceAdmin` acting on someone
			// else's machine, and `mayAccessProject` says yes to an `instanceAdmin`
			// unconditionally — so the predicate has to be *joint* owner-and-admin
			// standing, never elevated privilege on its own. It short-circuits, so a
			// caller who is not the owner pays no extra membership read.
			const selfAdministered =
				worker.ownerUserId === ctx.user.id &&
				(await mayAccessProject(ctx.user, input.projectId, 'projectAdmin'));
			try {
				return await enrollWorker({
					worker,
					projectId: input.projectId,
					allowedClis: input.allowedClis,
					allowedPhases: input.allowedPhases,
					concurrencyAllocation: input.concurrencyAllocation,
					// Stated here rather than left to the service defaults: the router is
					// now the thing deciding them. The `pending`/`false` pair is identical
					// to what the defaults produce.
					status: selfAdministered ? 'active' : 'pending',
					sharingConsent: selfAdministered,
				});
			} catch (error) {
				if (
					error instanceof AllowedClisNotCapableError ||
					error instanceof EnrollmentRepositoryMismatchError
				) {
					throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
				}
				if (isUniqueViolation(error)) {
					throw new TRPCError({
						code: 'CONFLICT',
						message: 'This worker is already enrolled in this project.',
					});
				}
				throw error;
			}
		}),

	// Set/revoke the owner-controlled sharing consent on one of the caller's
	// enrollments. Revoking (false) flips `isRoutable` false — blocking future
	// dispatch — without terminating any running agent.
	setConsent: authedProcedure
		.input(z.object({ enrollmentId: z.string().uuid(), sharingConsent: z.boolean() }))
		.mutation(async ({ ctx, input }) => {
			await resolveOwnedEnrollment(ctx.user, input.enrollmentId);
			const updated = await setSharingConsent(input.enrollmentId, input.sharingConsent);
			if (!updated) throw enrollmentNotFound(input.enrollmentId);
			return updated;
		}),

	// Update the execution constraints (allowed CLIs / allowed phases / concurrency)
	// on one of the caller's enrollments. An `allowedClis` change is re-validated
	// against the worker's capabilities (BAD_REQUEST if it exceeds them). An
	// `allowedPhases` change is the owner's per-project routing choice (issue #509):
	// it takes effect on the next dispatch and never interrupts a running phase. For
	// `concurrencyAllocation`, send a positive integer to set this worker's share of
	// the project, or omit it to leave the stored value alone — no value clears it
	// (issue #480).
	updateConstraints: authedProcedure
		.input(
			z.object({
				enrollmentId: z.string().uuid(),
				allowedClis: AllowedClisInput.optional(),
				allowedPhases: AllowedPhasesInput.optional(),
				concurrencyAllocation: ConcurrencyInput.optional(),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const { worker } = await resolveOwnedEnrollment(ctx.user, input.enrollmentId);
			try {
				const updated = await updateEnrollmentConstraints({
					worker,
					enrollmentId: input.enrollmentId,
					allowedClis: input.allowedClis,
					allowedPhases: input.allowedPhases,
					concurrencyAllocation: input.concurrencyAllocation,
				});
				if (!updated) throw enrollmentNotFound(input.enrollmentId);
				return updated;
			} catch (error) {
				if (error instanceof AllowedClisNotCapableError) {
					throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
				}
				throw error;
			}
		}),

	// --- Project roster (project-scoped authorization) ---

	// The project's worker roster — every enrolled worker with the secret-free
	// view and derived busy/current-run. A `contributor` may read it; a
	// non-member gets NOT_FOUND (existence hidden).
	roster: authedProcedure
		.input(z.object({ projectId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			await assertProjectAccess(ctx.user, input.projectId, 'contributor');
			return await listProjectRoster(input.projectId);
		}),

	// The SCM provider id a project runs on (issue #799) — the one fact a DB-free
	// `swarm workers register-and-enroll` cannot work out for itself. The worker
	// operator's SCM credential is stored per `(worker, provider)` (issue #765), so
	// the CLI has to name a provider before it can write one, and on a machine with
	// no `DATABASE_URL` it holds no `ProjectConfig` to resolve one from.
	//
	// Resolved through `requireProjectSCMProviderId` — the same lookup the dispatcher
	// uses — and never `project.scm ?? 'github'`, which would file a Bitbucket or
	// GitLab project's credential under GitHub (ai/RULES.md §2). Its three throws
	// (unregistered, registered-but-not-runtime-ready, and "selects none while zero
	// or two-plus are ready") already name the project and what it asked for, so they
	// are surfaced as `PRECONDITION_FAILED` with the message verbatim: the project's
	// configuration is what has to change, not the request.
	//
	// Still a `contributor` read, but the **one** project-keyed procedure in the tree
	// that does not collapse "no such project" into "not yours" (issue #899). It looks
	// the row up *first*, so it makes two distinct refusals: `NOT_FOUND` when no
	// project carries the id, and `FORBIDDEN` naming `swarm members add` when the
	// project is real and the caller simply has no membership row for it. Live, an
	// operator read the collapsed `NOT_FOUND` as "wrong project id", spent the
	// investigation querying Postgres for rows that were there all along, and the fix
	// turned out to be a membership.
	//
	// Why the carve-out is affordable here and nowhere else: this procedure has one
	// caller in the repo (`planRegisterAndEnroll`, `src/cli/commands/workers.ts`), it
	// is an operator provisioning their *own* machine, and its entire payload is a
	// provider id — no name, repo, config, credential, board mapping or run. What it
	// costs is stated plainly: an authenticated caller can now use it to learn whether
	// a project id exists on the installation, which for a `private` project is a real
	// weakening of the existence-hiding property (`discoverable` ones are already
	// published by `projects.listDiscoverable`). That is accepted deliberately and
	// scoped to this path. **Do not copy it to `roster`** or to any other
	// project-keyed procedure: `assertProjectAccess` keeps its collapsing semantics
	// for all of them, and `roster` next door is the contrast case.
	//
	// `mayAccessProject(…, 'contributor')` replaces `assertProjectAccess` faithfully:
	// `contributor` is the lowest role, so that helper's member-below-`minRole`
	// `FORBIDDEN` branch was unreachable here and the non-member `NOT_FOUND` was the
	// only refusal it ever produced. An `instanceAdmin` still passes straight through.
	// The reorder means a non-member now costs one project row read — the intended
	// trade for telling the two apart.
	//
	// It returns `{ providerId }` and nothing else — no credential, no repository, no
	// config.
	projectScmProvider: authedProcedure
		.input(z.object({ projectId: z.string().min(1) }))
		.query(async ({ ctx, input }) => {
			const project = await findProjectByIdFromDb(input.projectId);
			if (!project) {
				throw new TRPCError({
					code: 'NOT_FOUND',
					message: `Project with ID "${input.projectId}" not found`,
				});
			}
			if (!(await mayAccessProject(ctx.user, input.projectId, 'contributor'))) {
				throw new TRPCError({
					code: 'FORBIDDEN',
					message:
						`You are not a member of project "${input.projectId}". The project id is right — ` +
						`the membership is missing: ask an instance administrator to run ` +
						`\`swarm members add ${input.projectId} ${ctx.user.identifier}\`, then run this again.`,
				});
			}
			try {
				return { providerId: requireProjectSCMProviderId(project) };
			} catch (error) {
				throw new TRPCError({
					code: 'PRECONDITION_FAILED',
					message: error instanceof Error ? error.message : String(error),
				});
			}
		}),

	// Approve a pending enrollment → active (a `projectAdmin` action). Keyed on
	// the enrollment's own project, so a non-admin can neither approve nor learn
	// the enrollment exists (the same NOT_FOUND whether missing or inaccessible).
	approveEnrollment: authedProcedure
		.input(z.object({ enrollmentId: z.string().uuid() }))
		.mutation(async ({ ctx, input }) => {
			const enrollment = await getEnrollment(input.enrollmentId);
			if (!enrollment) throw enrollmentNotFound(input.enrollmentId);
			await assertProjectAccess(
				ctx.user,
				enrollment.projectId,
				'projectAdmin',
				`Enrollment with ID "${input.enrollmentId}" not found`,
			);
			const updated = await approveEnrollment(input.enrollmentId);
			if (!updated) throw enrollmentNotFound(input.enrollmentId);
			return updated;
		}),

	// Revoke (suspend) or reactivate an enrollment (a `projectAdmin` action).
	// Suspending flips `isRoutable` false without deleting the enrollment or
	// terminating a running agent. Same access boundary/existence-hiding as approval.
	setStatus: authedProcedure
		.input(
			z.object({
				enrollmentId: z.string().uuid(),
				status: z.enum(['active', 'suspended']),
			}),
		)
		.mutation(async ({ ctx, input }) => {
			const enrollment = await getEnrollment(input.enrollmentId);
			if (!enrollment) throw enrollmentNotFound(input.enrollmentId);
			await assertProjectAccess(
				ctx.user,
				enrollment.projectId,
				'projectAdmin',
				`Enrollment with ID "${input.enrollmentId}" not found`,
			);
			const updated = await setEnrollmentStatus(input.enrollmentId, input.status);
			if (!updated) throw enrollmentNotFound(input.enrollmentId);
			return updated;
		}),

	// Move one worker one step through the project's configured worker order (issue
	// #750) — a `projectAdmin` action, gated exactly like approval/suspension, so a
	// contributor is refused and a non-member cannot learn the project exists. The
	// server computes the new positions from the stored order and returns the
	// project's worker ids in it: a client states only *which* worker and *which
	// direction*, never a list of positions it may have read before someone else
	// changed them.
	//
	// The order is a scheduling preference, not an authorization: the dispatch gate
	// still judges every candidate, so reordering can never route work to a worker
	// that is not eligible for it, and the change applies from the next dispatch —
	// nothing already running is touched.
	reorderProjectWorker: authedProcedure
		.input(
			z.object({
				projectId: z.string().min(1),
				workerId: z.string().uuid(),
				direction: WorkerOrderDirectionSchema,
			}),
		)
		.mutation(async ({ ctx, input }) => {
			await assertProjectAccess(ctx.user, input.projectId, 'projectAdmin');
			const workerIds = await moveProjectWorkerOrder({
				projectId: input.projectId,
				workerId: input.workerId,
				direction: input.direction,
			});
			// No enrollment pairs this worker with this project — the same NOT_FOUND an
			// unknown worker gets, since the caller already cleared the project.
			if (!workerIds) throw workerNotFound(input.workerId);
			return { projectId: input.projectId, workerIds };
		}),
});

function hasUniqueViolationCode(error: unknown): boolean {
	return (
		typeof error === 'object' &&
		error !== null &&
		'code' in error &&
		(error as { code: unknown }).code === '23505'
	);
}

/**
 * drizzle-orm wraps every node-postgres query error in a `DrizzleQueryError`,
 * which has no top-level `code` — the original pg error (carrying `code: '23505'`
 * for a unique violation) is on `.cause`. Check both, exactly like
 * `routers/projects.ts`.
 */
function isUniqueViolation(error: unknown): boolean {
	return (
		hasUniqueViolationCode(error) || (error instanceof Error && hasUniqueViolationCode(error.cause))
	);
}
