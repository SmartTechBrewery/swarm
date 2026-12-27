/**
 * Wire protocol for the authenticated worker↔control-plane transport — the Zod
 * schemas that are the single source of truth for every frame crossing the
 * network (ai/CODING_STANDARDS.md "Zod is the source of truth"). The MVP carries
 * these over HTTP (the handshake, request/response) and a WebSocket (the
 * heartbeat stream) instead of the future gRPC pipe (PROJECT.md §3), but the
 * message *names* track that spec's `AgentMessage`/`CloudMessage` payloads —
 * `HandshakeRequest`/`HandshakeResponse`/`Heartbeat` — so a later gRPC engine can
 * adopt the same vocabulary without renaming.
 *
 * The session subset (ADR-003 §1) stands up an authenticated session and keeps
 * its `worker_sessions` lease live: handshake in both directions, plus the
 * heartbeat/ack/disconnect control frames. Split delivery (ADR-003 §2) then
 * adds the `TaskAssignment` cloud→worker frame below and the worker→cloud
 * back-channel frames it pairs with — `TaskAssignmentAck` / `StreamLog` /
 * `TaskProgress` / `TaskExecutionResult` (PROJECT.md §3) — so a connected worker
 * can acknowledge an assignment, stream its live output, and report the terminal
 * outcome the control plane settles the dispatch on.
 *
 * Capabilities are the harness's `AgentCli` vocabulary
 * (`../harness/agent-cli.ts`), never a parallel CLI enum — the same rule the
 * worker identity follows (`../identity/worker.ts`).
 */

import { z } from 'zod';
import { NonSecretProjectConfigSchema } from '../config/project-config-slice.js';
import { AgentTargetSchema } from '../config/schema.js';
import { AgentCliSchema } from '../harness/agent-cli.js';
import { CliQuotaSnapshotSchema } from '../harness/quota.js';
import { AgentUsageSchema } from '../harness/usage.js';
import { WorktreeSweepResultSchema, WorktreeSweepStatusSchema } from '../identity/worker.js';
import {
	WorkerSessionInstanceIdSchema,
	WorkerSessionReclaimSchema,
} from '../identity/worker-session.js';
import {
	WorkerBuildSchema,
	WorkerUpdateStatusSchema,
	WorkerUpdateTargetSchema,
} from '../lib/build-identity.js';
import { WorkerSupervisionSchema } from '../lib/worker-supervision.js';
import { CheckpointSchema } from '../pipeline/checkpoint.js';
import { RecoveryIntentSchema } from '../queue/jobs.js';
import { CiDiagnosisSchema } from '../scm/ci-diagnosis.js';
import { RepoSlugSchema } from '../scm/repo-slug.js';
import { TriggerPhaseSchema } from '../triggers/types.js';

/**
 * Transport protocol version, sent in both handshake directions. A mismatch is
 * rejected cleanly at the handshake (a distinct 400) rather than left to surface
 * as a silent misparse of a frame shape the other side doesn't share. Bump this
 * whenever a frame shape changes incompatibly.
 */
export const TRANSPORT_PROTOCOL_VERSION = 1;

/**
 * Application-defined WebSocket close codes (the 4000–4999 range reserved for
 * private use) the `/worker/stream` transport uses. Part of the wire contract, so
 * they live here alongside the frame schemas: the router
 * (`../router/worker-transport.ts`) closes with them and the worker client
 * (`./worker-client.ts`) classifies a close by them — `UNAUTHORIZED` is fatal (a
 * fresh handshake won't fix a rejected credential/token), while `LEASE_LOST` and
 * `MALFORMED_FRAME` are recoverable by reconnecting (a fresh handshake re-acquires
 * the lease with a bumped fencing token).
 */
export const WS_CLOSE = {
	/** A frame did not parse as a known worker→cloud message. */
	MALFORMED_FRAME: 4400,
	/** The upgrade carried no credential or one that resolves to no worker. */
	UNAUTHORIZED: 4401,
	/** A heartbeat could not refresh the lease — lost, expired, or superseded. */
	LEASE_LOST: 4408,
} as const;

/**
 * Optional, best-effort host-health telemetry a worker may attach to a
 * heartbeat — the transport equivalent of PROJECT.md §3's `Heartbeat` fields.
 * Purely advisory for now (nothing in this phase consumes it); every field is
 * optional so an older/leaner daemon can heartbeat without reporting any.
 */
export const WorkerHealthSchema = z.object({
	/** Recent CPU load as a percentage in [0, 100]. */
	cpuLoadPercent: z.number().min(0).max(100).optional(),
	/** Available RAM in bytes. */
	availableRamBytes: z.number().int().nonnegative().optional(),
});
export type WorkerHealth = z.infer<typeof WorkerHealthSchema>;

/**
 * The transport's name for the pipeline phase vocabulary. It *is* the pipeline's
 * validator (`TriggerPhaseSchema`, `../triggers/types.ts`) rather than a
 * re-declaration, so the transport enum and the phase union cannot drift apart —
 * adding a phase there propagates here with no edit. The alias is kept because
 * `TaskPhase`/`TaskPhaseSchema` is the vocabulary every frame shape below is
 * written in.
 */
export const TaskPhaseSchema = TriggerPhaseSchema;
export type TaskPhase = z.infer<typeof TaskPhaseSchema>;

/**
 * `POST /worker/session` request body — the handshake that opens an authenticated
 * session. The raw `credential` authenticates the worker against the roster
 * (never logged, never echoed back); `capabilities` is the CLI set the daemon
 * declares it can run, applied to the worker on connect. `daemonVersion` and
 * `hostname` are diagnostic. Connect-time health is implicit in a successful
 * handshake; ongoing health rides the heartbeat.
 *
 * `supportedPhases` is the second capability axis (issue #467): *which pipeline
 * phases* this daemon can actually execute, not just which CLIs it has. Every
 * daemon runs the same program now (`./connect-entry.ts`, issue #551) and declares
 * `SUPPORTED_DB_FREE_PHASES` (`./assignment-execution.ts`), which is every phase
 * (the six since issue #536, Resolve problem since issue #1395) — but a daemon's
 * *version* is what decides that, and daemons are
 * upgraded independently of the control plane, so an older one still declares
 * fewer. Without this the eligibility gate could select a worker for a phase it
 * refuses, failing the dispatch terminally instead of routing it to a capable
 * worker.
 *
 * **Optional on purpose.** A daemon built before this field simply omits it; the
 * router then treats it as "every phase", which is exactly the behaviour that
 * pre-dated the field. That keeps a version skew from silently narrowing an older
 * worker's eligibility, so the field needs no protocol-version bump: it is an
 * additive, backward-compatible frame change (see {@link TRANSPORT_PROTOCOL_VERSION},
 * which is reserved for *incompatible* shape changes).
 *
 * `repository` is the `owner/repo` the daemon's **primary local checkout** actually
 * is — the first entry of `SWARM_WORKER_REPO_ROOT`, which since issue #1058 is a
 * `path.delimiter`-separated list and defaults to cwd — resolved from that
 * checkout's `origin` remote at startup (issue #687). The control plane otherwise never learns
 * it: `repoRoot` is host-local and never travels, and `hostname` above is
 * diagnostic. It *is* the shared SCM definition (`RepoSlugSchema`,
 * `../scm/repo-slug.js`) rather than a re-declaration — the same move
 * {@link TaskPhaseSchema} and `reclaim` make below — so the wire, the persisted
 * worker row (`workers.repositories`), and the provision-time identity check cannot
 * drift apart about what `owner/repo` means; the schema normalises, so the control
 * plane records one canonical, host-less, `.git`-less form.
 *
 * **Optional on purpose, and unlike `hostname` it is persisted.** A daemon built
 * before this field simply omits it and the row records no repository — exactly
 * today's behaviour — and an older router ignores a key it does not know, so this too is
 * additive in both directions and needs no protocol-version bump. A checkout with
 * no identifiable `origin` declares nothing for the same reason, rather than failing
 * to start. It carries **no secret**: a repository slug is public coordinates, not a
 * credential, and like every handshake field it is never reflected in an error body.
 * Nothing is gated on it here — refusing an assignment for a repository the worker
 * holds no checkout of, a second daemon on one checkout, and a dishonest enrollment
 * are the follow-on phases of issue #687.
 *
 * `repositories` widens that declaration to a **set** (issue #1056): every
 * `owner/repo` the daemon holds a checkout of, primary first — which since issue
 * #1058 is genuinely several, one per `SWARM_WORKER_REPO_ROOT` entry. The control plane reads the union of
 * the two keys — `repository` first, then `repositories` in order, normalised and
 * deduplicated — and persists it as `workers.repositories`, so an older daemon's lone
 * `repository` is a one-element set and a newer one keeps sending its primary
 * checkout there for an older control plane to see. Same element schema, same
 * public-coordinates contract, same clearing rule: a handshake declaring neither key
 * clears the stored set. Additive in both directions, so no protocol-version bump.
 *
 * `build` is the SWARM build this daemon is actually running (issue #918): the
 * commit its **install root** is on (or the commit stamped into a build with no
 * checkout of its own, issue #1285), plus a flag for a dirty or unbuilt checkout,
 * and — optionally, so an older daemon's `{ commit, dirty }` still parses — the
 * release version beside it. It is what `daemonVersion` above cannot be: a release
 * version moves only when one is cut, so between two releases every daemon reports
 * the same string whatever code it runs, and "is this worker running the fix?" is
 * answered by the commit alone. The install root is anchored on the
 * daemon's own module path, never its repo root: one npm-linked SWARM checkout
 * serves daemons whose `cwd` is a different project repository each
 * (`WorkerBuildSchema`, `../lib/build-identity.js` — the shared definition rather
 * than a re-declaration, the same move `repository` and `reclaim` make).
 *
 * **Optional on purpose, and like `repository` it is persisted.** A daemon built
 * before this field simply omits it and the columns record NULL — exactly today's
 * behaviour — and an older router ignores a key it does not know, so this too is
 * additive in both directions and needs no protocol-version bump. An install root
 * that is not a git checkout declares nothing rather than failing to start. It
 * carries **no secret**: a commit id is public coordinates, not a credential, and
 * like every handshake field it is never reflected in an error body. An omitted
 * field **clears** the stored build, the same asymmetry `repository` makes — the
 * row states the build of the program currently operating it, and a
 * stale-but-wrong build is worse than an absent one. Nothing is gated on it:
 * reading it back on the roster is the follow-on phase of issue #918.
 *
 * `supervision` is whether a process supervisor will start this daemon again after
 * it exits (issue #997) — `INVOCATION_ID` for systemd, a real `XPC_SERVICE_NAME`
 * beside ppid 1 (or a SWARM worker agent's own label, issue #1376) for launchd,
 * neither for a daemon run by hand in a terminal
 * (`WorkerSupervisionSchema`, `../lib/worker-supervision.js` — again the shared
 * definition rather than a re-declaration). It is the fifth self-declared fact, and
 * the one nothing else on this frame implies: the other four read identically on a
 * machine that comes back from a restart and on one that does not.
 *
 * **Optional on purpose, and persisted like `repository` and `build`.** A daemon
 * built before this field simply omits it, an older router ignores a key it does
 * not know, so this too is additive in both directions and needs no
 * protocol-version bump. It carries **no secret**: it is one of three enum members
 * naming a kind of process supervision — no path, no job label, no credential. An
 * omitted field **clears** the stored value to `unknown`, the same asymmetry
 * `repository` and `build` make and for the same reason: the row states how the
 * program *currently* operating it is supervised, so an older daemon replacing a
 * newer one must not leave the newer one's statement standing.
 *
 * Note the two distinct "we do not know" cases and why they collapse: a daemon on a
 * build predating this field omits the key, and a daemon on a platform these reads
 * cannot answer for declares `unknown` explicitly. Both land on `unknown` in the
 * row — but keeping the explicit member *on the wire* is what makes a current
 * daemon's "I cannot tell" a statement rather than a silence. Nothing is gated on
 * it: refusing an update aimed at a machine that would not come back is phase 2/2
 * of issue #997, which needs the fact to exist first.
 *
 * `reclaim` is what lets a daemon say *"this is me, taking my own lease back"*
 * (issue #608). It carries the `sessionId`/`fencingToken` the control plane already
 * minted for this daemon — it *is* the identity module's validator
 * (`WorkerSessionReclaimSchema`, `../identity/worker-session.ts`) rather than a
 * re-declaration, the same move {@link TaskPhaseSchema} makes — so a worker whose
 * socket the control plane dropped re-establishes its session on the next round trip
 * instead of waiting out the heartbeat TTL. Optional on purpose for the same reason
 * as `supportedPhases`: a daemon that predates it simply omits it and gets exactly
 * today's behaviour, and an older router ignores a key it does not know, so this too
 * needs no protocol-version bump. It carries **no secret** — the credential contract
 * above is untouched, and like every other handshake field it is never reflected in
 * an error body.
 *
 * `instanceId` is an optional random UUID minted once by a daemon process (issue
 * #719). The control plane persists it with the lease so a process whose successful
 * handshake response was lost is still recognised on its next acquire, even if its
 * reclaim proof has become stale or was discarded after a 409. Older daemons omit it
 * and retain the exact `reclaim` behaviour above, so this additive field also needs no
 * protocol-version bump.
 */
export const HandshakeRequestSchema = z.object({
	credential: z.string().min(1),
	daemonVersion: z.string().min(1),
	hostname: z.string().min(1),
	capabilities: z.array(AgentCliSchema).nonempty(),
	supportedPhases: z.array(TaskPhaseSchema).nonempty().optional(),
	repository: RepoSlugSchema.optional(),
	repositories: z.array(RepoSlugSchema).optional(),
	build: WorkerBuildSchema.optional(),
	supervision: WorkerSupervisionSchema.optional(),
	reclaim: WorkerSessionReclaimSchema.optional(),
	instanceId: WorkerSessionInstanceIdSchema.optional(),
	protocolVersion: z.number().int(),
});
export type HandshakeRequest = z.infer<typeof HandshakeRequestSchema>;

/**
 * `POST /worker/session` success body. Carries the acquired lease's identifiers
 * — `sessionId` and the `fencingToken` the daemon must present on every
 * subsequent heartbeat — plus the `heartbeatTtlMs` that governs how long the
 * lease stays live between heartbeats. A failed handshake never uses this shape;
 * it returns a constant-shape error body (see `../router/worker-transport.ts`)
 * that never reflects the credential.
 */
export const HandshakeResponseSchema = z.object({
	authenticated: z.literal(true),
	workerId: z.string().uuid(),
	sessionId: z.string().uuid(),
	fencingToken: z.number().int().positive(),
	heartbeatTtlMs: z.number().int().positive(),
	protocolVersion: z.number().int(),
});
export type HandshakeResponse = z.infer<typeof HandshakeResponseSchema>;

/**
 * Worker→cloud heartbeat frame carried on `GET /worker/stream`. Presents the
 * `fencingToken` from the handshake so the control plane refreshes only the
 * lease this daemon actually holds; a stale/superseded token refreshes nothing.
 * `health` is optional advisory telemetry.
 */
export const HeartbeatSchema = z.object({
	type: z.literal('heartbeat'),
	fencingToken: z.number().int().positive(),
	health: WorkerHealthSchema.optional(),
});
export type Heartbeat = z.infer<typeof HeartbeatSchema>;

/** Cloud→worker acknowledgement that a heartbeat refreshed the live lease. */
export const HeartbeatAckSchema = z.object({
	type: z.literal('heartbeat-ack'),
});
export type HeartbeatAck = z.infer<typeof HeartbeatAckSchema>;

/**
 * Cloud→worker control frame telling the daemon its session is over — sent just
 * before the socket closes when a heartbeat cannot refresh the lease (it was
 * lost, expired, or superseded by a newer daemon). `reason` is human-readable
 * for the daemon's log; it never carries the credential.
 */
export const DisconnectSchema = z.object({
	type: z.literal('disconnect'),
	reason: z.string(),
});
export type Disconnect = z.infer<typeof DisconnectSchema>;

/**
 * The transport's serialization view of a PM `WorkItem` (`../pm/types.ts`) — the
 * fields a planning/implementation phase reads on the worker, as a Zod schema (a
 * `WorkItem` is a plain interface, so it has no schema of its own). Deliberately
 * a tight subset: a field a future phase needs on the worker must be added here
 * too. Nothing on a `WorkItem` is secret, so this drops nothing sensitive.
 */
export const AssignedWorkItemSchema = z.object({
	id: z.string().min(1),
	title: z.string(),
	description: z.string(),
	url: z.string(),
	/**
	 * The card's SCM artifact reference (`WorkItem.taskRef`) the provider resolved —
	 * what SWARM keys the worktree/branch/PR on (ai/ARCHITECTURE.md "Task identity").
	 */
	taskRef: z.string().optional(),
	/**
	 * The repository `taskRef` numbers an artifact in (`WorkItem.taskRepository`), as
	 * `owner/repo`. It travels with `taskRef` because a bare number names nothing on
	 * its own (issue #710) — a frame carrying one without the other would let the
	 * worker read a reference it cannot check. Additive and optional in both
	 * directions, so `TRANSPORT_PROTOCOL_VERSION` is deliberately not bumped: a router
	 * predating the field simply omits it, exactly as `TaskAssignmentSchema.repository`
	 * does (issue #683).
	 */
	taskRepository: z.string().optional(),
	/**
	 * The card's display key (`WorkItem.key`, issue #1287) — a Jira issue key, a
	 * Linear identifier — which names the card in the pull request's work-item line.
	 * Additive and optional like `taskRepository`, so the protocol version is not
	 * bumped: a router predating it omits it and the worker falls back to the title.
	 */
	key: z.string().optional(),
	status: z.string().optional(),
	statusId: z.string().optional(),
	/** The canonical pipeline status key (`WorkItem.statusKey`) the provider resolved. */
	statusKey: z.string().optional(),
	labels: z.array(z.object({ id: z.string(), name: z.string(), color: z.string().optional() })),
	assignees: z.array(
		z.object({
			handle: z.string(),
			displayName: z.string().optional(),
			providerId: z.string().optional(),
		}),
	),
});
export type AssignedWorkItem = z.infer<typeof AssignedWorkItemSchema>;

/**
 * Cloud→worker frame assigning one pipeline phase to a connected worker. It
 * carries everything the worker's phase runner needs to execute and settle the
 * dispatch idempotently: the work-item payload (or PR coordinates, per phase),
 * the already-resolved target branch, the already-composed system prompt, the
 * routing `target`, and the NON-SECRET project-config slice — never a persona
 * token or a credential reference.
 *
 * The secret boundary is enforced by the builder (`./assignment.ts`), which
 * derives `projectConfig` from the full config itself; this schema simply types
 * the wire shape. `targetBranch` and `systemPrompt` arrive already computed (the
 * control plane composes them — phase 4), so this frame is a pure data carrier.
 */
export const TaskAssignmentSchema = z.object({
	type: z.literal('task-assignment'),
	protocolVersion: z.number().int(),
	dispatchId: z.string().uuid(),
	runId: z.string().uuid().optional(),
	phase: TaskPhaseSchema,
	taskId: z.string().min(1),
	projectConfig: NonSecretProjectConfigSchema,
	targetBranch: z.string().min(1),
	systemPrompt: z.string().min(1),
	customPrompt: z.string().optional(),
	target: AgentTargetSchema,
	timeoutMs: z.number().int().positive().optional(),
	// Session threading / resume: the run's whole recovery intent, spread from the
	// single declaration the job payload also spreads (`RecoveryIntentSchema`,
	// `../queue/jobs.ts`) rather than restated member by member — which is how
	// `recoveryMode` went missing here and left every Tier 2 continuation to
	// silently start over (issue #591). Additive in both directions, so
	// `TRANSPORT_PROTOCOL_VERSION` is deliberately not bumped: an older worker
	// ignores a member it does not know, and an older router simply omits it.
	...RecoveryIntentSchema.shape,
	// Declared *after* the spread, so this looser type deliberately overrides the
	// intent's `.uuid()` — keep it below `...RecoveryIntentSchema.shape`, since
	// reordering silently reinstates the stricter one. The looseness protects the
	// **receiving** end only: the sender already validated this value through
	// `recoveryIntentFromJob`'s `.parse` (`../queue/jobs.ts`), so a non-UUID never
	// leaves the control plane. What it buys is that a worker does not reject an
	// otherwise-valid assignment over the shape of a value whose only use is to be
	// handed to a CLI as a resume id.
	agentSessionId: z.string().optional(),
	// Phase-specific inputs — mirror `TriggerResult` (`src/triggers/types.ts`):
	// planning/implementation carry `workItem`; the PR phases carry the PR
	// coordinates, with `reviewId` only for respond-to-review and
	// `baseBranch`/`baseSha` only for resolve-conflicts.
	workItem: AssignedWorkItemSchema.optional(),
	prNumber: z.string().optional(),
	prBranch: z.string().optional(),
	headSha: z.string().optional(),
	reviewId: z.string().optional(),
	/**
	 * respond-to-review only: the board card the PR's task was dispatched from,
	 * resolved control-plane side from the durable `runs.work_item_id` link (issue
	 * #498) so the worker needs no database to report board status (ADR-003 §2).
	 * Absent when nothing links the task to a card.
	 */
	boardItemId: z.string().optional(),
	/**
	 * The repository this run acts on, resolved control-plane side from the same
	 * source the run row's `repository` column was written from (issue #683) — the
	 * worker cannot read that row itself (ADR-003 §2), so the value travels here,
	 * exactly like `boardItemId`. Review keys its verdict ledger on it (issue
	 * #692). Additive in both directions, so `TRANSPORT_PROTOCOL_VERSION` is
	 * deliberately not bumped: an older worker ignores it, and an older router
	 * omits it, in which case the executor falls back to the reconstructed
	 * project's repo — the same string, because the dispatcher scoped the project it
	 * sent to this very repository (issue #699), not because a project holds only
	 * one (issue #685).
	 */
	repository: z.string().optional(),
	baseBranch: z.string().optional(),
	baseSha: z.string().optional(),
	/**
	 * resolve-conflicts only: run the phase as merge automation's worker-side
	 * branch update (issue #1117) — merge the base with no agent and report what it
	 * produced on the result frame's `mergeCatchUp` — rather than as a conflict
	 * resolution. Optional and additive in both directions, so
	 * `TRANSPORT_PROTOCOL_VERSION` is deliberately not bumped: an older router never
	 * sets it, and an older worker ignores it and runs an ordinary resolution, which
	 * reports no `mergeCatchUp` and leaves the waiting merge dispatch to its own
	 * bounded wait.
	 */
	catchUpOnly: z.boolean().optional(),
	/**
	 * implementation only: the task branch an earlier run already decided for this
	 * task (issue #1241), resolved control-plane side from the run record the worker
	 * cannot read — reused verbatim, never re-rendered from the branch name pattern.
	 * Additive in both directions, so `TRANSPORT_PROTOCOL_VERSION` is deliberately not
	 * bumped: an older router omits it and the phase decides the name as a first
	 * attempt does; an older worker ignores it and names the branch as it always did.
	 */
	taskBranch: z.string().min(1).optional(),
	/**
	 * implementation, respond-to-review and respond-to-ci: the commit subject
	 * Implementation decided for this task (issue #1242), resolved control-plane side
	 * from the run record the worker cannot read. Implementation reuses it rather than
	 * rendering the repository's pattern again; a respond phase commits its fix with it.
	 * Additive in both directions like {@link taskBranch}, so the protocol version is
	 * not bumped: without it each phase falls back to deciding a subject itself.
	 */
	commitSubject: z.string().min(1).optional(),
	/**
	 * implementation only: the pull request an earlier Implementation run of this task
	 * delivered (issue #1334), resolved control-plane side from the run record. The
	 * phase starts afresh from the base when it is no longer open. Additive in both
	 * directions like {@link taskBranch}, so the protocol version is not bumped: without
	 * it the phase resumes the task branch as it always did.
	 */
	deliveredPullRequestUrl: z.string().min(1).optional(),
	/**
	 * planning / implementation: the blockers this dispatch's previous attempt deferred
	 * on (issue #1508) — the job payload's `dependencyBlockers`, which the worker has
	 * no queue to read. A dependency re-check that cannot read the item's blockers
	 * stays held on these instead of proceeding (`findGatingBlockers`). Additive in
	 * both directions like {@link taskBranch}, so the protocol version is not bumped:
	 * an older router omits it and a failed re-check proceeds as it always did; an
	 * older worker ignores it.
	 */
	heldOnDependencies: z.array(z.object({ reference: z.string(), url: z.string() })).optional(),
	/**
	 * The **worker operator's own** SCM credential for the provider this project runs
	 * on, resolved control-plane side per `(worker, project.scm)` from the durable
	 * store (issue #765) — the identity the phase's commits, push, pull request and
	 * implementer-side comments are authored as.
	 *
	 * This is the one secret the frame deliberately carries, and it is *not* a hole in
	 * the project secret boundary `./assignment.ts` enforces: it belongs to the worker
	 * receiving it, not to the project, so it crosses no tenancy line. The worker is
	 * DB-free by design (ADR-003 §2) and must hold it to push at all; it travels over
	 * TLS on a socket already authenticated by that worker's own
	 * `SWARM_WORKER_CREDENTIAL`. The project's own credentials — the reviewer PAT, the
	 * PM credential — still never reach a worker.
	 *
	 * Optional on the wire despite being required to run, and `TRANSPORT_PROTOCOL_VERSION`
	 * deliberately not bumped, on the same reasoning as `repository` and `boardItemId`
	 * above: a bump rejects every frame from a mismatched daemon rather than only the
	 * affected ones. An older router omits it and the worker settles the assignment
	 * `failed` with an explicit reason; an older worker ignores it and keeps reading its
	 * own `.env`. The rollout order that follows is in `docs/onboarding-worker.md`.
	 */
	operatorCredential: z.string().min(1).optional(),
	/**
	 * resolve-problem only (issue #1395): the SWARM operator MCP endpoint and the
	 * **run-bound** scoped agent token the control plane minted for this run
	 * (`mintRunBoundAgentToken`, `../identity/agent-access-token-service.ts`).
	 *
	 * This is the one per-run credential that reaches a worker, and it is carried
	 * only for this phase, because the phase's whole job is to call SWARM's own
	 * recovery tools and the agent runs on the worker. It is safe to carry for the
	 * same reasons a session cookie is not: it is short-lived (the phase timeout
	 * plus ten minutes), bound to this one run and its project, capped in how many
	 * real writes it may make, recovery-only (it opens `/operator/mcp` and nothing
	 * else), and revoked the moment the run settles. It never reaches argv or a log
	 * on the worker (`../harness/agent-cli.ts` hands it to the CLI through a 0600
	 * file or a child-only env var).
	 *
	 * `url` is absent when the control plane has no public base URL configured; the
	 * worker then addresses the endpoint on its own `SWARM_CONTROL_PLANE_URL`, which
	 * by construction reaches the same control plane. Optional and additive, so the
	 * protocol version is not bumped: an older worker does not run this phase at all
	 * (it is not in its declared `supportedPhases`).
	 */
	swarmMcp: z
		.object({
			url: z.string().url().optional(),
			token: z.string().min(1),
		})
		.optional(),
});
export type TaskAssignment = z.infer<typeof TaskAssignmentSchema>;

/**
 * Cloud→worker control frame asking the daemon to abort one in-flight
 * {@link TaskAssignmentSchema} — the transport half of the dashboard's Terminate
 * action (issue #166). The control plane records the durable cancellation marker
 * and publishes it (`../queue/cancellation.ts`); the dispatcher turns that
 * notification into this frame, addressed to the worker it actually pushed the
 * dispatch to (`../router/dispatch-cancellation.ts`). The worker aborts the
 * matching run's `AbortSignal` — the same SIGTERM→SIGKILL path shutdown uses —
 * and settles the dispatch terminal-`failed` with `cancelled: true`, never
 * `deferred`, which would re-run the very phase the user killed.
 *
 * Keyed on `dispatchId`, which is what a worker indexes its in-flight assignments
 * by (`./assignment-execution.ts`); `runId` rides along for correlation and the
 * daemon's log. `reason` is human-readable for that log, exactly as
 * {@link DisconnectSchema}'s is, and never becomes the run's terminal message —
 * the control plane owns that wording (`RUN_CANCELLED_MESSAGE`).
 *
 * **Since issue #724 the frame is a question the worker answers, not only an
 * abort**, which is why it names the phase and task it is cancelling. A cancel for
 * a dispatch that is *not* executing on the receiving worker is answered with a
 * terminal {@link TaskExecutionResultSchema} (`failed` + `cancelled: true`), and
 * that frame requires `phase`/`taskId` — which a cancel had no way to supply. They
 * are filled by the pushing side, which recorded both when it registered the result
 * wait (`../router/dispatch-results.ts`).
 *
 * Additive, so `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped: a
 * daemon that predates the frame does not recognise it, and an unrecognised
 * control frame is a logged no-op there rather than a closed socket
 * (`./worker-client.ts`). A version skew therefore costs only the promptness this
 * frame buys — the durable marker still settles the run — whereas a bump would
 * reject every frame from an already-deployed worker. The two fields are additive
 * on the same terms and so are **optional**, in both directions: an older control
 * plane omits them and the worker keeps its log-only behaviour rather than sending
 * a malformed result, and an older worker ignores fields it does not read.
 *
 * **`preserveCheckout` asks the worker to keep the stopped phase's checkout (issue
 * #1139).** The router sets it only when it stops a transport-lost orphan whose
 * attempt was pinned to this machine's preserved checkout
 * (`../router/transport-loss-reaper.ts`): the retry taking over is pinned to the
 * same checkout, so removing it in the aborted phase's cleanup would block that
 * retry terminally. The worker preserves it exactly as a deferral does — a
 * host-local pin for the run, lease released — and still answers with the same
 * cancelled terminal frame. Optional on the same terms as `phase`/`taskId`: an
 * older worker ignores it and removes the checkout as before.
 */
export const TaskCancelSchema = z.object({
	type: z.literal('task-cancel'),
	dispatchId: z.string().uuid(),
	runId: z.string().uuid().optional(),
	reason: z.string().optional(),
	phase: TaskPhaseSchema.optional(),
	taskId: z.string().min(1).optional(),
	preserveCheckout: z.boolean().optional(),
});
export type TaskCancel = z.infer<typeof TaskCancelSchema>;

/**
 * Cloud→worker control frame asking a machine to move its SWARM **install root**
 * to a build and restart into it (issue #933). The transport half of
 * `workers.requestUpdate` (`../api/routers/workers.ts`), which records the request
 * on the worker row and publishes it; the router turns that notification into this
 * push, addressed to the worker the operator named
 * (`../router/worker-update-dispatch.ts`).
 *
 * **The frame carries a target ref and nothing else that could act.** No command,
 * no script, no URL, no path, no git option — `target` is
 * {@link WorkerUpdateTargetSchema} (`../lib/build-identity.ts`), the *shared*
 * definition rather than a re-declaration, so the grammar that makes it data
 * instead of an instruction is the same one the daemon re-validates against before
 * it runs anything (`../worker/self-update.ts`). A code-distribution channel is
 * exactly the wrong place for the wire to widen quietly, which is why this schema
 * imports rather than restates, the move `build` and `repository` already make.
 *
 * `requestId` is what the report comes back on
 * ({@link ReportWorkerUpdateDeliveryRequestSchema}): the row keeps it while the
 * request is outstanding, so a report for a *superseded* request — an operator
 * re-targeted the machine while the first push was in flight — is recorded as
 * history rather than mistaken for the answer to the request now pending. It is
 * also how the daemon recognises the re-push it gets on reconnect as the request it
 * is already working on.
 *
 * Additive, so `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped, on
 * {@link TaskCancelSchema}'s exact reasoning: a daemon that predates the frame does
 * not recognise it, and an unrecognised control frame is a logged no-op there
 * rather than a closed socket (`./worker-client.ts`). A version skew therefore
 * costs only this feature — the machine keeps taking work on the build it has —
 * whereas a bump would reject every frame from an already-deployed worker.
 */
export const WorkerUpdateSchema = z.object({
	type: z.literal('worker-update'),
	requestId: z.string().uuid(),
	target: WorkerUpdateTargetSchema,
});
export type WorkerUpdate = z.infer<typeof WorkerUpdateSchema>;

/**
 * One project a {@link WorktreeSweepSchema} asks about: the checkouts under
 * `worktreeRoot` that have gone untouched for `abandonedAfterDays` days.
 *
 * `worktreeRoot` is the project's own *relative* root (`ProjectConfig.worktreeRoot`,
 * `.swarm-workspaces` by default) — never an absolute path from the control plane.
 * The machine resolves it against its **own** `SWARM_WORKER_REPO_ROOT`, which is
 * host-local and never travels, so nothing on the wire can point a sweep at a
 * directory the daemon does not already own. That is the same boundary
 * `TaskAssignment` holds for `repoRoot`.
 */
export const WorktreeSweepProjectSchema = z.object({
	projectId: z.string().min(1),
	worktreeRoot: z.string().min(1),
	abandonedAfterDays: z.number().int().positive(),
	/**
	 * The project's per-repository `worktreeCleanupCommand`s (issue #1484), one entry
	 * per repository that declares one — omitted when none does. Keyed by repository
	 * because the frame sweeps every checkout root the machine holds: the machine runs
	 * an entry's command only under the root an assignment for that repository would
	 * use (`selectCheckout`, `./worker-checkouts.ts`), never another repository's
	 * script in the wrong tree. The command is already a worker-safe key
	 * (`../config/worker-config.ts`), so carrying it widens nothing a daemon may hold.
	 * Optional and additive: an older daemon strips it and sweeps as before.
	 */
	worktreeCleanupCommands: z
		.array(z.object({ repository: z.string().min(1), command: z.string().min(1) }))
		.optional(),
});
export type WorktreeSweepProject = z.infer<typeof WorktreeSweepProjectSchema>;

/**
 * Cloud→worker control frame asking a machine to sweep its **own** abandoned
 * `task-<id>` checkouts (issue #955). The transport half of
 * `workers.requestWorktreeSweep` (`../api/routers/workers.ts`), which records the
 * request on the worker row and publishes it; the router turns that notification
 * into this push (`../router/worktree-sweep-dispatch.ts`).
 *
 * **The frame carries no path that could act.** Per project it names an id, the
 * project's relative `worktreeRoot`, and an age in days — the machine's own
 * checkout roots supply the rest, and the mechanism it drives removes only a
 * direct `task-<id>` child of one of them (`../worktree/abandoned.ts`). Each
 * project is swept under **every** root the machine holds, since the frame names no
 * repository to narrow that by (issue #1058). `projects`
 * is non-empty because a frame naming nothing asks for nothing: a machine with no
 * approved enrollment is logged and left alone rather than pushed an empty one.
 *
 * **No draining precondition, unlike {@link WorkerUpdateSchema}.** An update
 * replaces the code under a running daemon and so needs a drained machine; a sweep
 * disturbs no in-flight run, because a checkout a phase still holds reads as leased
 * and is skipped by construction — the daemon's own in-flight set is the liveness
 * answer. Requiring a drain would also make phase 3's unattended weekly sweep
 * impossible.
 *
 * `requestId` is what the report comes back on
 * ({@link ReportWorktreeSweepDeliveryRequestSchema}): the row keeps it while the
 * request is outstanding, so a report for a *superseded* request is recorded as
 * history rather than mistaken for the answer to the one now pending. It is also
 * how the daemon recognises the re-push it gets on reconnect as a request it has
 * already handled.
 *
 * Additive, so `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped, on
 * {@link TaskCancelSchema}'s and {@link WorkerUpdateSchema}'s exact reasoning: an
 * unrecognised control frame is a logged no-op on an older daemon
 * (`./worker-client.ts`), where a bump would reject every frame from every
 * already-deployed worker.
 */
export const WorktreeSweepSchema = z.object({
	type: z.literal('worktree-sweep'),
	requestId: z.string().uuid(),
	projects: z.array(WorktreeSweepProjectSchema).nonempty(),
});
export type WorktreeSweep = z.infer<typeof WorktreeSweepSchema>;

/**
 * Cloud→worker control frame asking a machine to discard the checkout it still holds
 * for a run that was **reset away from it** (issue #1402). Reset & restart abandons a
 * preserved worker and the restart may run elsewhere, so the `'discard'` intent on the
 * replacement dispatch never reaches this machine; the reset records a
 * `checkout_discards` row instead and the router pushes this frame now or on the
 * machine's next connection (`../router/checkout-discard-dispatch.ts`).
 *
 * Like {@link WorktreeSweepSchema} it carries **no host path**: the machine picks its
 * own checkout root for `repository` and resolves the relative `worktreeRoot` under
 * it. It discards only a checkout whose pin or lease names `runId` and that no live
 * phase holds (`./checkout-discard.ts`), so a newer run's checkout is never touched.
 *
 * `requestId` is the row's id, which the report settles. Additive, so
 * `TRANSPORT_PROTOCOL_VERSION` is not bumped, on the same terms as the sweep frame:
 * an older daemon logs and ignores it, and the request stays pending.
 */
export const CheckoutDiscardSchema = z.object({
	type: z.literal('checkout-discard'),
	requestId: z.string().uuid(),
	runId: z.string().uuid(),
	projectId: z.string().min(1),
	repository: z.string().min(1),
	taskId: z.string().min(1),
	worktreeRoot: z.string().min(1),
	/**
	 * `repository`'s declared `worktreeCleanupCommand` (issue #1484), run in the
	 * checkout before it is removed so a crashed run's outside resources go with it.
	 * Omitted when the repository declares none. Worker-safe already, and additive: an
	 * older daemon strips it and discards as before.
	 */
	worktreeCleanupCommand: z.string().min(1).optional(),
});
export type CheckoutDiscard = z.infer<typeof CheckoutDiscardSchema>;

/**
 * What became of a {@link CheckoutDiscardSchema} request:
 *
 * - `discarded` — the run's checkout was removed;
 * - `absent` — there was no checkout for the task under that root;
 * - `retained` — a checkout exists but is not provably the reset run's, or a live
 *   phase holds it, so it was kept (the report's `detail` says which);
 * - `failed` — the removal itself threw;
 * - `superseded` — decided control-plane side: the run was preserved on this machine
 *   again after the reset, so the checkout there is the newer attempt's.
 */
export const CheckoutDiscardOutcomeSchema = z.enum([
	'discarded',
	'absent',
	'retained',
	'failed',
	'superseded',
]);
export type CheckoutDiscardOutcome = z.infer<typeof CheckoutDiscardOutcomeSchema>;

/**
 * One captured agent-output line, the transport mirror of a `run_output_events`
 * row (`../worker/live-output.ts`): the `stream` it came from, its `content`
 * (newline-terminated, as the batcher stores it), and the ISO-8601 instant it
 * was emitted. Carried in batches by {@link StreamLogSchema}.
 */
export const StreamLogLineSchema = z.object({
	stream: z.enum(['stdout', 'stderr']),
	content: z.string(),
	emittedAt: z.string().min(1),
});
export type StreamLogLine = z.infer<typeof StreamLogLineSchema>;

/**
 * Worker→cloud frame carrying a batch of live output lines for an in-flight
 * assignment so the control plane can persist them to the run's output stream
 * exactly as the in-process worker's live-output batcher does. Lines are batched
 * (never one frame per line) to bound socket chatter, mirroring
 * `../worker/live-output.ts`'s `BATCH_MS`/`BATCH_SIZE` window.
 */
export const StreamLogSchema = z.object({
	type: z.literal('stream-log'),
	dispatchId: z.string().uuid(),
	runId: z.string().uuid().optional(),
	lines: z.array(StreamLogLineSchema).nonempty(),
});
export type StreamLog = z.infer<typeof StreamLogSchema>;

/**
 * A still-open prerequisite as it crosses the transport — the provider-neutral
 * `WorkItemBlocker` shape (`../pm/types.ts`). Shared by the two frames that carry
 * blockers: the `POST /worker/delivery/pm/blockers` response the dependency gate
 * reads ({@link ListBlockersDeliveryResponseSchema}), and the `dependency` deferral
 * a blocked run settles with (issue #438). No provider-specific field crosses the
 * wire (ai/RULES.md §2).
 */
export const WorkItemBlockerFrameSchema = z.object({
	id: z.string().min(1).optional(),
	reference: z.string().min(1),
	// Exactly as permissive as `WorkItemBlocker`, which allows an empty URL (the
	// GitHub adapter's `issue.html_url ?? ''`). A stricter wire schema would throw
	// here, and `findGatingBlockers` swallows a throw as "no blockers" — so tightening
	// this field could silently un-gate the very check this serves.
	url: z.string(),
	title: z.string(),
	open: z.boolean(),
	source: z.enum(['dependency', 'mention']),
});
export type WorkItemBlockerFrame = z.infer<typeof WorkItemBlockerFrameSchema>;

/**
 * Worker→cloud coarse progress marker for an in-flight assignment — the phase
 * lifecycle transitions the control plane surfaces on the board/run while the
 * agent works, distinct from the line-level {@link StreamLogSchema}. `running`
 * is emitted once the phase actually starts; `branch-provisioned` reports the
 * Implementation task-branch checkpoint so a re-pushed assignment can resume on
 * the existing branch (the transport mirror of `implementationBranchProvisioned`).
 *
 * A `branch-provisioned` frame carrying `branch` names the task branch the phase
 * decided (issue #1241) — at provisioning, or again at delivery when the
 * repository's pattern has a part the implementer chooses — which the control
 * plane stores as the run's `taskBranch`. A new optional key rather than a new
 * `state`, on purpose: an older control plane strips the key and still parses the
 * frame, while an unknown state would fail it and close the worker's socket. The
 * same goes for `commitSubject` (issue #1242), which names the commit subject the
 * phase decided at delivery, stored as the run's `commitSubject`.
 */
export const TaskProgressSchema = z.object({
	type: z.literal('task-progress'),
	dispatchId: z.string().uuid(),
	runId: z.string().uuid().optional(),
	phase: TaskPhaseSchema,
	taskId: z.string().min(1),
	state: z.enum(['running', 'branch-provisioned']),
	branch: z.string().min(1).optional(),
	commitSubject: z.string().min(1).optional(),
});
export type TaskProgress = z.infer<typeof TaskProgressSchema>;

/**
 * Worker→cloud acknowledgement that a pushed {@link TaskAssignmentSchema} was
 * received and accepted for execution. `duplicate` is true when this worker is
 * already running the same dispatch (a re-pushed assignment): the worker keeps
 * the in-flight run rather than starting a second, so the control plane can drop
 * the re-push instead of treating the silence as a lost assignment.
 */
export const TaskAssignmentAckSchema = z.object({
	type: z.literal('task-assignment-ack'),
	dispatchId: z.string().uuid(),
	runId: z.string().uuid().optional(),
	duplicate: z.boolean(),
});
export type TaskAssignmentAck = z.infer<typeof TaskAssignmentAckSchema>;

/**
 * A Review run's fold-in declaration, on the wire (issue #953) — one split
 * sibling whose whole scope the reviewed pull request also delivers, with the
 * evidence the reviewer traced for it. Provider-neutral: a card is named by its
 * own URL and human reference, never by a board id or a URL shape shared code
 * would have to parse (ai/RULES.md §2).
 */
export const ReviewAbsorbedFrameSchema = z.object({
	url: z.string().min(1),
	reference: z.string().min(1),
	evidence: z.string().min(1),
});
export type ReviewAbsorbedFrame = z.infer<typeof ReviewAbsorbedFrameSchema>;

/**
 * Worker→cloud terminal frame settling a pushed {@link TaskAssignmentSchema}. It
 * mirrors the fields the in-process `JobOutcome` (`../worker/consumer.ts`) carries
 * so the control plane can settle the dispatch exactly as `processJob` does
 * locally: `succeeded` with the agent exit metadata, `deferred` with the retry
 * hint and resume flags a `phase-deferred` outcome carries, or `failed` with the
 * error (and `cancelled` set for a user termination, so the control plane cancels
 * rather than fails the dispatch). The worker reports the classification and the
 * derived retry delay; the retry-budget accounting stays with the control plane,
 * which owns the dispatch record (phase 4).
 */
export const TaskExecutionResultSchema = z.object({
	type: z.literal('task-execution-result'),
	dispatchId: z.string().uuid(),
	runId: z.string().uuid().optional(),
	status: z.enum(['succeeded', 'deferred', 'failed']),
	phase: TaskPhaseSchema,
	taskId: z.string().min(1),
	// The agent run's exit metadata (mirrors the `phase-succeeded` outcome fields),
	// reported for **every** terminal status whose run actually produced an agent
	// result: `succeeded`, and — since issue #596 — `deferred`/`failed`, which held
	// the same `AgentCliResult` at settle time and used to send none of it, leaving
	// the control plane to invent `exit 1 / 0 ms / not timed out` over (say) a
	// 30-minute wall-clock kill. A failure that ran no agent at all still reports
	// none, and the control plane records "unknown" rather than a placeholder.
	// Optional and additive in both directions — the same reasoning `checkpoint`
	// records below — so `TRANSPORT_PROTOCOL_VERSION` is deliberately *not* bumped:
	// an older worker simply omits them on a non-`succeeded` frame and its run
	// records "unknown" instead of a placeholder.
	exitCode: z.number().int().nullable().optional(),
	signal: z.string().nullable().optional(),
	timedOut: z.boolean().optional(),
	durationMs: z.number().int().nonnegative().optional(),
	// The agent run's token usage, reported alongside the exit metadata above and for
	// the same terminal statuses — dropped entirely between the DB-free worker cutover
	// (issue #462) and its restoration here, which left every transport-settled run's
	// `runs.usage` column null (never fixed up on the in-process path, which reports
	// the real `AgentCliResult` directly and was unaffected). Absent for a frame from a
	// worker that predates it, or whose run produced no usage at all.
	usage: AgentUsageSchema.optional(),
	// `deferred` — the retry hint + resume flags (mirrors `phase-deferred`). Since
	// issue #980 `retryDelayMs` is the **back-compat fallback** rather than the
	// primary reading: the control plane prefers `retryAfter` below and falls back to
	// this duration only for a frame from a worker that predates it.
	retryDelayMs: z.number().int().nonnegative().optional(),
	resumable: z.boolean().optional(),
	resumeDelivery: z.boolean().optional(),
	// `deferred` — the reset the CLI actually reported (issue #980). The worker
	// resolves the real `AgentFailure` and used to send only the delay it derived from
	// it, so the control plane rebuilt a kind-only failure, found no `retryAfter`, and
	// fell back to the 30-minute default — retrying a Claude 5-hour window ~10 times
	// and spending the whole rate-limit retry budget against a limit that had not
	// moved. The absolute instant travels rather than the duration because a duration
	// goes stale in transit, and `resetHint` travels beside it because it is what the
	// deferral log line names to the operator. ISO-8601 in a loose `string`, not
	// `z.string().datetime()`, for the same reason `failureKind` is a bare string: a
	// terminal result frame must never fail to parse — and so lose the whole settle —
	// over one optional field, so the control plane parses it defensively and falls
	// back when it cannot. Optional and additive in both directions, so
	// `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped: an older worker
	// omits both and the control plane falls back to `retryDelayMs`.
	retryAfter: z.string().min(1).optional(),
	resetHint: z.string().min(1).optional(),
	// `deferred` — the CLI's own self-timeout notice (issue #1000). The worker holds
	// the real `AgentFailure`; without this the control plane rebuilds a kind-only
	// `timeout`, sees the frame's `exitCode: 0`, and re-judges as terminal a deferral
	// the worker already classified as resumable — and the operator-facing message
	// loses the cause on the way across. Optional and additive in both directions,
	// the same reasoning `retryAfter`/`resetHint` record above, so
	// `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped: an older worker
	// omits it and behaves exactly as it does today.
	cliSelfTimeout: z.string().min(1).optional(),
	// `deferred` — the Tier 2 checkpoint the stopped run left in its worktree
	// (`docs/CHECKPOINTS.md`, issue #503), parsed by the worker because only the
	// worker's host holds that worktree: the control plane cannot read the file, so it
	// takes the worker's word for it and maps a deferral carrying one onto the
	// `checkpointed` run status. The wire `status` stays `deferred` deliberately — a
	// continuation *is* a deferral whose retry happens to run from a checkpoint, and
	// keeping the status set unchanged means no `TRANSPORT_PROTOCOL_VERSION` bump.
	// Optional and additive in both directions: an older worker simply omits it and its
	// deferrals behave exactly as before.
	checkpoint: CheckpointSchema.optional(),
	// One of the `AgentFailureKind`s, `delivery`, or `dependency` — the last being a
	// wait on an external condition rather than a failure of the run itself. A
	// `failed` + `cancelled` frame may carry `delivery` when the stopped phase had
	// already begun delivering (issue #1053); the control plane reads it only to keep
	// a Review's review-dispatch claim — it is still a cancellation, never a deferral.
	failureKind: z.string().optional(),
	// `failed` — why the recovery gate refused to adopt this run's preserved checkout
	// (a `BlockedRecoveryReason`, `../worktree/reclaim.ts`). The worker is the only side
	// that can see that checkout, and without this the control plane rebuilt every
	// terminal failure as a plain error and wrote `recovery: null` — the one write that
	// erases `runs.recovery.preservedWorkerId`, so the next "Retry now" was dispatched to
	// a machine that never held the checkout (issue #952). A plain string rather than an
	// enum, for the same reason `failureKind` above is one: a terminal result frame must
	// never fail to parse, so a worker that learns a new reason before this control plane
	// does must not lose its whole settle over it. Optional and additive in both
	// directions, so `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped.
	blockedReason: z.string().min(1).optional(),
	// `deferred` with `failureKind: 'dependency'` — the still-**open** prerequisites
	// gating the run (issue #438). The control plane rebuilds a
	// `DependencyBlockedError` from these, so its bounded token-free recheck
	// (`deferDependencyBlock`, `../worker/consumer.ts`) applies unchanged and its
	// log/board message names the prerequisites instead of a generic reason.
	blockers: z.array(WorkItemBlockerFrameSchema).optional(),
	// `deferred`/`failed` — the human-readable originating reason.
	reason: z.string().optional(),
	// `failed` — the terminal error and whether it was a user termination.
	error: z.string().optional(),
	cancelled: z.boolean().optional(),
	// `succeeded` — the terminal PM/verdict context the control plane settles on
	// (issue #407, split delivery). A PM-driven phase (planning/implementation)
	// reports the status it auto-advanced the item to so the control plane can
	// self-enqueue the next phase (`selfEnqueueNextPhase`, `../worker/consumer.ts`)
	// instead of waiting on the dropped persona-authored webhook. A Review run
	// reports its `verdict` (which gates merge automation) plus the safety-cap slot
	// and automation outcome persisted on its run row. These mirror the
	// `PhaseRunResult` fields the in-process path reads; the literals track
	// `PM_STATUS_KEYS` (`../pm/pipeline.ts`) and `REVIEW_VERDICTS` /
	// `REVIEW_AUTOMATION_OUTCOMES` (`../pipeline/review.ts`).
	movedTo: z.enum(['backlog', 'planning', 'todo', 'inProgress', 'inReview', 'done']).optional(),
	// `succeeded` — the *other* board items the phase moved to `movedTo`: the split
	// children a Planning run's `autoAdvance` took along with the source task (issue
	// #911). The control plane self-enqueues the next phase for each, because a
	// SWARM-authored board move is dropped by loop prevention and no webhook for it
	// ever arrives. Mirrors `PhaseRunResult.advancedItemIds`. Optional and additive in
	// both directions, so `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped:
	// an older worker simply omits it and its splits behave exactly as they do today.
	advancedItemIds: z.array(z.string().min(1)).optional(),
	// `comment` is retired (issue #470) but stays accepted here: this is a terminal
	// result frame, so rejecting it would fail the whole settle — losing the run's
	// outcome — over one optional telemetry field an older worker might still send.
	// `../router/dispatcher.ts` drops it when adapting the frame, and
	// `../router/worker-delivery.ts` rejects any attempt to *submit* it. Narrowing
	// this enum instead would need a `TRANSPORT_PROTOCOL_VERSION` bump, which
	// rejects every frame from that worker rather than just this field.
	verdict: z.enum(['approve', 'request-changes', 'comment']).optional(),
	reviewOrdinal: z.number().int().positive().optional(),
	reviewAutomationOutcome: z.enum(['manual-intervention-required']).optional(),
	// `succeeded` — the pull request this run *produced*, reported so the control
	// plane can record the worker→PR attribution a DB-free worker cannot write
	// itself (ADR-004 §4, issue #398). Only a PR-producing phase (Implementation)
	// sends it. Validated as a non-empty string rather than a URL: a terminal
	// result frame must never fail to parse — and so lose the whole settle — over
	// an attribution nicety. Optional and additive in both directions, so it needs
	// no `TRANSPORT_PROTOCOL_VERSION` bump: an older worker simply omits it.
	prUrl: z.string().min(1).optional(),
	// `succeeded` — the outcome a Respond-to-CI run reported (issue #841). Only that
	// phase sends one, and only `no-fix` does anything: the control plane schedules
	// one synthetic recovery dispatch that hands the pull request back to Review
	// (`scheduleCiNoFixRecovery`, `../dispatch/ci-no-fix-recovery.ts`), which a
	// DB-free worker cannot enqueue itself. Mirrors the `PhaseRunResult.ciOutcome`
	// field the in-process path reads; the literals track `RespondCiOutcome`
	// (`../pipeline/respond-to-ci.ts`). Optional and additive in both directions, so
	// `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped: an older worker
	// simply omits it and its `no-fix` runs behave exactly as they do today.
	ciOutcome: z.enum(['fixed', 'no-fix']).optional(),
	// `succeeded` — what a Respond-to-CI `no-fix` run found (issue #1488): its
	// attributed cause, the failing tests and its explanation, keyed on the head. The
	// control plane records it as `runs.ci_diagnosis`, which a DB-free worker cannot
	// write. Mirrors `PhaseRunResult.ciDiagnosis`; the worker bounds the summary's
	// length, the number of failing tests and each test name's length before sending
	// it (`headSha` is the dispatched head, not agent text). Optional and additive in
	// both directions, so `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped.
	ciDiagnosis: CiDiagnosisSchema.optional(),
	// `succeeded` — a Review run's fold-in declaration (issue #953): the split
	// siblings whose whole scope the reviewer traced through this pull request's
	// diff. The control plane records it on the run row, where a merge later reads
	// it; nothing else acts on it. Mirrors `PhaseRunResult.absorbed`, and the frame
	// shape is declared here rather than imported from `../scm/delivery.js` for the
	// same reason `WorkItemBlockerFrameSchema` is — this is the wire shape, not the
	// hand-off's. Optional and additive in both directions, so
	// `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped: an older worker
	// simply omits it and the control plane records nothing, exactly as today.
	absorbed: z.array(ReviewAbsorbedFrameSchema).optional(),
	// `succeeded` — what a Resolve-conflicts catch-up pass produced (issue #1117):
	// merge automation's worker-side branch update, which the control plane hands
	// back to the waiting merge dispatch (`adoptWorkerBranchUpdate`,
	// `../worker/merge-automation.ts`). Only a `catchUpOnly` run sends it. Declared
	// here rather than imported, for the same reason `ReviewAbsorbedFrameSchema` is.
	// Optional and additive in both directions, so `TRANSPORT_PROTOCOL_VERSION` is
	// deliberately **not** bumped.
	mergeCatchUp: z
		.discriminatedUnion('status', [
			z.object({ status: z.literal('updated'), headSha: z.string().min(1) }),
			z.object({ status: z.literal('up-to-date') }),
			z.object({ status: z.literal('head-moved'), message: z.string() }),
			z.object({ status: z.literal('conflict'), message: z.string() }),
		])
		.optional(),
	// `succeeded` — the report a Resolve problem run's agent handed back (issue
	// #1395): whether it got the pipeline moving, the bug report it filed and every
	// real write it made. The control plane — the side with the database — checks it
	// against the bug report and settles the run on it (`../dispatch/resolve-problem.ts`).
	// Declared here rather than imported, like `mergeCatchUp`. Optional and additive.
	resolveProblem: z
		.object({
			// `already-resolved` (issue #1441): the failure was already fixed outside SWARM.
			// `handed-off` (issue #1462): diagnosed, and only a person can act.
			outcome: z.enum(['resolved', 'already-resolved', 'handed-off', 'unresolved']),
			bugReportId: z.string().min(1),
			actions: z.array(z.object({ tool: z.string(), target: z.string(), result: z.string() })),
			summary: z.string(),
		})
		.optional(),
});
export type TaskExecutionResult = z.infer<typeof TaskExecutionResultSchema>;

/**
 * Every worker→cloud stream frame, discriminated on `type`: the `heartbeat` that
 * keeps the session lease live (ADR-003 §1) plus the split-delivery back-channel
 * frames (ADR-003 §2) — the assignment ack, batched live output, coarse
 * progress, and the terminal execution result — the worker sends while running a
 * pushed {@link TaskAssignmentSchema}.
 */
export const WorkerStreamMessageSchema = z.discriminatedUnion('type', [
	HeartbeatSchema,
	TaskAssignmentAckSchema,
	StreamLogSchema,
	TaskProgressSchema,
	TaskExecutionResultSchema,
]);
export type WorkerStreamMessage = z.infer<typeof WorkerStreamMessageSchema>;

/**
 * Every cloud→worker stream frame, discriminated on `type`: the lease-liveness
 * control frames plus `TaskAssignment` (PROJECT.md §3), which the control-plane
 * dispatcher pushes to a selected connected worker (ADR-003 §2, issue #407), and
 * the `TaskCancel` that stops one it already pushed. The back-channel frames they
 * pair with — `TaskExecutionResult`/`StreamLog`/`TaskProgress`/`TaskAssignmentAck`
 * on the worker→cloud union above — settle the dispatch on the control plane.
 *
 * `WorkerUpdate` is the one member that concerns no dispatch at all (issue #933):
 * it asks the *machine* to move to a build. Its answer takes an HTTP delivery
 * route rather than a member of the worker→cloud union above — see
 * {@link ReportWorkerUpdateDeliveryRequestSchema} for why. `WorktreeSweep` (issue
 * #955) is the second of that kind — it asks the machine about its own checkouts
 * — and its answer takes a route for the same reason.
 */
export const ControlPlaneMessageSchema = z.discriminatedUnion('type', [
	HeartbeatAckSchema,
	DisconnectSchema,
	TaskAssignmentSchema,
	TaskCancelSchema,
	WorkerUpdateSchema,
	WorktreeSweepSchema,
	CheckoutDiscardSchema,
]);
export type ControlPlaneMessage = z.infer<typeof ControlPlaneMessageSchema>;

/**
 * The repository a **run-scoped** delivery request is for (issue #1055) — `owner/repo`,
 * exactly as the assignment's scoped `projectConfig.repo` names it. Carried by the
 * review, PR-comment, follow-up-Review and three review-ledger frames, so the server
 * acts on the run's own repository rather than the project's default (first) entry,
 * and refuses one the project does not own.
 *
 * Optional only so a worker predating #1055 still parses and is answered with a
 * legible "upgrade the worker" refusal on a multi-repository project, rather than a
 * schema-level 400 — the same no-protocol-bump precedent as the `comment` verdict and
 * the `persona` default. On a single-repository project its absence changes nothing.
 */
const RunRepositorySchema = z.string().min(1).optional();

/**
 * The dispatch a **project-scoped** delivery request is made on behalf of (issue
 * #1073): the `dispatchId` of the assignment whose phase is calling. Every delivery
 * call an assignment makes carries it (`./delivery-client.ts`). The server refuses a
 * request naming a dispatch it has already settled because this worker's transport
 * was lost (`../router/worker-delivery.ts`). That reap ends the control plane's wait
 * but not the agent, so a worker that only slept could otherwise finish the phase
 * and write to the board for a run that is recorded as failed.
 *
 * Optional, on the same no-protocol-bump terms as {@link RunRepositorySchema}: a
 * worker predating #1073 sends none and is served exactly as before, and a control
 * plane predating it strips the key. The worker-scoped routes (quota, update and
 * sweep reports) carry none, because they act for a machine rather than for an
 * assignment.
 */
const DeliveryDispatchIdSchema = z.string().uuid().optional();

/**
 * Control-plane SCM metadata delivery frames (ADR-004 §2). The metadata-only
 * SCM delivery calls — submit a review, post a PR comment — move server-side so
 * the per-project reviewer PAT stays on the router and never reaches a worker: a
 * federated worker sends only the verdict + comment body + PR number up the
 * transport, and the router performs the GitHub write under the requested
 * persona's credential (the review still lands as a genuine GitHub review,
 * keeping the `pull_request_review` respond-to-review trigger working —
 * PROJECT.md §5.4).
 *
 * The PR-comment frame names its author persona; the review frame does not,
 * because only the Review phase submits a review and it is always the reviewer.
 *
 * These are **HTTP request/response** frames — carried by the router's
 * `POST /worker/delivery/*` routes exactly as the handshake rides
 * `POST /worker/session` — so they are deliberately *not* added to the WebSocket
 * `WorkerStreamMessageSchema`/`ControlPlaneMessageSchema` unions above (those
 * stay the handshake/heartbeat control stream). The fields carry no GitHub
 * vocabulary (ai/RULES.md §2) so a second SCM provider can reuse the same wire.
 * `protocolVersion` handshakes exactly as the session handshake does: a mismatch
 * is a clean 400 rather than a silent misparse.
 */
export const SubmitReviewDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	repository: RunRepositorySchema,
	prNumber: z.number().int().positive(),
	verdict: z.enum(['approve', 'request-changes', 'comment']),
	body: z.string().min(1),
	deliveryId: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type SubmitReviewDeliveryRequest = z.infer<typeof SubmitReviewDeliveryRequestSchema>;

/** `POST /worker/delivery/review` success body — the created review's id. */
export const SubmitReviewDeliveryResponseSchema = z.object({
	reviewId: z.number().int().positive(),
});
export type SubmitReviewDeliveryResponse = z.infer<typeof SubmitReviewDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/pr-comment` request body — a top-level PR comment.
 *
 * `persona` names who authors the comment, because only the requesting phase
 * knows whose reply it is: a Review comments as the `reviewer`, while a
 * Respond-to-review reply is the `implementer` answering that review. A server
 * left to infer it defaulted to the reviewer, so the reviewer answered its own
 * review (issue #444). Defaulting the field to `reviewer` keeps a client that
 * sends no persona on its previous behaviour, so the frame stays
 * wire-compatible without a protocol bump. Provider-neutral like every other
 * field here: the two persona names, no GitHub type imported into the protocol.
 */
export const PostCommentDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	repository: RunRepositorySchema,
	prNumber: z.number().int().positive(),
	body: z.string().min(1),
	deliveryId: z.string().min(1),
	persona: z.enum(['reviewer', 'implementer']).default('reviewer'),
	protocolVersion: z.number().int(),
});
export type PostCommentDeliveryRequest = z.infer<typeof PostCommentDeliveryRequestSchema>;

/** The persona a delivery request names as the author of its write. */
export type DeliveryPersona = PostCommentDeliveryRequest['persona'];

/** `POST /worker/delivery/pr-comment` success body — the created comment's id. */
export const PostCommentDeliveryResponseSchema = z.object({
	commentId: z.number().int().positive(),
});
export type PostCommentDeliveryResponse = z.infer<typeof PostCommentDeliveryResponseSchema>;

/**
 * Control-plane PM metadata delivery frames (ADR-004 §2, the independent Phase
 * 2/2 half of the SCM frames above). The metadata-only PM board writes — move a
 * card to a canonical pipeline status, add a comment on the item's backing
 * Issue/PR — move server-side so the **per-project PM credential** stays on the
 * router and never reaches a worker: a federated worker sends only the canonical
 * status key / comment body up the transport, and the router performs the board
 * write under that credential (`../router/worker-delivery.ts`).
 *
 * Same shape and contract as the SCM delivery frames — HTTP request/response
 * carried by the router's `POST /worker/delivery/pm/*` routes (deliberately
 * *not* part of the WebSocket `WorkerStreamMessageSchema`/`ControlPlaneMessageSchema`
 * unions), `protocolVersion`-handshaked so a mismatch is a clean 400. The fields
 * carry no GitHub vocabulary (ai/RULES.md §2): `status` is a canonical
 * `PmStatusKey` (`../pm/pipeline.ts`), never a board option ID — the adapter
 * resolves it to an option ID server-side — so a second PM provider reuses the
 * same wire. Only metadata crosses; the repository tree never does.
 */
export const MoveWorkItemDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	itemId: z.string().min(1),
	/** Canonical SWARM pipeline status key (`PmStatusKey`), never a board option ID. */
	status: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type MoveWorkItemDeliveryRequest = z.infer<typeof MoveWorkItemDeliveryRequestSchema>;

/** `POST /worker/delivery/pm/move` success body — a card move carries no return value. */
export const MoveWorkItemDeliveryResponseSchema = z.object({});
export type MoveWorkItemDeliveryResponse = z.infer<typeof MoveWorkItemDeliveryResponseSchema>;

/** `POST /worker/delivery/pm/comment` request body — a comment on the item's backing Issue/PR. */
export const AddPmCommentDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	itemId: z.string().min(1),
	body: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type AddPmCommentDeliveryRequest = z.infer<typeof AddPmCommentDeliveryRequestSchema>;

/**
 * `POST /worker/delivery/pm/comment` success body — the created comment's id. A
 * `string` (unlike the SCM PR-comment's numeric id) because `PMProvider.addComment`
 * returns a provider-native comment id as a string (`../pm/types.ts`).
 */
export const AddPmCommentDeliveryResponseSchema = z.object({
	commentId: z.string().min(1),
});
export type AddPmCommentDeliveryResponse = z.infer<typeof AddPmCommentDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/pm/blockers` request body — the prerequisites gating a
 * work item. The one PM **read** the split serves (ADR-003 §2): Implementation's
 * dependency gate (`../pipeline/dependency-guard.ts`) must not be skipped on a
 * federated worker, or a task whose prerequisites are still open would be built
 * out of order — the failure issue #330 exists to prevent. The read runs
 * server-side under the per-project PM credential, like the writes above.
 */
export const ListBlockersDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	itemId: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type ListBlockersDeliveryRequest = z.infer<typeof ListBlockersDeliveryRequestSchema>;

/**
 * `POST /worker/delivery/pm/blockers` success body — the item's blockers in the
 * provider-neutral shape `PMProvider.listBlockers` returns (`../pm/types.ts`);
 * `[]` both when nothing gates the item and when the provider models no
 * dependencies. No provider-specific fields cross the wire (ai/RULES.md §2).
 */
export const ListBlockersDeliveryResponseSchema = z.object({
	blockers: z.array(WorkItemBlockerFrameSchema),
});
export type ListBlockersDeliveryResponse = z.infer<typeof ListBlockersDeliveryResponseSchema>;

/**
 * An item the gated work item blocks, as it crosses the transport — the
 * provider-neutral `WorkItemDependent` shape (`../pm/types.ts`). No `source`,
 * because the reverse read is native by definition. Same permissive `url` as
 * {@link WorkItemBlockerFrameSchema}, and for a sharper version of the same reason:
 * a rejected frame makes the gate's cycle check fail, which keeps the blockers
 * gating rather than ungating them.
 */
export const WorkItemDependentFrameSchema = z.object({
	id: z.string().min(1).optional(),
	reference: z.string().min(1),
	url: z.string(),
	title: z.string(),
	open: z.boolean(),
});
export type WorkItemDependentFrame = z.infer<typeof WorkItemDependentFrameSchema>;

/**
 * `POST /worker/delivery/pm/dependents` request body — the items this work item
 * blocks. The transported half of the cycle backstop (issue #639): a federated
 * worker runs Implementation's dependency gate but holds no PM credential, so
 * without this route the backstop would be inert exactly where the deadlock it
 * prevents was observed. Read server-side under the per-project PM credential,
 * like the blockers read above.
 *
 * Additive — no existing frame changes shape — so `TRANSPORT_PROTOCOL_VERSION`
 * stays put: a newer worker talking to an older control plane gets a 404 here,
 * which the gate treats as "the cycle check could not run" and keeps gating.
 */
export const ListDependentsDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	itemId: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type ListDependentsDeliveryRequest = z.infer<typeof ListDependentsDeliveryRequestSchema>;

/**
 * `POST /worker/delivery/pm/dependents` success body — the items in the
 * provider-neutral shape `PMProvider.listDependents` returns (`../pm/types.ts`);
 * `[]` both when the item blocks nothing and when the provider models no
 * dependencies. No provider-specific fields cross the wire (ai/RULES.md §2).
 */
export const ListDependentsDeliveryResponseSchema = z.object({
	dependents: z.array(WorkItemDependentFrameSchema),
});
export type ListDependentsDeliveryResponse = z.infer<typeof ListDependentsDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/pm/find-item` request body — resolve the single board
 * card whose backing Issue/PR URL ends with `urlSuffix`. The second PM **read**
 * the split serves (ADR-003 §2): Respond-to-review resolves the card for the
 * issue its PR branch names before reporting In progress / In review, and a
 * federated worker holds no PM credential to look it up with.
 *
 * Narrow on purpose — one suffix in, at most one card out. Proxying
 * `listWorkItems` instead would pull a whole board across the wire to answer a
 * one-card question, and would hand a worker an enumeration of every item on a
 * board it only needs one card from. `urlSuffix` carries no provider vocabulary:
 * it matches `WorkItem.url`, the generic field every provider populates
 * (ai/RULES.md §2).
 */
export const FindWorkItemDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	urlSuffix: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type FindWorkItemDeliveryRequest = z.infer<typeof FindWorkItemDeliveryRequestSchema>;

/** Resolve one board card by a repository-scoped backing artifact. */
export const FindWorkItemForArtifactDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	repository: z.string().min(1),
	kind: z.enum(['issue', 'pullRequest']),
	number: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type FindWorkItemForArtifactDeliveryRequest = z.infer<
	typeof FindWorkItemForArtifactDeliveryRequestSchema
>;

/**
 * The repository a split child's backing artifact belongs in (issue #1085) —
 * `owner/repo`, exactly as the assignment's scoped `projectConfig.repo` names it,
 * which is the repository of the item being split. Carried by the two frames that
 * create and re-find a child (`create-item`, `find-item-by-marker`), so on a
 * multi-repository project the child lands beside its parent rather than in the
 * project's default (first) entry; the server refuses one the project does not own.
 *
 * Optional because the provider contract's own field is (`CreateWorkItemInput.repository`,
 * `../pm/types.ts`) and because a worker predating #1085 omits it — which keeps that
 * worker's behaviour exactly what it was, the default entry, rather than failing its
 * Planning run. No protocol bump, on the run-scoped `repository`'s precedent.
 */
const PmItemRepositorySchema = z.string().min(1).optional();

/**
 * `POST /worker/delivery/pm/find-item-by-marker` request body — resolve the single
 * board card whose `description` contains `marker` (issue #543). The read that makes
 * Planning's split **resumable**: each child is created carrying a marker keyed on
 * the delivery and the child's index, so a retried delivery recognises a child it
 * already created rather than spawning a duplicate.
 *
 * Narrow in exactly the sense {@link FindWorkItemDeliveryRequestSchema} is — one
 * marker in, at most one card out — which is why the enumerating `listWorkItems`
 * stays refused on the worker even though this lookup is served: a worker asks a
 * one-card question and gets a one-card answer. `marker` carries no provider
 * vocabulary; it matches `WorkItem.description`, the generic field every provider
 * populates (ai/RULES.md §2), and the answer rides the same narrow card frame as
 * the two lookups above.
 */
export const FindWorkItemByMarkerDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	/** Unique substring identifying at most one card (`PMProvider.findWorkItemByDescriptionMarker`). */
	marker: z.string().min(1),
	/** Where to look — the repository the card was created in ({@link PmItemRepositorySchema}). */
	repository: PmItemRepositorySchema,
	protocolVersion: z.number().int(),
});
export type FindWorkItemByMarkerDeliveryRequest = z.infer<
	typeof FindWorkItemByMarkerDeliveryRequestSchema
>;

/**
 * Dedicated schema for the card resolved by `POST /worker/delivery/pm/find-item`.
 * Narrow wire frame containing only what `findWorkItemByUrlSuffix` needs to identify
 * and move the card (`id`, `title`, `url`, `status?`, `statusId?`) — omitting labels,
 * assignees, and description so assignees never cross the wire from a provider where
 * `supportsAssignees: false` (ai/RULES.md §2).
 */
export const FoundWorkItemSchema = z.object({
	id: z.string().min(1),
	title: z.string(),
	url: z.string(),
	status: z.string().optional(),
	statusId: z.string().optional(),
});
export type FoundWorkItem = z.infer<typeof FoundWorkItemSchema>;

/**
 * `POST /worker/delivery/pm/find-item` success body — the matching card, or
 * `item: null` when the board has none (`null` rather than an absent key so "not
 * on the board" is an explicit answer, never a dropped field).
 */
export const FindWorkItemDeliveryResponseSchema = z.object({
	item: FoundWorkItemSchema.nullable(),
});
export type FindWorkItemDeliveryResponse = z.infer<typeof FindWorkItemDeliveryResponseSchema>;

/**
 * Control-plane PM frames the **Planning** phase needs (issue #536), the last set
 * that kept a phase off a DB-free worker. Same contract as the PM frames above —
 * worker-credential-authenticated `POST /worker/delivery/pm/*`, the project taken
 * from the authenticated enrollment rather than the body, `protocolVersion`
 * handshaked, no provider vocabulary on the wire — so the reasoning there applies
 * unchanged and only the operations are new.
 *
 * They are deliberately **one frame per `PMProvider` method** rather than one
 * coarse "apply this split" frame. The split's idempotency does not live in the
 * grouping of its writes: a replayed Planning delivery that got as far as posting is
 * short-circuited *before* `applySplit` runs at all, by finding its own plan comment
 * through {@link FindPmCommentDeliveryRequestSchema} (`planDeliveryMarker`,
 * `../pipeline/planning.ts`); one that died mid-split resumes instead, recognising
 * each child it already created through
 * {@link FindWorkItemByMarkerDeliveryRequestSchema} (issue #543); and each individual
 * write is idempotent or best-effort by the provider's own contract. A coarse frame
 * would instead have to
 * carry the agent-authored split — preplan contracts, marker bodies, per-child
 * ordering — up to the control plane and re-implement Planning's per-child failure
 * handling there, moving pipeline logic off the phase that owns it and changing the
 * same-host path this issue must leave untouched.
 *
 * `TRANSPORT_PROTOCOL_VERSION` is deliberately **not** bumped: every existing frame
 * keeps its shape, and a bump would reject every frame from an already-deployed
 * worker rather than just these new ones. An older worker simply never calls these
 * routes; a newer worker against an older router gets a 404, which surfaces as the
 * same failed write any other non-2xx does.
 */
export const FindPmCommentDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	itemId: z.string().min(1),
	/** Unique substring identifying at most one comment (`PMProvider.findComment`). */
	marker: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type FindPmCommentDeliveryRequest = z.infer<typeof FindPmCommentDeliveryRequestSchema>;

/**
 * `POST /worker/delivery/pm/find-comment` success body — the matching comment's
 * provider-native id, or `null` when no comment carries the marker. `null` rather
 * than an absent key, for the same reason as the card lookup above: "no such
 * comment" must be an explicit answer, never a dropped field, because the caller
 * treats it as "this delivery has not posted yet" and posts.
 */
export const FindPmCommentDeliveryResponseSchema = z.object({
	commentId: z.string().min(1).nullable(),
});
export type FindPmCommentDeliveryResponse = z.infer<typeof FindPmCommentDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/pm/create-item` request body — spawn one sibling card for
 * Planning's task split. `status` is a canonical `PmStatusKey` and `labels` are
 * label *names*, exactly as `CreateWorkItemInput` defines them (`../pm/types.ts`):
 * resolving either to a board option id or to a provider label object is the
 * adapter's job, server-side.
 */
export const CreateWorkItemDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	title: z.string().min(1),
	description: z.string(),
	/** Canonical SWARM pipeline status key (`PmStatusKey`), never a board option ID. */
	status: z.string().min(1),
	labels: z.array(z.string().min(1)).optional(),
	/** Where to create the card's backing artifact ({@link PmItemRepositorySchema}). */
	repository: PmItemRepositorySchema,
	protocolVersion: z.number().int(),
});
export type CreateWorkItemDeliveryRequest = z.infer<typeof CreateWorkItemDeliveryRequestSchema>;

/**
 * `POST /worker/delivery/pm/create-item` success body — the created card on the
 * same narrow {@link FoundWorkItemSchema} frame the lookups use, which is exactly
 * what Planning reads off a fresh sibling (its `id` to write to, its `title`/`url`
 * to name it in the next child's blocked-by comment). Not nullable: unlike a
 * lookup, a creation that resolved no item is a failure, not an ordinary miss.
 */
export const CreateWorkItemDeliveryResponseSchema = z.object({
	item: FoundWorkItemSchema,
});
export type CreateWorkItemDeliveryResponse = z.infer<typeof CreateWorkItemDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/pm/update-item` request body — patch a card's mutable
 * fields. Both fields are optional and independently omittable, mirroring
 * `UpdateWorkItemPatch` (`../pm/types.ts`), so "leave the title alone" stays
 * distinguishable from "set the title to this". `description` accepts the empty
 * string, which a re-scope may legitimately write; `title` does not, since no
 * provider models an untitled item.
 */
export const UpdateWorkItemDeliveryRequestSchema = z
	.object({
		projectId: z.string().min(1),
		dispatchId: DeliveryDispatchIdSchema,
		itemId: z.string().min(1),
		title: z.string().min(1).optional(),
		description: z.string().optional(),
		protocolVersion: z.number().int(),
	})
	// Both fields optional means "leave this one alone", so *neither* means the
	// request asks for nothing — a caller bug that would otherwise reach the provider
	// as an empty patch and spend a board write saying nothing. Planning never sends
	// one (`buildMainTaskPatch` returns undefined when nothing changed, and the call
	// is guarded on that), so rejecting it costs no legitimate traffic.
	.refine((request) => request.title !== undefined || request.description !== undefined, {
		message: 'update-item requires at least one of title or description',
	});
export type UpdateWorkItemDeliveryRequest = z.infer<typeof UpdateWorkItemDeliveryRequestSchema>;

/** `POST /worker/delivery/pm/update-item` success body — a patch carries no return value. */
export const UpdateWorkItemDeliveryResponseSchema = z.object({});
export type UpdateWorkItemDeliveryResponse = z.infer<typeof UpdateWorkItemDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/pm/label` request body — apply one label by *name* to a
 * card's backing artifact (`planned`, a project's automation label). Creating the
 * label if it is missing and making a repeat a no-op are the adapter's job
 * (`PMProvider.addLabel`), so nothing here needs a read-then-write.
 */
export const AddPmLabelDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	itemId: z.string().min(1),
	name: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type AddPmLabelDeliveryRequest = z.infer<typeof AddPmLabelDeliveryRequestSchema>;

/** `POST /worker/delivery/pm/label` success body — a label write carries no return value. */
export const AddPmLabelDeliveryResponseSchema = z.object({});
export type AddPmLabelDeliveryResponse = z.infer<typeof AddPmLabelDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/pm/blocked-by` request body — record that `itemId` is
 * blocked by `blockerId`, the dependency edge a split chains its phases with
 * (issue #330). Both are provider-native work-item ids, and the write is
 * idempotent — a no-op entirely on a provider that models no dependencies
 * (`PMProvider.addBlockedBy`).
 */
export const AddBlockedByDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	itemId: z.string().min(1),
	blockerId: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type AddBlockedByDeliveryRequest = z.infer<typeof AddBlockedByDeliveryRequestSchema>;

/** `POST /worker/delivery/pm/blocked-by` success body — a dependency write carries no return value. */
export const AddBlockedByDeliveryResponseSchema = z.object({});
export type AddBlockedByDeliveryResponse = z.infer<typeof AddBlockedByDeliveryResponseSchema>;

/**
 * `POST /worker/delivery/follow-up-review` request body — schedule the one
 * follow-up Review a `fixed` Respond-to-review response owes its newly pushed
 * commit (issue #241). Unlike the delivery frames above this fronts no
 * credential: what stays server-side is the **dispatch record + queue** a DB-free
 * worker has no `DATABASE_URL`/`REDIS_URL` to reach.
 *
 * The enqueue must stay inside the phase's deterministic delivery — it runs
 * before the checkpoint that guards it, so a failure defers and a resumed retry
 * re-schedules rather than dropping the follow-up — hence a route the phase calls
 * rather than a fact reported in the terminal result. The scheduler's own
 * deterministic dedup identity (project, PR, new head) absorbs a retry, so a
 * re-sent request cannot produce a second dispatch. The project is taken from the
 * **authenticated** worker enrollment, never from this body; the repository is the
 * body's `repository`, checked against that project's own list (issue #1055).
 */
export const FollowUpReviewDeliveryRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	repository: RunRepositorySchema,
	prNumber: z.string().min(1),
	prBranch: z.string().min(1),
	/** The newly pushed commit SHA the follow-up Review must cover. */
	headSha: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type FollowUpReviewDeliveryRequest = z.infer<typeof FollowUpReviewDeliveryRequestSchema>;

/** `POST /worker/delivery/follow-up-review` success body — scheduling carries no return value. */
export const FollowUpReviewDeliveryResponseSchema = z.object({});
export type FollowUpReviewDeliveryResponse = z.infer<typeof FollowUpReviewDeliveryResponseSchema>;

/**
 * Control-plane **review-verdict ledger** frames (ADR-003 §2). Unlike the
 * delivery frames above, these front no credential — they front the
 * `review_verdicts` **table** (`../db/repositories/reviewVerdictsRepository.ts`),
 * which a DB-free worker cannot reach at all. The Review phase must still consult
 * it: it carries the review-verdict safety cap (issue #235) and the
 * prior-submitted-verdict answer that makes a run a re-review (issue #328).
 *
 * The worker sends only the PR coordinates (and, when marking, the verdict it
 * submitted) plus the run's `repository`; the server takes the ledger key's
 * `projectId` from the **authenticated** enrollment and accepts the repository only
 * when that project owns it (issue #1055), so a worker can never key a row to a
 * project it isn't enrolled in or a repository that project does not declare. Carried by `POST /worker/delivery/review-ledger/*`
 * (`../router/worker-delivery.ts`), same auth and `protocolVersion` handshake as
 * the delivery routes.
 */
export const PriorReviewLedgerRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	repository: RunRepositorySchema,
	prNumber: z.string().min(1),
	/** The head being reviewed now — excluded from the lookup, so a same-head retry isn't a re-review. */
	currentHeadSha: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type PriorReviewLedgerRequest = z.infer<typeof PriorReviewLedgerRequestSchema>;

/**
 * `POST /worker/delivery/review-ledger/prior` success body — the prior submitted
 * verdict's slot, or `record: null` when this is the PR's first review (`null`
 * rather than an absent key so "no prior review" is an explicit answer, never a
 * dropped field).
 */
export const PriorReviewLedgerResponseSchema = z.object({
	record: z
		.object({
			ordinal: z.number().int().positive(),
			state: z.enum(['pending', 'submitted', 'abandoned']),
			verdict: z.string().nullable(),
			headSha: z.string().min(1),
		})
		.nullable(),
});
export type PriorReviewLedgerResponse = z.infer<typeof PriorReviewLedgerResponseSchema>;

/** `POST /worker/delivery/review-ledger/mark` request body — the verdict this run submitted. */
export const MarkReviewLedgerRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	repository: RunRepositorySchema,
	prNumber: z.string().min(1),
	headSha: z.string().min(1),
	verdict: z.string().min(1),
	/** The created review's id, once GitHub has confirmed it. */
	reviewId: z.string().min(1).optional(),
	protocolVersion: z.number().int(),
});
export type MarkReviewLedgerRequest = z.infer<typeof MarkReviewLedgerRequestSchema>;

/**
 * `POST /worker/delivery/review-ledger/mark` success body — the marked slot, or
 * `slot: null` when no record exists for this PR/head (a reservation that was
 * never made; the phase treats it as an unknown ordinal rather than an error).
 */
export const MarkReviewLedgerResponseSchema = z.object({
	slot: z
		.object({
			id: z.string().min(1),
			ordinal: z.number().int().positive(),
		})
		.nullable(),
});
export type MarkReviewLedgerResponse = z.infer<typeof MarkReviewLedgerResponseSchema>;

/** `POST /worker/delivery/review-ledger/abandon` request body — release a pending slot. */
export const AbandonReviewLedgerRequestSchema = z.object({
	projectId: z.string().min(1),
	dispatchId: DeliveryDispatchIdSchema,
	repository: RunRepositorySchema,
	prNumber: z.string().min(1),
	headSha: z.string().min(1),
	protocolVersion: z.number().int(),
});
export type AbandonReviewLedgerRequest = z.infer<typeof AbandonReviewLedgerRequestSchema>;

/** `POST /worker/delivery/review-ledger/abandon` success body — the release carries no return value. */
export const AbandonReviewLedgerResponseSchema = z.object({});
export type AbandonReviewLedgerResponse = z.infer<typeof AbandonReviewLedgerResponseSchema>;

/**
 * Worker **CLI-quota report** frame (issue #825) — the writer for the
 * `cli_quotas` table, now that a row belongs to a *worker* rather than to
 * whichever host happened to probe (issue #823 phase 1). Each daemon probes its
 * **own** machine's agent CLIs (`../transport/quota-reporting.ts`) and POSTs the
 * snapshots to `POST /worker/delivery/quota`.
 *
 * The frame names **no worker**: identity comes from the credential the request
 * authenticates with, so a daemon cannot report an allowance as another worker's.
 * It fronts neither a credential nor a provider — what stays server-side is the
 * **database** a DB-free worker holds no `DATABASE_URL` for, like the
 * review-ledger frames above.
 *
 * An HTTP request/response frame carried by the router's delivery route, and so
 * deliberately *not* a member of the WebSocket `WorkerStreamMessageSchema` union:
 * `handleWorkerStreamFrame` closes the socket with `WS_CLOSE.MALFORMED_FRAME` on
 * a frame it cannot parse, so a newer worker against an older router would put
 * itself into a reconnect loop, where an unserved *route* is a 404 the client
 * explains in one line and the daemon survives (`./delivery-client.ts`).
 * `TRANSPORT_PROTOCOL_VERSION` is therefore deliberately **not** bumped.
 *
 * The payload is the domain's own validator (`../harness/quota.ts`) rather than a
 * re-declaration of the same fields, the move `RepoSlugSchema` and
 * `AgentCliSchema` make above.
 */
export const ReportCliQuotaDeliveryRequestSchema = z.object({
	snapshots: z.array(CliQuotaSnapshotSchema),
	protocolVersion: z.number().int(),
});
export type ReportCliQuotaDeliveryRequest = z.infer<typeof ReportCliQuotaDeliveryRequestSchema>;

/** `POST /worker/delivery/quota` success body — how many snapshots were stored. */
export const ReportCliQuotaDeliveryResponseSchema = z.object({
	stored: z.number().int().nonnegative(),
});
export type ReportCliQuotaDeliveryResponse = z.infer<typeof ReportCliQuotaDeliveryResponseSchema>;

/**
 * Worker **CLI login-check report** frame (issue #1501, phase 2 of #1500) — what
 * each agent CLI on the daemon's own host answered when asked whether it is logged
 * in (`../harness/cli-login-check.ts`), POSTed to `POST /worker/delivery/cli-login`
 * by `./cli-login-reporting.ts`.
 *
 * A `loggedIn: true` result releases that worker's `worker_cli_login_required`
 * record for the CLI, provided `checkedAt` — the instant the check **started** — is
 * later than the record's last observation, so a check that began before a fresh
 * `auth` failure cannot erase it. `loggedIn: false` is carried for the log and
 * changes nothing; a CLI the daemon could not check is simply absent.
 *
 * Like the quota frame it names **no worker** — identity comes from the credential
 * — and for that frame's reason it is an HTTP frame rather than a member of
 * {@link WorkerStreamMessageSchema}: an older router answers an unserved route with
 * a 404 the daemon survives, where an unparseable stream frame closes the socket.
 * `TRANSPORT_PROTOCOL_VERSION` is therefore deliberately **not** bumped.
 */
export const CliLoginCheckResultSchema = z.object({
	cli: AgentCliSchema,
	loggedIn: z.boolean(),
	checkedAt: z.string().datetime(),
});
export type CliLoginCheckResult = z.infer<typeof CliLoginCheckResultSchema>;

export const ReportCliLoginDeliveryRequestSchema = z.object({
	results: z.array(CliLoginCheckResultSchema),
	protocolVersion: z.number().int(),
});
export type ReportCliLoginDeliveryRequest = z.infer<typeof ReportCliLoginDeliveryRequestSchema>;

/** `POST /worker/delivery/cli-login` success body — which CLIs' records were released. */
export const ReportCliLoginDeliveryResponseSchema = z.object({
	released: z.array(AgentCliSchema),
});
export type ReportCliLoginDeliveryResponse = z.infer<typeof ReportCliLoginDeliveryResponseSchema>;

/**
 * Worker **self-update report** frame (issue #933) — what became of the
 * {@link WorkerUpdateSchema} the control plane pushed, written back onto the
 * `workers` row so an operator can read the answer where they made the request.
 *
 * Like the quota frame it names **no worker**: identity comes from the credential
 * the request authenticates with, so a daemon can only ever report on itself. It
 * fronts neither a credential nor a provider — what stays server-side is the
 * **database** a DB-free worker holds no `DATABASE_URL` for.
 *
 * An HTTP request/response frame rather than a member of
 * {@link WorkerStreamMessageSchema}, for the reason the quota frame states
 * verbatim: `handleWorkerStreamFrame` closes the socket with
 * `WS_CLOSE.MALFORMED_FRAME` on a frame it cannot parse, so a newer worker against
 * an older router would put itself into a reconnect loop — where an unserved
 * *route* is a 404 the client explains in one line and the daemon survives
 * (`./delivery-client.ts`). That matters more here than anywhere else: this
 * feature's whole rollout is control plane first, workers after, so a daemon that
 * has just restarted into a newer build talking to an older router is the expected
 * skew, not the exotic one. `TRANSPORT_PROTOCOL_VERSION` is therefore deliberately
 * **not** bumped.
 *
 * `status` and `target` are the shared definitions (`../lib/build-identity.ts`),
 * never re-declared. `message` is operator-facing prose — the refusal's reason, the
 * failed step and whether the install root was rolled back — and carries no secret:
 * `applyUpdateTarget` composes it from a target, a commit id, and a path it already
 * logs.
 */
export const ReportWorkerUpdateDeliveryRequestSchema = z.object({
	/** The request this answers ({@link WorkerUpdateSchema}). */
	requestId: z.string().uuid(),
	/** Echoed so the recorded outcome names the build it concerned, never a later one. */
	target: WorkerUpdateTargetSchema,
	status: WorkerUpdateStatusSchema,
	/**
	 * Bounded on the wire because it can carry a failed step's own words. The daemon
	 * already truncates the failing command's output tail before composing this
	 * (`../worker/self-update.ts`); the cap is the wire refusing to be a log sink.
	 */
	message: z.string().min(1).max(4000),
	protocolVersion: z.number().int(),
});
export type ReportWorkerUpdateDeliveryRequest = z.infer<
	typeof ReportWorkerUpdateDeliveryRequestSchema
>;

/**
 * `POST /worker/delivery/update-report` success body — whether this report closed
 * the request that is actually pending.
 *
 * `false` is not an error and never a refusal: the outcome is recorded either way.
 * It says the row has since moved on — an operator re-targeted the machine, or this
 * is a duplicate of a report already recorded — so the pending request was left
 * standing for the push that will answer it.
 */
export const ReportWorkerUpdateDeliveryResponseSchema = z.object({
	recorded: z.boolean(),
});
export type ReportWorkerUpdateDeliveryResponse = z.infer<
	typeof ReportWorkerUpdateDeliveryResponseSchema
>;

/**
 * Worktree-sweep **report** frame (issue #955) — what became of the
 * {@link WorktreeSweepSchema} the control plane pushed, written back onto the
 * `workers` row so an operator reads the answer where they made the request.
 *
 * Like the update and quota frames it names **no worker**: identity comes from the
 * credential the request authenticates with, so a daemon can only ever report on
 * itself. And like them it is an HTTP request/response frame rather than a member
 * of {@link WorkerStreamMessageSchema}, for the reason they both state verbatim:
 * `handleWorkerStreamFrame` closes the socket with `WS_CLOSE.MALFORMED_FRAME` on a
 * frame it cannot parse, so a newer daemon against an older router would
 * reconnect-loop, where an unserved *route* is a 404 the client explains in one
 * line (`./delivery-client.ts`). `TRANSPORT_PROTOCOL_VERSION` is therefore
 * deliberately **not** bumped.
 *
 * The body is the durable record itself ({@link WorktreeSweepResultSchema},
 * `../identity/worker.ts`) plus the request it answers and the outcome vocabulary
 * — imported rather than re-declared, the move `WorkerUpdateTargetSchema` and
 * `CliQuotaSnapshotSchema` already make, so the shape stored and the shape sent
 * cannot drift. `removed` is capped and `removedCount` carries the true total, and
 * `message` is bounded operator-facing prose carrying no secret: the machine
 * composes it from its own paths and a failing sweep's error text.
 */
export const ReportWorktreeSweepDeliveryRequestSchema = WorktreeSweepResultSchema.extend({
	/** The request this answers ({@link WorktreeSweepSchema}). */
	requestId: z.string().uuid(),
	status: WorktreeSweepStatusSchema,
	protocolVersion: z.number().int(),
});
export type ReportWorktreeSweepDeliveryRequest = z.infer<
	typeof ReportWorktreeSweepDeliveryRequestSchema
>;

/**
 * `POST /worker/delivery/worktree-sweep-report` success body — whether this report
 * closed the request that is actually pending.
 *
 * `false` is not an error and never a refusal, exactly as it is not for the update
 * report: the outcome is recorded either way. It says the row has since moved on —
 * an operator asked again, or this is a duplicate of a report already recorded — so
 * the pending request was left standing for the push that will answer it.
 */
export const ReportWorktreeSweepDeliveryResponseSchema = z.object({
	recorded: z.boolean(),
});
export type ReportWorktreeSweepDeliveryResponse = z.infer<
	typeof ReportWorktreeSweepDeliveryResponseSchema
>;

/**
 * Checkout-discard **report** (issue #1402) — what a machine did with a
 * {@link CheckoutDiscardSchema} request, settling its `checkout_discards` row. An HTTP
 * delivery route rather than a stream frame, for the reason
 * {@link ReportWorktreeSweepDeliveryRequestSchema} states: an unserved route is a 404
 * the client explains, where an unparseable stream frame closes the socket. Names no
 * worker — the authenticating credential does, so a daemon settles only its own
 * requests. `detail` is bounded operator-facing prose carrying no secret.
 *
 * `superseded` is a control-plane-only outcome and is refused here.
 */
export const ReportCheckoutDiscardDeliveryRequestSchema = z.object({
	requestId: z.string().uuid(),
	outcome: CheckoutDiscardOutcomeSchema.exclude(['superseded']),
	detail: z.string().max(4000),
	protocolVersion: z.number().int(),
});
export type ReportCheckoutDiscardDeliveryRequest = z.infer<
	typeof ReportCheckoutDiscardDeliveryRequestSchema
>;

/**
 * `POST /worker/delivery/checkout-discard-report` success body — whether this report
 * settled a request still pending. `false` is a duplicate or an already-settled one,
 * never a refusal.
 */
export const ReportCheckoutDiscardDeliveryResponseSchema = z.object({
	recorded: z.boolean(),
});
export type ReportCheckoutDiscardDeliveryResponse = z.infer<
	typeof ReportCheckoutDiscardDeliveryResponseSchema
>;
